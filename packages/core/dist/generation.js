import { promises as fs, realpathSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { exclusive } from './home-lock.js';
import { atomicReplaceFile, atomicWriteFile, retryFileOperation } from './util.js';
import { serializeRecord } from './frontmatter.js';
const journal = s=>s.path('state','maintenance.undo.json');
const sha = data=>createHash('sha256').update(data).digest('hex');

// Avoid reading the full history on every lock acquisition when the file is clean.
async function readUnterminatedAudit(file) {
    let handle;
    try { handle = await fs.open(file, 'r'); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    try {
        const { size } = await handle.stat();
        if (!size) return null;
        const last = Buffer.alloc(1);
        await handle.read(last, 0, 1, size - 1);
        return last[0] === 10 ? null : await handle.readFile();
    } finally { await handle.close(); }
}

async function availableArchive(stateDir, ts) {
    for (let stamp = ts; ; stamp++) {
        const name = 'audit.recovered-' + stamp + '.bad';
        try { await fs.lstat(path.join(stateDir, name)); }
        catch (error) { if (error.code === 'ENOENT') return name; throw error; }
    }
}

// The caller owns the home lock. Only bytes after the final LF are candidates for recovery.
export async function recoverAuditTail(home) {
    const stateDir = path.join(home, 'state');
    const file = path.join(stateDir, 'audit.jsonl');
    const raw = await readUnterminatedAudit(file);
    if (!raw?.length) return;
    const end = raw.lastIndexOf(10) + 1;
    if (end === raw.length) return;
    const tail = raw.subarray(end);
    try {
        JSON.parse(tail.toString('utf8'));
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        const ts = Date.now();
        const archive = await availableArchive(stateDir, ts);
        const detail = { ts, kind: 'recovery_gap', archive, bytes: tail.length };
        await atomicReplaceFile(path.join(stateDir, archive), tail, true);
        await retryFileOperation(file, 'truncate', () => fs.truncate(file, end));
        await atomicReplaceFile(path.join(stateDir, 'audit.recovery.json'), JSON.stringify(detail) + '\n', true);
        await appendAuditLine(file, Buffer.from(JSON.stringify({ ...detail, seq: 0 }) + '\n'));
        return;
    }
    await appendAuditLine(file, Buffer.from('\n'));
}

export async function appendAuditLine(file, data) {
    // Retry opening only. A failed append may already have written a prefix.
    const handle = await retryFileOperation(file, 'open', () => fs.open(file, 'a'));
    try {
        await handle.appendFile(data);
    } finally { await handle.close(); }
}

async function bytes(file) {try{return await fs.readFile(file);}catch(e){if(e.code==='ENOENT')return null;throw e;}}
function checked(store, rel) {
    if (/^@shared\/[A-Za-z0-9_-]{1,80}\.md$/.test(rel) && path.basename(path.dirname(store.home))==='ws') return path.join(path.dirname(path.dirname(store.home)),'shared',rel.slice(8));
    if (!/^(?:memories\/(?:user|projects\/[\w.-]+)\/(?:[A-Za-z0-9_-]{1,80}|MEMORY)\.md|index\/(?:[\w.-]+\.json|\.lexical-current\.pointer)|dream\/judged\/[0-9a-f]{64}\.json|dream\/p2\/CURRENT\.json|state\/(?:seq\.json|audit\.jsonl))$/.test(rel) || rel.split('/').some(p=>p==='.'||p==='..')) throw Error('invalid maintenance journal path');
    return store.path(...rel.split('/'));
}

const intents = new AsyncLocalStorage();
const auditTails = new Map();
const auditTransactions = new Map();
const auditKey = store => {
    const home = realpathSync.native(store.home);
    return process.platform === 'win32' ? home.toLowerCase() : home;
};

// The home lock is reentrant. Keep independent appends outside the lifetime of
// any transaction on the same home, including its rollback.
async function withAuditTransaction(store, state, dynamic, work) {
    const key = auditKey(store);
    if (intents.getStore()?.key === key) throw Error('nested generation transaction');
    while (auditTransactions.has(key)) await auditTransactions.get(key);
    let complete;
    const done = new Promise(resolve => { complete = resolve; });
    auditTransactions.set(key, done);
    const tx = { store, state, key, dynamic, active: true, accepting: true };
    try {
        await auditTails.get(key)?.catch(() => {});
        await recoverLocked(store);
        return await work(tx);
    } finally {
        tx.active = false;
        auditTransactions.delete(key);
        complete();
    }
}

// The public Store.audit path can enter synchronously while a generation holds the home lock.
export function holdsAuditTransaction(store) {
    const tx = intents.getStore();
    return !!tx && tx.key === auditKey(store);
}

export async function queueAudit(store, action) {
    const key = auditKey(store);
    const tx = intents.getStore();
    if (tx && tx.key !== key) throw Error('generation audit targets a different home');
    if (tx && !tx.accepting) throw Error('generation transaction has ended');
    while (!tx && auditTransactions.has(key)) await auditTransactions.get(key);
    const append = (auditTails.get(key)?.catch(() => {}) ?? Promise.resolve()).then(async () => {
        if (tx && !tx.active) throw Error('generation transaction has ended');
        if (!tx) await recoverLocked(store);
        if (tx?.auditFailure) throw tx.auditFailure;
        try { return await action(); }
        catch (error) {
            if (tx) tx.auditFailure = error;
            throw error;
        }
    });
    auditTails.set(key, append);
    if (tx) tx.auditTail = append;
    try { return await append; }
    finally { if (auditTails.get(key) === append) auditTails.delete(key); }
}

async function drainAudit(tx, error) {
    tx.accepting = false;
    if (error) tx.auditFailure ??= error;
    await tx.auditTail?.catch(() => {});
    tx.active = false;
    if (!error && tx.auditFailure) throw tx.auditFailure;
}
const digest = data => data === null ? null : sha(data);
const conflict = rel => Object.assign(Error('conflict: '+rel), {code:'ECONFLICT'});
export function ownsGeneration(store) { return intents.getStore()?.store === store; }
export function inGeneration() { return !!intents.getStore() && !intents.getStore().dynamic; }
async function saveJournal(store, state) {
    const body = JSON.stringify(state), file = journal(store);
    await fs.writeFile(file+'.prepare',JSON.stringify({version:2, digest:sha(body), body}),{flush:true});
    await fs.rename(file+'.prepare',file);
}
// Announce the reservation before sampling C. A reader can observe either journal
// while its replacement is being flushed. Both must fence the sampled timestamp.
export async function reserveDreamPublication(store,clock) {
    const tx=intents.getStore();
    if (!tx?.active || !tx.dynamic || tx.store!==store) throw Error('publication requires an active dream transaction');
    const floor=clock();
    tx.state.publicationBoundary=floor;
    await saveJournal(store,tx.state);
    const at=clock();
    if (!Number.isSafeInteger(at) || at<floor) throw Error('invalid publication clock');
    tx.state.publicationBoundary=at;
    await saveJournal(store,tx.state);
    return at;
}
// Persist an after-image fingerprint before the corresponding write.
export async function recordIntent(file, data) {
    const tx = intents.getStore();
    if (!tx) return;
    if (tx.auditFailure) throw tx.auditFailure;
    if (!tx.active) throw Error('generation transaction has ended');
    let rel = path.relative(tx.store.home,file).split(path.sep).join('/');
    if (rel.startsWith('../../shared/')) rel = '@shared/'+rel.slice('../../shared/'.length);
    let entry = tx.state.entries.find(e => e.rel === rel);
    if (!entry && !tx.dynamic) throw Error('unplanned generation write: '+rel);
    if (!entry) checked(tx.store, rel);
    const prior = await bytes(file);
    const current = digest(prior);
    if (!entry) {
        entry = {rel, before:prior?.toString('base64') ?? null, beforeHash:current};
        tx.state.entries.push(entry);
    }
    if (current !== (entry.after ?? entry.beforeHash)) throw conflict(rel);
    entry.previousAfter = entry.after;
    entry.after = digest(data);
    await saveJournal(tx.store,tx.state);
}

function decodeJournal(raw) {
    const j = JSON.parse(raw);
    if (sha(j.body)!==j.digest || ![1,2].includes(j.version)) throw Error('invalid maintenance journal checksum');
    const {owner,entries} = JSON.parse(j.body);
    if (!Number.isSafeInteger(owner)||owner<1) throw Error('invalid journal owner');
    if (!Array.isArray(entries)) throw Error('invalid journal entries');
    return {owner, entries, version:j.version, digest:j.digest};
}
async function restore(store) {
    const raw = await bytes(journal(store));
    if (raw === null) return;
    const j = decodeJournal(raw);
    const {owner,entries} = j;
    const preserved = [];
    for (const e of entries) {
        // A v1 journal has no proof of the writer's post-image. Preserve ambiguous files.
        const [rel, prior] = j.version===1 ? e : [e.rel,e.before];
        const file = checked(store,rel), before = prior===null ? null : Buffer.from(prior,'base64');
        // Audit recovery may only touch an unterminated tail, including for old journals.
        if (rel === 'state/audit.jsonl') continue;
        const current = digest(await bytes(file));
        const dir=path.dirname(file), prefix=path.basename(file)+'.'+owner+'.';
        for(const name of await fs.readdir(dir)) if(name.startsWith(prefix) && /^[0-9a-z]+\.tmp$/.test(name.slice(prefix.length))) await fs.rm(path.join(dir,name));
        if (current === digest(before)) continue;
        if (j.version===1 || !Object.hasOwn(e,'after') || (current !== e.after && current !== e.previousAfter)) { preserved.push(rel); continue; }
        if (before===null) await fs.unlink(file);
        else { const tmp=file+'.maintenance-restore'; await fs.writeFile(tmp,before); await fs.rename(tmp,file); }
    }
    if (preserved.length) {
        const file=store.path('state','maintenance-recovery.json');
        await atomicReplaceFile(file,JSON.stringify({journal:j.digest,preserved})+'\n');
    }
    await fs.unlink(journal(store));
}
export async function recoverLocked(store) {
    if (store.readOnly) return;
    await recoverAuditTail(store.home);
    const prepare = journal(store) + '.prepare';
    const raw = await bytes(prepare);
    if (raw !== null) decodeJournal(raw);
    await restore(store);
    if (raw !== null) await fs.unlink(prepare);
}
async function snapshot(store,shard,expected,records) {
    for(const row of expected) if(JSON.stringify(await store.readRecord(shard,row.id))!==JSON.stringify(row)) throw conflict(row.id);
    const files=records.map(r=>store.recordPath(shard,r.id));
    for(let i=0;i<records.length;i++) if(!expected.some(r=>r.id===records[i].id) && await bytes(files[i])!==null) throw conflict(records[i].id);
    const targets=[...files,store.path('state','seq.json'),store.path('index','.lexical-current.pointer')];
    const entries=[];
    for(const file of targets){
        const rel=path.relative(store.home,file).split(path.sep).join('/');checked(store,rel);
        const before=await bytes(file);
        entries.push({rel,before:before?.toString('base64')??null,beforeHash:digest(before)});
    }
    return {owner:process.pid,entries};
}
async function verify(store,state) {
    for(const e of state.entries) if(digest(await bytes(checked(store,e.rel)))!==e.beforeHash) throw conflict(e.rel);
}
// Under the home lock, journal each destination before the first atomic rename.
export async function dreamTransaction(store, work, beforeCommit) {
    if(store.readOnly) throw Error('read-only');
    const state = {owner:process.pid, entries:[]};
    return store.exclusive(() => withAuditTransaction(store, state, true, async tx => {
        try {
            await saveJournal(store,state);
            const value = await intents.run(tx,work);
            await drainAudit(tx);
            if (beforeCommit) await beforeCommit();
            await fs.unlink(journal(store));
            return value;
        } catch (error) {
            await drainAudit(tx, error);
            await recoverLocked(store);
            throw error;
        }
    }));
}
export async function publish(engine,shard,expected,records,audit) {
    if(engine.config.readOnly) throw Error('read-only');
    const {store}=engine;
    const encoded=records.map(record=>serializeRecord(record));
    const state=await store.exclusive(()=>snapshot(store,shard,expected,records));
    return exclusive(store, () => withAuditTransaction(store, state, false, async tx => {
        await verify(store,state);
        try {
            await saveJournal(store,state);
            await verify(store,state);
            await intents.run(tx,async()=>{
                for(const [i,record] of records.entries()) await atomicWriteFile(store.recordPath(shard,record.id),encoded[i]);
                await store.bumpSeq(shard.name);
                await engine.index.rebuild(shard);
                await store.audit(audit);
            });
            await drainAudit(tx);
            await fs.unlink(journal(store));
        } catch(e) {
            await drainAudit(tx, e);
            if (e.code==='ECONFLICT' && !state.entries.some(row=>row.after)) {
                await fs.rm(journal(store),{force:true});
                await fs.rm(journal(store)+'.prepare',{force:true});
            } else await recoverLocked(store);
            engine.index.invalidate();throw e;
        }
        engine.index.invalidate();engine.invalidateContext();
        await store.repairIndexFile(shard);
    }));
}
