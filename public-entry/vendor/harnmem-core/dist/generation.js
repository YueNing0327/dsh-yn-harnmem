import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { exclusive } from './home-lock.js';
import { atomicWriteFile } from './util.js';
import { serializeRecord } from './frontmatter.js';
const journal = s=>s.path('state','maintenance.undo.json');
const sha = data=>createHash('sha256').update(data).digest('hex');
async function bytes(file) {try{return await fs.readFile(file);}catch(e){if(e.code==='ENOENT')return null;throw e;}}
function checked(store, rel) {
    if (/^@shared\/[A-Za-z0-9_-]{1,80}\.md$/.test(rel) && path.basename(path.dirname(store.home))==='ws') return path.join(path.dirname(path.dirname(store.home)),'shared',rel.slice(8));
    if (!/^(?:memories\/(?:user|projects\/[\w.-]+)\/(?:[A-Za-z0-9_-]{1,80}|MEMORY)\.md|index\/(?:[\w.-]+\.json|\.lexical-current\.pointer)|dream\/judged\/[0-9a-f]{64}\.json|state\/(?:seq\.json|audit\.jsonl))$/.test(rel) || rel.split('/').some(p=>p==='.'||p==='..')) throw Error('invalid maintenance journal path');
    return store.path(...rel.split('/'));
}

const intents = new AsyncLocalStorage();
const digest = data => data === null ? null : sha(data);
const conflict = rel => Object.assign(Error('conflict: '+rel), {code:'ECONFLICT'});
export function ownsGeneration(store) { return intents.getStore()?.store === store; }
export function inGeneration() { return !!intents.getStore() && !intents.getStore().dynamic; }
async function saveJournal(store, state) {
    const body = JSON.stringify(state), file = journal(store);
    await fs.writeFile(file+'.prepare',JSON.stringify({version:2, digest:sha(body), body}),{flush:true});
    await fs.rename(file+'.prepare',file);
}
// Persist an after-image fingerprint before the corresponding atomic rename.
export async function recordIntent(file, data) {
    const tx = intents.getStore();
    if (!tx) return;
    let rel = path.relative(tx.store.home,file).split(path.sep).join('/');
    if (rel.startsWith('../../shared/')) rel = '@shared/'+rel.slice('../../shared/'.length);
    let entry = tx.state.entries.find(e => e.rel === rel);
    if (!entry && tx.dynamic) {
        checked(tx.store, rel);
        const prior = await bytes(file);
        entry = {rel, before:prior?.toString('base64') ?? null, beforeHash:digest(prior)};
        tx.state.entries.push(entry);
    }
    if (!entry) throw Error('unplanned generation write: '+rel);
    const current = digest(await bytes(file));
    if (current !== (entry.after ?? entry.beforeHash)) throw conflict(rel);
    entry.previousAfter = entry.after;
    entry.after = sha(data);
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
        const current = digest(await bytes(file));
        const dir=path.dirname(file), prefix=path.basename(file)+'.'+owner+'.';
        for(const name of await fs.readdir(dir)) if(name.startsWith(prefix) && /^[0-9a-z]+\.tmp$/.test(name.slice(prefix.length))) await fs.rm(path.join(dir,name));
        if (current === digest(before)) continue;
        if (j.version===1 || !e.after || (current !== e.after && current !== e.previousAfter)) { preserved.push(rel); continue; }
        if (before===null) await fs.unlink(file);
        else { const tmp=file+'.maintenance-restore'; await fs.writeFile(tmp,before); await fs.rename(tmp,file); }
    }
    if (preserved.length) {
        const file=store.path('state','maintenance-recovery.json');
        await atomicWriteFile(file,JSON.stringify({journal:j.digest,preserved})+'\n');
    }
    await fs.unlink(journal(store));
}
export async function recoverLocked(store) {
    if (store.readOnly) return;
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
    const targets=[...files,store.indexFile(shard),store.path('state','seq.json'),store.path('index','.lexical-current.pointer'),store.path('state','audit.jsonl')];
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
export async function dreamTransaction(store, work) {
    if(store.readOnly) throw Error('read-only');
    return store.exclusive(async () => {
        const state = {owner:process.pid, entries:[]};
        try {
            await saveJournal(store,state);
            const value = await intents.run({store,state,dynamic:true},work);
            await fs.unlink(journal(store));
            return value;
        } catch (error) { await restore(store); await fs.rm(journal(store)+'.prepare',{force:true}); throw error; }
    });
}
export async function publish(engine,shard,expected,records,audit) {
    if(engine.config.readOnly) throw Error('read-only');
    const {store}=engine;
    const state=await store.exclusive(()=>snapshot(store,shard,expected,records));
    return exclusive(store,async()=>{
        await verify(store,state);
        try {
            await saveJournal(store,state);
            await verify(store,state);
            await intents.run({store,state},async()=>{
                for(const record of records) await atomicWriteFile(store.recordPath(shard,record.id),serializeRecord(record));
                await store.rebuildIndexFile(shard);
                await store.bumpSeq(shard.name);
                await engine.index.rebuild(shard);
                await store.audit(audit);
            });
            await fs.unlink(journal(store));
        } catch(e) {
            if (e.code==='ECONFLICT' && !state.entries.some(row=>row.after)) await fs.rm(journal(store),{force:true});
            else await restore(store);
            await fs.rm(journal(store)+'.prepare',{force:true});
            engine.index.invalidate();throw e;
        }
        engine.index.invalidate();engine.invalidateContext();
    });
}
