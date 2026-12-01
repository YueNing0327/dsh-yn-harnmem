// Adapter for an explicitly authorized legacy dream() candidate feed, not an archive crawler.
// A candidate is NOT an approved note: bestMemory/alias/scores/reviews are deliberately ignored.
import {createHash} from 'node:crypto';
export function adaptDreamCandidates(feed){
 if(typeof feed?.subscribe!=='function')return null;
 return {subscribe(stage){return feed.subscribe((exec,c)=>{
  if(typeof c?.session!=='string'||!c.session||c.session.length>512||!Number.isSafeInteger(c.seq)||c.seq<0||!Number.isSafeInteger(c.time)||typeof c.sentence!=='string'||!c.sentence.trim()||c.sentence.length>8192)throw Error('invalid dream candidate');
  const text=c.sentence,id=createHash('sha256').update(JSON.stringify([c.session,c.seq,text])).digest('hex'),delivery='legacy-dream:'+id;
  return stage(exec,delivery,{schema:'harnmem.draft/1',id,session:c.session,createdAt:c.time,asOf:c.time,notes:[{op:'add',noteId:null,baseRevision:null,claim:{scope:'project',type:'reference',title:Array.from(text).slice(0,80).join('')},claims:[{id:'p1',kind:'fact',text,subject:'candidate:'+id,refs:[{session:c.session,seq:c.seq}]}]}]});
 })}};
}
