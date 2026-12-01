// Private, immutable staging. This database is never opened by lookup, hot injection or the R1 source reader.
import {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {realpathSync,lstatSync,existsSync} from 'node:fs';
import {join,isAbsolute} from 'node:path';
import {redactFields} from './record-policy.js';
const fail=()=>{throw Error('dream_inbox_unavailable')};
const label=x=>typeof x==='string' && x.length>0 && x.length<=512;
const idOK=x=>typeof x==='string' && /^[a-f0-9-]{36}$/.test(x);
const hash=s=>createHash('sha256').update(s).digest('hex');
// root is a TRUSTED, separately ACL'ed directory, provisioned only on the maintenance host.
// A producer may retry its immutable delivery key. A different payload under the same key is rejected.
export function openDreamInbox(root){
 if(!isAbsolute(root)||!lstatSync(root).isDirectory()) fail();
 const file=join(realpathSync(root),'dream-inbox.sqlite'); if(existsSync(file)&&!lstatSync(file).isFile())fail();
 const db=new DatabaseSync(file); db.exec('PRAGMA busy_timeout=4000; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS drafts(id TEXT PRIMARY KEY, domain TEXT NOT NULL, owner TEXT NOT NULL, delivery TEXT NOT NULL, base TEXT NOT NULL, digest TEXT NOT NULL, payload TEXT NOT NULL, UNIQUE(domain,owner,delivery)) STRICT;');
 db.exec('CREATE TABLE IF NOT EXISTS reviews(domain TEXT NOT NULL,draft TEXT NOT NULL,tag TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(domain,draft,tag)) STRICT');
 const select=db.prepare('SELECT id,base,digest,payload,domain,owner FROM drafts WHERE domain=? AND owner=? AND delivery=?');
 const inbox = {
  stage({domain,owner,delivery,base,payload}){
   if(![domain,owner,delivery,base].every(label))fail(); payload=redactFields(payload); const body=JSON.stringify(payload); if(typeof body!=='string'||Buffer.byteLength(body)>131072)fail();
   const digest=hash(body), id=randomUUID(), prior=select.get(domain,owner,delivery);
   // A retry of the same delivery is accepted only when it is the same bytes at the same base: a retry
   // never re-bases a sealed payload onto another generation, and a different payload under a used
   // delivery key is a conflict, not an update.
   if(prior&&(prior.digest!==digest||prior.base!==base))fail();
   db.prepare('INSERT INTO drafts VALUES(?,?,?,?,?,?,?) ON CONFLICT(domain,owner,delivery) DO NOTHING').run(id,domain,owner,delivery,base,digest,body);
   const row=select.get(domain,owner,delivery); if(!row||row.digest!==digest||row.base!==base)fail();
   return {id:row.id,base:row.base,digest:row.digest,replayed:!!prior};
  },
  load(domain,id){if(!label(domain)||!idOK(id))return null; const r=db.prepare('SELECT id,base,digest,payload,domain,owner FROM drafts WHERE domain=? AND id=?').get(domain,id);if(!r)return null;if(hash(r.payload)!==r.digest)fail();return {...r,payload:JSON.parse(r.payload)}},
  recordReview(domain,id,receipt){if(!label(domain)||!idOK(id)||!db.prepare('SELECT 1 FROM drafts WHERE domain=? AND id=?').get(domain,id))fail();receipt=redactFields(receipt);const body=JSON.stringify(receipt);if(typeof body!=='string'||Buffer.byteLength(body)>2097152)fail();const tag=hash(body);db.prepare('INSERT OR IGNORE INTO reviews VALUES(?,?,?,?)').run(domain,id,tag,body);return tag},
  // Newest first, still capped at 50 per page, but the walk no longer loses older receipts:
  // reviewPage exposes {items,next,total} and reviewRows keeps returning the plain array callers expect.
  reviewPage(domain,id,options={}){
   if(!label(domain)||!idOK(id)||(options?.before!==undefined&&options.before!==null&&!Number.isSafeInteger(options.before)))return {items:[],next:null,total:0};
   const limit=Number.isSafeInteger(options?.limit)&&options.limit>0?Math.min(options.limit,50):50;
   const before=options?.before??null;
   const rows=(before===null
     ?db.prepare('SELECT rowid AS seq,body,tag FROM reviews WHERE domain=? AND draft=? ORDER BY rowid DESC LIMIT ?')
     :db.prepare('SELECT rowid AS seq,body,tag FROM reviews WHERE domain=? AND draft=? AND rowid<? ORDER BY rowid DESC LIMIT ?')
   ).all(...(before===null?[domain,id,limit]:[domain,id,before,limit]));
   const items=rows.map(r=>{if(hash(r.body)!==r.tag)fail();return JSON.parse(r.body)});
   const total=db.prepare('SELECT COUNT(*) AS n FROM reviews WHERE domain=? AND draft=?').get(domain,id).n;
   return {items,next:rows.length===limit?rows[rows.length-1].seq:null,total};
  },
  reviewRows(domain,id,options){return inbox.reviewPage(domain,id,options).items},
  close(){db.close()}
 };
 return inbox;
}
