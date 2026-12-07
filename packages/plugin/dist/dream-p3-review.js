const sentences=new Intl.Segmenter('en',{granularity:'sentence'});
function marked(text,spans,target){
  const out=[];
  for(const {index:start,segment} of sentences.segment(text)){
    const end=start+segment.length;
    const local=spans.map(s=>target?[s.targetStart,s.targetEnd]:[s.start,s.end]).filter(([a,b])=>a<end&&b>start);
    if(!local.length)continue;
    let pos=start,sentence='';
    for(const [left,right] of local){const a=Math.max(left,start),b=Math.min(right,end);sentence+=text.slice(pos,a)+'⟦'+text.slice(a,b)+'⟧';pos=b;}
    out.push(sentence+text.slice(pos,end));
  }
  return out;
}
export function sentenceReview(original,proposed,diff){
  let spans=diff.spans;
  if(!spans){let pos=original.indexOf(diff.before);
    while(pos>=0 && original.slice(0,pos)+diff.after+original.slice(pos+diff.before.length)!==proposed)pos=original.indexOf(diff.before,pos+1);
    if(pos<0)throw Error('REVIEW_ALIGNMENT');
    spans=[{start:pos,end:pos+diff.before.length,targetStart:pos,targetEnd:pos+diff.after.length}];
  }
  return {beforeSentences:marked(original,spans,false),afterSentences:marked(proposed,spans,true)};
}
