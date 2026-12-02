// Read-only project capability. No corpus, index, or raw text on disk outside the original archive.
import {lstat,readFile,readdir} from 'node:fs/promises';
import {dirname,join,parse,resolve,sep} from 'node:path';
import {rawRoot} from './archive.js';
import {readSession} from './raw-layer.js';
import {projectMessages,buildRawIndex,rankRaw} from './raw-rank.js';
const valid=s=>typeof s==='string' && /^[A-Za-z0-9_~-][A-Za-z0-9_.~-]{0,254}$/.test(s) && !s.includes('..') && !s.endsWith('.') && !/^(?:con|nul|prn|aux|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s);
const sid=s=>valid(s)&&! /^(?:shared|blobs)$/i.test(s);
const projects=new Map();
let skippedRecovery=0;
export function rawSearchHealth(){return {skippedRecovery};}
function beginSearch(){skippedRecovery=0;}
export function resetRawSearchHealth(){beginSearch();}
const empty=()=>({text:'',hits:[]});
// Concurrent sessions ask about the same ancestors. Keep only unfinished stat calls.
const pendingStats = new Map();
function probe(p) {
  if (pendingStats.has(p)) return pendingStats.get(p);
  const pending = lstat(p, {bigint: true}).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  }).finally(() => pendingStats.delete(p));
  pendingStats.set(p, pending);
  return pending;
}
async function plain(p,file=false){
  const root = parse(p).root, paths = [];
  for (let at = p; at !== root; at = dirname(at)) paths.push(at);
  // Probe only metadata here. No contents are opened before the entire chain passes.
  const stats = await Promise.all(paths.map(probe));
  return stats.every((st, i) => st && !st.isSymbolicLink() &&
    (file && i === 0 ? st.isFile() && st.nlink === 1n : st.isDirectory()));
}
function signature(st){return [st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs].join(':');}
async function fileStamp(dir){const [ds,ms]=await Promise.all([probe(dir),probe(join(dir,'manifest.json'))]);return ds?.isDirectory()&&!ds.isSymbolicLink()&&ms?.isFile()&&!ms.isSymbolicLink()&&ms.nlink===1n?signature(ms):null;}
async function authority(base,project,session,blocked){
  if(blocked(session))return null;
  const file=join(base,session,'manifest.json');if(!await plain(file,true))return null;
  const source=await readFile(file,'utf8'), m=JSON.parse(source);
  const eligible=m?.sessionId===session&&m.project===project&&m.header?.id===session&&m.sensitive===false&&!m.header.sensitive&&!m.header.parentSession&&m.header.origin!=='subagent'&&!(m.header.delegationDepth>0);
  if(eligible&&m.schema==='harnmem-raw/v1')return null;
  return eligible&&m.schema==='harnmem-raw/v3'?source:null;
}
async function load(root,base,project,session,stamp,blocked){
  const closed={session,stamp,rows:[],skipped:false};try{
    if(await probe(root+'.raw-migrate.lock')){closed.skipped=true;return closed;}
    if(!await plain(join(base,session,'events.jsonl.zst'),true)){closed.skipped=true;return closed;}
    const source=await authority(base,project,session,blocked);if(!source){const m=JSON.parse(await readFile(join(base,session,'manifest.json'),'utf8'));if(m?.schema==='harnmem-raw/v1'&&m?.sessionId===session&&m.project===project&&m.header?.id===session&&m.sensitive===false&&!m.header.sensitive&&!m.header.parentSession&&m.header.origin!=='subagent'&&!(m.header.delegationDepth>0))closed.skipped=true;return closed;}
    const manifestFile=join(base,session,'manifest.json');
    async function read(p,encoding){
      // readSession consumes the same validated manifest; confirm its stamp after all reads.
      if(p===manifestFile && encoding==='utf8') return source;
      if(!resolve(p).startsWith(base+sep)||!await plain(p,true))throw Object.assign(Error('unavailable archive component'),{code:'ENOENT'});
      return readFile(p,encoding);
    }
    const a=await readSession({root,project,sessionId:session,read,messagesOnly:true,readOnly:true});
    if(stamp!==await fileStamp(join(base,session))||blocked(session))return closed;
    return {session,stamp,rows:projectMessages(a.events)};
  }catch{closed.skipped=true;return closed;}
}
async function batch(list,fn){const out=[];for(let i=0;i<list.length;i+=16)out.push(...await Promise.all(list.slice(i,i+16).map(fn)));return out;}
export async function prepareRawIndex(opts){
  beginSearch();
  const {project,blocked=()=>false}=opts;if(!valid(project))return null;
  const root=resolve(opts.root??rawRoot()),base=join(root,project);
  if(!await plain(base))return null;
  const names=(await readdir(base,{withFileTypes:true})).filter(d=>d.isDirectory()&&!d.isSymbolicLink()&&sid(d.name)&&!blocked(d.name)).map(d=>d.name).sort();
  const prior=projects.get(base),next=new Map();let changed=!prior||names.length!==prior.sessions.size;
  for(const e of await batch(names,async session=>{
    const stamp=await fileStamp(join(base,session)),prev=prior?.sessions.get(session);
    if(prev&&prev.stamp===stamp&&!prev.skipped)return prev;
    return stamp?load(root,base,project,session,stamp,blocked):{session,stamp,rows:[],skipped:false};
  })){next.set(e.session,e);if(e!==prior?.sessions.get(e.session))changed=true;}
  skippedRecovery=[...next.values()].filter(e=>e.skipped).length;
  const val=changed?{root,base,project,sessions:next,index:buildRawIndex(next.values())}:prior;
  projects.delete(base);projects.set(base,val);while(projects.size>2)projects.delete(projects.keys().next().value);
  return val;
}
async function current(s,id,blocked){try{if(await probe(s.root+'.raw-migrate.lock')){skippedRecovery++;return false;}return Boolean(await authority(s.base,s.project,id,blocked))&&s.sessions.get(id)?.stamp===await fileStamp(join(s.base,id))&&!blocked(id);}catch{return false;}}
const squeeze=s=>s.replace(/[\r\n\u2028\u2029\t]+/g,' ');
function startSafe(s,n){return n>0&&n<s.length&&/[\uDC00-\uDFFF]/.test(s[n])&&/[\uD800-\uDBFF]/.test(s[n-1])?n-1:n;}
function coord(row){return '['+row.seq+'|'+row.role+'@'+row.time+'] ';}
function pageArgs(session,from,to,seq=from,offset=0){return {raw_page:{session,from,to,seq,offset}};}
export async function searchRaw(opts, prepared){
  const blocked=opts.blocked??(()=>false);
  const s=await (prepared ?? prepareRawIndex(opts));
  if(!s||s.project!==opts.project||s.root!==resolve(opts.root??rawRoot()))return empty();
  skippedRecovery=[...s.sessions.values()].filter(e=>e.skipped).length;
  const top=rankRaw(s.index,opts.query,8), groups=new Map();
  for(const h of top){let g=groups.get(h.session);if(!g)groups.set(h.session,g=new Map());
    for(const p of h.parts){let r=g.get(p.seq);if(!r)g.set(p.seq,r=[]);r.push([p.start,p.end]);}}
  const allowed=new Set(await Promise.all([...groups.keys()].map(async id=>(await current(s,id,blocked))?id:null)));
  const blocks=[],hits=[];let rem=6400;const readTool=opts.readTool??'harnmem_read';
  for(const [id,g] of groups){if(!allowed.has(id)||blocked(id)||rem<150)continue;
    const all=s.index.rowsBySession.get(id), ord=new Map([...all.keys()].map((seq,i)=>[seq,i]));
    const keys=[...g.keys()].sort((a,b)=>a-b),runs=[];
    for(const seq of keys){let last=runs.at(-1);if(!last||ord.get(last.at(-1))+1!==ord.get(seq))runs.push(last=[]);last.push(seq);}
    for(const run of runs){
      const from=run[0],to=run.at(-1),header='session='+id+' seq='+from+'..'+to;
      const hint=readTool+'('+JSON.stringify(pageArgs(id,from,to))+')';
      let room=Math.min(rem,Math.max(900,Math.ceil(6400/Math.max(1,groups.size))));if(room<header.length+hint.length+80)continue;
      const lines=[header];room-=header.length+hint.length+3;
      for(const seq of run){const row=all.get(seq),pre=coord(row);if(room<=pre.length+8)break;
        let n=Math.min(720,room-pre.length-4);const spans=g.get(seq).sort((a,b)=>a[0]-b[0]);
        const pieces=[];let prev=-1;for(const [lo,hi] of spans){if(hi<=prev||n<=4)continue;const start=Math.max(lo,prev),end=startSafe(row.text,Math.min(hi,start+n));if(start>Math.max(0,prev))pieces.push('…');const text=squeeze(row.text.slice(start,end));pieces.push(text);n-=end-start+1;prev=end;}
        if(prev<row.text.length)pieces.push('…');const line=pre+pieces.join('');lines.push(line);room-=line.length+1;
      }
      if(lines.length<=1)continue;lines.push(hint);const block=lines.join('\n');if(block.length+2>rem)continue;rem-=block.length+2;blocks.push(block);hits.push({session:id,from,to});
    }
  }
  return {text:blocks.join('\n\n'),hits};
}
export function joinRaw(notes,raw){if(!raw?.text)return notes;const data=JSON.parse(notes);data.rawEvidence=raw.text;return JSON.stringify(data);}
export async function readRawPage(opts){
  const {session,from,to,seq=from,offset=0}=opts.page??{},blocked=opts.blocked??(()=>false);
  if(!sid(session)||![from,to,seq,offset].every(v=>Number.isSafeInteger(v)&&v>=0)||from>seq||seq>to)return 'raw_page: invalid coordinates';
  const s=await prepareRawIndex(opts);if(!s||!await current(s,session,blocked))return 'raw_page: unavailable';
  const rows=s.index.rowsBySession.get(session),parts=[],readTool=opts.readTool??'harnmem_read';let rem=2000,next=null;
  if(!rows?.has(from)||!rows.has(to)||!rows.has(seq)||offset>rows.get(seq).text.length)return 'raw_page: unavailable';
  for(const [k,row] of rows){if(k<seq||k>to)continue;const pre=coord(row),start=startSafe(row.text,k===seq?offset:0);if(rem<pre.length+4){next=pageArgs(session,from,to,k,start);break;}
    const end=startSafe(row.text,Math.min(row.text.length,start+rem-pre.length-2)),line=pre+squeeze(row.text.slice(start,end));parts.push(line);rem-=end-start+pre.length+1;
    if(end<row.text.length){next=pageArgs(session,from,to,k,end);break;}}
  return parts.join('\n')+(next?'\nnext: '+readTool+'('+JSON.stringify(next)+')':'\n[end]');
}
