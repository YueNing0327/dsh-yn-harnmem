import {sourceKey,SEARCH_WIRE_BYTES} from './search-fallback.js';
import {intentOf,slotKeys,safeOffset} from './raw-segments.js';
import {renderRawSpan} from './raw-channel.js';
import {resolveQueryTimeWindow,textMatchesWindowDates,noteExpiryAffinity} from './search-note-dates.js';

const bytes=Buffer.byteLength;
const keyOf=ref=>ref&&typeof ref.session==='string'&&ref.session.length&&Number.isSafeInteger(ref.seq)&&ref.seq>=0?sourceKey(ref.session,ref.seq):null;
const coordinates=note=>[...new Set((note.evidenceRefs??[]).map(keyOf).filter(Boolean))].sort();
const vote=rank=>1/(48+rank);
const textFor=note=>[note.title,note.description,note.snippet].filter(Boolean).join('\n');
const fresh=(keys,covered)=>[...keys].reduce((n,key)=>n+(covered.has(key)?0:key.startsWith('subject:')?0.25:1),0);

const EXCEPTION_OBJECT=/(?:条款|规则|限制|资格|范围|政策|承诺|义务|费用|要求|期限|\b(?:rules?|terms?|restrictions?|requirements?|eligibility|polic(?:y|ies)|obligations?|fees?|deadlines?|promises?)\b)/iu;
const EXCEPTION_CONDITION=/(?:除非.{1,80}|仅当.{1,80}|.{1,80}不适用|.{1,80}予以豁免|取消.{1,80}|\b(?:unless|except when|except if|only if|provided that)\s+\S|\b(?:does|do|will)\s+not\s+apply\b|\b(?:is|are|was|were)\s+(?:waived|exempt(?:ed)?|cancelled|canceled)\b|\b(?:waive|waives|cancel|cancels|exempt|exempts)\s+(?:the|this|that|these|those)\s+\S)/iu;
const concreteException=text=>text.split(/[。！？!?；;\n]+|\.(?=\s|$)/u).some(s=>EXCEPTION_OBJECT.test(s)&&EXCEPTION_CONDITION.test(s));

