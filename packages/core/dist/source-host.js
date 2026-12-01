// Offline R1 reference binding. Trusted boot configuration supplies explicit roots
// and SHA-256 of a reviewed immutable bundle. There is deliberately no filesystem
// discovery, no 'disk readable == public', no inferred identity or default policy.
import {readFileSync,realpathSync,statSync,openSync,closeSync,readSync} from 'node:fs';
import {resolve,relative,isAbsolute,sep} from 'node:path';
import {createHash} from 'node:crypto';
import {openSourceSidecar} from './source-sidecar.js';
import {key,validMark,nonempty} from './source-policy.js';
function child(root,part){if(!nonempty(part)||isAbsolute(part))throw Error('invalid bundle path');const real=realpathSync(resolve(root,part)),r=relative(root,real);if(!r||r==='..'||r.startsWith('..'+sep)||isAbsolute(r)||!statSync(real).isFile())throw Error('invalid bundle path');return real}
function stamp(file){const s=statSync(file,{bigint:true});return [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':')}
function digestFile(file){const hash=createHash('sha256'),buf=Buffer.alloc(64*1024),fd=openSync(file,'r');try{let n;while((n=readSync(fd,buf,0,buf.length,null))>0)hash.update(buf.subarray(0,n));return hash.digest('hex')}finally{closeSync(fd)}}
function mapping(rows,fn){if(!Array.isArray(rows))throw Error('invalid bundle rows');const m=new Map();for(const row of rows){const [k,v]=fn(row);if(m.has(k))throw Error('duplicate bundle key');m.set(k,v)}return m}
export function createOfflineSourceHost({dataRoot,archiveRoot,bundleFile,sha256,context,policy,history,maintainer,maintenanceSurface=false,clock}){
 if(!isAbsolute(dataRoot)||!isAbsolute(archiveRoot)||!/^([0-9a-f]{64})$/.test(sha256)||typeof context!=='function'||typeof policy!=='function')throw Error('invalid host configuration');
 const data=realpathSync(dataRoot),archive=realpathSync(archiveRoot),file=child(data,bundleFile);if(statSync(file).size>64*1024*1024)throw Error('oversize bundle');const raw=readFileSync(file);if(createHash('sha256').update(raw).digest('hex')!==sha256)throw Error('bundle digest mismatch');const b=JSON.parse(raw.toString('utf8'));
 if(b.version!==1||b.semantics!=='archive-bigram-v1'||![b.generation,b.namespace,b.noteRevision].every(nonempty))throw Error('invalid bundle version');
 const notes=mapping(b.notes,n=>{if(!nonempty(n.record?.id)||!nonempty(n.revision)||!nonempty(n.domain)||!validMark(n.recordedAt))throw Error('invalid note');return [n.record.id,n]});
 const events=mapping(b.events,e=>{if(!nonempty(e.session)||!validMark(e.seq)||!validMark(e.time)||!validMark(e.committedAt)||!nonempty(e.domain)||!['user','assistant'].includes(e.role))throw Error('invalid event');return [key(e.session,e.seq),{...e,file:child(archive,e.file)}]});
 const watermarks=mapping(b.watermarks,v=>{if(!Array.isArray(v)||!nonempty(v[0])||!validMark(v[1]))throw Error('invalid watermark');return v});
 const s={namespace:b.namespace,generation:b.generation,noteRevision:b.noteRevision,semantics:b.semantics,notes,events,watermarks,sidecar:openSourceSidecar(b.sidecar,b)};
 // The manifest digest alone cannot authenticate a separately replaceable SQLite file.
 // Hash once during explicit offline mounting; stale/missing index must not break note reads.
 if(b.archiveIndex)try{const file=child(data,b.archiveIndex.file),before=stamp(file);if(/^[a-f0-9]{64}$/.test(b.archiveIndex.sha256)&&[...events.values()].every(e=>typeof e.fileStamp==='string')&&digestFile(file)===b.archiveIndex.sha256&&before===stamp(file))s.archiveIndex={...b.archiveIndex,file,stamp:before}}catch{};
 return {context,policy,history,maintainer,maintenanceSurface,clock,pin:()=>s,pinHot:()=>s};}
