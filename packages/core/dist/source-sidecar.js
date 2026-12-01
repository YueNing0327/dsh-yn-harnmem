// R1 offline metadata only. Pure functions; the caller owns immutable snapshot storage.
// A sidecar is never an ACL. No Markdown/schema migration and no source text in it.
import {key,nonempty,validMark} from './source-policy.js';
const STATES={location:['located','missing','stale','pending'],readability:['text','no_text','unknown'],support:['supported','unsupported','uncertain','unchecked']};
const allowed=(s,list,def)=>list.includes(s)?s:def;
export function buildSourceSidecar({namespace,noteRevision,generation,notes,events,watermarks,checkedAt}){
 if(![namespace,noteRevision,generation].every(nonempty)||!validMark(checkedAt)||!(notes instanceof Map)||!(events instanceof Map)||!(watermarks instanceof Map))throw Error('invalid sidecar input');
 const entries=[];for(const [id,n] of notes){if(id!==n.record?.id||!nonempty(n.revision))throw Error('invalid note revision');const refs=[];
  for(const r of n.record.evidenceRefs??[]){if(!nonempty(r.session)||!validMark(r.seq))throw Error('invalid coordinate');const e=events.get(key(r.session,r.seq)),mark=watermarks.get(r.session),located=e?.session===r.session&&e.seq===r.seq&&validMark(mark)&&r.seq<=mark;
   refs.push({session:r.session,seq:r.seq,fingerprint:located&&nonempty(e.fingerprint)?e.fingerprint:null,archiveRevision:e?.archiveRevision??null,watermark:validMark(mark)?mark:null,indexGeneration:generation,
    location:located?allowed(e.location,STATES.location,'located'):e?'pending':'missing',readability:located?allowed(e.readability,STATES.readability,e.fingerprint?'text':'unknown'):'unknown',
    // Even legacy verified:true does not imply semantic support. Never infer it from navigation.
    support:'unchecked',checkedAt});}
  entries.push({id,revision:n.revision,refs,...(n.conflict===true?{conflict:true}:{})});}
 return {version:1,namespace,noteRevision,generation,entries};}
export function openSourceSidecar(doc,expected){if(!doc||doc.version!==1||!['namespace','noteRevision','generation'].every(k=>nonempty(doc[k])&&doc[k]===expected[k])||!Array.isArray(doc.entries))throw Error('stale sidecar');const map=new Map();
 for(const row of doc.entries){if(!nonempty(row.id)||!nonempty(row.revision)||map.has(row.id)||!Array.isArray(row.refs))throw Error('invalid sidecar row');const seen=new Set();for(const r of row.refs){const k=key(r.session,r.seq);if(!nonempty(r.session)||!validMark(r.seq)||!STATES.location.includes(r.location)||!STATES.readability.includes(r.readability)||!STATES.support.includes(r.support)||r.indexGeneration!==doc.generation||!validMark(r.checkedAt)||seen.has(k))throw Error('invalid sidecar ref');seen.add(k)}map.set(row.id,{revision:row.revision,...(row.conflict===true?{conflict:true}:{}),refs:row.refs.map(r=>Object.freeze({...r}))})}return map;}
