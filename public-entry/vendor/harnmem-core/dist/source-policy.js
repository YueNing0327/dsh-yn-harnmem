// R1: snapshot coordinates locate bytes. Only the independent live policy grants access.
import {sensitiveText} from './record-policy.js';
export const key=(session,seq)=>JSON.stringify([session,seq]);
export const validMark=n=>Number.isSafeInteger(n)&&n>=0;
export const nonempty=s=>typeof s==='string' && s.length>0;
export function bounded(s,n){s=String(s??'');if(s.length<=n)return s;let end=Math.max(0,n);if(end && /[\uD800-\uDBFF]/u.test(s[end-1]))end--;return s.slice(0,end)}
export function material(s){return {utf16:s.length,utf8:Buffer.byteLength(s),tokenUpperBound:Buffer.byteLength(s)}}
export function explicitTime(s){if(typeof s!=='string')throw Error('invalid_parameters');const m=/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/i.exec(s);const v=Date.parse(s);if(!m||!Number.isFinite(v)||+m[2]<1||+m[2]>12||+m[3]<1||+m[3]>new Date(Date.UTC(+m[1],+m[2],0)).getUTCDate()||+m[4]>23||+m[5]>59||+(m[6]??0)>59)throw Error('invalid_parameters');return v}
export function cutoff(args,now){let a,b;if(args.asOf!==undefined)a=explicitTime(args.asOf);if(args.as_of!==undefined){const s=String(args.as_of).trim();b=Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(s)?s+'T23:59:59.999Z':s);if(!Number.isFinite(b))throw Error('invalid_parameters')}
 if(a!==undefined&&b!==undefined&&a!==b)throw Error('invalid_parameters');return Math.min(now,a??b??now)}
export function suitable(s,p){return !!(s&&p&&nonempty(s.namespace)&&nonempty(s.generation)&&nonempty(s.noteRevision)&&s.semantics==='archive-bigram-v1'&&s.generation===p.generation&&s.noteRevision===p.noteRevision&&nonempty(p.epoch)&&s.events instanceof Map&&s.notes instanceof Map&&s.sidecar instanceof Map&&s.watermarks instanceof Map)}
export function within(t,e){const m=t.marks?.get(e?.session);return !!e&&validMark(e.seq)&&validMark(m)&&e.seq<=m&&validMark(e.time)&&e.time<=t.at&&validMark(e.committedAt)&&e.committedAt<=t.at}
export function noteAt(t,id,active=true){const n=t.s.notes.get(id),g=t.p.note(id),r=n?.record;if(!n||!g||!r||r.id!==id||!nonempty(n.revision)||n.revision!==g.revision||g.visible!==true||!validMark(n.recordedAt)||n.recordedAt>t.at||!Number.isFinite(r.validFrom)||r.validFrom>t.at||(r.validTo!=null&&(!Number.isFinite(r.validTo)||r.validTo<=t.at)))return;
 if(r.status==='active'&&g.active!==true)return;
 if(active&&(r.status!=='active'||g.active!==true))return;
 if(r.status==='dropped')return;
 if((r.evidenceRefs??[]).some(ref=>{const e=t.s.events.get(key(ref.session,ref.seq));return e?!within(t,e):t.historical}))return;
 return {n,g,r}}
export function project(t,text,meta){if(typeof text!=='string')return; const x=t.p.project(text,{context:t.c,includeSensitive:t.sensitive,...meta});if(!x||typeof x.text!=='string'||typeof x.redacted!=='boolean'||sensitiveText(x.text))return;return x}
export function eventAt(t,session,seq){let e=t.s.events.get(key(session,seq));if(!within(t,e)||e.session!==session||e.seq!==seq||!['user','assistant'].includes(e.role)||!nonempty(e.domain))return;let g=t.p.event(session,seq);if(!g||g.allowed!==true||g.domain!==e.domain||(g.sensitive===true&&!(t.sensitive&&g.allowSensitive===true)))return;return {e,g}}
export function resolveRef(t,h){const found=eventAt(t,h.session,h.seq);if(!found)return;const {e,g}=found;
 if(h.id!=null){const n=noteAt(t,h.id),sc=t.s.sidecar.get(h.id),k=key(h.session,h.seq);if(!n||((n.g.sensitive||n.r.sensitive)&&!(t.sensitive&&n.g.allowSensitive===true))||h.revision!==n.n.revision||sc?.revision!==h.revision||!n.g.refs?.has(k)||!n.r.evidenceRefs?.some(r=>r.session===h.session&&r.seq===h.seq))return;
 if(e.domain!==t.c.domain&&!g.delegates?.has(key(h.id,h.revision)))return;
 const r=sc.refs?.find(r=>r.session===h.session&&r.seq===h.seq);if(!r||r.location==='missing'||r.location==='pending')return;
 if(r.location==='stale'||r.indexGeneration&&r.indexGeneration!==t.s.generation||r.fingerprint!==h.fingerprint)return {status:'stale'};
 if(r.readability==='no_text'&&e.fingerprint===null&&g.fingerprint===null)return {status:'no_text'};
 }else if(h.neighbour?(g.independentRead??g.searchable)!==true:g.searchable!==true)return;
 if(!nonempty(e.fingerprint)||!nonempty(g.fingerprint)||e.fingerprint!==g.fingerprint||e.fingerprint!==h.fingerprint)return {status:'stale'};
 return {status:'ok',e,g}}
export function noteRefs(t,id,diagnose=false){const n=noteAt(t,id);if(!n)return [];const sc=t.s.sidecar.get(id);if(!sc||sc.revision!==n.n.revision)return [];return sc.refs.map(r=>({id,revision:n.n.revision,session:r.session,seq:r.seq,fingerprint:r.fingerprint})).filter(h=>{const s=resolveRef(t,h)?.status;return s==='ok'||diagnose&&!!s})}
