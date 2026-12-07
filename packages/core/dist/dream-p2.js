import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {Store} from './store.js';
import {exclusive} from './home-lock.js';
import {dreamTransaction,reserveDreamPublication} from './generation.js';
import {atomicWriteFile,atomicReplaceFile} from './util.js';
import {historyHead,previousVersion} from './dream-version.js';
import {recordIntent} from './generation.js';
import {noteDreamPublication} from './timing.js';
import {serializeRecord} from './frontmatter.js';
import {hash,digest,requireValue as check,safeId,publicRecord,guard,allowShadowReader} from './dream-p2-gate.js';
const json=async file=>JSON.parse(await fs.readFile(file,'utf8'));
const encode=obj=>JSON.stringify(obj,null,2)+'\n';
// Phase 1 freeze.mjs hashes the sorted relative paths and the SHA-256 of each file.
async function caseHash(root){
 const entries=await fs.readdir(root,{recursive:true,withFileTypes:true});
 check(entries.every(e=>e.isFile()||e.isDirectory()),'UNSAFE_PATH');
 const files=entries.filter(e=>e.isFile()).map(e=>path.relative(root,path.join(e.parentPath,e.name)).split(path.sep).join('/')).sort();
 let rows='';for(const file of files)rows+=file+'\0'+hash(await plain(path.join(root,file),root))+'\n';return hash(rows);
}
async function loadCurrent(file){try{return await json(file);}catch(e){if(e.code!=='ENOENT')throw e;return {v:1,rounds:[],items:[],leases:{}};}}
async function plain(file,root){
 const relative=path.relative(root,file);check(relative && !relative.startsWith('..'+path.sep) && relative!=='..' && !path.isAbsolute(relative),'UNSAFE_PATH');
 const real=await fs.realpath(file);check(path.relative(path.resolve(root),real)===path.relative(path.resolve(root),path.resolve(file)),'UNSAFE_PATH');
 const st=await fs.lstat(file);check(st.isFile()&&st.nlink===1,'UNSAFE_PATH');return fs.readFile(file);
}
export function tripped(history,kind){
 const sample=history.filter(r=>r.kind===kind).slice(-50);
 const rounds=[...new Set(sample.map(r=>r.batch))].slice(-2);
 return sample.length>=20 && sample.filter(r=>r.undone).length/sample.length>.2 || rounds.length===2 && rounds.every(b=>sample.some(r=>r.batch===b&&r.undone));
}
function distinctRoots(a,b){const inside=(x,y)=>{const rel=path.relative(x,y);return !rel || (!rel.startsWith('..'+path.sep)&&rel!=='..'&&!path.isAbsolute(rel));};return !inside(a,b)&&!inside(b,a);}
// Host constructs this service inside its trusted boundary. Give the worker only worker,
// and the independent maintenance identity only maintainer. No agent tool registration.
export async function openDreamP2({engine,vault,broker,listRefs,authorize,authorizeWorker,writeShadowEvidence,readShadowEvidence,authorizeReader,settings={},semanticStatus,clock=Date.now,checkpoint=()=>{}}){
 const {store}=engine,domain=engine.project?.id;
 check(!store.readOnly && /^[a-z0-9_-]{1,64}$/i.test(domain)&&typeof authorize==='function'&&typeof authorizeWorker==='function'&&typeof broker==='function'&&typeof listRefs==='function','HOST_CONFIG');
 const shard=store.shardRef('project',domain);
 const stateDir=store.path('dream','p2'),currentFile=path.join(stateDir,'CURRENT.json');
 const trustedRoot=await fs.realpath(store.home);await fs.mkdir(stateDir,{recursive:true});
 check((await fs.realpath(stateDir))===path.join(trustedRoot,'dream','p2'),'UNSAFE_PATH');
 await fs.mkdir(vault,{recursive:true,mode:0o700});vault=await fs.realpath(vault);
 check(distinctRoots(vault,trustedRoot),'UNSAFE_PATH');
 const authorizeAction=async(action,id)=>{
   const principal=await authorize({action,domain,id});
   check(principal?.authorized===true && /^[a-z0-9_-]{1,64}$/i.test(principal.id) && principal.role===(action==='commit'?'committer':'maintainer'),'MAINTAINER_DENIED');
   return principal.id;
 };
 const bodyDelta=c=>Buffer.byteLength(publicRecord(c.after,c.id,domain).content)-Buffer.byteLength(publicRecord(c.before,c.id,domain).content);
 const recordFile=id=>store.recordPath(shard,id);
 const stash=async bytes=>{const h=hash(bytes),file=path.join(vault,h);try{await fs.writeFile(file,bytes,{flag:'wx',mode:0o600,flush:true});}catch(e){if(e.code!=='EEXIST')throw e;check(hash(await plain(file,vault))===h,'VAULT_INTEGRITY');}return h;};
 const readBlob=async h=>{check(/^[0-9a-f]{64}$/.test(h),'BAD_DIGEST');const data=await plain(path.join(vault,h),vault);check(hash(data)===h,'VAULT_INTEGRITY');return data;};
 const batchPath=id=>{check(/^[0-9a-f-]{36}$/.test(id),'BAD_BATCH');return path.join(vault,id);};
 const meta=async id=>{
    const data=await json(path.join(batchPath(id),'base.json')),state=await loadCurrent(currentFile),owner=state.batches?.[id];
    check(owner?.id===id && owner.shadow===data.shadow && owner.status==='active' && owner.bank===data.bank && owner.caseId===data.caseId,'BATCH_STALE');
    const marker=JSON.parse(await plain(data.shadow+'.p2-owner.json',data.root));
    check(marker.batch===id && marker.shadow===data.shadow && marker.token===owner.token && marker.expiresAt===data.until && state.leases[id]?.hash===owner.token && state.leases[id].until===data.until,'BATCH_STALE');return data;
  };
 async function persistState(state){await atomicWriteFile(currentFile,encode(state));}
 async function freeze({shadowRoot,bank,caseId,ttl=300000}){if(ttl>86400000)ttl=86400000;
   await authorizeAction('freeze',domain);
   check(/^[a-z0-9_-]{1,50}$/i.test(bank)&&typeof caseId==='string'&&caseId.length>0&&caseId.length<=200&&Number.isSafeInteger(ttl)&&ttl>0&&ttl<=86400000,'FREEZE_ARGS');
   const id=randomUUID(),dir=batchPath(id),token=randomUUID(),at=clock();
   await fs.mkdir(dir,{mode:0o700});await fs.mkdir(shadowRoot,{recursive:true});const root=await fs.realpath(shadowRoot);
   check(distinctRoots(root,trustedRoot)&&distinctRoots(root,vault),'UNSAFE_PATH');
   const bankDir=path.join(root,bank);await fs.mkdir(bankDir,{recursive:true});check(await fs.realpath(bankDir)===bankDir,'UNSAFE_PATH');
   const shadow=path.join(bankDir,Buffer.from(caseId).toString('base64url')),ownerFile=shadow+'.p2-owner.json';
    if(await fs.stat(ownerFile).then(()=>true,e=>e.code==='ENOENT'?false:Promise.reject(e)))throw Object.assign(Error('CASE_BUSY'),{code:'CASE_BUSY'});
    await fs.mkdir(shadow);
   const data={id,domain,at,until:at+ttl,shadow,root,bank,caseId,records:[],watermark:{},coordinates:{},totalBytes:0};
   return store.exclusive(async()=>{
     const shadowStore=new Store(path.join(shadow,'ws',domain));await shadowStore.init();
     const listing=await store.readShard(shard,true);check(!listing.errors.length,'SOURCE_UNREADABLE');
     for(const record of listing.records){
       check(safeId(record.id),'BAD_ID');const bytes=await plain(recordFile(record.id),trustedRoot);
       let allowed;try{allowed=publicRecord(bytes,record.id,domain);}catch(e){if(['SENSITIVE','DOMAIN_DENIED'].includes(e.code))continue;throw e;}
       if(historyHead(allowed))continue;
       const sha256=await stash(bytes);data.records.push({id:record.id,revision:allowed.updated,sha256});data.totalBytes+=Buffer.byteLength(allowed.content);
       await atomicWriteFile(shadowStore.recordPath(shard,record.id),bytes);
     }
     for(const ref of await listRefs(domain)){
       check(/^[a-zA-Z0-9_-]{1,100}$/.test(ref)&&!['__proto__','constructor','prototype'].includes(ref),'REF_SCHEMA');
       let f;try{f=await broker({domain,ref,purpose:'dream',audience:'maintainer'});}catch(e){if(['REF_DENIED','SENSITIVE'].includes(e.code))continue;throw e;}
       if(f?.authorized===true&&f.domain===domain&&f.id===ref&&f.purpose==='dream'&&f.audience==='maintainer'&&f.until>clock()&&f.sensitive===false&&typeof f.text==='string') {
         data.watermark[ref]=hash(f.text);
         if(writeShadowEvidence)data.coordinates[ref]=await writeShadowEvidence({shadow:dir,domain,ref,text:f.text,at});
       }
     }
     const project={...engine.project,paths:[engine.project.root]};
     await atomicWriteFile(path.join(shadow,'projects.json'),encode({version:1,projects:{[project.key]:project}}));
     await atomicWriteFile(path.join(shadow,'build.json'),encode({bank,id:caseId}));
     await shadowStore.rebuildIndexFile(shard);
     const off=path.join(dir,'off',bank,Buffer.from(caseId).toString('base64url'));
     await fs.mkdir(path.dirname(off),{recursive:true});await fs.cp(shadow,off,{recursive:true,errorOnExist:true,force:false});
     data.off=off;data.parentSha256=await caseHash(off);data.rawSha256=Object.keys(data.coordinates).length?await caseHash(path.join(dir,'raw')):hash('');
     await fs.writeFile(path.join(dir,'base.json'),encode(data),{flag:'wx'});
     await fs.writeFile(path.join(dir,'base-manifest.json'),encode({domain,records:data.records,rawWatermark:data.watermark,rawSha256:data.rawSha256,parentSha256:data.parentSha256,expiresAt:data.until}));
      await fs.writeFile(ownerFile,encode({batch:id,token:hash(token),shadow,bank,caseId,status:'active',expiresAt:data.until}),{flag:'wx',mode:0o600});
     const state=await loadCurrent(currentFile);state.leases[id]={hash:hash(token),until:data.until};state.batches??={};state.batches[id]={id,shadow,bank,caseId,status:'active',token:hash(token),until:data.until};await persistState(state);
     return {id,token,shadow,off:data.off,manifest:path.join(dir,'base-manifest.json'),parentSha256:data.parentSha256};
   });
 }
 async function snapshot(base){const sources=new Map();for(const r of base.records)sources.set(r.id,{hash:r.sha256,revision:r.revision,bytes:await readBlob(r.sha256)});return {...base,sources};}
 function lease(state,batch,token){check(state.leases[batch]?.until>clock()&&state.leases[batch].hash===hash(token),'LEASE_EXPIRED');}
 async function stage(batch,token,items){
   items=structuredClone(items);check(Array.isArray(items)&&items.length>0&&items.length<=50,'PATCH_SIZE');
   return store.exclusive(async()=>{
     const state=await loadCurrent(currentFile),base=await meta(batch);lease(state,batch,token);
     const workerPrincipal=await authorizeWorker({action:'stage',domain,batch});
     check(workerPrincipal?.authorized===true && workerPrincipal.role==='worker' && /^[a-z0-9_-]{1,64}$/i.test(workerPrincipal.id),'WORKER_DENIED');
     const snap=await snapshot(base),seen=new Set(),keys=new Set();
     const accepted=[],review=[],omitted=[];let delta=0;
     for(const item of items){try{
       check(!keys.has(item.key),'DUPLICATE_ITEM');const g=await guard(item,snap,broker,clock);
       check(!tripped(state.items,item.kind),'CIRCUIT_OPEN');check(g.changes.every(c=>!seen.has(c.id)),'OVERLAP');
       const growth=g.changes.reduce((n,c)=>n+Math.max(0,bodyDelta(c)),0);
       check(delta+growth<=Math.floor(base.totalBytes*.05),'GROWTH');delta+=growth;keys.add(item.key);
       const line={key:item.key,kind:item.kind,special:g.special,flags:g.changes.flatMap(c=>c.flags),citations:g.citations,changes:g.changes.map(c=>({id:c.id,before:hash(c.before),after:hash(c.after),beforeContent:publicRecord(c.before,c.id,domain).content,content:publicRecord(c.after,c.id,domain).content}))};
       review.push(line);accepted.push(item);for(const c of g.changes){seen.add(c.id);}
     }catch(e){if(!['SENSITIVE','DOMAIN_DENIED','REF_DENIED','QUOTE_MISMATCH','CONFLICT_STALE','CIRCUIT_OPEN','GROWTH','PATCH_SCHEMA','REF_SCHEMA','PATCH_SIZE','SIZE','OVERLAP','DUPLICATE_ITEM','INACTIVE'].includes(e.code))throw e;omitted.push({id:'proposal-'+(accepted.length+omitted.length+1),code:['SENSITIVE','DOMAIN_DENIED','REF_DENIED','QUOTE_MISMATCH','CONFLICT_STALE','CIRCUIT_OPEN','GROWTH'].includes(e.code)?e.code:'REJECTED'});}}
     check(!state.approvals?.[batch],'REVIEW_CLOSED');
     const packet={batch,domain,author:workerPrincipal.id,base:digest(base),accepted,review,omitted};const seal=await stash(Buffer.from(encode(packet)));
     check(await fs.realpath(base.shadow)===base.shadow,'UNSAFE_PATH');
     check(clock()<base.until,'SHADOW_EXPIRED');const shadowStore=new Store(path.join(base.shadow,'ws',domain));
     check(await fs.realpath(shadowStore.shardDir(shard))===shadowStore.shardDir(shard),'UNSAFE_PATH');
     // Each new review starts on the frozen sources, not the previous proposal.
     for(const src of base.records)await atomicWriteFile(shadowStore.recordPath(shard,src.id),await readBlob(src.sha256));
     for(const item of accepted){const g=await guard(item,snap,broker,clock);for(const c of g.changes)await atomicWriteFile(shadowStore.recordPath(shard,c.id),c.after);}
     await shadowStore.rebuildIndexFile(shard);
     const lines=['# 梦境审查', '批次 '+batch,'摘要 '+seal,...review.flatMap(r=>['## '+(r.special?'置顶 / 规则 / 偏好 · ':'')+r.key+' '+r.kind,JSON.stringify(r)]),...omitted.map(r=>'仅清单 '+r.id+' '+r.code)];
     await atomicReplaceFile(path.join(batchPath(batch),'review.md'),lines.join('\n')+'\n',true);state.reviews??={};state.reviews[batch]=seal;await persistState(state);return {seal,accepted:accepted.map(i=>i.key),omitted};
   });
 }
 async function approve(batch,seal,keys){
   keys=structuredClone(keys);
   await authorizeAction('approve',batch);
   const packet=JSON.parse(await readBlob(seal));
   check(packet.batch===batch && packet.domain===domain && Array.isArray(keys) && keys.every(k=>packet.accepted.some(i=>i.key===k)),'APPROVAL');
   return store.exclusive(async()=>{
     const by=await authorizeAction('approve',batch), state=await loadCurrent(currentFile);
     check(state.reviews?.[batch]===seal,'STALE_REVIEW');
     check(by!==packet.author,'SEPARATION_REQUIRED');
     check(!state.items.some(i=>i.batch===batch),'APPROVAL_CLOSED');
     const base=await meta(batch),snap=await snapshot(base);
     check(clock()<base.until,'SHADOW_EXPIRED');const shadowStore=new Store(path.join(base.shadow,'ws',domain));
     check(await fs.realpath(shadowStore.shardDir(shard))===shadowStore.shardDir(shard),'UNSAFE_PATH');
     const selected=new Set(keys), images=new Map(base.records.map(r=>[r.id,snap.sources.get(r.id).bytes]));
     for(const item of packet.accepted.filter(i=>selected.has(i.key))){
       for(const change of (await guard(item,snap,broker,clock)).changes)images.set(change.id,change.after);
     }
     // The receipt is republished only after the approved projection and ledger agree.
     await fs.rm(path.join(batchPath(batch),'approved-manifest.json'),{force:true});
     for(const [id,bytes] of images)await atomicWriteFile(shadowStore.recordPath(shard,id),bytes);
     await shadowStore.rebuildIndexFile(shard);
     state.approvals??={};state.approvals[batch]={seal,by,at:clock(),keys:[...selected]};
     await persistState(state);
     await atomicReplaceFile(path.join(batchPath(batch),'approved-manifest.json'),encode({batch,domain,parentSha256:base.parentSha256,shadowSha256:await caseHash(base.shadow),rawSha256:base.rawSha256,patchSha256:digest(packet.accepted.filter(i=>selected.has(i.key))),base:digest(base),seal,keys:[...selected],records:[...images].map(([id,bytes])=>({id,sha256:hash(bytes)}))}),true);
     return {shadow:base.shadow,manifest:path.join(batchPath(batch),'approved-manifest.json'),seal,keys:[...selected]};
   });
 }
 async function pruneLocked(state,onRemoved=()=>{}){
   const keep=settings.dreamHistoryCount??2,days=settings.dreamHistoryDays??7;
   check(Number.isSafeInteger(keep)&&keep>=0&&Number.isSafeInteger(days)&&days>=0,'RETENTION_CONFIG');
   const groups=new Map(),cutoff=clock()-days*86400000;
   for(const r of (await store.readShard(shard,true)).records){const head=historyHead(r);if(!head)continue;if(!groups.has(head))groups.set(head,[]);groups.get(head).push(r);}
   let removed=0;
   for(const rows of groups.values())for(const [i,r] of rows.sort((a,b)=>b.validTo-a.validTo).entries()){
     if(i<keep && r.validTo>cutoff)continue;
     const file=recordFile(r.id),bytes=await plain(file,trustedRoot);
     const entry=state.items.flatMap(x=>x.entries).find(e=>e.version?.id===r.id);
     if(!entry||hash(bytes)!==entry.version.hash)continue;
     await recordIntent(file,null);await fs.unlink(file);entry.version.pruned=true;removed++;onRemoved(bytes.length);
   }
   return removed;
 }
 async function sweep(){return dreamTransaction(store,async()=>{const state=await loadCurrent(currentFile);if(await pruneLocked(state)){await persistState(state);await refresh();}});}
 async function recover(){
   await authorizeAction('recover',domain);await sweep();
   const state=await loadCurrent(currentFile);
   for(const [batch,owner] of Object.entries(state.batches??{})){
     await store.exclusive(async()=>{
       const file=path.join(batchPath(batch),'comparison.json');let g;try{g=await json(file);}catch(e){if(e.code==='ENOENT')return;throw e;}
       if(owner.status==='discarded'||g.expiresAt<=clock())await fs.rm(file,{force:true});
     });
     if(owner.finished || owner.status==='discarded' || owner.until<=clock()){
       await fs.rm(path.join(batchPath(batch),'raw'),{recursive:true,force:true});
     }
   }
   for(const batch of Object.keys(state.approvals??{}))await daily(batch);
 }
 async function refresh(){await store.bumpSeq(shard.name);await store.repairIndexFile(shard);await engine.index.rebuild(shard);}
 async function commit(batch,token){await authorizeAction('commit',batch);const base=await meta(batch),snap=await snapshot(base);
   const initial=await loadCurrent(currentFile),approval=initial.approvals?.[batch];check(initial.batches?.[batch]?.status==='active','BATCH_STALE');check(approval,'APPROVAL');
   const packet=JSON.parse(await readBlob(approval.seal));check(packet.batch===batch&&packet.base===digest(base)&&packet.domain===domain,'APPROVAL');const outcomes=[];
   let failure,attempted;
   try{for(const item of packet.accepted.filter(x=>approval.keys.includes(x.key))){
     let publicationStart,sourceBytes=0,historyBytes=0;
     attempted=item.key;const out=await dreamTransaction(store,async()=>{
       const state=await loadCurrent(currentFile);await meta(batch);lease(state,batch,token);const by=await authorizeAction('commit',batch);check(by!==approval.by && by!==packet.author,'SEPARATION_REQUIRED');
       check(digest(state.approvals?.[batch]??null)===digest(approval),'APPROVAL_CHANGED');
       const prior=state.items.find(r=>r.batch===batch&&r.key===item.key);if(prior)return 'already_committed';
       if(tripped(state.items,item.kind)){
         state.failures??={};state.failures[batch]??={};state.failures[batch][item.key]='circuit_open';
         await persistState(state);return 'circuit_open';
       }
       const checked=await guard(item,snap,broker,clock);
       const entries=[];
       async function conflict(){
         state.conflicts??={};state.conflicts[batch]??={};state.conflicts[batch][item.key]='conflict_stale';
         await persistState(state);
         return 'conflict_stale';
       }
       for(const c of checked.changes){let live;try{live=await plain(recordFile(c.id),trustedRoot);}catch(e){if(e.code==='ENOENT')return conflict();throw e;}
         if(hash(live)!==hash(c.before))return conflict();}
       const listing=await store.readShard(shard,true);check(!listing.errors.length,'SOURCE_UNREADABLE');
       let liveBytes=0;for(const record of listing.records){const bytes=await plain(recordFile(record.id),trustedRoot);try{const live=publicRecord(bytes,record.id,domain);if(!historyHead(live))liveBytes+=Buffer.byteLength(live.content);}catch(e){if(e.code!=='SENSITIVE')throw e;}}
       const growth=checked.changes.reduce((n,c)=>n+bodyDelta(c),0);check(liveBytes+growth<=Math.floor(base.totalBytes*1.05)||growth<=0,'GROWTH');
       lease(state,batch,token);await checkpoint('checked');
       publicationStart=performance.now();const publishedAt=await reserveDreamPublication(store,clock);
       const images=checked.changes.map(change=>{
         const before=publicRecord(change.before,change.id,domain);
         const live=publicRecord(change.after,change.id,domain);
         live.updated=publishedAt;
         let version;
         if(live.content!==before.content){
           const previous=previousVersion(before,publishedAt);
           version={id:previous.id,bytes:Buffer.from(serializeRecord(previous))};
           live.contentCommittedAt=publishedAt;
           live.supersedes=[previous.id];
         }
         if(item.kind==='suppress')live.validTo=live.retiredAt=publishedAt;
         const bytes=Buffer.from(serializeRecord(live));
         sourceBytes+=bytes.length-change.before.length;historyBytes+=version?.bytes.length??0;
         entries.push({id:change.id,before:hash(change.before),after:hash(bytes),...(version?{version:{id:version.id,hash:hash(version.bytes)}}:{})});
         return {id:change.id,bytes,version};
       });
       state.items.push({batch,key:item.key,kind:item.kind,entries,undone:false,seal:approval.seal,authoredBy:packet.author,approvedBy:approval.by,committedBy:by,at:publishedAt});
       await persistState(state);
       for(const [i,image] of images.entries()){
         if(image.version){
           const file=recordFile(image.version.id);
           const exists=await fs.lstat(file).then(()=>true,e=>{if(e.code==='ENOENT')return false;throw e;});
           check(!exists,'VERSION_CONFLICT');
           await atomicWriteFile(file,image.version.bytes);
         }
         await stash(image.bytes);await atomicWriteFile(recordFile(image.id),image.bytes);
         await checkpoint('record-'+i);
       }
       if(await pruneLocked(state,n=>{historyBytes-=n;}))await persistState(state);await refresh();await checkpoint('derived');
       await checkpoint('current');lease(state,batch,token);return 'committed';
     },()=>check(clock()<base.until,'LEASE_EXPIRED'));
     if(out==='committed')noteDreamPublication(store.home,performance.now()-publicationStart,sourceBytes,historyBytes);
     outcomes.push({key:item.key,status:out});await checkpoint('settled');

   }
    }catch(error){failure=error;
     if(attempted)await store.exclusive(async()=>{const state=await loadCurrent(currentFile);state.failures??={};state.failures[batch]??={};state.failures[batch][attempted]='failed';await persistState(state);});
     throw error;}finally{
     try{await daily(batch,outcomes);}catch(error){if(!failure)throw Object.assign(Error("REPORT_FAILED",{cause:error}),{code:"REPORT_FAILED"});}
   }
   return outcomes;
 }
 async function undo(batch,key,{skipModified=false}={}){await authorizeAction('undo',batch);
   const outcome=await dreamTransaction(store,async()=>{const by=await authorizeAction('undo',batch);const state=await loadCurrent(currentFile);const items=state.items.filter(r=>r.batch===batch&&!r.undone&&(!key||r.key===key)).reverse();const restore=[],skipped=[];
     for(const item of items){let same=true;for(const e of item.entries){try{same&&=hash(await plain(recordFile(e.id),trustedRoot))===e.after;
         if(e.version&&!e.version.pruned)same&&=hash(await plain(recordFile(e.version.id),trustedRoot))===e.version.hash;}catch(err){if(err.code!=='ENOENT')throw err;same=false;}}
       if(!same){check(skipModified,'UNDO_MODIFIED');skipped.push(item.key);}else restore.push(item);}
     for(const item of restore){for(const e of item.entries){const before=await readBlob(e.before);publicRecord(before,e.id,domain);await atomicWriteFile(recordFile(e.id),before);
       if(e.version&&!e.version.pruned){const file=recordFile(e.version.id);await recordIntent(file,null);await fs.unlink(file);}
     }item.undone=true;item.undoneBy=by;item.undoneAt=clock();}
     if(restore.length){
       await refresh();await persistState(state);
     }
     return {restored:restore.map(i=>i.key),skipped};
   });
   if(outcome.restored.length)await checkpoint('undo-settled');
   try{await daily(batch,[]);}catch{outcome.reportError='REPORT_FAILED';}
   return outcome;
 }
 async function daily(batch){return store.exclusive(async()=>{
   const state=await loadCurrent(currentFile),a=state.approvals?.[batch];check(a,'APPROVAL');
   const p=JSON.parse(await readBlob(a.seal)),items=state.items.filter(i=>i.batch===batch);
   const auditFile=store.path('state','audit.jsonl');let log='';try{log=await fs.readFile(auditFile,'utf8');}catch(e){if(e.code!=='ENOENT')throw e;}
   const existing=new Set(log.split('\n').filter(Boolean).map(line=>{try{return JSON.parse(line).eventId;}catch{return null;}}));
   for(const item of items)for(const action of (item.undone?['commit','undo']:['commit'])){
     const eventId=[batch,item.key,action].join('/');if(existing.has(eventId))continue;
     await store.audit({kind:'dream_p2_'+action,eventId,batch,key:item.key,seal:item.seal,authoredBy:item.authoredBy,approvedBy:item.approvedBy,committedBy:item.committedBy,...(action==='undo'?{undoneBy:item.undoneBy}:{}),ts:action==='undo'?item.undoneAt:item.at});existing.add(eventId);
   }
   const rows=p.review.map(r=>{const item=items.find(i=>i.key===r.key);return {key:r.key,special:r.special,status:item?(item.undone?'undone':'committed'):state.conflicts?.[batch]?.[r.key]??state.failures?.[batch]?.[r.key]??(a.keys.includes(r.key)?'pending':'unselected'),citations:r.citations};});
   const lines=['# 梦后日报','批次 '+batch,...(semanticStatus?.enabled===true?[]:['未配置模型线路，语义梦停用',...(semanticStatus?.reasons??[])]),'## 置顶 / 规则 / 偏好',...rows.filter(r=>r.special).map(r=>JSON.stringify(r)),'## 其他',...rows.filter(r=>!r.special).map(r=>JSON.stringify(r)),...p.omitted.map(r=>JSON.stringify({...r,status:'rejected'})),'整批撤回 · dream-p2-maintain undo '+batch,...a.keys.map(key=>'撤回 '+key+' · dream-p2-maintain undo '+batch+' '+key)];
   await atomicReplaceFile(path.join(batchPath(batch),'daily.json'),encode({batch,rows,actions:items.filter(i=>!i.undone).map(({key})=>({batch,key})),batchUndo:items.some(i=>!i.undone)}),true);
   await atomicReplaceFile(path.join(batchPath(batch),'daily.md'),lines.join('\n')+'\n',true);
 });}
 async function discard(batch){await authorizeAction('discard',batch);return store.exclusive(async()=>{const s=await loadCurrent(currentFile),base=await meta(batch);check(s.batches?.[batch]?.status==='active','BATCH_STALE');s.batches[batch].status='discarded';delete s.leases[batch];await persistState(s);const expected=path.join(base.root,base.bank,Buffer.from(base.caseId).toString('base64url'));check(expected===base.shadow&&await fs.realpath(expected)===expected,'UNSAFE_PATH');await fs.rm(expected,{recursive:true});await fs.rm(expected+'.p2-owner.json');await fs.rm(path.join(batchPath(batch),'comparison.json'),{force:true});});}
 async function issueComparison(batch, ttl=300000){
   return store.exclusive(async()=>{
     const base=await meta(batch),state=await loadCurrent(currentFile);
     const p=await authorizeReader?.({domain,batch});
     check(p?.authorized===true && p.kind==='comparison' && !p.route && p.domain===domain && p.batch===batch && typeof p.id==='string' && p.id,'READER_DENIED');
     check(!state.batches[batch].finished && clock()<base.until && Number.isSafeInteger(ttl)&&ttl>0&&ttl<=86400000,'SHADOW_EXPIRED');
     check(Object.keys(base.coordinates).length<=256,'PROJECTION_LIMIT');
     const sessions=Object.create(null);let bytes=0;
     for(const c of Object.values(base.coordinates)){
       if(Object.hasOwn(sessions,c.session))continue;
       const archive=await readShadowEvidence({root:path.join(batchPath(batch),'raw'),project:domain,sessionId:c.session,messagesOnly:true,readOnly:true});
       const seqs=new Set(Object.values(base.coordinates).filter(row=>row.session===c.session).map(row=>row.seq));
       const events=archive.events.filter(e=>seqs.has(e.seq));check(events.length===seqs.size,'REF_DENIED');
       sessions[c.session]=events;bytes+=Buffer.byteLength(JSON.stringify(events));check(bytes<=1048576,'PROJECTION_LIMIT');
     }
     const token=randomUUID(),expiresAt=Math.min(base.until,clock()+ttl),snapshot={batch,domain,at:base.at,parentSha256:base.parentSha256,sessions};
     await atomicReplaceFile(path.join(batchPath(batch),'comparison.json'),encode({token:hash(token),subject:p.id,expiresAt,snapshot}),true);
     return {batch,token,expiresAt};
   });
 }
 async function readComparison({batch,token}){
   return store.exclusive(async()=>{
     await meta(batch);const p=await authorizeReader?.({domain,batch});
     const grant=await json(path.join(batchPath(batch),'comparison.json'));
     check(p?.authorized===true&&p.kind==='comparison'&&!p.route&&p.domain===domain&&p.batch===batch&&p.id===grant.subject&&typeof token==='string'&&hash(token)===grant.token,'READER_DENIED');
     if(clock()>=grant.expiresAt){await fs.rm(path.join(batchPath(batch),'comparison.json'),{force:true});check(false,'SHADOW_EXPIRED');}
     return {...grant.snapshot,expiresAt:grant.expiresAt};
   });
 }
 async function revokeComparison(batch){await authorizeAction('finish',batch);return store.exclusive(async()=>{await authorizeAction('finish',batch);await meta(batch);await fs.rm(path.join(batchPath(batch),'comparison.json'),{force:true});});}
 async function finishDream(batch){await authorizeAction('finish',batch);return store.exclusive(async()=>{
   await authorizeAction('finish',batch);await meta(batch);const state=await loadCurrent(currentFile);state.batches[batch].finished=true;await persistState(state);await fs.rm(path.join(batchPath(batch),'raw'),{recursive:true,force:true});
 });}
 async function readInputs(batch){
   return store.exclusive(async()=>{
     const base=await meta(batch),state=await loadCurrent(currentFile);
     check(clock()<base.until && !state.batches[batch].finished,'SHADOW_EXPIRED');
     const principal=await authorizeReader?.({domain,batch});allowShadowReader(principal,settings);
     const records=[];for(const ref of base.records){const r=publicRecord(await readBlob(ref.sha256),ref.id,domain);if(r.status==='active')records.push({...ref,content:r.content});}
     return {domain,at:base.at,until:base.until,records,coordinates:base.coordinates,watermark:base.watermark};
   });
 }
 async function readRaw(batch,sessionId){
   return store.exclusive(async()=>{
     const base=await meta(batch);check(clock()<base.until && !(await loadCurrent(currentFile)).batches[batch].finished,'SHADOW_EXPIRED');
     check(typeof authorizeReader==='function' && typeof readShadowEvidence==='function','READER_DENIED');
     const principal=await authorizeReader({domain,batch});allowShadowReader(principal,settings);
     check(Object.values(base.coordinates).some(c=>c?.session===sessionId),'REF_DENIED');
     const events=await readShadowEvidence({root:path.join(batchPath(batch),'raw'),project:domain,sessionId,messagesOnly:true,readOnly:true});
     check(clock()<base.until,'SHADOW_EXPIRED');return events;
   });
 }
 async function listReports(){
   await authorizeAction('report',domain);
   return store.exclusive(async()=>{
     await authorizeAction('report',domain);
     const state=await loadCurrent(currentFile),batches=Object.keys(state.approvals??{}).slice(-50);
     const reports=[];for(const batch of batches){try{reports.push(await json(path.join(batchPath(batch),'daily.json')));}catch(e){if(e.code!=='ENOENT')throw e;}}
     return reports;
   });
 }
 async function listUndo(){
   await authorizeAction('report',domain);
   return store.exclusive(async()=>{
     await authorizeAction('report',domain);
     const {items}=await loadCurrent(currentFile);
     return items.filter(item=>!item.undone).slice(-50).map(({batch,key,kind})=>({batch,key,kind}));
   });
 }
 return {reader:Object.freeze({readRaw,readInputs,issueComparison,readComparison}),worker:Object.freeze({stage}),maintainer:Object.freeze({freeze,revokeComparison,finishDream,approve,commit,undo,discard,listUndo,listReports,recover,daily:async batch=>{await authorizeAction('report',batch);await daily(batch,[]);}}),domain};
}
