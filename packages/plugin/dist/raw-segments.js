import {createHash} from 'node:crypto';
import {resolveQueryTimeWindow,textMatchesWindowDates} from './search-note-dates.js';

const STOP = new Set('a an the and or but if of to in on at for with is are was were be how what when where who why which i you he she it we they my your our their did do does can could please tell me about summarize summary'.split(' '));
const FRAME = /[我你他她的是了吗呢么怎哪什多少请这那过]/u;
const UNIT = 'mm|cm|km|kg|mg|gb|mb|kwh|ms|ml|usd|cny|hz|g|m|s|h|l|%|百分点|毫升|千克|公斤|毫米|厘米|公里|小时|元|块钱|件|支|台|套|人|米|天|周';
const EXACT = new RegExp(String.raw`(?<![a-z0-9_.-])(?:\d{4}-\d{2}-\d{2}|[a-z]+[a-z0-9]*(?:[-_./][a-z0-9]+)+|[a-z]+\d+[a-z0-9]*|\d+(?:\.\d+)?\s*(?:` + UNIT + String.raw`))(?![a-z0-9_-]|\.[a-z0-9])`,'gu');
const DATE = /\d{4}(?:-\d{2}-\d{2}|年\d{1,2}月\d{1,2}[日号])|\d{1,2}月\d{1,2}[日号]/u;
const NUM = new RegExp(String.raw`(?:\d+(?:\.\d+)?|[零〇一二两三四五六七八九十百千]+)\s*(?:` + UNIT + String.raw`)(?![a-z0-9])`,'iu');
const WHEN = /何时|什么时候|日期|时间|截止|几[日号月]|\b(?:when|date|deadline)\b/iu;
const HOW = /多少|数[量值]|几个|金额|库存|容量|时长|报价|标价|校准值|\b(?:how (?:many|much|long)|quantity|amount|price)\b/iu;
const ATTR = /价格|标价|售价|预算|库存|数量|编号|校准|尺寸|型号|例外|承诺|交付|决定|偏好|原因|状态|截止|\b(?:price|cost|budget|quantity|size|name|status|decision|reason|exception|promise|calibration|deadline)\b/giu;
const QUALIFIER = /但是|不过|除非|仅当|例外|不适用|条件是|以上不|否则|其中|\b(?:unless|except|only if|however|provided that|but not)\b/iu;
export const PREFIX_ONLY = '来源仅余前缀，尾部未知';
export const DISPLAY_SLICE = '展示片段，可按坐标续取';
const norm = s => s.normalize('NFKC').toLowerCase();

export function literalTerms(s) {
  s=norm(s);
  const exact=new Set([...s.matchAll(EXACT)].map(m=>m[0].replace(/\s+/gu,'')));
  const words=new Set(), topics=new Set();
  for (const [w] of s.matchAll(/[a-z]+|\d+(?:\.\d+)?|\p{Script=Han}+/gu)) {
    if (/^[a-z0-9]/u.test(w)) {
      if (!STOP.has(w)&&w.length>1) { words.add(w); if (/^[a-z]/u.test(w)) topics.add(w); }
    } else {
      const cp=[...w];
      if (cp.length===1&&!FRAME.test(w)) words.add(w);
      for (let i=1;i<cp.length;i++) {
        const t=cp[i-1]+cp[i]; words.add(t);
        if (!FRAME.test(t)) topics.add(t);
      }
    }
  }
  return {exact,words,topics};
}
export function intentOf(query) {
  const attrs=new Set([...norm(query).matchAll(ATTR)].map(m=>m[0]));
  const literal=literalTerms(query);
  const aggregate=/总结|概述|汇总|盘点|梳理|分别|有哪些|哪几|历次|所有|\b(?:summari[sz]e|overview|list all|across|compare)\b/iu.test(query);
  return {...literal,attrs,aggregate,when:WHEN.test(query)||DATE.test(query),how:HOW.test(query)||NUM.test(query),
    direct:/原话|原文|逐字|原句|措辞|承诺|\b(?:verbatim|exact wording|promis\w*)\b/iu.test(query)||WHEN.test(query)||HOW.test(query)||NUM.test(query)||literal.exact.size>0};
}
export function slotKeys(intent,text,spoken) {
  const actual=literalTerms(text),s=norm(text),keys=new Set();
  for (const t of intent.exact) if (actual.exact.has(t)) keys.add('subject:'+t);
  for (const t of intent.topics) if (actual.topics.has(t)&&!intent.attrs.has(t)) keys.add('subject:'+t);
  for (const attr of intent.attrs) if (s.includes(attr)) keys.add('attribute:'+attr);
  if (keys.size&&intent.when&&(DATE.test(s)||spoken)) keys.add(DATE.test(s)?'time:content':'time:spoken');
  if (keys.size&&intent.how&&NUM.test(s)) keys.add('quantity:typed');
  return keys;
}

