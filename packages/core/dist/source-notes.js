// Reuse 0.4.54 BM25F / link diffusion / MMR without a writable Store, usage or shadow sink.
// R2 evidence-signal abstention: decide from what the visible notes actually contain for
// the asked-about content. Never consults question IDs, gold IDs, answers or per-question
// lists, and never moves the global abstainLex threshold. Purely local, offline, read-only.
import {Retriever} from './retrieval.js';
import {ShardIndex} from './indexer.js';
import {DEFAULT_CONFIG} from './config.js';
import {bounded,noteAt,project} from './source-policy.js';

export const EVIDENCE_SIGNAL='evidence-signal-v1';
export const EVIDENCE_POLICY=Object.freeze({
 // Strict refusal only when no query content is attributable to any inspected note.
 strictCoverage:0.2,strictSpecificity:0.12,
 // Otherwise weak attribution downgrades confidence but keeps the ranked notes.
 lowCoverage:0.55,lowSpecificity:0.35,
 inspect:3,
});
// Pure function characters carry no answerable content; every other Han character does.
const FUNCTION_CHARS=new Set('的了吗呢吧啊呀嘛哦么是在有和与或就不都也还很太更要会能可这那哪些什么怎么为如何你问请我他她它们个一下时候对把被让给跟而但并等中里上来去说做用过着得地之其几多少大小新旧前后内外间点分年月日号第条份次'.split(''));
const LATIN_STOP=new Set('a an and are as at be by can could do does did for from had has have how i if in into is it its may might more most no not of on or other our should so some such than that the their them then there these they this those to too was we were what when where which who why will with would you your'.split(' '));
const norm=s=>String(s??'').normalize('NFKC').toLowerCase();

export function evidenceTerms(query){
 const q=norm(query),out=new Set();
 for(const run of q.match(/\p{Script=Han}+/gu)??[])for(const ch of run)if(!FUNCTION_CHARS.has(ch))out.add(ch);
 for(const tok of q.match(/[a-z0-9][a-z0-9._-]+/g)??[])if(!LATIN_STOP.has(tok))out.add(tok);
 return [...out].slice(0,64);
}

export function evidenceStats(terms,texts,candidateText,dfCache){
 let totalIdf=0,coveredIdf=0,covered=0;
 const n=texts.length||1;
 for(const term of terms){
  let df=dfCache?.get(term);
  if(df===undefined){df=0;for(const text of texts)if(text.includes(term))df++;dfCache?.set(term,df)}
  const idf=Math.log(1+n/(df+1));totalIdf+=idf;
  if(candidateText.includes(term)){covered++;coveredIdf+=idf}
 }
 return {terms:terms.length,covered,coverage:terms.length?covered/terms.length:0,specificity:totalIdf?coveredIdf/totalIdf:0};
}

export function phraseWindows(query){
 const q=norm(query),out=[];
 for(const run of q.match(/\p{Script=Han}+/gu)??[])if(run.length>=3)for(let i=0;i+3<=run.length;i++)out.push(run.slice(i,i+3));
 const toks=q.match(/[a-z0-9][a-z0-9._-]+/g)??[];
 for(let i=0;i+1<toks.length;i++)out.push(toks[i]+' '+toks[i+1]);
 return out;
}

export function phraseHit(query,text){
 return phraseWindows(query).some(w=>text.includes(w));
}

// A shared prefix like “生产服” is in every note about production servers: it is a topic
// marker, not evidence. Only a phrase rare in this corpus counts as an attributed quote.
export function rarePhrase(query,text,texts){
 const limit=Math.max(2,Math.floor(texts.length*0.1));
 for(const w of phraseWindows(query)){
  if(!text.includes(w))continue;
  let df=0;for(const other of texts)if(other.includes(w))df++;
  if(df<=limit)return w;
 }
 return null;
}

export function evidenceClass(stats,{phrase=false,link=0}={}){
 if(stats.terms===0)return 'strict_abstain';
 if(stats.covered===0&&!phrase&&link===0)return 'strict_abstain';
 if(!phrase&&stats.coverage<EVIDENCE_POLICY.strictCoverage&&stats.specificity<EVIDENCE_POLICY.strictSpecificity&&link===0)return 'strict_abstain';
 if(!phrase&&(stats.coverage<EVIDENCE_POLICY.lowCoverage||stats.specificity<EVIDENCE_POLICY.lowSpecificity))return 'low_confidence';
 return 'nonempty_evidence';
}

// Corpus statistics are always built from this request's own projected rows: two requests
// can share generation/length yet carry different identities, scopes or sensitivities, so a
// cross-request cache would answer one caller with another caller's word frequencies.
function corpusFor(rows){
 const texts=[];for(const {row} of rows.values())texts.push(norm(row.title+'\n'+row.description+'\n'+row.content));
 return {texts,df:new Map()};
}

