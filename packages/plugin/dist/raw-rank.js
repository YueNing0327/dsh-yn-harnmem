// Visible utterances only. Never index request payloads, results, reasoning, or system prompts.
import { redactRawText } from './redaction.js';
const HEADER = /^(?:> ?)*## HarnMem memory \(cross-harness; stable snapshot\)[^\r\n]*(?:[\s\S]*?^(?:> ?)*<!-- SSOT: ~\/\.harnmem\.[\s\S]*?-->|[\s\S]*$)/gmi;
const STOP = new Set('a an the and or but if then of to in on at for with is are was were be been being do does did how what when where who why which i you he she it we they me my your his her its our their this that these those'.split(' '));
function textOnly(v) {
  if (typeof v === 'string') return v;
  if (!Array.isArray(v)) return '';
  return v.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('\n');
}
function stamp(t) {
  if (typeof t === 'number' && Number.isFinite(t) && Math.abs(t)<8640000000000000) return new Date(t).toISOString();
  return typeof t==='string' && /^[0-9A-Za-z:+.,() /_-]{1,80}$/.test(t) ? t : '?';
}
export function projectMessages(events) {
  const rows=[];
  for(const e of events) {
    if (!Number.isSafeInteger(e?.seq) || e.seq<0 || !['user/message','assistant/message'].includes(e.type)) continue;
    const role=e.type.split('/')[0], d=e.data??{};
    if ((d.source?.kind && role==='user' && d.source.kind!=='user') || (d.role && d.role!==role) || (d.message?.role && d.message.role!==role)) continue;
    const body = d.message?.content ?? d.content;
    const time=stamp(e.time??e.ts??d.message?.timestamp);
    const ms=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/u.test(time)?Date.parse(time):NaN;
    const text=redactRawText(textOnly(body).replace(HEADER,'').trim());
    if(text) rows.push({seq:e.seq,role,time,ms,text,prefixOnly:d.sourceBodyComplete===false});
    // Even an empty visible message can close the historical prefix.
    else rows.push({seq:e.seq,role,time,ms,text:'',prefixOnly:false});
  }
  return rows;
}
function tokens(s) {
  const out=[];
  const words = s.toLowerCase().match(/[a-z0-9]+|[\p{Script=Han}]+/gu) ?? [];
  for (const t of words) {
    if(t.charCodeAt(0)<128) { if(t.length>1&&!STOP.has(t)) out.push(t); }
    else {const chars=Array.from(t); if(chars.length===1)out.push(t);else for(let i=1;i<chars.length;i++)out.push(chars[i-1]+chars[i]);}
  } return out;
}
// Greedy paragraph chunks with exact message/UTF-16 offsets. Neighbours are not hits.
function chunks(rows) {
  const out=[];let buf=[],n=0;
  const flush=()=>{if(buf.length)out.push(buf);buf=[];n=0;};
  for(const row of rows) {
    const prefix=row.role==='user'?'用户: ':'助手: ', source=prefix+row.text;
    function part(a,b){return {seq:row.seq,start:Math.max(0,a-prefix.length),end:Math.max(0,b-prefix.length)};}
    for (const match of source.matchAll(/(?:[^\n]|\n(?!\n))+/g)) {
      const p=match[0].trim();if(!p)continue;
      const a=match.index+match[0].indexOf(p);
      if(n && n+2+p.length>1200)flush();
      if(p.length>1200){for(let i=0;i<p.length;){let j=Math.min(i+1200,p.length);if(j<p.length && /[\uD800-\uDBFF]/.test(p[j-1]))j--;out.push([part(a+i,a+j)]);i=j;}continue;}
      n+=(n?2:0)+p.length;buf.push(part(a,a+p.length));
    }
  }
  flush();return out;
}
export function buildRawIndex(sessions) {
  const docs=[],postings=new Map(),rowsBySession=new Map();let total=0;
  for(const {session,rows} of sessions){
    const messages=new Map(rows.map(r=>[r.seq,r]));rowsBySession.set(session,messages);
    for(const parts of chunks(rows)){
      const i=docs.length,first=messages.get(parts[0].seq);
      const ts=tokens([first.time,...parts.map(p=>messages.get(p.seq).text.slice(p.start,p.end))].join(' '));
      const tf=new Map();for(const t of ts)tf.set(t,(tf.get(t)??0)+1);
      docs.push({session,parts,len:ts.length});total+=ts.length;
      for(const [t,f] of tf){let post=postings.get(t);if(!post)postings.set(t,post=[]);post.push([i,f]);}
    }
  }
  return {docs,postings,rowsBySession,avg:total/docs.length||1};
}
export function rankRaw(index,query,k=8,eligible=()=>true){
  const scores=new Map(),{docs,postings,avg}=index;
  for(const t of new Set(tokens(query))){const post=postings.get(t);if(!post)continue;
    const idf=Math.log1p((docs.length-post.length+0.5)/(post.length+0.5));
    for(const [i,f] of post)scores.set(i,(scores.get(i)??0)+idf*f*2.2/(f+1.2*(0.25+0.75*docs[i].len/avg)));
  }
  return [...scores].filter(([i])=>eligible(docs[i])).sort((a,b)=>b[1]-a[1]||a[0]-b[0]).slice(0,k).map(([i,score])=>({...docs[i],score}));
}
