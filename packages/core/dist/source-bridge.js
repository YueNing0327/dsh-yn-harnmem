// R1 source bridge. The host supplies trusted identity + immutable pin and an
// independent, synchronous CURRENT policy. No paths/ACLs/watermarks from tool args.
import {randomBytes} from 'node:crypto';
import {statSync} from 'node:fs';
function fileStamp(file){try{const s=statSync(file,{bigint:true});return s.isFile()?[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':'):null}catch{return null}}
import {key,bounded,cutoff,explicitTime,suitable,nonempty,noteAt,noteRefs,resolveRef,eventAt,project,validMark} from './source-policy.js';
import {policyMode,annotateEvidence,verificationUnavailable,visible} from './source-v3-answer.js';
import {searchNotes} from './source-notes.js';
import {searchArchiveIndex} from './source-index.js';
import {makeQuestion,render,primaryCount,packEvidence} from './source-budget.js';
const next=(action,parameters={},reason=action)=>({action,parameters,reason});
const unavailable=()=>({status:'unavailable',next:next('stop',{},'unavailable')});
const invalid=()=>({status:'invalid_parameters',next:next('stop',{},'invalid_parameters')});
const checkIntent=/(原话|原文|出处|来源|证据|记录里|怎么说|怎[么样]讲|说[过的]|提到|讨论|哪[天次]|何时|什么时候|当时|以前|之前|上回|上次|具体时间|几点|多少|几[个次条种]|总共|汇总|统计|综合|对[比照]|分别|变化|改[口成]|矛盾|冲突|更正|否定|不再|是不是|到底|quote|source|original|when|how many|total|summari[sz]e|conflict|changed|last time|what did)/iu;
const limitOf=(v,def=8)=>Number.isFinite(v)?Math.max(1,Math.min(50,Math.trunc(v))):def;
const own=(o,k)=>Object.hasOwn(o,k);
// Pure preflight before claiming the one fallback in the serialized question turn.
function validRange(r){if(r===undefined)return true;if(!r||typeof r!=='object'||Array.isArray(r)||Object.keys(r).some(k=>k!=='from'&&k!=='to'))return false;
 const from=own(r,'from')?explicitTime(r.from):null,to=own(r,'to')?explicitTime(r.to):null;return from==null||to==null||from<=to}
const windowSize=n=>Number.isSafeInteger(n)&&n>=0;
function validateRead(a){const w=a.window;return own(a,'handles')!==own(a,'memoryId') && (own(a,'handles')?Array.isArray(a.handles)&&a.handles.length>0&&a.handles.length<=64&&a.handles.every(x=>nonempty(x)&&x.length<=128):nonempty(a.memoryId))
 && (w===undefined||windowSize(w)||(w!==null&&typeof w==='object'&&!Array.isArray(w)&&Object.entries(w).every(([k,n])=>(k==='before'||k==='after')&&windowSize(n))))
 && (a.maxChars===undefined||Number.isSafeInteger(a.maxChars)&&a.maxChars>0) && (a.includeSensitive===undefined||typeof a.includeSensitive==='boolean')
 && !Object.keys(a).some(k=>!['handles','memoryId','window','maxChars','asOf','includeSensitive'].includes(k))}
// Advertise the actual effective projection/cutoff, never legacy aliases or authority claims.
const continuation=(at,sensitive)=>({...(at!=null?{asOf:new Date(at).toISOString()}:{}),...(sensitive?{includeSensitive:true}:{})});
const readNext=(t,id,why)=>next('read_sources',{...id,...continuation(t.historical?t.at:null,t.sensitive)},why);
function fallbackNext(t,why){const s=t.q.lookup;if(!s||s.subject!==t.c.subject||s.domain!==t.c.domain)return next('stop',{},why);
 const at=s.at!=null?Math.min(s.at,t.at):t.historical?t.at:null;
 return next('search_source',{query:s.query,...(s.scope?{scope:s.scope}:{}),...continuation(at,s.sensitive&&t.sensitive)},why)}
