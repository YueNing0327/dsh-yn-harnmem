#!/usr/bin/env node
import { ensureRawReady } from "./raw-recovery.mjs";
import { appendSession, restoreSession, readSession, verifyArchive } from "./raw-layer.js";
import { readdir, lstat } from "node:fs/promises";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
const [cmd,...args]=process.argv.slice(2),val=(n,d)=>{const i=args.indexOf(n);return i<0?d:args[i+1]};
const root=val("--root",process.env.HARNMEM_RAW_ROOT??join(homedir(),".harnmem","raw"));
// Administrative paths stay below the explicit root/destination. Reject ambiguous Windows path segments.
const safe=id=>typeof id==='string' && id.length>0 && id.length<=255 && !/[<>:"/\\|?*\u0000-\u001f]/u.test(id) && !/[. ]$/u.test(id) && id!=='.' && id!=='..' && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(id);
if(['write','restore','verify','read'].includes(cmd)){
 const id=cmd==='write'?val('--id',undefined):args[0], project=val('--project','default');
 if(!safe(id)||!safe(project)||id==='shared')throw Error('invalid project/session segment');
}
if(cmd==="write"){console.log(JSON.stringify(await appendSession({root,project:val("--project","default"),sessionId:val("--id",""),sourcePath:val("--source",""),sensitive:args.includes("--sensitive")})));}
else if(cmd==="restore")console.log(JSON.stringify(await restoreSession({root,project:val("--project","default"),sessionId:args[0],toDir:val("--to",join(tmpdir(),"harnmem-raw-restore"))})));
else if(cmd==="read")console.log(JSON.stringify(await readSession({root,project:val("--project","default"),sessionId:args[0]})));
else if(cmd==="verify")console.log(JSON.stringify(await verifyArchive({root,project:val("--project","default"),sessionId:args[0]})));
else if(cmd==='sweep') {
  await ensureRawReady(root);
  const base=val('--sessions',join(homedir(),'.dsh','sessions')),only=val('--project',null);
  // The DSH folder is encoded from cwd. Prefer the existing HarnMem owner of this session.
  const owners=new Map(), ambiguous=new Set();
  const projects=await readdir(root,{withFileTypes:true}).catch(error=>{if(error.code==='ENOENT')return [];throw error;});
  for (const p of projects.filter(p=>p.isDirectory())) {
    for (const s of await readdir(join(root,p.name),{withFileTypes:true})) {
      if (!s.isDirectory()) continue;
      // Project-level shared storage is not a session owner.
      const marker=await lstat(join(root,p.name,s.name,'manifest.json')).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
      if (!marker?.isFile()) continue;
      if (owners.has(s.name) && owners.get(s.name)!==p.name) ambiguous.add(s.name);
      else owners.set(s.name,p.name);
    }
  }
  for(const p of await readdir(base,{withFileTypes:true}))if(p.isDirectory()){
    for(const session of await readdir(join(base,p.name),{withFileTypes:true}))if(session.isDirectory()){
      if (ambiguous.has(session.name)) {console.error('sweep: ambiguous session owner; skipped');process.exitCode=1;continue;}
      const project=owners.get(session.name)??p.name;
      if(only && only!==project && only!==p.name)continue;
      const sourcePath=join(base,p.name,session.name,'session.v4.jsonl.zstd');
      if(!(await lstat(sourcePath).catch(error=>{if(error.code==='ENOENT')return null;throw error;}))?.isFile())continue;
      try{await appendSession({root,project,sessionId:session.name,sourcePath});}
      // RAW_ARCHIVE_LEGACY: the archive predates the v2 codec; nothing was written.
      // Run migrate for that project first; the sweep never rewrites an archive in place.
      catch(error){console.error((error.code??'RAW_APPEND_FAILED')+' '+sourcePath+' '+error.message);process.exitCode=1;}
    }
  }
}
else{console.error('usage: write|restore|read|verify|sweep; archive conversion: node raw-migrate.mjs check|apply|undo --help');process.exitCode=2;}