export function safeOffset(text,i) {
  return i>0&&i<text.length&&/[\uD800-\uDBFF]/u.test(text[i-1])&&/[\uDC00-\uDFFF]/u.test(text[i])?i-1:i;
}
// Primary spans cover the entire sanitized utterance; display bounds may overlap.
export function spansOf(text) {
  const han=/\p{Script=Han}/u.test(text),target=han?240:680,ceiling=han?360:1100;
  const breaks=[...new Set([0,...[...text.matchAll(/[。！？!?；;\n]+|\.(?=\s|$)/gu)].map(m=>m.index+m[0].length),text.length])];
  const boundaries=new Set(breaks),words=han?[]:[...text.matchAll(/\S+/gu)];
  const wordEnd=i=>words[i]?words[i].index+words[i][0].length:Infinity;
  const spans=[]; let cursor=0,b=1,w=0;
  while (cursor<text.length) {
    while (w<words.length&&words[w].index<cursor) w++;
    const cap=Math.min(text.length,cursor+ceiling,wordEnd(w+159));
    const aim=Math.min(cap,wordEnd(w+99),cursor+target);
    while (breaks[b]<=aim) b++;
    let end=breaks[b-1];
    if (cap===text.length) end=cap;
    else if (end-cursor<target*0.65) end=breaks[b]<=cap?breaks[b]:cap;
    if (end===cap&&cap<text.length&&!han) {
      const i=text.lastIndexOf(' ',cap-1);
      if (i>cursor) end=i+1;
    }
    end=safeOffset(text,end);
    if (end<=cursor) end=safeOffset(text,Math.min(text.length,cursor+2));
    const prior=text.slice(Math.max(0,cursor-100),cursor),next=text.slice(end,end+105);
    const showStart=cursor&&(!boundaries.has(cursor)||QUALIFIER.test(prior))?safeOffset(text,Math.max(0,cursor-90)):cursor;
    const showEnd=end<text.length&&(!boundaries.has(end)||QUALIFIER.test(next))?safeOffset(text,Math.min(text.length,end+100)):end;
    spans.push({start:cursor,end,showStart,showEnd}); cursor=end;
  }
  return spans;
}
export function buildSpanIndex(rows) {
  const postings=new Map(),docs=[];
  for (const row of rows) for (const part of spansOf(row.text)) {
    // Boundary context can carry a split identifier or negation, but never a different turn.
    const {words,exact}=literalTerms(row.text.slice(part.showStart,part.showEnd));
    const terms=new Set([...words,...[...exact].map(t=>'='+t)]),i=docs.length;
    docs.push({seq:row.seq,...part,len:terms.size});
    for (const t of terms) {
      if (!postings.has(t)) postings.set(t,[]);
      postings.get(t).push(i);
    }
  }
  return {postings,docs};
}
export function visibleRows(rows,latest) {
  const prefix=new Map(); let last=-Infinity;
  if (!Number.isFinite(latest)) return prefix;
  for (const row of rows) {
    if (!Number.isFinite(row.ms)||row.ms>latest||row.ms<last) break;
    last=row.ms; prefix.set(row.seq,row);
  }
  return prefix;
}
export function versionOf(row) {
  return createHash('sha256').update(JSON.stringify([row.role,row.ms,row.text,row.prefixOnly])).digest('hex').slice(0,24);
}
// The legal time prefix bounds both matching postings and DF/length statistics.
export function rankSegments(sessions,query,latest,k=30) {
  const intent=intentOf(query),terms=[...intent.words,...[...intent.exact].map(t=>'='+t)];
  const timeWindow=resolveQueryTimeWindow(query,latest);
  const data=sessions.map(s=>({...s,visible:visibleRows(s.rows,latest)}));
  const matches=new Map(); let count=0,total=0;
  for (const s of data) {
    for (const d of s.spans.docs) if (s.visible.has(d.seq)) {count++;total+=d.len;}
    for (const t of terms) for (const i of s.spans.postings.get(t)??[]) {
      if (!s.visible.has(s.spans.docs[i].seq)) continue;
      if (!matches.has(t)) matches.set(t,[]);
      matches.get(t).push([s,i]);
    }
  }
  const avg=total/count||1,byDoc=new Map();
  for (const [t,list] of matches) {
    const idf=Math.log1p((count-list.length+0.5)/(list.length+0.5));
    for (const [s,i] of list) {
      const d=s.spans.docs[i],key=s.session+':'+i,row=s.visible.get(d.seq);
      const c=byDoc.get(key)??{session:s.session,row,part:d,score:0,topical:0,exact:0};
      c.score+=idf*(t[0]==='='?6:intent.topics.has(t)?1:0.18)*2.2/(1+1.2*(0.25+0.75*d.len/avg));
      if (t[0]==='=') c.exact++;
      if (intent.topics.has(t)) c.topical++;
      byDoc.set(key,c);
    }
  }
  const role=/助手|你承诺|你答应|\bassistant\b|\byou promised\b/iu.test(query)?'assistant':'user';
  const temporalMult=c=>{
    if (!timeWindow) return 1;
    const slice=c.row.text.slice(c.part.showStart,c.part.showEnd);
    if (textMatchesWindowDates(slice,timeWindow,latest)) return 1.35;
    if (timeWindow.kind!=='future'&&Number.isFinite(c.row.ms)&&c.row.ms>=timeWindow.from&&c.row.ms<=timeWindow.to) return 1.25;
    return 1;
  };
  const sorted=[...byDoc.values()].filter(c=>c.exact||c.topical).map(c=>({...c,score:c.score*(c.row.role===role?1.3:1)*temporalMult(c)}))
    .sort((a,b)=>b.exact-a.exact||b.score-a.score||b.row.ms-a.row.ms||a.session.localeCompare(b.session)||a.row.seq-b.row.seq||a.part.start-b.part.start);
  const picked=new Map();
  for (const c of sorted) {
    const key=c.session+':'+c.row.seq;
    if (!picked.has(key)) picked.set(key,c);
    if (picked.size===k) break;
  }
  return [...picked.values()];
}
