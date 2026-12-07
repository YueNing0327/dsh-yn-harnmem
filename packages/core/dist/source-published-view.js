// Dedicated read process: never open the writer, acquire a disk pin, recover or touch the inbox.
// A pin, if used, is leased OUT OF BAND by the maintenance service; it is not tool input.
export async function openPublishedReader({storeRoot,anchorRoot,anchorRequireFloor,domain}){
 const [{isolatedRoots,deploymentFloor},{PublishStore}]=await Promise.all([import('./source-integrity-roots.js'),import('./source-publish-store.js')]);
 if(typeof domain!=='string'||!domain)throw Error('invalid published reader');const [root,anchor]=isolatedRoots(storeRoot,anchorRoot);
 const {readWitness}=await import('./source-read-witness.js');const s=new PublishStore({root,anchorRoot:anchor,anchorRequireFloor:deploymentFloor(anchorRequireFloor),namespace:domain}),issued=new WeakMap();let closed=false;
 return Object.freeze({async snapshot(archive,pin){if(closed)throw Error('reader closed');const sig=readWitness(root,anchor,pin),view=await s.read(pin===undefined?{}:{pin});const out=projectPublishedView(view,archive,domain);if(closed||sig!==readWitness(root,anchor,pin))throw Error('published view changed during read');issued.set(out,{pin,sig});return out},isCurrent(snapshot){try{const w=issued.get(snapshot);return !closed&&!!w&&w.sig===readWitness(root,anchor,w.pin)}catch{return false}},close(){closed=true;return s.close()}});
}
// The publisher remains the authority; only its in-memory projection is disposable.
export function publishedSnapshotSource(reader, loadArchive, pinFor = () => undefined) {
 const cached = new WeakMap();
 return Object.freeze({
  pin(c){const entry=cached.get(c);return entry && reader.isCurrent(entry) ? entry : null},
  async rebuildPin(c){const archive=await loadArchive(c);if(!archive)return null;const out=await reader.snapshot(archive,pinFor(c));cached.set(c,out);return out},
  isCurrent(s){return reader.isCurrent(s)},
 });
}
// Pure read projection: an explicitly authenticated archive bundle + a verified store.read() view.
// This grants NO ACL. SourceHost.policy is independent/live and must revoke old pins synchronously.
// Does not merge legacy rows: deleted records could otherwise reappear from a fallback source.
import {key} from './source-policy.js';
import {primeProjection} from './source-dream-prime.js';
import {hashPrime, sourceSubject, primeEffect, primeUndo} from './source-dream-approval.js';
const fail=()=>{throw Error('invalid published snapshot')};
export function projectPublishedView(view,archive,domain){
 if(!archive||archive.semantics!=='archive-bigram-v1'||!archive.namespace||!archive.generation||!(archive.events instanceof Map)||!(archive.watermarks instanceof Map)||!domain||view?.namespace!==domain||!Array.isArray(view.records)||!Number.isSafeInteger(view.gen)||!/^[a-f0-9]{64}$/.test(view.digest))fail();
 const viewIdentity=[view.digest,view.revocationSeq??0,view.deletionSeq??0,view.undoEffects??[]];
 const noteRevision=hashPrime(viewIdentity),generation=JSON.stringify([archive.namespace,archive.generation,noteRevision]),notes=new Map(),sidecar=new Map();
 const projection=primeProjection(view.records,view.undoEffects), revoked=new Set(view.revokedSubjects);
 const events=new Map([...archive.events].filter(([,e])=>!revoked.has(sourceSubject(e.session,e.seq))));
 for(const row of view.records){if(row.revoked||row.deleted||row.key.startsWith(primeEffect)||row.key.startsWith(primeUndo)||projection.hidden.has(row.value?.record?.id)||row.value?.record?.evidenceRefs?.some(e=>revoked.has(sourceSubject(e.session,e.seq))))continue;const v=row.value,r=v?.record;if(v?.domain!==domain||!r||row.key!=='note:'+r.id||!Number.isSafeInteger(r.revision)||r.revision!==v.sidecar?.revision||!Array.isArray(r.oldClaims)||notes.has(r.id))fail();
 const revision=String(row.rev),recordedAt=Date.parse(row.updatedAt);if(!Number.isSafeInteger(recordedAt)||!Number.isSafeInteger(r.updated))fail();
 const refs=[];for(const x of r.evidenceRefs){const e=events.get(key(x.session,x.seq));const f=new Set(r.oldClaims.flatMap(c=>c.refs).filter(y=>y.session===x.session&&y.seq===x.seq).map(y=>y.fingerprint));const mark=archive.watermarks.get(x.session);
 if(f.size!==1||!Number.isSafeInteger(mark)||x.seq>mark||!e||!f.has(e.fingerprint))fail();refs.push({session:x.session,seq:x.seq,fingerprint:e.fingerprint,location:'located',readability:'text',support:'supported',watermark:mark,indexGeneration:generation,checkedAt:recordedAt});}
 notes.set(r.id,{domain,revision,recordedAt,record:{...r,aliases:[...(r.aliases??[]),...(projection.aliases.get(r.id)??[])],status:projection.archived.has(r.id)?'archived':r.status,validFrom:r.validFrom??r.created,validTo:r.validTo??null}});sidecar.set(r.id,{revision,refs});}
 return {...archive,events,generation,noteRevision,notes,sidecar};
}
