/** Core policy for ordinary text. Encoded argument handling is opt-in. */
import { redactText, credentialField, redactedEntries } from '@harnmem/core';
const MASK = '[已脱敏]';
export function redactRawText(text) {
  if (typeof text !== 'string') throw new TypeError('redactRawText expects string');
  return redactText(text);
}
function credentialValue(key, value) {
  if (credentialField(key,value)) return MASK;
  return redactRawText(value);
}
// JSON source scanner. It records byte spans so only changed tokens are
// rewritten: whitespace, punctuation, number spellings and untouched escapes
// survive a redaction byte-for-byte. JSON.parse() has already accepted the text.
function parseJsonSource(text) {
  let i = 0;
  const space = () => { while (i < text.length && (text[i]===' '||text[i]==='\t'||text[i]==='\n'||text[i]==='\r')) i += 1; };
  const string = () => {
    const start = i;
    i += 1;
    while (i < text.length) {
      if (text[i] === '\\') { i += 2; continue; }
      if (text[i] === '"') { i += 1; return {kind:'string', start, end:i, raw:text.slice(start,i)}; }
      i += 1;
    }
    throw Error('unterminated JSON string');
  };
  const value = () => {
    space();
    const start = i;
    if (text[i] === '{') {
      i += 1;
      const entries = [];
      space();
      if (text[i] === '}') { i += 1; return {kind:'object', start, end:i, entries}; }
      for (;;) {
        space();
        const key = string();
        space();
        if (text[i] !== ':') throw Error('expected colon');
        i += 1;
        const item = value();
        entries.push({key, value:item});
        space();
        if (text[i] === ',') { i += 1; continue; }
        if (text[i] === '}') { i += 1; break; }
        throw Error('expected object end');
      }
      return {kind:'object', start, end:i, entries};
    }
    if (text[i] === '[') {
      i += 1;
      const items = [];
      space();
      if (text[i] === ']') { i += 1; return {kind:'array', start, end:i, items}; }
      for (;;) {
        items.push(value());
        space();
        if (text[i] === ',') { i += 1; continue; }
        if (text[i] === ']') { i += 1; break; }
        throw Error('expected array end');
      }
      return {kind:'array', start, end:i, items};
    }
    if (text[i] === '"') return string();
    while (i < text.length && !/[ \t\r\n,\]}]/.test(text[i])) i += 1;
    return {kind:'literal', start, end:i, raw:text.slice(start,i)};
  };
  const root = value();
  space();
  if (i !== text.length) throw Error('trailing JSON input');
  return root;
}
function probe(node) {
  if (node.kind === 'string' || node.kind === 'literal') return JSON.parse(node.raw);
  return node.kind === 'array' ? [] : {};
}
function replaceString(node, edits) {
  const text = JSON.parse(node.raw), safe = redactText(text);
  if (safe !== text) edits.push([node.start, node.end, JSON.stringify(safe)]);
}
function rewriteValue(node, key, edits) {
  // A credential parent key owns the whole value: array, object, number or text.
  if (key !== undefined && credentialField(key, probe(node))) {
    edits.push([node.start, node.end, JSON.stringify(MASK)]);
    return;
  }
  if (node.kind === 'string') replaceString(node, edits);
  else if (node.kind === 'object' || node.kind === 'array') rewriteNode(node, edits);
}
function rewriteNode(node, edits) {
  if (node.kind === 'array') { for (const item of node.items) rewriteValue(item, undefined, edits); return; }
  const keys = node.entries.map(entry => JSON.parse(entry.key.raw));
  const names = redactedEntries(keys);
  node.entries.forEach((entry, index) => {
    const [original, key] = names[index];
    if (key !== original) edits.push([entry.key.start, entry.key.end, JSON.stringify(key)]);
    rewriteValue(entry.value, original, edits);
  });
}
// Only actual tool-argument slots may contain an encoded JSON argument object.
export function redactRawArguments(value) {
  if (typeof value !== 'string') return walk(value,'structured');
  if (!/^\s*[\[{]/.test(value)) return redactRawText(value);
  let root;
  try { JSON.parse(value); root = parseJsonSource(value); } catch { return redactRawText(value); }
  const edits = [];
  rewriteNode(root, edits);
  if (!edits.length) return value;
  edits.sort((a,b)=>a[0]-b[0]);
  let out = '', at = 0;
  for (const [start, end, text] of edits) { out += value.slice(at, start) + text; at = end; }
  return out + value.slice(at);
}
const args = new Set(['arguments','args','input']);
function walk(value,mode) {
  if (typeof value==='string') return redactRawText(value);
  if (Array.isArray(value)) return value.map(v=>walk(v,mode));
  if (value === null || typeof value !== 'object') return value;
  const out=Object.create(null);
  for(const [k,key] of redactedEntries(Object.keys(value))) {
    const v=value[k];
    // Whole-value inheritance: an explicit credential key masks arrays,
    // objects and numbers too; ordinary sibling keys are unaffected.
    if (credentialField(k,v)) out[key]=MASK;
    else if (mode==='assistantEvent' && k==='data') out[key]=walk(v,'assistantData');
    else if (mode==='assistantData' && k==='message') out[key]=walk(v,'assistantMessage');
    else if (mode==='assistantMessage' && k==='content' && Array.isArray(v)) out[key]=v.map(part=>walk(part,part?.type==='tool-call'?'advertisedCall':'structured'));
    else if (mode==='advertisedCall' && k==='arguments') out[key]=redactRawArguments(v);
    else if (mode==='event' && k==='data') out[key]=walk(v,'toolData');
    else if (mode==='toolData' && k==='tool') out[key]=walk(v,'toolData');
    else if (mode==='toolData' && args.has(k)) out[key]=redactRawArguments(v);
    else out[key]=typeof v==='string' ? credentialValue(k,v) : walk(v,'structured');
  }
  return {...out};
}
export function redactRaw(value) {
  return walk(value, value?.type==='assistant/message' ? 'assistantEvent' : typeof value?.type==='string' && value.type.startsWith('tool/') ? 'event' : 'structured');
}
export { redactRaw as redactArchiveValue };
