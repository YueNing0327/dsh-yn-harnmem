// Bound the total number of changed Unicode code points, counting both sides.
const CHANGE_LIMIT = 128;
const words = new Intl.Segmenter('en', {granularity: 'word'});
const tokenize = text => Array.from(words.segment(text), part => part.segment);

// Bounded Myers alignment. Matching tokens keep their exact spelling and bytes.
function matches(a, b) {
  let previous = new Map([[1, 0]]);
  const trace = [];
  for (let depth = 0; depth <= CHANGE_LIMIT; depth++) {
    const next = new Map();
    for (let k = -depth; k <= depth; k += 2) {
      const down = k === -depth || (k !== depth && previous.get(k - 1) < previous.get(k + 1));
      let x = down ? previous.get(k + 1) : previous.get(k - 1) + 1;
      let y = x - k;
      while (x < a.length && y < b.length && a[x] === b[y]) { x++; y++; }
      next.set(k, x);
      if (x === a.length && y === b.length) {
        const pairs = [];
        for (let d = depth; d > 0; d--) {
          const frontier = trace[d - 1], diagonal = x - y;
          const stepDown = diagonal === -d || (diagonal !== d && frontier.get(diagonal - 1) < frontier.get(diagonal + 1));
          const prevK = diagonal + (stepDown ? 1 : -1);
          const px = frontier.get(prevK), py = px - prevK;
          while (x > px && y > py) pairs.push([--x, --y]);
          x = px; y = py;
        }
        while (x > 0 && y > 0) pairs.push([--x, --y]);
        return pairs.reverse();
      }
    }
    trace.push(next);
    previous = next;
  }
  return null;
}

export function correctionDiff(original, proposed, quote, evidence = [quote]) {
  if (original === proposed) return {code:'NO_CHANGE'};
  const a = tokenize(original), b = tokenize(proposed);
  const aligned = matches(a,b);
  if (!aligned) return {code:'SPAN_LIMIT'};
  let i=0, j=0, sourceAt=0, targetAt=0, cost=0;
  const spans=[];
  for (const [ai,bj] of [...aligned,[a.length,b.length]]) {
    if (ai > i || bj > j) {
      const before=a.slice(i,ai).join(''), after=b.slice(j,bj).join('');
      if (!before || !after) return {code:'UNPAIRED_INSERT_DELETE'};
      // An unmatched deletion can hide a lost qualifier, even alongside a supported replacement.
      const lexical = text => Array.from(words.segment(text)).filter(p=>p.isWordLike).length;
      if (!lexical(before) || !lexical(after) || lexical(before)>lexical(after)) return {code:'SCOPE_DELETION'};
      cost += [...before].length + [...after].length;
      if (cost > CHANGE_LIMIT) return {code:'SPAN_LIMIT'};
      if (!evidence.some(text=>text.includes(after)) || evidence.some(text=>text.includes(before))) return {code:'QUOTE_SPAN'};
      spans.push({before,after,start:sourceAt,end:sourceAt+before.length,targetStart:targetAt,targetEnd:targetAt+after.length});
      sourceAt+=before.length;targetAt+=after.length;
    }
    if(ai<a.length){sourceAt+=a[ai].length;targetAt+=b[bj].length;}
    i=ai+1;j=bj+1;
  }
  let rebuilt='',edge=0;
  for(const [index,s] of spans.entries()){
    if(index && s.start<=edge)return {code:'OVERLAPPING_OR_ADJACENT'};
    rebuilt+=original.slice(edge,s.start)+s.after;edge=s.end;
  }
  if(!Buffer.from(rebuilt+original.slice(edge)).equals(Buffer.from(proposed))) return {code:'OUTSIDE_BYTES'};
  return {spans};
}
