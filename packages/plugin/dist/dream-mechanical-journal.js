// External per-domain WAL. The exclusive home lock is held by the caller.
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID,createHash } from 'node:crypto';
export const hash = data => createHash('sha256').update(data).digest('hex');
const digest = b => b===null ? null : hash(b);
const pack = b => b===null ? null : b.toString('base64');
const unpack = s => s===null ? null : Buffer.from(s,'base64');
export const validId = s => typeof s==='string' && /^[A-Za-z0-9_-]{1,80}$/.test(s) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9]|memory|__proto__|constructor|prototype)$/i.test(s);
export async function directory(dir) {
    if (!path.isAbsolute(dir) || path.relative(path.resolve(dir),await fs.realpath(dir)) || !(await fs.lstat(dir)).isDirectory()) throw Error('unbound directory: '+dir);
    return path.resolve(dir);
}
export async function bytes(file) {
    await directory(path.dirname(file));
    let stat;
    try { stat=await fs.lstat(file); } catch(e) { if(e.code==='ENOENT')return null;throw e; }
    if(!stat.isFile() || stat.nlink!==1) throw Error('non-private regular file: '+file);
    return fs.readFile(file);
}
async function replace(file, data) {
    if(data===null) { await fs.unlink(file); return; }
    const tmp = path.join(path.dirname(file),'.mech-'+randomUUID()+'.tmp');
    await fs.writeFile(tmp,data,{flag:'wx',mode:0o600,flush:true});
    try { await fs.rename(tmp,file); } finally { await fs.rm(tmp,{force:true}); }
}
async function writeState(file,value) {
    const body=JSON.stringify(value);
    await replace(file,Buffer.from(JSON.stringify({digest:hash(body),body})+'\n'));
}
async function readState(file) {
    const raw=await bytes(file);
    if(raw===null)return null;
    const envelope=JSON.parse(raw);
    if(hash(envelope.body)!==envelope.digest)throw Error('bad mechanical journal checksum');
    return JSON.parse(envelope.body);
}
export function entry(key,before,after) {
    return {key,before:pack(before),after:pack(after),beforeHash:digest(before),afterHash:digest(after)};
}
export const receiptPath = (journalDir, runId) => path.join(journalDir,'run-'+hash(runId)+'.json');
export function journal(domain, target, ctx) {
    const {journalDir}=domain;
    const file=receiptPath(journalDir,ctx.runId);
    const pendingFile=path.join(journalDir,'pending.json');
    const binding=hash(JSON.stringify(domain));
    async function lease(){ctx.signal?.throwIfAborted();await ctx.assertLease();ctx.signal?.throwIfAborted();}
    async function load(){
        const pending=await readState(pendingFile);
        if(pending && (pending.binding!==binding || pending.runId!==ctx.runId))throw Error('another run needs recovery: '+pending.runId);
        const j=pending??await readState(file);
        if(j && (j.binding!==binding || j.runId!==ctx.runId || j.version!==1))throw Error('journal domain mismatch');
        return j;
    }
    async function reserve(j,status){
        await lease();j.status=status;j.binding=binding;j.version=1;
        await writeState(pendingFile,j);
    }
    async function clear(){if(await bytes(pendingFile)!==null){await lease();await fs.unlink(pendingFile);}}
    async function transfer(j,undo){
        const side=undo?'before':'after';
        // Preflight the entire set. Retry checks each destination again immediately before replacing it.
        const rows=undo?[...j.entries].reverse():j.entries;
        async function current(e){
            if(digest(unpack(e.before))!==e.beforeHash || digest(unpack(e.after))!==e.afterHash)throw Error('corrupt before/after image');
            const dest=target(e.key), actual=digest(await bytes(dest));
            if(actual!==e.beforeHash && actual!==e.afterHash)throw Error('restore conflict: '+e.key);
            return actual;
        }
        for(const e of rows)await current(e);
        for(const e of rows){await lease();if(await current(e)!==e[side+'Hash'])await replace(target(e.key),unpack(e[side]));}
        for(const e of rows)if(await current(e)!==e[side+'Hash'])throw Error('post-write verification failed: '+e.key);
        await lease();j.status=undo?'undone':'done';await writeState(file,j);await clear();
    }
    return {load,reserve,transfer,clear,lease};
}
