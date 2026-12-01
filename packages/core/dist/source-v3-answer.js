// R2 v3: abstention belongs to the final, authorized answer material, not the initial ranking.
import {createHash} from 'node:crypto';
import {bounded,key,noteAt,project,resolveRef} from './source-policy.js';
import {render,primaryCount} from './source-budget.js';
import {classifyV3,gapStats} from './source-abstain-v3.js';
export const FIXED_CONTRACT='先核对材料是否直接说到所问之事；只部分支持时，只答已知部分并点名缺项。';
// The wire carries a bounded machine code, not the 105-byte sentence: the sentence is
// product instruction text (plugin tool description / this export), never material.
export const ANSWER_CONTRACT_CODE='fixed', UNVERIFIED_TEXT='目前无法核实';
const NO='当前可查记录里未找到依据', UNKNOWN=UNVERIFIED_TEXT, GAP='材料可能不含答案';
const fail=new Set(['unavailable','history_unavailable','needs-refresh','busy','budget_exhausted','resource_limit','fallback_exhausted','stale','no_text','redacted_partial','partial']);
const H=s=>createHash('sha256').update(s).digest('hex');
export function policyMode(mode){if(!['off','fixed','tier1','tier1-gap'].includes(mode))throw Error('invalid abstention policy');return mode}
// Default flags are omitted, and the 'unverifiable' wording lives in the product description:
// evidenceDecision alone carries the state, so the envelope stays bounded and explicit.
export function verificationUnavailable(obj){return {...obj,...(obj.abstained===true?{abstained:true}:{}),evidenceDecision:'unverifiable'}}
function peek(t,name,obj){const cp=structuredClone(obj);if(obj[primaryCount]!=null)cp[primaryCount]=obj[primaryCount];const s=render(cp,{...t.q},name==='search',true);return s?JSON.parse(s):{status:'budget_exhausted'}}
function meta(t){return [t.c.subject,t.c.domain,t.s.namespace,t.s.generation,t.s.noteRevision,t.p.epoch,t.historical?t.at:null,t.sensitive]}
export function visible(t,scope){const docs=[],by=new Map();let total=0,complete=!t.sensitive;
 for(const [id] of t.s.notes){const item=noteAt(t,id,true);if(!item){complete=false;continue}const {r,g}=item;if(!['shared','project','user'].includes(r.scope)||scope&&scope!=='all'&&r.scope!=='shared'&&r.scope!==scope)continue;if(g.sensitive||r.sensitive){complete=false;if(!(t.sensitive&&g.allowSensitive===true))continue;}
 const fields={};let projected=true;for(const k of ['title','description','content']){const raw=r[k]??'';const safe=project(t,raw,{kind:'note',id,field:k});if(!safe||safe.redacted||safe.text!==raw){projected=false;break}fields[k]=safe.text;}if(!projected||!(fields.title||fields.description||fields.content)){complete=false;continue}total+=fields.title.length+fields.description.length+fields.content.length;if(total>16*1024*1024||docs.length>=16000)return null;
 const row={id,...fields};docs.push(row);by.set(id,row)}
 return {docs,by,complete,digest:H(JSON.stringify([complete,docs]))}}
function sameNotes(t,frame,v){const items=[];for(const p of frame.notes){const row=v.by.get(p.id);if(!row)return null;const tx=row.description||row.content,title=bounded(row.title,180),summary=bounded(tx,8192);if(H(JSON.stringify([title.slice(0,p.t),summary.slice(0,p.s)]))!==p.digest)return null;
 const shownTitle=title.slice(0,p.t),shownSummary=summary.slice(0,p.s);
 // A short description is not the full note. Never infer absence when the displayed
 // title/summary omitted visible body text, even after an unrelated archive read.
 const allFieldsShown=row.title===shownTitle&&[row.description,row.content].every(x=>!x||shownSummary.includes(x));
 items.push({id:p.id,text:(shownTitle+' '+shownSummary).trim(),complete:!p.cut,allFieldsShown})}return items}