export async function searchNotes(t,args,limit,postRead=false){
 const config={...DEFAULT_CONFIG,...(t.s.retrievalConfig?{retrieval:t.s.retrievalConfig}:{}),readOnly:true,shadow:false,now:()=>t.now};
 const rows=new Map(),groups=new Map();
 for(const [id] of t.s.notes){const item=noteAt(t,id,false);if(!item)continue;const {r,g}=item;
  if(!['user','shared','project'].includes(r.scope)|| (args.scope&&args.scope!=='all'&&r.scope!=='shared'&&args.scope!==r.scope))continue;
  const sensitive=!!(r.sensitive||g.sensitive),hide=sensitive&&!(t.sensitive&&g.allowSensitive===true);
  const safe=(v,field)=>project(t,v,{kind:'note',id,field})?.text??'';
  const arr=(name)=>hide?[]:(r[name]??[]).map(v=>safe(v,name)).filter(Boolean);
  const row={...r,title:safe(r.title,'title')|| (hide?'[敏感标题]':''),description:hide?'':safe(r.description,'description'),content:hide?'':safe(r.content,'content'),aliases:arr('aliases'),entities:arr('entities'),tags:arr('tags'),sensitive,links:r.links??[],scope:r.scope,source:{harness:r.source?.harness??'unknown'}};
  if(!row.title&&!row.description&&!row.content)continue;
  // This is a policy-projected in-memory view, never a path or a physical shard lookup.
  const name=JSON.stringify([r.scope,r.scope==='project'?r.project:null]);
  const layer=groups.get(name)??{shard:{name,scope:r.scope,...(r.scope==='project'?{project:r.project}:{})},records:new Map()};
  layer.records.set(id,row);groups.set(name,layer);rows.set(id,{row,hide});}
 // The .12 retriever expects the shared overlay last and its authorized rows on the layer.
 // Do not rank per layer: the ordinary retriever computes DF/N over the combined view.
 const layers=[...groups.values()].sort((a,b)=>Number(a.shard.scope==='shared')-Number(b.shard.scope==='shared'));
 const shards=layers.map(l=>l.shard),indexes=new Map(layers.map(({shard,records})=>[shard,ShardIndex.build(shard.name,[...records.values()],0,config,shard)]));
 const store={readRecord:async(shard,id)=>groups.get(shard.name)?.records.get(id),listShards:async()=>shards};
 class SnapshotRetriever extends Retriever {
  shards(){return shards}
  rankAuthored(layers,terms,eligible){for(const layer of layers)layer.records=groups.get(layer.shard.name).records;return super.rankAuthored(layers,terms,eligible)}
 }
 const retriever=new SnapshotRetriever({allowSensitive:t.sensitive===true,config:{...config,sharedDir:undefined},index:{get:async s=>indexes.get(s)},store,getProjectId:()=>t.c.domain,loadSynonyms:()=>t.s.synonyms??new Map()});
 const query=bounded(args.query,2048);
 const result=await retriever.search({query,limit,scope:args.scope??'all',includeArchived:args.include_archived===true,...(t.onCandidates?{_onRetrievalCandidates:t.onCandidates}:{}),...(args.entity?{entity:String(args.entity).toLowerCase()}:{}),...(t.historical?{asOf:t.at}:{}),debug:true});
 const hits=result.results.map(h=>rows.get(h.id)).filter(Boolean);
 // Post-read adjudication uses the authorized ranking, never the legacy refusal.
 if(postRead)return {abstained:false,lowConfidence:false,hits};
 // Evidence attribution over the notes actually returned; rank order is never changed.
 const terms=evidenceTerms(query);
 let evidence={class:'strict_abstain',terms:terms.length,covered:0,coverage:0,specificity:0,phrase:false,link:0,best:null,source:EVIDENCE_SIGNAL};
 if(terms.length&&hits.length){
  const corpus=corpusFor(rows),parts=new Map(result.results.map(h=>[h.id,h.parts??null]));
  let best=null,bestText='';
  for(const entry of hits.slice(0,EVIDENCE_POLICY.inspect)){
   const text=norm(entry.row.title+'\n'+entry.row.description+'\n'+entry.row.content);
   const stats=evidenceStats(terms,corpus.texts,text,corpus.df);
   if(!best||stats.specificity>best.stats.specificity)best={stats,entry},bestText=text;
  }
  const link=best&&best.entry.hide?0:Number(parts.get(best?.entry.row.id)?.link??0);
  const phrase=best?rarePhrase(query,bestText,corpus.texts)!==null:false;
  evidence={...best.stats,phrase,link,best:hits.indexOf(best.entry)+1,source:EVIDENCE_SIGNAL};
  evidence.class=evidenceClass(evidence,{phrase,link});
 }
 // A legacy refusal with candidates is already a confidence downgrade, never high.
 if(result.abstained===true&&hits.length===0)evidence.class='strict_abstain';
 else if(result.abstained===true&&evidence.class==='nonempty_evidence')evidence.class='low_confidence';
 const abstained=evidence.class!=='nonempty_evidence';
 const kept=evidence.class==='strict_abstain'?[]:hits;
 return {abstained,lowConfidence:abstained&&kept.length>0,evidence,hits:kept};
}
