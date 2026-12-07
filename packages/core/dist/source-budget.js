import {bounded,material} from './source-policy.js';
const exhausted=JSON.stringify({status:'budget_exhausted',next:{action:'stop',parameters:{},reason:'budget_exhausted'}});
export function makeQuestion(){return {chars:0,bytes:0,windows:0,meter:{frames:0,input:0,output:0},elapsed:0,fallback:false,tail:Promise.resolve()}}
// Internal routing marker; Symbols are never serialized to the model.
export const primaryCount=Symbol('targets');
// Keep whole targets before neighbours. If the targets themselves do not fit,
// choose the largest fair prefix using the actual output predicate, not a fixed cut.
export function packEvidence(obj,accept){if(!obj.sources?.length||accept(obj))return obj;
 const rows=obj.sources,n=Math.min(rows.length,obj[primaryCount]??rows.length),base={...obj,status:'partial',truncated:true};let saved=[];
 const cut=(r,cap)=>{if(r.text.length<=cap)return r;const text=bounded(r.text,cap);return {...r,text,returnedChars:text.length,truncated:true,sourceStatus:r.sourceStatus==='redacted_partial'?'redacted_partial':'partial'}};
 const make=(a,b)=>({...base,sources:[...a,...b]});const group=(a,b)=>{if(accept(make(a,b)))return b;let lo=1,hi=Math.max(...b.map(r=>r.text.length)),best=[];while(lo<=hi){const mid=Math.floor((lo+hi)/2),part=b.map(r=>cut(r,mid));if(accept(make(a,part))){best=part.filter(r=>r.text.length);lo=mid+1}else hi=mid-1}return best};
 for(let count=n;count>0&&!saved.length;count--)saved=group([],rows.slice(0,count));if(!saved.length)return {...base,sources:[]};
 if(saved.length===n&&!saved.some((r,i)=>r.text.length<rows[i].text.length))for(const r of rows.slice(n)){const x=group(saved,[r]);if(!x.length)break;saved.push(...x);if(x[0].truncated)break}
 return {...base,[primaryCount]:Math.min(n,saved.length),sources:saved};}
// Conservative byte-token upper bound for byte-fallback BPE (including cl100k):
// each ordinary token consumes >=1 UTF-8 byte; count the entire exact JSON string.
export function render(obj,q,isNote,v3=false,onPack){const maxChars=isNote?Math.min(v3?32768:4500,(v3?131072:5500)-q.chars):Infinity,maxBytes=Math.min(v3?32768:8000,(v3?131072:12000)-q.bytes);
 // A snippet may still be useful, but a further archive read needs a free window.
 if(q.windows>=4&&obj.next?.action==='read_sources')obj={...obj,next:{action:'stop',parameters:{},reason:'resource_limit'}};
 const fits=s=>s.length<=maxChars&&Buffer.byteLength(s)<=maxBytes;
 if(obj.sources?.length)obj=packEvidence(obj,x=>fits(JSON.stringify(x)));
 const list=obj.results;let s=JSON.stringify(obj);
 if(!fits(s)&&list?.length){obj.truncated=true;obj.status='partial';
  // Preserve targets first. Source rows are target-first, neighbours last.
  for(const field of ['summary','description','snippet','text','title']){
   for(let cap=384;cap>=24&&!fits(s);cap=Math.floor(cap/2)){for(const row of list){if(typeof row[field]!=='string'||row[field].length<=cap)continue;row[field]=bounded(row[field],cap);row.truncated=true;if(field==='text'){row.returnedChars=row.text.length;if(row.sourceStatus==='ok')row.sourceStatus='partial'}}s=JSON.stringify(obj)}}
  while(!fits(s)&&list.length){list.pop();if(obj.next?.parameters?.handles){const set=new Set(list.flatMap(r=>r.handles??(r.handle?[r.handle]:[])));obj.next.parameters.handles=obj.next.parameters.handles.filter(h=>set.has(h));if(!obj.next.parameters.handles.length)obj.next={action:'stop',parameters:{},reason:'budget_exhausted'}}s=JSON.stringify(obj)}
 }
 if(!fits(s)){const closed=v3?JSON.stringify({status:'budget_exhausted',evidenceDecision:'unverifiable',verification:'目前无法核实',next:{action:'stop',parameters:{},reason:'budget_exhausted'}}):exhausted;s=fits(closed)?closed:fits(exhausted)?exhausted:'';}
 if(isNote)q.chars+=s.length;q.bytes+=material(s).tokenUpperBound;
 if(onPack)try{onPack(s ? (JSON.parse(s).results??[]).map(r=>r.id) : [])}catch{}
 return s}