// Check references before authorisation filtering, without exposing identifiers or hidden counts.
function linksProvable(t,id){const n=noteAt(t,id),sc=t.s.sidecar.get(id);if(!n)return false;const refs=sc?.refs??[],declared=n.r.evidenceRefs??[];if(!refs.length&&!declared.length)return true;if(sc?.revision!==n.n.revision)return false;const keys=new Set();for(const ref of refs){const hit=resolveRef(t,{id,revision:n.n.revision,...ref});if(hit?.status!=='ok'||hit.g.sensitive||hit.g.indexVisibility==='projected')return false;keys.add(key(ref.session,ref.seq))}return declared.every(r=>keys.has(key(r.session,r.seq)))}
const pending=o=>['read_sources','search_source'].includes(o.next?.action);
export async function annotateEvidence(t,name,args,obj,mode){const q=t.q;
 if(name==='search'){delete q.answerFrame;if(obj.status==='invalid_parameters')return obj;const base={...obj,...(obj.abstained===true?{abstained:true}:{}),answerContract:ANSWER_CONTRACT_CODE,evidenceDecision:'materials'};const wire=peek(t,name,base);if(fail.has(wire.status)&&!wire.results?.length)return verificationUnavailable(base);
 const notes=(wire.results??[]).map(r=>({id:r.id,t:(r.title??'').length,s:(r.summary??'').length,digest:H(JSON.stringify([r.title??'',r.summary??''])),cut:!!r.truncated||!!r.sensitive||!linksProvable(t,r.id)}));const v=t.initialLibrary;
 q.answerFrame={library:v?.complete?v.digest:null,fallbackQuery:wire.next?.action==='search_source'?wire.next.parameters.query:null,meta:JSON.stringify(meta(t)),scope:args.scope??'all',query:bounded(args.query,2048),notes,cut:args.include_archived===true||args.query.length>2048||!!wire.truncated||notes.some(r=>r.cut)||wire.status==='partial',handles:wire.next?.parameters?.handles??[]};
 // The note-stage gap is a caution ONLY, calculated using note #1 and the whole visible corpus.
 // It never deletes material or changes routing, even if a read is still pending.
 if(mode==='tier1-gap'&&wire.results?.length){const n=v&&sameNotes(t,q.answerFrame,v);
  if(n?.some(x=>x.text)){const out=gapStats({query:q.answerFrame.query,corpus:v.docs,ranking:n.map(x=>x.id),scope:'notes'});
   if(out.signal==='warning'){const hinted={...base,answerHint:GAP},p=peek(t,name,hinted);// The first return also spends bytes from the next return. Keep the entire second-call
    // cap available, not just this return unchanged (single 32768, question total 131072).
    if(q.bytes+Buffer.byteLength(JSON.stringify(p))<=131072-32768&&JSON.stringify(p.results)===JSON.stringify(wire.results)&&JSON.stringify(p.next)===JSON.stringify(wire.next)&&p.status===wire.status){t.checks.push(()=>visible(t,q.answerFrame.scope)?.digest===v.digest);base.answerHint=GAP;}}}}
 if(pending(wire))return base;
 if(!wire.results?.length||fail.has(wire.status)||q.answerFrame.cut)return verificationUnavailable(base);
 // With notes only, a fixed contract can invite precise answers, never a post-read hard rejection.
 return {...base,evidenceDecision:'materials'};}
 if(obj.status==='invalid_parameters')return obj;if(fail.has(obj.status)||t.incompleteRead)return verificationUnavailable(obj);
 const f=q.answerFrame;if(!f||f.meta!==JSON.stringify(meta(t)))return verificationUnavailable(obj);
 if(name==='source_search'){const wire=peek(t,name,{...obj,evidenceDecision:'materials'});if(wire.results?.some(x=>x.truncated||x.sourceStatus!=='ok')||wire.status!=='ok'||wire.truncated)f.cut=true;
 if(wire.results?.length&&args.query===f.fallbackQuery&&args.query===f.query.trim()&&!args.speaker&&!args.timeRange&&(args.scope??'all')===f.scope)f.handles=wire.next?.parameters?.handles??[];else f.handles=[];return obj.results?.length?{...obj,evidenceDecision:'materials'}:verificationUnavailable(obj)}
 if(name!=='source_read'||!obj.sources?.length||obj.status!=='ok')return verificationUnavailable(obj);
 const rr={...obj,evidenceDecision:'materials'},wire=peek(t,name,rr);if(f.cut||fail.has(wire.status)||wire.truncated||pending(wire)||wire.sources?.some(x=>x.truncated||x.sourceStatus!=='ok'))return verificationUnavailable(obj);
 // A user-chosen subset of handles, a stale token or an unrelated query cannot certify a completed read.
 const requested=args.handles;if(!Array.isArray(requested)||!requested.length||requested.length!==f.handles.length||requested.some((h,i)=>h!==f.handles[i]))return verificationUnavailable(obj);
 const corpus=visible(t,f.scope);if(!corpus?.complete||!corpus.docs.length||corpus.digest!==f.library)return verificationUnavailable(obj);const prior=sameNotes(t,f,corpus);if(!prior)return verificationUnavailable(obj);t.checks.push(()=>visible(t,f.scope)?.digest===corpus.digest);
 const sources=wire.sources.map((r,i)=>({id:'s'+i,text:r.text,complete:true,sourceStatus:'ok'}));const count=obj[primaryCount]??sources.length;if(count<1||count>sources.length)return verificationUnavailable(obj);
 const report=classifyV3({query:f.query,corpus:corpus.docs,ranking:prior.map(x=>x.id),materials:{kind:'full',items:[...prior.filter(p=>p.text),...sources]},diagnostics:{allFieldsShown:prior.every(p=>p.allFieldsShown),permission:'ok',budget:'ok',trunc:false,stale:false,unverified:false,noIndex:false,readWitness:{targets:count,read:count,complete:count}},options:{variant:mode==='tier1'?'typeI':'typeI-gap'}});
 if(report.verdict==='unverifiable')return verificationUnavailable(obj);
 if(report.verdict==='strict_abstain'){const linksOK=()=>prior.every(n=>linksProvable(t,n.id));if(prior.some(n=>!n.allFieldsShown)||!linksOK())return verificationUnavailable(obj);t.checks.push(linksOK)}
 if(report.verdict==='strict_abstain')return {status:'abstain',evidenceDecision:'strict_abstain',abstained:true,lowConfidence:false,results:[],sources:[],message:NO,next:{action:'stop',parameters:{},reason:'strict_abstain'}};
 if(mode==='tier1-gap'&&report.gap?.signal==='warning'){const hinted={...rr,answerHint:GAP};const proof=peek(t,name,hinted);if(proof.status!=='ok'||JSON.stringify(proof.sources)!==JSON.stringify(wire.sources))return rr;return hinted}return rr;}
