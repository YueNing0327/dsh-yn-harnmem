/** Adapter-owned, in-band source checkpoint. Legacy text is a hash witness only. */
import {createHash} from 'node:crypto';
import {lstat,readFile,readdir} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {TranscriptDigest} from './digest.js';
import {redactRawText} from './redaction.js';
import {redactTextV1,EXTRACT_WINDOW,LEGACY_EXTRACT_WINDOW,extractionDigestPrefix,buildDigest} from '@harnmem/core';
import {legacyWitness} from './extraction-source.js';

const schema='dsh-authorized-window/1';
const maxInvalidAttempts = 3; // Initial attempt plus two retries.
function invalidRetry(rows, checkpoint, from) {
    const base = createHash('sha256').update(JSON.stringify(checkpoint ?? null)).digest('hex');
    const last = rows.findLast(row => row.kind === 'extract' && row.failureReason === 'all_invalid' && row.invalidRetry?.base === base && row.invalidRetry.window?.from === from);
    return {base, ...last?.invalidRetry};
}
const tuple=m=>[m.role,m.seq,m.text];
export const key=(id,mm)=>createHash('sha256').update(JSON.stringify([id,mm.map(tuple)])).digest('hex');
const marked=m=>Number.isSafeInteger(m.seq)&&m.seq>=0&&['user','assistant','tool'].includes(m.role)&&typeof m.text==='string'&&!!m.text.trim();
const skipped=reason=>({status:'skipped',added:[],updated:[],merged:[],superseded:[],suggested:0,skipped:0,skipReason:reason});
function windowAt(all,seq){const d=new TranscriptDigest();for(const m of all){if(m.seq>seq)break;d.add(m)}return d.snapshot()}
// Historical prefixes hash source tuples, not the model prompt. New proofs
// bind both policy and packing while preserving that coverage invariant.
function windowPrefix(id,all,through,window){
    const rows=all.filter(m=>m.seq<=through);
    return window === undefined ? key(id,rows) : createHash('sha256').update(JSON.stringify([schema,2,window,id,rows.map(tuple)])).digest('hex');
}
function anchor(id,all,from,through,window=EXTRACT_WINDOW){return {schema,redaction:2,window,from,through,prefix:windowPrefix(id,all,through,window)}}
const packing=window=>window.window??LEGACY_EXTRACT_WINDOW;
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
// Pending slots keep an immutable title digest for matching and a redacted,
// display-only title. Legacy rows carry the raw title; sanitize before any new
// audit row or embedded gap repeats it.
const titleDigest=title=>createHash('sha256').update(title.normalize('NFKC').trim().toLowerCase().replace(/\s+/g,' ')).digest('hex');
const safeSlot=slot=>{
    if(!slot||typeof slot!=='object')return slot;
    const raw=typeof slot.title==='string'?slot.title:'';
    return {...slot,titleHash:/^[a-f0-9]{64}$/.test(slot.titleHash??'')?slot.titleHash:titleDigest(raw),title:redactRawText(raw)};
};
const safeGap=gap=>({...gap,...(Array.isArray(gap?.pending)?{pending:gap.pending.map(safeSlot)}:{})});
const safeCheckpoint=cp=>{
    if(!cp||typeof cp!=='object'||!Array.isArray(cp.pending))return cp;
    return {...cp,pending:cp.pending.map(safeSlot),...(Array.isArray(cp.sourceGaps)?{sourceGaps:cp.sourceGaps.map(safeGap)}:{})};
};
function verifiedWindow(id, all, window, legacy) {
    if (window?.window !== undefined && (window.redaction !== 2 || ![EXTRACT_WINDOW,LEGACY_EXTRACT_WINDOW].includes(window.window))) return false;
    const rows = window?.redaction === 2 ? all : window?.redaction === undefined ? legacy : null;
    return !!rows && window?.schema === schema && Number.isSafeInteger(window.from) && Number.isSafeInteger(window.through) &&
        window.from >= -1 && window.from <= window.through && (window.through === -1 || all.some(m => m.seq === window.through)) &&
        windowPrefix(id, rows, window.through, window.window) === window.prefix;
}
// sourceWindow is contiguous coverage. scanWindow is the last successful
// model window if an older interval remains open, and owns batchKey/pending.
function sourcePlan(id, all, cp, legacy) {
    const coverage = cp.sourceWindow, scanned = cp.scanWindow ?? coverage;
    const gaps = cp.sourceGaps ?? [];
    if (!verifiedWindow(id, all, coverage, legacy) || !verifiedWindow(id, all, scanned, legacy) ||
        scanned.through < coverage.through || scanned.through < 0 ||
        key(id, windowAt(scanned.redaction === 2 ? all : legacy, scanned.through)) !== cp.batchKey || !Array.isArray(gaps) ||
        gaps.some(gap => !verifiedWindow(id, all, gap?.window, legacy) || gap.window.through > scanned.through ||
            (gap.kind === 'coverage' ? gap.window.from < coverage.through : gap.kind !== 'supplement')) ||
        (scanned.through !== coverage.through && !gaps.some(gap => gap.kind === 'coverage' && gap.window.from === coverage.through))) return null;
    return {coverage, scanned, gaps:gaps.map(safeGap)};
}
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
        if(!w.every(m=>{const s=source.get(m.seq);return s&&s.role===m.role&&s.text===redactTextV1(m.text)}))continue;
        if(new Set(w.map(m=>m.seq)).size!==w.length)continue;
        return Math.max(...w.map(m=>m.seq));
    }return null;
}
// Only advance across the contiguous prefix that actually fits D's 40/60 split.
export const chunk=extractionDigestPrefix;
async function auditRows(store,id){const file=store.path('state','audit.jsonl');if(!await stat(dirname(file),true)||!await stat(file,false))return [];return lines(await readFile(file,'utf8')).filter(r=>r.session===id&&(!r.harness||r.harness==='dsh'))}
async function plan(state,all,legacy){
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
    if(!last)return {rows,retry:invalidRetry(rows,null,-1)};
    const cp=last.checkpoint, b=cp?.sourceWindow;
    if(!success(last)||!validCP(cp))return blocked('unverifiable_checkpoint');
    if (b) {
        const source = sourcePlan(id, all, cp, legacy);
        if (!source) return blocked('source_prefix_changed');
        const from = cp.pending.length && !cp.supplemented ? source.scanned.from : source.scanned.through;
        return {cp, rows, ...source, retry:invalidRetry(rows, cp, from)};
    }
    const through=legacy && prove(id,legacy,archive.groups,last);if(through==null)return blocked('no_exact_source_witness');
    const w=windowAt(all,through),batchKey=key(id,w);
    if(cp.pending.length&&key(id,windowAt(legacy,through))!==cp.batchKey)return blocked('unmapped_pending_window');
    // Capture legacy write IDs before the re-anchored audit row changes lookup order.
    const acceptedRecords=cp.pending.length && !cp.acceptedRecords && typeof engine.legacyWindowWrites==='function'
        ? [...engine.legacyWindowWrites(id,cp.batchKey)].map(id=>({id})) : cp.acceptedRecords;
    const meta=anchor(id,all,-1,through,LEGACY_EXTRACT_WINDOW), mapped=safeCheckpoint({...cp,batchKey,sourceWindow:meta,...(acceptedRecords?{acceptedRecords}:{})});
    // The target key describes the authorized prefix only, never today's tip.
    await state.extractionFrame.check();
    await store.audit({ts:Date.now(),kind:'extract',harness:'dsh',session:id,status:cp.pending.length?'failed':'done',coverageStatus:'done',reason:'source_checkpoint_mapped',messages:w.length,userMessages:w.filter(m=>m.role==='user').length,pendingCount:cp.pending.length,added:0,updated:0,merged:0,suggested:0,superseded:0,skipped:0,checkpoint:mapped});
    return {cp:mapped,rows,coverage:meta,scanned:meta,gaps:[],retry:invalidRetry(rows,mapped,cp.pending.length && !cp.supplemented ? meta.from : meta.through)};
}
export async function checkpointEnd(state,input){
    const {engine,sessionId:id,extractionFrame:frame}=state;
    if(!frame||state.readOnly||state.sensitive||state.extractionDenied)throw Error('no authorized checkpoint frame');
    await frame.check();
    if(!engine.config.write?.autoExtract)return engine.sessionEnd(input);
    const all=frame.all,tip=all.at(-1)?.seq;
    if(!all.length||!all.every((m,i)=>marked(m)&&(!i||all[i-1].seq<m.seq)))throw Error('invalid source coordinates');
    const legacy=legacyWitness(frame);
    const p=await engine.store.exclusive(()=>plan(state,all,legacy));
    if(p.blocked)return skipped('checkpoint_unmapped');
    const {cp, coverage, scanned} = p;
    const gaps = [...(p.gaps ?? [])];
    let retry = p.retry, from = scanned?.through ?? -1, through = tip, prepared;
    const supplement = Boolean(cp?.pending.length && !cp.supplemented);
    let isolated = false, digestWindow = EXTRACT_WINDOW;
    if (supplement) {
        digestWindow = packing(scanned);
        from = scanned.from;
        through = scanned.through;
        prepared = !scanned.incremental ? windowAt(all, through) : all.filter(m => m.seq > from && m.seq <= through);
    }
    let supplementing = supplement;
    while (retry.window) {
        const saved = retry.window;
        if (saved.from !== from || saved.through <= from || !verifiedWindow(id, all, saved, legacy) ||
            (supplementing && (saved.through !== through || packing(saved) !== digestWindow))) return skipped('checkpoint_unmapped');
        if (retry.attempts < maxInvalidAttempts) {
            digestWindow = packing(saved);
            through = saved.through;
            if (!prepared) prepared = all.filter(m => m.seq > from && m.seq <= through);
            break;
        }
        if (saved.through >= tip) return {...skipped('all_invalid_retry_exhausted'), failureReason:'all_invalid', invalidRetry:retry};
        // Keep exhaustion auditable. New successful windows carry the hole or
        // the legacy evidence slots, plus a separate scan cursor.
        gaps.push({kind:supplementing ? 'supplement' : 'coverage', window:saved,
            reason:'all_invalid', attempts:retry.attempts, ...(supplementing ? {pending:cp.pending.map(safeSlot)} : {})});
        from = saved.through;
        through = tip;
        prepared = undefined;
        isolated = true;
        supplementing = false;
        digestWindow = EXTRACT_WINDOW;
        retry = invalidRetry(p.rows, cp ?? null, from);
    }
    if (!retry.window && !supplementing && from >= tip) return skipped(cp?.pending.length ? 'supplement_exhausted' : 'already_extracted');
    if(!prepared){
        // Core's exact verified manual-write witnesses need no prompt space.
        const unseen=all.filter(m=>m.seq>from && engine.session.coveredMessages?.get(m.seq)!==m.text);
        if(!unseen.length)return skipped('already_recorded');
        prepared=chunk(unseen);through=prepared.at(-1).seq;
    }
    // An invocation-local receiver preserves core's actual store, model and
    // session; no temporary mutation of the engine shared with tools/threads.
    const run=Object.create(engine), tag=anchor(id,all,from,through,digestWindow),expected=cp??null;
    tag.incremental=supplementing ? !!scanned.incremental : true;
    if (isolated && cp?.pending.length) run.extractCheckpoint = async () => ({...cp, pending:[]});
    else if (supplementing) {
        // Core matches the current safe batchKey to enter evidence-only mode.
        // Keep durable CAS/retry identity bound to the original checkpoint.
        const batchKey=key(id,windowAt(all,through));
        run.extractCheckpoint=async()=>safeCheckpoint({...cp,batchKey});
        if (batchKey!==cp.batchKey && typeof engine.legacyWindowWrites==='function')
            run.legacyWindowWrites=(sessionId)=>engine.legacyWindowWrites(sessionId,cp.batchKey);
    }
    // Apply original admission to the full authorized transcript once. A first
    // chunk may itself contain fewer users than the admitted transcript.
    if(!scanned && !isolated){
        const admission=input.messages;
        if(admission.filter(m=>m.role==='user' && m.text.trim()).length<(engine.config.write.minUserMessages??3))return skipped('too_few_messages');
        const size=buildDigest(admission).length;
        if(size<(engine.config.write.minDigestChars??500))return skipped('digest_too_small');
    }
    const write={...engine.config.write,minUserMessages:0,minDigestChars:0};
    // Once admitted, the window uses the configured model timeout through completion.
    run.config={...engine.config,write,llm:async req=>{
        await frame.check();
        if(input.calendar && !input.calendar.admit())throw Object.assign(Error('calendar yielded'),{code:'CALENDAR_YIELD'});
        const response=await engine.config.llm({...req,isEnding:input.isEnding});
        await frame.check();
        return response;
    }};
    const audit=engine.auditExtract;
    run.auditExtract=async function(i,res){if(input.isEnding?.() && res.errorCode==='UNKNOWN_PROVIDER')return;
        if (!res.checkpoint && res.failureReason !== 'all_invalid') return audit.call(this,i,res);
        await frame.check();
        await engine.store.exclusive(async () => {
            if (JSON.stringify(await engine.extractCheckpoint(id)) !== JSON.stringify(expected))
                throw Error('checkpoint changed during extraction');
            const current = invalidRetry(await auditRows(engine.store,id), expected, from);
            if (current.attempts !== retry.attempts) throw Error('retry allowance changed during extraction');
            if (res.checkpoint) {
                res.checkpoint = safeCheckpoint(res.checkpoint);
                const firstHole = gaps.find(gap => gap.kind === 'coverage');
                res.checkpoint.sourceWindow = firstHole ? coverage ?? anchor(id,all,-1,-1) : tag;
                if (firstHole) res.checkpoint.scanWindow = tag;
                if (gaps.length) res.checkpoint.sourceGaps = gaps;
            } else {
                const attempts = (retry.attempts ?? 0) + 1;
                res.invalidRetry = {base:retry.base, window:tag, attempts, remaining:maxInvalidAttempts-attempts};
            }
            await audit.call(this,i,res);
        });
    };
    const messages=windowAt(all,through);
    await frame.check();
    // The authorized frame (raw/ownEvents) rebuilds this window on the next
    // checkpoint, so a too-short window need not be journaled (r2r3.15).
    return run.sessionEnd({...input,messages,digestWindow,sourceRebuildable:true,requireVerifiedEvidence:true,prepareExtraction:async mm=>{
        await frame.check();if(!prepared)return mm;
        return prepared;
    }});
}
