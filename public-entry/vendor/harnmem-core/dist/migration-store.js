// Immutable, content-addressed shard copies. The only commit point is one rename
// of a sealed manifest, also included in the maintenance journal. A .8 reader
// continues to see its untouched flat index and manifest, not these copies.
import { promises as fs, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { committedView, parseIndexCache } from './committed-view.js';
import { encodeVerifiedIndex, validIndexPayload } from './index-verification.js';
import { lexicalProfile } from './lexical-source.js';
import { sha256Hex } from './util.js';
import { ownsGeneration, recordIntent } from './generation.js';

export const POINTER = '.lexical-current.pointer';
const OBJECTS = '.lexical-objects';
const hashId = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const count = x => Number.isSafeInteger(x) && x >= 0;
const profile = lexicalProfile('authored_note');
export const compatibleProfile = value => value && ['sourceType','signature','version','k1','b'].every(k => value[k] === profile[k]);
export const objectFile = (store, hash) => {
    if (!hashId(hash)) throw Error('invalid lexical object id');
    return store.path('index', OBJECTS, hash + '.json');
};
const writable = store => { if (store.readOnly) throw Error('HarnMem is read-only'); };
function openSeal(text) {
    const seal = parseIndexCache(text), m = seal?.manifest;
    if (seal?.version !== 1 || m?.version !== 1 || !count(m.seq) || !count(m.builtAt) || !compatibleProfile(m.lexicalProfile)
        || !Array.isArray(m.shards) || seal.digest !== sha256Hex(JSON.stringify(m))) return null;
    const names = new Set();
    for (const r of m.shards) {
        if (!r || typeof r.name !== 'string' || !r.name || names.has(r.name) || !['user','project'].includes(r.scope)
            || !count(r.seq) || !count(r.docs) || !hashId(r.hash) || !hashId(r.sourceKey)) return null;
        names.add(r.name);
    }
    return m;
}
export function readSnapshot(store) {
    // Do not catch I/O/journal errors as a missing or empty data set.
    return openSeal(committedView(store).optional(store.path('index', POINTER)));
}
export function cacheFiles(store) {
    const manifest = readSnapshot(store);
    return manifest && {manifest, pointerFile: store.path('index', POINTER), files: manifest.shards.map(r => ({name:r.name, file:objectFile(store,r.hash)}))};
}
export function readObject(store, entry) {
    if (!entry) return null;
    let text;
    try { text = readFileSync(objectFile(store,entry.hash),'utf8'); }
    catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    if (sha256Hex(text) !== entry.hash) return null;
    const raw = parseIndexCache(text);
    return raw?.version === 3 && raw.name === entry.name && raw.seq === entry.seq && compatibleProfile(raw.lexicalProfile)
        && raw.harnmemVerification?.[1] === entry.sourceKey && validIndexPayload(text, raw)
        && raw.docs?.length === entry.docs && raw.docLens?.length === entry.docs && raw.docTerms?.length === entry.docs
        && Number.isFinite(raw.avgLen) && raw.postings && typeof raw.postings === 'object' ? raw : null;
}
export async function stageObject(store, shard, data, sourceKey) {
    writable(store);
    if (!hashId(sourceKey) || !compatibleProfile(data.lexicalProfile)) throw Error('invalid lexical index metadata');
    const text = encodeVerifiedIndex(data,sourceKey), hash = sha256Hex(text);
    const file = objectFile(store, hash), dir = store.path('index',OBJECTS);
    await fs.mkdir(dir, {recursive:true});
    if (!(await fs.lstat(dir)).isDirectory()) throw Error('invalid lexical object directory');
    const tmp = join(dir,'.' + randomUUID() + '.tmp');
    try {
        // Not a journal target: an unreferenced immutable copy is not visible.
        await fs.writeFile(tmp, text, {flag:'wx',flush:true});
        await fs.rename(tmp,file);
    } finally { await fs.rm(tmp,{force:true}); }
    return {name:shard.name,scope:shard.scope,seq:data.seq,docs:data.docs.length,hash,sourceKey};
}
export async function publishSnapshot(store, seq, shards, {beforePublish, verifySources} = {}) {
    writable(store);
    const old = readSnapshot(store), pointerFile = store.path('index', POINTER);
    const manifest = {version:1, seq, builtAt:Date.now(), lexicalProfile:profile, shards};
    const text = JSON.stringify({version:1, digest:sha256Hex(JSON.stringify(manifest)), manifest});
    if (!openSeal(text)) throw Error('invalid lexical manifest');
    const tmp = pointerFile+'.'+process.pid+'.'+randomUUID().replaceAll('-','')+'.tmp';
    try {
        await fs.writeFile(tmp,text,{flag:'wx',flush:true});
        if (beforePublish) await beforePublish({store,manifest,pointerFile});
        if (await fs.readFile(tmp,'utf8') !== text) throw Error('lexical candidate manifest changed');
        for (const r of shards) if (!readObject(store,r)) throw Error('incomplete lexical candidate: '+r.name);
        if (verifySources) await verifySources();
        await recordIntent(pointerFile,text);
        await fs.rename(tmp,pointerFile);
    } finally { await fs.rm(tmp,{force:true}); }
    // Keep at least the previous complete set for in-flight readers. Never
    // collect anything while a maintenance undo image may still reference it.
    if (!ownsGeneration(store)) {
        const live = new Set([...shards,...(old?.shards ?? [])].map(r => r.hash));
        const dir=store.path('index',OBJECTS);
        for (const f of await fs.readdir(dir,{withFileTypes:true}).catch(()=>[])) {
            if (f.isFile() && /^[0-9a-f]{64}[.]json$/.test(f.name) && !live.has(f.name.slice(0,-5)))
                await fs.rm(join(dir,f.name),{force:true}).catch(()=>{});
        }
    }
    return manifest;
}