const sameContext=(a,b)=>a&&b&&a.subject===b.subject&&a.domain===b.domain&&a.question===b.question;
// Generic ask-shape signals. Punctuation never routes; these are lexical semantics
// (verification, provenance, causation, condition) plus a coverage test that asks
// whether the returned note text actually carries the terms the caller used.
const verifyCue=/(核对|核实|验证|确认|一致|相同|不符|差异|区别|冲突|矛盾|出入|出处|依据|根据|来源|证据|为什么|为何|原因|起因|导致|所以|从而|条件|前提|约束|限制|影响|后果|对比|比较|变化|改动|变更|现在|目前|仍然|还(?:是|在|有)|上次|当时|以前|之前|曾经|历年|哪次|几次|多少|是否)/iu;
const stopTerm=/[的了吗呢吧啊呀嘛哦哈是和与或及在把被让给对从向到按用将已且并以及所以因为但是而且如果虽然这那我你他她它]/gu;
function termsOf(s){
  const text=String(s??'').normalize('NFKC').toLowerCase().replace(verifyCue,' ').replace(stopTerm,' ').replace(/[\s\p{P}\p{S}\d]+/gu,' ').trim();
  const out=new Set();for(const chunk of text?text.split(/\s+/u):[])if(/^[a-z]{3,}$/u.test(chunk))out.add(chunk);
  const cjk=(text.match(/[\u3400-\u9fff]+/gu)??[]).join('');
  for(let i=0;i+1<cjk.length;i++)out.add(cjk.slice(i,i+2));
  return [...out];
}
function evidenceGap(t,results,query){
  const q=String(query??'').trim();
  if(!q)return false;
  // Short bare lookups ("时区", "试色卡") are fact requests, not verification tasks.
  const substantive=q.replace(/[\s\p{P}\p{S}]+/gu,'');
  if(!verifyCue.test(q)&&substantive.length<7)return false;
  if(verifyCue.test(q))return true;
  const terms=termsOf(q);if(!terms.length)return false;
  const hay=[];for(const r of results.slice(0,3))hay.push(String(r.title??''),String(r.summary??''));
  const text=hay.join(' ').normalize('NFKC').toLowerCase();
  if(!text)return results.length===0;
  let hit=0;for(const term of terms)if(text.includes(term))hit++;
  return hit/terms.length<0.6;
}
export function createSourceBridge(host,{sourceSearch=false,maintenance=false,abstainPolicy='fixed'}={}){
 const policy=policyMode(abstainPolicy),v3=policy==='tier1'||policy==='tier1-gap';
 const summaryCap=v3?8192:520,readCap=v3?32768:8000;
 const questions=new WeakMap(),issued=new Map();let archiveIO=null;
 function issue(t,h){const token=randomBytes(18).toString('base64url');if(issued.size>=4096)issued.delete(issued.keys().next().value);issued.set(token,{...h,namespace:t.s.namespace,generation:t.s.generation,noteRevision:t.s.noteRevision,subject:t.c.subject,domain:t.c.domain,at:t.historical?t.at:null,expires:t.now+120000});return token}
 function claim(t,token,expired=false){const h=issued.get(token);return h&&h.subject===t.c.subject&&h.domain===t.c.domain&&h.namespace===t.s.namespace&&h.generation===t.s.generation&&h.noteRevision===t.s.noteRevision&&(expired?h.expires<=t.now:h.expires>t.now)?h:null}
 // A host rebuild is trusted wiring, never a tool parameter. Policy is evaluated
 // after the pin, and again just before rendering; a cache miss is not a negative finding.
 async function pin(c){const s=await host.pin(c);return s ?? await host.rebuildPin?.(c)}
 function refresh(t){const c=host.context(t.exec),p=host.policy(c);if(!sameContext(t.c,c)||!suitable(t.s,p)||p.epoch!==t.epoch)throw Error('unavailable');t.p=p}
 function checked(t,test){if(!test())throw Error('unavailable');t.checks.push(test)}
 async function body(t,name,a){const q=t.q;
 if(name==='maintain'){if(!maintenance||host.maintainer?.(t.c)!==true)return unavailable();if(!['plan','verify'].includes(a.operation)||a.dryRun===false)return invalid();checked(t,()=>host.maintainer(t.c)===true);
  if(a.expectedRevision!=null&&a.expectedRevision!==t.s.noteRevision)return {status:'stale',dryRun:true};let eligible=0,stale=0,unanchored=0;for(const [id] of t.s.notes){if(!noteAt(t,id))continue;eligible++;const sc=t.s.sidecar.get(id);if(!sc?.refs?.length)unanchored++;else if(sc.revision!==t.s.notes.get(id).revision||!noteRefs(t,id).length)stale++}return {status:'ok',operation:a.operation,dryRun:true,revision:t.s.noteRevision,eligible,unanchored,requiresReview:stale,mutations:0}}
 if(name==='search'){if(!nonempty(a.query?.trim?.())||!['none','handles','snippets'].includes(a.includeSources??'handles'))return invalid();const limit=limitOf(a.limit);if(v3)t.initialLibrary=visible(t,a.scope??'all');const found=await searchNotes(t,a,limit,v3);refresh(t);const results=[],handles=[];q.lookup={query:bounded(a.query.trim(),160),scope:['user','project'].includes(a.scope)?a.scope:null,at:t.historical?t.at:null,sensitive:t.sensitive,subject:t.c.subject,domain:t.c.domain};const intent=checkIntent.test(bounded(a.query,2048));
  for(const {row,hide} of found.hits.slice(0,limit)){const id=row.id,n=noteAt(t,id,false);if(!n)continue;const r={id,type:row.type,scope:row.scope,title:bounded(row.title,180),status:row.status,...(row.sensitive?{sensitive:true}:{})};if(!hide){r.summary=bounded(row.description||row.content,summaryCap);if((row.description||row.content).length>summaryCap)r.truncated=true}
   checked(t,()=>{const v=noteAt(t,id,false);if(!v||v.n.revision!==n.n.revision||(!hide&&(v.r.sensitive||v.g.sensitive)&&!(t.sensitive&&v.g.allowSensitive===true)))return false;return (project(t,v.r.title,{kind:'note',id,field:'title'})?.text??(hide?'[敏感标题]':''))===row.title && (hide||(project(t,v.r.description,{kind:'note',id,field:'description'})?.text??'')===row.description&&(project(t,v.r.content,{kind:'note',id,field:'content'})?.text??'')===row.content)});
   const refs=hide||a.includeSources==='none'?[]:noteRefs(t,id).slice(0,4);for(const h of refs){checked(t,()=>resolveRef(t,h)?.status==='ok');const token=issue(t,h);(r.handles??=[]).push(token)}results.push(r);
  }
  // Spend the four read windows as two refs on the strongest fact and one each on
  // the next facts; deeper refs of the same facts only fill leftover slots. Whole
  // target rows therefore survive the budget before any neighbour row is added.
  const primary=results[0]?.handles??[];
  for(let i=0;i<2&&handles.length<4;i++)if(primary[i])handles.push(primary[i]);
  for(let i=1;i<results.length&&handles.length<4;i++){const h=results[i].handles?.[0];if(h)handles.push(h)}
  for(let j=2;j<4;j++)for(const r of results){if(handles.length>=4)break;const h=r.handles?.[j];if(h)handles.push(h)}
  if(a.includeSources==='snippets'&&handles.length){const read=await readSources(t,{handles:handles.slice(0,1),window:0,maxChars:140},'snippet');if(read.sources?.length){const row=results.find(r=>r.handles?.includes(handles[0]));if(row)row.snippet=read.sources[0].text}}
  // Routing is decided by the shape of the ask, not by punctuation: verification
  // (consistency, conflict, provenance, cause, condition) or a question whose own
  // terms the returned note text does not cover needs the original record. A plain
  // single-fact lookup whose facts the note layer already carries stays note-only.
  const needs=intent||evidenceGap(t,results,a.query)||results.some(r=>{const sc=t.s.sidecar.get(r.id);return sc?.conflict===true||sc?.refs?.some(ref=>ref.location&&ref.location!=='located'&&resolveRef(t,{id:r.id,revision:sc.revision,...ref})?.status==='stale')});
  // A strict note-level refusal must stay zero-result: a non-empty answer is never
  // filtered into abstention, it only loses the abstain flag.
  const abstained=found.abstained===true&&!results.length;
  if(abstained)q.abstainedNote=true;
  // Final note-level refusal is only claimable once the legitimate original-text
  // fallback has been spent; before that the caller still gets a fallback action.
  if(!v3&&abstained&&!(sourceSearch&&!q.fallback&&q.lookup))return {status:'abstain',abstained:true,lowConfidence:false,results:[],next:next('stop',{},'strict_abstain')};
  return {status:results.length?'ok':'no_hit',...(abstained?{abstained:true}:{}),lowConfidence:found.lowConfidence,results,next:needs&&handles.length?readNext(t,{handles},'verify_requested'):(!results.length||needs)&&sourceSearch&&!q.fallback?fallbackNext(t,'no_verifiable_ref'):next(results.length?'note_only':'stop',{},results.length?'据笔记':'no_hit')};
 }
 if(name==='source_search'){if(!sourceSearch)return unavailable();if(!nonempty(a.query?.trim?.())||!validRange(a.timeRange))return invalid();if(q.fallback)return {status:'fallback_exhausted',next:next('stop')};q.fallback=true;const x=searchArchiveIndex(t,a,limitOf(a.limit,4));const results=[];for(const m of x.matches){checked(t,()=>resolveRef(t,m.h)?.status==='ok'&&m.verify());const h=issue(t,m.h);results.push({handle:h,snippet:m.snippet,sourceStatus:m.redacted?'redacted_partial':'ok'})}return {status:x.status,results,next:results.length?readNext(t,{handles:results.slice(0,4).map(r=>r.handle)},'snippet_only'):next('stop',{},x.status)}}
 if(name==='source_read'){if(!validateRead(a))return invalid();return await readSources(t,a)}return invalid()}
 async function readSources(t,a,field='text'){
  const q=t.q, sources=[], neighbours=[], seen=new Set(), targets=new Set();let status='unavailable',missingEvidence=false;
  // Only live-authorized diagnostics may affect a successful batch; never infer missing rows from input counts.
  const diagnose=why=>{status=why;missingEvidence ||= why==='no_text'||why==='stale'};
  let hs;if(a.handles)hs=a.handles.map(h=>claim(t,h)).filter(Boolean);else hs=noteRefs(t,a.memoryId,true);
  if(v3&&a.handles&&hs.length!==a.handles.length)return unavailable();
  if(!hs.length){
   // Expiry is not renewed just because a token is possessed. Only suggest a fresh
   // note resolution if the caller can still see that note and its exact active grant.
   if(a.handles&&!q.renewed){const old=a.handles.map(h=>claim(t,h,true)).find(h=>h?.id&&h.at==null&&resolveRef(t,h)?.status==='ok');if(old){q.renewed=true;checked(t,()=>resolveRef(t,old)?.status==='ok');return {status:'unavailable',next:readNext(t,{memoryId:old.id},'refresh_current_note_once')}}}
   return unavailable()}
  // A historical handle cannot acquire a later neighbour by omitting asOf on replay.
  const end=Math.min(t.at,...hs.map(h=>h.at??t.at));if(end<t.at||!t.historical&&hs.some(h=>h.at!=null)){t.at=end;t.historical=true;t.marks=await host.history?.(t.s,end);if(!(t.marks instanceof Map))return {status:'history_unavailable',next:next('stop')}}
  const before=typeof a.window==='number'?a.window:a.window?.before??0,after=typeof a.window==='number'?a.window:a.window?.after??0;
  let chars=Math.min(a.maxChars??readCap,readCap);archiveIO??=await import('./source-archive.js');q.io??=archiveIO.createMeter();
  // Reuse a physical window only within this request, not across calls/subjects.
  const loaded=new Map();const candidates=[];for(const h of hs){refresh(t);const v=resolveRef(t,h);if(!v){t.incompleteRead=true;continue}if(v.status!=='ok'){checked(t,()=>resolveRef(t,h)?.status===v.status);t.incompleteRead=true;diagnose(v.status);continue}const k=key(h.session,h.seq);if(!targets.has(k)){candidates.push(h);targets.add(k)}}
  for(const h of candidates){refresh(t);const grant=resolveRef(t,h);if(grant?.status!=='ok')continue;
   const e=grant.e,k=key(h.session,h.seq);let raw=loaded.get(k);const cap=e.domain===t.c.domain?4:1;const l=Math.min(cap,before),r=Math.min(cap,after);
   if(!raw||l||r){if(q.windows>=4){status='resource_limit';break}q.windows++;
    const initialStamp=fileStamp(e.file);if(!initialStamp)continue;
    const opts={file:e.file,seq:e.seq,session:e.session,before:l,after:r,watermark:t.marks.get(e.session),meter:q.io};
    let win=archiveIO.readArchiveWindow(opts);
    // Continue internally, never expose offsets/files as model parameters. Shared meter bounds work.
    if(!win.target&&win.status==='partial'&&win.continuation){refresh(t);if(resolveRef(t,h)?.status!=='ok')continue;win=archiveIO.readArchiveWindow({...opts,continuation:win.continuation})}
    // A target can be present even when a physical limit prevented reading its neighbours.
    if(v3&&(win.limit!=null||win.status!=='ok'||win.badLines>0))t.incompleteRead=true;
    if(!win.target){if(['partial','busy'].includes(win.status))status='resource_limit';continue}
    if(fileStamp(e.file)!==initialStamp)continue;checked(t,()=>fileStamp(e.file)===initialStamp);raw=win.target;const pos=win.events.findIndex(x=>x.seq===e.seq);const adj=pos<0?[]:[...win.events.slice(Math.max(0,pos-l),pos),...win.events.slice(pos+1,pos+1+r)];
    if(raw.fingerprint===e.fingerprint&&raw.role===e.role&&raw.time===e.time){for(const x of adj){const g=eventAt(t,e.session,x.seq);if(!g||g.e.file!==e.file||g.e.domain!==e.domain||(g.g.independentRead??g.g.searchable)!==true||g.e.fingerprint!==x.fingerprint||g.e.role!==x.role||g.e.time!==x.time){if(v3)t.incompleteRead=true;continue}loaded.set(key(e.session,x.seq),x);neighbours.push({h:{session:e.session,seq:x.seq,fingerprint:x.fingerprint,neighbour:true},parent:h,x})}}
   }
   if(!raw.text){checked(t,()=>resolveRef(t,h)?.status==='ok');diagnose('no_text');continue}
   if(raw.fingerprint!==e.fingerprint||raw.role!==e.role||raw.time!==e.time){checked(t,()=>!!resolveRef(t,h));diagnose('stale');continue}
   emit(h,raw,null);
  }
  const targetRows=sources.length;if(targetRows!==targets.size||missingEvidence)t.incompleteRead=true;for(const {h,x,parent} of neighbours)if(!targets.has(key(h.session,h.seq)))emit(h,x,parent);
  function emit(h,x,parent){refresh(t);const k=key(h.session,h.seq),v=resolveRef(t,h);if(seen.has(k))return;if(v?.status!=='ok'||parent&&resolveRef(t,parent)?.status!=='ok'){if(v3)t.incompleteRead=true;return}
   const meta={kind:'event',session:h.session,seq:h.seq,field,...(h.id?{viaNote:h.id}:{})};const safe=project(t,x.text,meta);if(!safe?.text){if(v3)t.incompleteRead=true;return}
   if(v3&&(safe.redacted||safe.text!==x.text||v.g.sensitive||v.g.indexVisibility==='projected'))t.incompleteRead=true;
   if(chars<=0){status='resource_limit';return}const text=bounded(safe.text,chars);if(!text){status='resource_limit';return}const truncated=text.length!==safe.text.length;// Total character limit is applied target-first once all authorized rows are known.
   checked(t,()=>{if(resolveRef(t,h)?.status!=='ok'||parent&&resolveRef(t,parent)?.status!=='ok')return false;const latest=project(t,x.text,meta);return (!v3||!t.certifying||(!resolveRef(t,h)?.g?.sensitive&&resolveRef(t,h)?.g?.indexVisibility!=='projected'))&&latest?.text===safe.text&&latest.redacted===safe.redacted});seen.add(k);
   sources.push({text,role:x.role,eventType:x.eventType,time:x.time,truncated,returnedChars:text.length,sourceStatus:safe.redacted?'redacted_partial':truncated?'partial':'ok'});
  }
  if(!sources.length){if(!v3&&q.abstainedNote&&!(sourceSearch&&!q.fallback&&q.lookup))return {status:'abstain',abstained:true,lowConfidence:false,next:next('stop',{},'strict_abstain')};
   return status==='unavailable'?unavailable():{status,next:sourceSearch&&!q.fallback&&q.lookup?fallbackNext(t,status==='resource_limit'?status:'missing_evidence'):next('stop',{},status)}};
  const follow=missingEvidence&&sourceSearch&&!q.fallback&&q.lookup?fallbackNext(t,'missing_evidence'):next('stop',{},missingEvidence?'missing_evidence':'authorized_evidence');
  return packEvidence({[primaryCount]:targetRows,status:missingEvidence?'partial':sources.some(s=>s.sourceStatus==='redacted_partial')?'redacted_partial':sources.some(s=>s.truncated)||status==='resource_limit'?'partial':'ok',sources,next:follow},o=>o.sources.reduce((n,r)=>n+r.text.length,0)<=chars)
 }
 return {async execute(name,args={},exec,onCandidates){const closed=()=>v3?verificationUnavailable(unavailable()):unavailable();let c;try{c=host.context(exec)}catch{return JSON.stringify(closed())}if(!nonempty(c?.subject)||!nonempty(c?.domain)||!c.question||typeof c.question!=='object')return JSON.stringify(closed());let q=questions.get(c.question);if(!q){q=makeQuestion();questions.set(c.question,q)}const run=async()=>{let obj,t,candidateRows;try{const now=host.clock?.()??Date.now(),s=await pin(c),p=host.policy(c);if(!validMark(now)||!suitable(s,p))throw Error('unavailable');const historical=args.asOf!==undefined||args.as_of!==undefined,at=cutoff(args,now);const marks=historical?await host.history?.(s,at):s.watermarks;t={c,exec,q,s,p,epoch:p.epoch,checks:[],now,at,historical,marks,sensitive:args.includeSensitive===true,...(onCandidates?{onCandidates:rows=>{candidateRows=rows}}:{})};
 if(!(marks instanceof Map))obj={status:'history_unavailable',next:next('stop',{},'history_unavailable')};else{obj=await body(t,name,args);if(v3&&name!=='maintain')obj=await annotateEvidence(t,name,args,obj,policy);t.certifying=v3&&obj.evidenceDecision==='strict_abstain';await host.beforeSend?.(name);refresh(t);if(!t.checks.every(fn=>fn()))throw Error('unavailable')}}catch(err){candidateRows=undefined;if(v3)delete q.answerFrame;obj=err?.message==='invalid_parameters'?invalid():closed()}if(v3&&obj.status==='history_unavailable'){delete q.answerFrame;obj=verificationUnavailable(obj)}return render(obj,q,name==='search',v3,candidateRows ? rows=>{try{onCandidates(candidateRows.filter(({id})=>{const n=noteAt(t,id,false);return n && !n.r.sensitive && !n.g.sensitive}),rows)}catch{}} : undefined)};let task=q.tail.then(run,run);q.tail=task.then(()=>{},()=>{});return task}};
}
