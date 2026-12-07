import {createHash} from 'node:crypto';
import {parseSource} from './validator.js';
import {parseStoredRecord,serializeRecord,replaceDreamBody} from './frontmatter.js';
import {sensitiveText} from './record-policy.js';
import {qualifierAudit} from './source-dream-qualifier.js';
export const hash=value=>createHash('sha256').update(value).digest('hex');
export const digest=value=>hash(JSON.stringify(value));
export function requireValue(test,code){if(!test)throw Object.assign(Error(code),{code});}
export const safeId=id=>typeof id==='string' && /^mem_[A-Za-z0-9_-]{1,64}$/.test(id);
export function validateRoute(role, route, config={}) {
 const expected=config.dreamRoles?.[role];
 requireValue(expected && typeof route?.provider==='string' && route.provider && route.provider===expected.provider && typeof route.model==='string' && route.model && route.model===expected.model,'ROUTE_DENIED');
}
export function allowShadowReader(principal, config) {
 requireValue(principal?.authorized===true,'READER_DENIED');
 const denied=config.dreamReaderDenyList??[];
 if(principal.kind==='comparison' && !principal.route) return;
 const route=principal.route;
 requireValue(route && !denied.includes(route.provider) && !denied.includes(route.provider+'/'+route.model),'READER_DENIED');
 requireValue(['dream','review','backup'].includes(principal.role),'READER_DENIED');
 validateRoute(principal.role,route,config);
}
export function publicRecord(bytes,id,domain){
 const parsed=parseSource(bytes,id,domain);
 requireValue(parsed.bound,'DOMAIN_DENIED');
 requireValue(!parsed.record.sensitive && !sensitiveText(parsed.data)&&!sensitiveText(parsed.body),'SENSITIVE');
 return parseStoredRecord(bytes,id).record;
}
// Only the host can resolve an opaque ref. The host supplies a fresh permission and bytes each time.
export async function guard(item,snapshot,broker,clock){
 requireValue(item && Object.keys(item).every(k=>['key','kind','domain','changes','refs'].includes(k)),'PATCH_SCHEMA');
 requireValue(typeof item.key==='string' && /^[a-z0-9_-]{1,48}$/.test(item.key) && !Object.hasOwn(Object.prototype,item.key) && ['correct','suppress','pin'].includes(item.kind),'PATCH_SCHEMA');
 requireValue(item.domain===snapshot.domain && Array.isArray(item.refs)&&item.refs.length>0&&item.refs.length<=16,'DOMAIN_DENIED');
 requireValue(Array.isArray(item.changes)&&item.changes.length>0&&item.changes.length<=16,'PATCH_SCHEMA');
 requireValue(!sensitiveText(item),'SENSITIVE');
 const citations=[];
 for(const ref of item.refs){
   requireValue(ref && Object.keys(ref).every(k=>['id','quote','sha256'].includes(k))&&/^[a-zA-Z0-9_-]{1,100}$/.test(ref.id)&&typeof ref.quote==='string'&&ref.quote.trim()&&ref.quote.length<=2048,'REF_SCHEMA');
   const fact=await broker({domain:item.domain,ref:ref.id,purpose:'dream',audience:'maintainer'});
   requireValue(fact?.domain===item.domain && fact.id===ref.id && fact.purpose==='dream'&&fact.audience==='maintainer'&&fact.authorized===true&&Number.isFinite(fact.until)&&fact.until>clock(),'REF_DENIED');
   requireValue(fact.sensitive===false&&typeof fact.text==='string'&&!sensitiveText(fact.text),'SENSITIVE');
   requireValue(hash(fact.text)===ref.sha256 && snapshot.watermark[ref.id]===ref.sha256 && fact.text.includes(ref.quote),'QUOTE_MISMATCH');
   const coord=snapshot.coordinates?.[ref.id];
   requireValue(coord && typeof coord.session==='string' && Number.isSafeInteger(coord.seq),'REF_DENIED');
   citations.push({id:ref.id,quote:ref.quote,session:coord.session,seq:coord.seq});
 }
 const changes=[],ids=new Set();let special=false;
 for(const change of item.changes){
   requireValue(change && Object.keys(change).every(k=>['id','base','revision','content','pinned'].includes(k)) && safeId(change.id)&&!ids.has(change.id),'PATCH_SCHEMA');ids.add(change.id);
   const src=snapshot.sources.get(change.id);requireValue(src&&src.hash===change.base&&src.revision===change.revision,'CONFLICT_STALE');
   const record=publicRecord(src.bytes,change.id,item.domain);requireValue(record.status==='active','INACTIVE');
   requireValue(typeof change.content==='string'&&change.content.trim()&&Buffer.byteLength(change.content)<=16384,'SIZE');
   requireValue(change.pinned===undefined || (item.kind==='pin'&&typeof change.pinned==='boolean'),'PATCH_SCHEMA');
   const priorAt=record.contentCommittedAt??record.updated??record.created;
   const changed=change.content!==record.content;
   requireValue(!changed || item.kind==='correct','PATCH_SCHEMA');
   const at=Math.max(snapshot.at,record.updated+1,priorAt+1);
   const next={...record,content:change.content,updated:at,contentCommittedAt:changed?at:priorAt};
   if(changed){next.evidenceRefs=citations.map(({session,seq})=>({session,seq,verified:true}));delete next.anchorException;}
   if(change.pinned!==undefined)next.pinned=change.pinned;
   if(item.kind==='suppress'){next.status='archived';next.retiredAt=at;next.validTo=at;}
   const after=Buffer.from(serializeRecord(changed?replaceDreamBody(record,next):next));publicRecord(after,change.id,item.domain);
   special ||= record.pool==='rule'||record.type==='user'||record.pinned||change.pinned!==undefined||record.category==='preference'||record.type==='feedback';
   changes.push({id:change.id,before:src.bytes,after,flags:qualifierAudit(change.content,[record.content]).flags});
 }
 return {changes,citations,special};
}
