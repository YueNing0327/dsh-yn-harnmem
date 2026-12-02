/** Adapter-owned, in-band source checkpoint. Legacy text is a hash witness only. */
import {createHash} from 'node:crypto';
import {lstat,readFile,readdir} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {TranscriptDigest} from './digest.js';
import {redactRawText} from './redaction.js';

const schema='dsh-authorized-window/1';
const tuple=m=>[m.role,m.seq,m.text];
export const key=(id,mm)=>createHash('sha256').update(JSON.stringify([id,mm.map(tuple)])).digest('hex');
const marked=m=>Number.isSafeInteger(m.seq)&&m.seq>=0&&['user','assistant','tool'].includes(m.role)&&typeof m.text==='string'&&!!m.text.trim();
const skipped=reason=>({status:'skipped',added:[],updated:[],merged:[],superseded:[],suggested:0,skipped:0,skipReason:reason});
function windowAt(all,seq){const d=new TranscriptDigest();for(const m of all){if(m.seq>seq)break;d.add(m)}return d.snapshot()}
function anchor(id,all,from,through){return {schema,from,through,prefix:key(id,all.filter(m=>m.seq<=through))}}
function lines(raw){return raw.split(/\r?\n/).filter(s=>s.trim()).map(s=>JSON.parse(s.replace(/^﻿/,'')))}
async function stat(p,dir){let s;try{s=await lstat(p)}catch(e){if(e.code==='ENOENT')return false;throw e}
    if(s.isSymbolicLink()||(dir?!s.isDirectory():!s.isFile()||s.nlink!==1))throw Error('unsafe checkpoint component');return true}
