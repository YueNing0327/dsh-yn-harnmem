// Startup gate shared by mount, sweep, reads and writes. Offline-only migration:
// callers may not initiate a migration while ordinary readers/writers are active.
import {lstat,readdir,readFile,writeFile,rename,unlink} from 'node:fs/promises';
import {resolve,dirname,join,parse,sep,basename} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
const fail=(code,msg)=>Object.assign(Error(msg),{code});
async function probe(p){try{return await lstat(p)}catch(e){if(e.code==='ENOENT')return null;throw e}}
async function plain(p){let cur=parse(p).root;for(const part of p.slice(cur.length).split(sep).filter(Boolean)){cur=join(cur,part);const s=await probe(cur);if(s?.isSymbolicLink())throw fail('RAW_RECOVERY_UNSAFE','recovery refuses a linked path');}}
async function verify(p,expected){if(!expected||typeof expected!=='object'||Array.isArray(expected)||!Object.keys(expected).length)throw fail('RAW_RECOVERY_HASH','missing tree digest');await plain(p);const root=await probe(p);if(!root?.isDirectory())return false;let n=0;async function walk(dir,prefix){for(const x of await readdir(dir,{withFileTypes:true})){const name=prefix+x.name, path=join(dir,x.name);if(x.isSymbolicLink())return false;if(x.isDirectory()){if(expected[name+'/']?.sha256!=='directory'||!await walk(path,name+'/'))return false;}else if(x.isFile()){const e=expected[name];if(!e||!Object.hasOwn(expected,name))return false;const b=await readFile(path);if(e.size!==b.length||e.sha256!==createHash('sha256').update(b).digest('hex'))return false;}else return false;n++;}return true;}return await walk(p,'') && n===Object.keys(expected).length;}
function alive(pid){if(!Number.isSafeInteger(pid)||pid<=0)throw fail('RAW_RECOVERY_UNSAFE','invalid migration lock owner');try{process.kill(pid,0);return true;}catch(e){if(e.code==='ESRCH')return false;if(e.code==='EPERM')return true;throw e;}}
const busy=()=>fail('RAW_MIGRATING','raw migration or recovery is active');
async function run(root){const lock=root+'.raw-migrate.lock';if(!(await probe(lock)))return;await plain(lock);const raw=await readFile(lock,'utf8'), owner=JSON.parse(raw);if(alive(owner.pid))throw busy();if(resolve(owner.root)!==root||!owner.backup||!['apply','undo'].includes(owner.cmd))throw fail('RAW_RECOVERY_UNSAFE','invalid migration lock binding');
// One arbitrator may change this dead transaction. A killed arbitrator fails
// closed (never steals a living holder); this is not a time-based lease.
const claim=lock+'.recover';try{await writeFile(claim,JSON.stringify({pid:process.pid}),{flag:'wx'});}catch(e){if(e.code==='EEXIST')throw busy();throw e;}
try{if(!(await probe(lock)))return;if(await readFile(lock,'utf8')!==raw)throw busy();const bak=resolve(owner.backup),jf=bak+'.journal.json';await plain(jf);const j=JSON.parse(await readFile(jf,'utf8'));if(j.root!==root||j.backup!==bak)throw fail('RAW_RECOVERY_UNSAFE','journal root or backup mismatch');
const exists=await probe(root);let next;
if(j.state==='swapping'||j.state==='failed-needs-attention'||j.state==='applied'){
 if(exists){if(await verify(root,j.targetHashes))next='applied';else if(await verify(root,j.sourceHashes))next='undone';else throw fail('RAW_RECOVERY_DIRTY','live tree differs from both migration snapshots');}
 else {if(!['swapping','failed-needs-attention'].includes(j.state))throw fail('RAW_RECOVERY_UNSAFE','unexpected absent live root');await install(j.staging,'.staging-',j.targetHashes);next='applied';}
}else if(['undoing','undo-needs-attention','undone'].includes(j.state)){
 if(exists){if(await verify(root,j.sourceHashes))next='undone';else if(await verify(root,j.targetHashes))next='applied';else throw fail('RAW_RECOVERY_DIRTY','live tree differs from both undo snapshots');}
 else {if(j.state==='undone')throw fail('RAW_RECOVERY_UNSAFE','unexpected absent restored root');// Undo had not committed: bring its complete parked v3 back online so
      // restarted writers cannot create v3 sessions alongside v1. The verified
      // backup and prepared v1 restore remain available for a new offline undo.
      await install(j.discarded,'.v3-',j.targetHashes);next='applied';}
}else if(exists && j.sourceHashes && await verify(root,j.sourceHashes)){next='failed-recovered';}
else throw fail('RAW_RECOVERY_UNSAFE','no verified complete tree; refusing new archive');
async function install(p,tag,hashes){if(typeof p!=='string'||dirname(p)!==dirname(root)||!basename(p).startsWith(basename(root)+tag)||!await verify(p,hashes))throw fail('RAW_RECOVERY_HASH','recovery candidate unverified');if(await probe(root))throw fail('RAW_RECOVERY_DIRTY','raw root reappeared during recovery');await rename(p,root);}
j.state=next;j.autoRecoveredAt=new Date().toISOString();const tmp=jf+'.'+randomUUID()+'.tmp';await writeFile(tmp,JSON.stringify(j,null,2),{flag:'wx'});await rename(tmp,jf);await unlink(lock);
}finally{await unlink(claim);}}
const pending=new Map();
export async function ensureRawReady(raw){const root=resolve(raw);let p=pending.get(root);if(!p){p=run(root).finally(()=>pending.delete(root));pending.set(root,p);}return p;}
