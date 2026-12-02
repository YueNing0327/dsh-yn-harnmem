// Sealed archive-index tables only. No imports from its CLI, reserve, writer or builder.
import {DatabaseSync} from 'node:sqlite';
import {openSync,readSync,closeSync,existsSync,statSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {eventAt,project,bounded,explicitTime} from './source-policy.js';
const tokens=s=>{const low=s.toLowerCase(),out=low.match(/[a-z0-9_@.\-]{2,}/g)??[];for(const run of low.match(/[\u4e00-\u9fff]+/g)??[]){if(run.length===1)out.push(run);else for(let i=1;i<run.length;i++)out.push(run.slice(i-1,i+1))}return out};
function stamp(file){try{const s=statSync(file,{bigint:true});return s.isFile()?[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':'):null}catch{return null}}
function sealed(index){if(!index||index.semantics!=='archive-bigram-v1'||!isAbsolute(index.file)||!index.sig||!Number.isSafeInteger(index.generation))return false;
 if(['-wal','-shm','-journal'].some(x=>existsSync(index.file+x)))return false;
 const fd=openSync(index.file,'r');try{const buf=Buffer.alloc(100);return readSync(fd,buf,0,100,0)===100&&buf.toString('ascii',0,16)==='SQLite format 3\0'&&buf[18]===1&&buf[19]===1}finally{closeSync(fd)}}
export function searchArchiveIndex(t,args,limit){let db;const idx=t.s.archiveIndex;const empty={status:'needs-refresh',matches:[]};let from=0,to=t.at;if(args.timeRange?.from!=null)from=explicitTime(args.timeRange.from);if(args.timeRange?.to!=null)to=Math.min(to,explicitTime(args.timeRange.to));
 try{if(!sealed(idx))return empty;const dbStamp=stamp(idx.file);if(!dbStamp||idx.stamp&&idx.stamp!==dbStamp)return empty;const url=pathToFileURL(idx.file);url.search='mode=ro&immutable=1';db=new DatabaseSync(url.href,{readOnly:true,enableDoubleQuotedStringLiterals:false,allowExtension:false});db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY');
 const meta=JSON.parse(db.prepare('SELECT json FROM meta WHERE id=1').get()?.json??'null');if(meta?.sig!==idx.sig||meta.generation!==idx.generation)return empty;
 if(from>to)return {status:'no_hit',matches:[]};
 const doc=db.prepare('SELECT s,q,t,k,p,L FROM docs WHERE id=?');const posting=db.prepare('SELECT tf FROM postings WHERE term=? AND doc=?');const query=[...new Set(tokens(bounded(args.query,2048)))];const eligible=[],files=new Map();
 for(const e of t.s.events.values()){const a=eventAt(t,e.session,e.seq);if(!a||a.g.searchable!==true||e.time<from||e.time>to||(args.scope==='project'&&e.domain!==t.c.domain)||(args.scope==='user'&&e.scope!=='user')||(args.speaker&&args.speaker!==e.role))continue;
 if(e.readability==='no_text'&&!e.fingerprint)continue;if(!files.has(e.file))files.set(e.file,stamp(e.file));if(!files.get(e.file)||e.fileStamp&&files.get(e.file)!==e.fileStamp)return empty;if(a.g.fingerprint!==e.fingerprint||!e.fingerprint||!Number.isSafeInteger(e.indexDoc))return empty;
 const r=doc.get(e.indexDoc);if(!r||r.s!==e.session||r.q!==e.seq||r.k!==e.role||r.t!==e.time||typeof r.p!=='string'||r.p.length>140||!Number.isSafeInteger(r.L)||r.L<0)return empty;
 const safe=project(t,r.p,{kind:'event',session:e.session,seq:e.seq,field:'snippet'});if(!safe?.text)continue;
 // A partly projected document may not rank on hidden terms or a hidden term's frequency.
 const bag=tokens(safe.text),tf=new Map();for(const w of bag)tf.set(w,(tf.get(w)??0)+1);// The host may additionally attest that every indexed term of this document
 // is independently searchable without redaction. Otherwise score only the projected preview.
 const whole=a.g.indexVisibility==='full'&&!safe.redacted;eligible.push({e,preview:r.p,safe,tf,whole,L:whole?r.L:bag.length})}
 const N=eligible.length,avg=eligible.reduce((n,x)=>n+x.L,0)/(N||1)||1;
 for(const term of query){const found=eligible.filter(x=>{if(!x.whole)return x.tf.has(term);const hit=posting.get(term,x.e.indexDoc);if(hit)x.tf.set(term,hit.tf);return !!hit});const df=found.length;if(!df||df>Math.max(50,Math.floor(N/2))||(term.length===2&&/[\u4e00-\u9fff]/.test(term)&&df>Math.max(8,Math.floor(N*.3))))continue;
 const idf=Math.log(1+(N-df+.5)/(df+.5));for(const x of found){const tf=x.tf.get(term);x.score=(x.score??0)+idf*tf*2.2/(tf+1.2*(.25+.75*x.L/avg))}}
 // Non-hits affect N/avg/df and can suppress every hit. Register the whole
 // ranking with the request's pre-send checks, even for an empty result.
 const stillVisible=({e,preview,safe,whole})=>{
  const g=eventAt(t,e.session,e.seq)?.g;
  if(g?.searchable!==true||g.fingerprint!==e.fingerprint||(whole&&g.indexVisibility!=='full'))return false;
  const v=project(t,preview,{kind:'event',session:e.session,seq:e.seq,field:'snippet'});
  return v?.text===safe.text&&v.redacted===safe.redacted;
 };
 t.checks.push(()=>{
  if(stamp(idx.file)!==dbStamp)return false;
  for(const [file,original] of files)if(stamp(file)!==original)return false;
  return eligible.every(stillVisible);
 });
 const matches=eligible.filter(x=>x.score>0).sort((a,b)=>b.score-a.score||a.e.indexDoc-b.e.indexDoc).slice(0,limit).map(x=>{
  const {e,safe}=x;return {h:{session:e.session,seq:e.seq,fingerprint:e.fingerprint},snippet:bounded(safe.text,140),redacted:safe.redacted,
   verify:()=>stamp(idx.file)===dbStamp&&stamp(e.file)===files.get(e.file)&&stillVisible(x)};
 });return {status:matches.length?'ok':'no_hit',matches};
 }catch{return empty}finally{db?.close()}}