async function journals(store,id){
    const root=store.path('sessions'), groups=[], markers=[];
    if(await stat(root,true))for(const day of (await readdir(root)).filter(d=>/^\d{8}$/.test(d)).sort()){
        const dir=join(root,day);await stat(dir,true);const file=join(dir,'dsh_'+id+'.jsonl');if(!await stat(file,false))continue;
        const data=lines(await readFile(file,'utf8'));groups.push(data.filter(marked));
        markers.push(...data.filter(r=>!r.role&&r.kind==='extract'&&r.session===id&&(!r.harness||r.harness==='dsh')&&success(r)));
    }return {groups,markers};
}
const success=r=>r.status==='done'||r.coverageStatus==='done';
const validCP=c=>c?.version===2&&/^[a-f0-9]{64}$/.test(c.batchKey)&&Array.isArray(c.pending)&&Array.isArray(c.acceptedKeys);
function matching(id,rows,n,hash){
    const ring=new TranscriptDigest(),tail=[];
    for(const m of rows){ring.add(m);tail.push(m);if(tail.length>n)tail.shift();
        if(tail.length===n&&key(id,tail)===hash)return tail;
        if(ring.size===n){const w=ring.snapshot();if(key(id,w)===hash)return w}
    }return null;
}
function prove(id,all,groups,row){
    const cp=row.checkpoint,n=row.messages;if(!validCP(cp)||!Number.isSafeInteger(n)||n<1||n>200)return null;
    const source=new Map(all.map(m=>[m.seq,m]));
    for(const rows of [...groups,...(groups.length>1?[groups.flat()]:[]),all]){
        const w=matching(id,rows,n,cp.batchKey);if(!w)continue;
        if(!w.every(m=>{const s=source.get(m.seq);return s&&s.role===m.role&&s.text===redactRawText(m.text)}))continue;
        if(new Set(w.map(m=>m.seq)).size!==w.length)continue;
        return Math.max(...w.map(m=>m.seq));
    }return null;
}
// Match core digestBatch's 6000 UTF-16 budget and 1200 chars per message.
// Take the oldest fitting prefix; core's default tail clipping must not eat an
// unseen coordinate before a newly committed cursor.
export function chunk(rows){let used=0;const out=[];for(const m of rows){const line='[turn '+m.seq+'] '+m.role+': '+m.text.replace(/\s+/g,' ').trim().slice(0,1200);if(used+line.length>6000)break;out.push(m);used+=line.length+1}return out}
async function auditRows(store,id){const file=store.path('state','audit.jsonl');if(!await stat(dirname(file),true)||!await stat(file,false))return [];return lines(await readFile(file,'utf8')).filter(r=>r.session===id&&(!r.harness||r.harness==='dsh'))}
async function plan(state,all){
    const {engine,sessionId:id}=state,store=engine.store;
    const rows=await auditRows(store,id), ledger=rows.filter(r=>r.kind==='extract');
    const row=ledger.findLast(r=>r.checkpoint||success(r));
    let last=row,archive;
    async function blocked(reason){
        // Independent of the mutable live tip: repeated opens / dispose do not
        // inflate the count for a single unmappable committed checkpoint.
        const identity=createHash('sha256').update(JSON.stringify([last?.ts,last?.messages,last?.checkpoint??null])).digest('hex');
        if(!rows.some(r=>r.kind==='extract_bridge'&&r.identity===identity&&r.status==='blocked'))await store.audit({ts:Date.now(),harness:'dsh',session:id,kind:'extract_bridge',status:'blocked',reason,identity,count:1});
        return {blocked:true};
    }
    if(!row||!row.checkpoint?.sourceWindow){
        try{archive=await journals(store,id)}catch{return blocked('unreadable_journal_witness')}
        if(!row)last=archive.markers.at(-1);
    }
    if(!last)return {first:true};
    const cp=last.checkpoint, b=cp?.sourceWindow;
    if(!success(last)||!validCP(cp))return blocked('unverifiable_checkpoint');
    if(b){if(b.schema!==schema||!Number.isSafeInteger(b.from)||!Number.isSafeInteger(b.through)||b.from< -1||b.from>b.through||!all.some(m=>m.seq===b.through)||key(id,windowAt(all,b.through))!==cp.batchKey||anchor(id,all,b.from,b.through).prefix!==b.prefix)return blocked('source_prefix_changed');return {cp,b};}
    const through=prove(id,all,archive.groups,last);if(through===null)return blocked('no_exact_source_witness');
    const w=windowAt(all,through),batchKey=key(id,w);
    if(cp.pending.length&&batchKey!==cp.batchKey)return blocked('unmapped_pending_window');
    const meta=anchor(id,all,-1,through), mapped={...cp,batchKey,sourceWindow:meta};
    // The target key describes the authorized prefix only, never today's tip.
    await state.extractionFrame.check();
    await store.audit({ts:Date.now(),kind:'extract',harness:'dsh',session:id,status:cp.pending.length?'failed':'done',coverageStatus:'done',reason:'source_checkpoint_mapped',messages:w.length,userMessages:w.filter(m=>m.role==='user').length,pendingCount:cp.pending.length,added:0,updated:0,merged:0,suggested:0,superseded:0,skipped:0,checkpoint:mapped});
    return {cp:mapped,b:meta,mapped:true};
}
export async function checkpointEnd(state,input){
    const {engine,sessionId:id,extractionFrame:frame}=state;
    if(!frame||state.readOnly||state.sensitive||state.extractionDenied)throw Error('no authorized checkpoint frame');
    await frame.check();
    if(!engine.config.write?.autoExtract)return engine.sessionEnd(input);
    const all=frame.all,tip=all.at(-1)?.seq;
    if(!all.length||!all.every((m,i)=>marked(m)&&(!i||all[i-1].seq<m.seq)))throw Error('invalid source coordinates');
    if(state.catchupHandledTip===tip&&input.reason!=='resume_catchup')return skipped('unchanged_since_catchup');
    const p=await engine.store.exclusive(()=>plan(state,all));
    if(p.blocked)return skipped('checkpoint_unmapped');
    const {cp,b}=p;let from=-1,through=tip,prepared=null;
    if(b){
        if(input.reason==='resume_catchup')state.catchupHandledTip=tip;
        const supplement=cp.pending.length&&!cp.supplemented;
        if(supplement){from=b.from;through=b.through;prepared=all.filter(m=>m.seq>from&&m.seq<=through);if(from===-1)prepared=windowAt(all,through)}
        else if(b.through<tip){from=b.through;prepared=chunk(all.filter(m=>m.seq>from));through=prepared.at(-1).seq;}
        else if(p.mapped&&!cp.pending.length)return skipped('already_extracted');
        else {from=b.from;through=b.through}
    }
    // An invocation-local receiver preserves core's actual store, model and
    // session; no temporary mutation of the engine shared with tools/threads.
    const run=Object.create(engine), tag=anchor(id,all,from,through),expected=cp??null;
    const audit=engine.auditExtract;
    run.auditExtract=async function(i,res){if(!res.checkpoint)return audit.call(this,i,res);
        await engine.store.exclusive(async()=>{if(JSON.stringify(await engine.extractCheckpoint(id))!==JSON.stringify(expected))throw Error('checkpoint changed during extraction');res.checkpoint.sourceWindow=tag;await audit.call(this,i,res)});
    };
    const messages=through===tip?input.messages:windowAt(all,through);
    await frame.check();
    // The authorized frame (raw/ownEvents) rebuilds this window on the next
    // checkpoint, so a too-short window need not be journaled (r2r3.15).
    return run.sessionEnd({...input,messages,sourceRebuildable:true,prepareExtraction:async mm=>{
        await frame.check();if(!prepared)return mm;
        // The REAL user and digest gates already passed on the source window.
        // The second floor in runExtractionAttempt must not discard short deltas.
        run.config={...engine.config,write:{...engine.config.write,minDigestChars:0}};
        return prepared;
    }});
}
