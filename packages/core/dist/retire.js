import { lifecycleRecord, storageReadError } from './lifecycle-read.js';
import { publish } from './generation.js';
import { supersedeOld } from './lifecycle.js';
const validId=id=>typeof id==='string' && /^mem_[a-zA-Z0-9_-]+$/.test(id);
const missing = id => Object.assign(Error('memory_not_found: no memory ' + id), {code:'memory_not_found'});
function state(r) {
    const {status,validTo,supersedes,supersededBy,updated}=r;
    return {status,validTo,supersedes,supersededBy,updated};
}
export async function retire(engine,{action,id,targetId,reason,dryRun=true}={}) {
    if(engine.config.readOnly) throw Error('read-only');
    if(!['archive','supersedeTo'].includes(action)||!validId(id)||typeof reason!=='string'||!reason.trim()||typeof dryRun!=='boolean') throw Error('invalid retirement request');
    const {store}=engine, source=await lifecycleRecord(engine,id);
    if(!source) throw missing(id);
    if(source.record.status!=='active' || source.record.supersededBy) throw Error('source must be active');
    const {shard,record}=source, now=engine.now();
    const expected=[record], writes=[];
    if(action==='archive') {
        if(targetId!==undefined) throw Error('archive does not take a target');
        const contentCommittedAt = Number.isFinite(record.contentCommittedAt) ? record.contentCommittedAt : (Number.isFinite(record.updated) ? record.updated : record.created);
        writes.push({...record,status:'archived',validTo:now,contentCommittedAt,retiredAt:now,updated:now});
    } else {
        if(!validId(targetId)||id===targetId) throw Error('invalid target or cycle');
        const found=await lifecycleRecord(engine,targetId);
        if(!found) throw missing(targetId);
        const target=found.record;
        if(found.shard.scope!==shard.scope || found.shard.name!==shard.name || target.status!=='active'||target.supersededBy) throw Error('target must be active in the same shard');
        if (record.sensitive || target.type !== record.type) throw Error('invalid supersedes predecessor: sensitive or type mismatch');
        // Reject a new edge into the source history, even if old reverse metadata is incomplete.
        const seen=new Set(),pending=[...record.supersedes];
        while(pending.length){const k=pending.pop();if(k===targetId)throw Error('retirement cycle');if(seen.has(k))continue;seen.add(k);
            const ancestor=await store.readRecord(shard,k,true).catch(cause=>{throw storageReadError(k,cause);});if(ancestor)pending.push(...ancestor.supersedes);}
        const targetContentAt = Number.isFinite(target.contentCommittedAt) ? target.contentCommittedAt : (Number.isFinite(target.updated) ? target.updated : target.created);
        expected.push(target);writes.push(supersedeOld(record,targetId,now),{...target,contentCommittedAt:targetContentAt,updated:now,supersedes:[...new Set([...target.supersedes,id])]});
    }
    const changes=writes.map((r,i)=>({id:r.id,before:state(expected[i]),after:state(r)}));
    const receipt={action,id,reason:reason.trim(),dryRun,changes};
    if(!dryRun) await publish(engine,shard,expected,writes,{kind:'retire',ts:now,...receipt});
    return receipt;
}