export function fuseCandidates(notes,raw,intent,latest,query,onOmit) {
  const timeWindow=Number.isFinite(latest)&&typeof query==='string'?resolveQueryTimeWindow(query,latest):null;
  const events=new Map();
  // Count qualifying sentences per matched turn before filling the wire. A rare
  // exception in the tail can outrank repeated matches at the start of the turn.
  const qualifiers = new Map(), frequency = new Map();
  for (const hit of raw) {
    const sentences = new Map();
    for (const m of hit.row.text.matchAll(/[^。！？!?；;\n]+?(?:[。！？!?；;]|\.(?=\s|$)|(?=\n|$))/gu)) {
      if (concreteException(m[0]))
        sentences.set(m[0], {showStart:m.index, showEnd:m.index+m[0].length});
    }
    qualifiers.set(hit,sentences);
    for (const sentence of sentences.keys()) frequency.set(sentence,(frequency.get(sentence)??0)+1);
  }
  const add=(key,side,item,rank)=>{
    let e=events.get(key);
    if(!e){e={key,note:null,raw:null,score:0};events.set(key,e);}
    if(!e[side])e[side]={item,rank};
    else onOmit?.(side,item,'PACK_DUPLICATE_SOURCE');
  };
  notes.forEach((note,i)=>{
    if(Number.isFinite(latest)&&!note.historical&&note.validTo!=null&&note.validTo<=latest){onOmit?.('note',note,'PACK_EXPIRED');return;}
    const refs=note.sensitive?[]:coordinates(note);
    // A multi-ref summary is a directory, not proof that all its turns describe one event.
    const key=refs.length===1?refs[0]:refs.length?'summary:'+JSON.stringify(refs):'note:'+note.id;
    add(key,'note',note,i+1);
  });
  raw.forEach((hit,i)=>{
    const rare=[...qualifiers.get(hit)].find(([sentence])=>frequency.get(sentence)===1);
    const focus=rare && raw.length>1 ? {...hit,part:{...hit.part,...rare[1]},exception:true} : hit;
    add(sourceKey(hit.session,hit.row.seq),'raw',focus,i+1);
  });
  for(const e of events.values()){
    const nr=e.note?vote(e.note.rank):0,rr=e.raw?vote(e.raw.rank):0;
    // Two rankings, equal weight. A copied summary of the same turn cannot add a second main vote.
    let temporalBonus=0;
    if(e.note){
      const noteText=[textFor(e.note.item),e.note.item.content].filter(Boolean).join('\n');
      e.note.keys=slotKeys(intent,textFor(e.note.item));
      if(Number.isFinite(latest)){
        temporalBonus=Math.max(temporalBonus,noteExpiryAffinity(e.note.item.validTo,latest));
        if(timeWindow){
          const validHit=e.note.item.validTo!=null&&e.note.item.validTo>=timeWindow.from&&e.note.item.validTo<=timeWindow.to;
          if(validHit||textMatchesWindowDates(noteText,timeWindow,latest))temporalBonus=Math.max(temporalBonus,0.008);
          else if(timeWindow.kind!=='future'&&Number.isFinite(e.note.item.updated)&&e.note.item.updated>=timeWindow.from&&e.note.item.updated<=timeWindow.to)temporalBonus=Math.max(temporalBonus,0.003);
        }
      }
    }
    if(e.raw){
      const {row,part}=e.raw.item;
      const slice=row.text.slice(part.showStart,part.showEnd);
      e.raw.keys=slotKeys(intent,slice,row.ms);
      if(timeWindow){
        if(textMatchesWindowDates(slice,timeWindow,latest))temporalBonus=Math.max(temporalBonus,0.008);
        else if(timeWindow.kind!=='future'&&Number.isFinite(row.ms)&&row.ms>=timeWindow.from&&row.ms<=timeWindow.to)temporalBonus=Math.max(temporalBonus,0.005);
      }
    }
    e.score=nr+rr-(nr&&rr?Math.min(nr,rr):0)+temporalBonus;
  }
  return [...events.values()];
}
const capText=(text,n)=>typeof text==='string'&&text.length>n?safeClip(text,n):text;
const safeClip=(text,n)=>n?text.slice(0,safeOffset(text,n-1))+'…':undefined;
function noteRow(hit,limit){
  if(hit.sensitive&&!('description' in hit))return {id:hit.id,title:capText(hit.title,100),sensitive:true,summaryLabel:'[摘要·原文不可读]'};
  return {id:hit.id,type:hit.type,pool:hit.pool,scope:hit.scope,title:capText(hit.title,120),description:capText(hit.description,100),
    snippet:limit?capText(hit.content?.replace(/\s+/gu,' ').trim()||hit.snippet,limit):undefined,
    ...(hit.sensitive?{sensitive:true}:{}),...(hit.pinned?{pinned:true}:{}),...(hit.status&&hit.status!=='active'?{status:hit.status}:{}),
    ...(hit.historical?{historical:true}:{}),summaryLabel:'[摘要·原文不可读]'};
}
const rankOf=c=>c.event[c.side].rank;
const bias=(side,intent)=>side==='raw'?(intent.aggregate?-1:1):(intent.aggregate?1:0);
// The only global limit is the actual serialized wire. Per-lane starting grants are soft.
export function packCandidates(result,raw,{query,latest,readTool,requestedLimit,budget,reserve=800,onPackOmit}) {
  const intent=intentOf(query),events=fuseCandidates(result.results,raw,intent,latest,query,onPackOmit),grants={note:intent.aggregate?4400:2800,raw:intent.aggregate?2000:3600,coord:800};
  const view={query:capText(query,360),total:result.total,results:[],hint:'仅显示当前获准且可核查的候选；缺项不代表从未说过。'};
  if(result.lowConfidence)view.lowConfidence=true;
  if(result.abstained)view.abstained=true;
  const snippets=[],locators=[],shown=new Set(),covered=new Set(),used={note:0,raw:0,coord:0},rawKeys=new Set(),rawSessions=new Set();
  const noteLimit=Math.max(1,Math.min(20,Math.trunc(requestedLimit)||8));
  const rawLimit=intent.aggregate?10:8;
  const serialize=()=>JSON.stringify({...view,...(snippets.length?{rawEvidence:snippets.join('\n\n'),rawCoordinates:locators,abstained:undefined,lowConfidence:undefined}:{}),
    ...(view.results.length?{readNote:readTool+'(id)'}:{})});
  const cost=(field,next,old)=>bytes(JSON.stringify({[field]:next}))-(old===undefined?0:bytes(JSON.stringify({[field]:old})));
  const choice=(e)=>{
    if(shown.has(e.key))return [];
    return ['note','raw'].filter(side=>e[side]&&(side==='note'?view.results.length<noteLimit:snippets.length<rawLimit)).map(side=>({event:e,side,newSlots:fresh(e[side].keys,covered)}));
  };
  const compare=(a,b)=>{
    const priority=c=>c.side==='raw' && c.event.raw.item.exception ? 1 : 0;
    const aStrong=rankOf(a)===1&&a.side===(intent.direct&&!intent.aggregate?'raw':'note');
    const bStrong=rankOf(b)===1&&b.side===(intent.direct&&!intent.aggregate?'raw':'note');
    if(!shown.size&&aStrong!==bStrong&&(!intent.direct||intent.aggregate))return Number(bStrong)-Number(aStrong);
    if(a.event===b.event){
      if(intent.direct&&!intent.aggregate)return Number(b.side==='raw')-Number(a.side==='raw');
      if(intent.aggregate&&a.newSlots===b.newSlots)return Number(b.side==='note')-Number(a.side==='note');
    }
    return b.newSlots-a.newSlots||(b.event.score+priority(b)*0.0002)-(a.event.score+priority(a)*0.0002)||bias(b.side,intent)-bias(a.side,intent)||rankOf(a)-rankOf(b);
  };
  function attempt(c,strict){
    const {side,event}=c,item=event[side].item;
    if(side==='raw'){
      const span=renderRawSpan(item,latest,readTool),n=snippets.length+1;
      const text='['+n+' '+(item.row.role==='user'?'用户':'助手')+'] '+span.body;
      const locator='['+n+'] '+span.coord;
      const bodyCost=cost('rawEvidence',[...snippets,text].join('\n\n'),snippets.length?snippets.join('\n\n'):undefined);
      const coordCost=cost('rawCoordinates',[...locators,locator],locators.length?locators:undefined);
      if(strict&&(used.raw+bodyCost>grants.raw||used.coord+coordCost>grants.coord))return false;
      snippets.push(text);locators.push(locator);
      if(bytes(serialize())>SEARCH_WIRE_BYTES-reserve){snippets.pop();locators.pop();return false;}
      used.raw+=bodyCost;used.coord+=coordCost;rawKeys.add(event.key);rawSessions.add(item.session);
    }else{
      const initial=budget>0?Math.min(640,Math.max(0,budget)):400;
      let fits=false;
      for(const limit of [...new Set([initial,Math.min(initial,256),Math.min(initial,96),0])]){
        const row=noteRow(item,limit),delta=bytes(JSON.stringify(row))+1;
        if(strict&&used.note+delta>grants.note)continue;
        view.results.push(row);
        if(bytes(serialize())<=SEARCH_WIRE_BYTES-reserve){used.note+=delta;fits=true;break;}
        view.results.pop();
      }
      if(!fits)return false;
    }
    shown.add(event.key);
    for(const k of event[side].keys)covered.add(k);
    return true;
  }
  for(const strict of [true,false]){
    while(true){
      const candidates=events.flatMap(choice).sort(compare);
      if(!candidates.some(c=>attempt(c,strict)))break;
    }
  }
  if(onPackOmit)for(const event of events)for(const side of ['note','raw']){
    const item=event[side]?.item;
    if(!item || (side==='note'?view.results.some(row=>row.id===item.id):rawKeys.has(event.key)))continue;
    const full=side==='note'?view.results.length>=noteLimit:snippets.length>=rawLimit;
    onPackOmit(side,item,shown.has(event.key)?'PACK_ALTERNATE_SOURCE':full?'PACK_LANE_LIMIT':'PACK_WIRE_BUDGET');
  }
  return {wire:serialize(),rawKeys,rawSessions};
}
