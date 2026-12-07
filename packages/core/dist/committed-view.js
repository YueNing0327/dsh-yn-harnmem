// Read-only overlay. The journal is installed before any destination changes and
// removed after the last rename. Only the owning Store may read its working files.
import {readFileSync,readdirSync} from 'node:fs';
import {join,resolve,dirname,basename} from 'node:path';
import {createHash} from 'node:crypto';
import {ownsGeneration} from './generation.js';
const missing = file => Object.assign(Error('file absent in committed view: '+file),{code:'ENOENT'});
const optional = fn => {try {return fn()} catch(e) {if(e.code==='ENOENT')return null;throw e}};
const hash = data => createHash('sha256').update(data).digest('hex');
function journals(home,shared) {
    if (!shared) return [home];
    const ws=join(dirname(shared),'ws');
    return (optional(()=>readdirSync(ws,{withFileTypes:true}))??[]).filter(f=>f.isDirectory()).map(f=>join(ws,f.name));
}
// Optimistic validation for a multi-file read. A commit increments the persisted
// sequence; journal fingerprints also distinguish transitions within a generation.
function journalBody(raw) {
    const j=JSON.parse(raw);
    if (![1,2].includes(j.version)||hash(j.body)!==j.digest) throw Error('invalid maintenance journal checksum');
    return {version:j.version,state:JSON.parse(j.body)};
}
function checkPublication(state,at) {
    if(at===undefined || state.publicationBoundary===undefined)return;
    if(!Number.isSafeInteger(state.publicationBoundary))throw Error('invalid publication boundary');
    if(at>=state.publicationBoundary)throw Object.assign(Error('dream publication in progress; retry query'),{code:'DREAM_PUBLICATION_IN_FLIGHT',retryable:true});
}
function readStamp(store,shared,at) {
    const homes = new Set([store.home,...(shared ? journals(store.home,shared) : [])]);
    return [...homes].sort().map(home => [home,...['seq.json','maintenance.undo.json'].map(name => {
        const data=optional(()=>readFileSync(join(home,'state',name)));
        if(data!==null && at!==undefined && name==='maintenance.undo.json' && home===store.home)checkPublication(journalBody(data).state,at);
        return data === null ? null : hash(data);
    })]);
}
export async function stableRead(store,shared,read,at) {
    for (let attempt=0; attempt<8; attempt++) {
        const before=JSON.stringify(readStamp(store,shared,at));
        let result, error;
        try {result=await read()} catch(cause) {error=cause}
        if (before!==JSON.stringify(readStamp(store,shared,at))) continue;
        if (error) throw error;
        return result;
    }
    throw Object.assign(Error('committed view changed during read'),{code:'EAGAIN'});
}
// Accept malformed JSON only after the committed view and the cache read succeeded.
export function parseIndexCache(text) {
    try { return JSON.parse(text); }
    catch (error) {
        if (error instanceof SyntaxError) return null;
        throw error;
    }
}
export function committedView(store, shared, at) {
    const files=new Map();
    if (!ownsGeneration(store) || !store) for (const home of journals(store?.home,shared)) {
        if (!home) continue;
        const raw=optional(()=>readFileSync(join(home,'state','maintenance.undo.json'),'utf8'));
        if(raw===null) continue;
        const {version,state}=journalBody(raw);
        if(!shared)checkPublication(state,at);
        for(const item of state.entries) {
            const [rel,before]=version===1?item:[item.rel,item.before];
            if(shared && !rel.startsWith('@shared/')) continue;
            if(!shared && rel.startsWith('@shared/')) continue;
            const key=resolve(shared??home, shared?rel.slice(8):rel);
            // Only lookups for paths requested by the caller consume these bytes.
            files.set(key,before===null?null:Buffer.from(before,'base64'));
        }
    }
    return {
        active:files.size>0,
        bytes(file) {const key=resolve(file);if(!files.has(key))return readFileSync(file);const data=files.get(key);if(data===null)throw missing(file);return data},
        text(file) { return this.bytes(file).toString('utf8'); },
        optional(file) {return optional(()=>this.text(file))},
        names(dir) {const names=new Set(readdirSync(dir,{withFileTypes:true}).filter(entry=>entry.isFile()).map(entry=>entry.name));for(const [file,bytes] of files) if(dirname(file)===resolve(dir)) {if(bytes===null)names.delete(basename(file));else names.add(basename(file))}return [...names]},
    };
}
