/** Frozen core policy for ordinary text. Encoded argument handling is opt-in. */
import { redactText } from '@harnmem/core';
const MASK = '[已脱敏]';
const credentialField = /(?:^|[_-])(?:api[_-]?key|secret|password|passwd|token|credential)$/i;
const camelCredential = /(?:ApiKey|Secret|Password|Passwd|Token|Credential)$/;
export function redactRawText(text) {
  if (typeof text !== 'string') throw new TypeError('redactRawText expects string');
  return redactText(text);
}
function credentialValue(key, value) {
  if (typeof value !== 'string') return value;
  if (value !== MASK && (credentialField.test(key) || camelCredential.test(key)) && redactText('token='+value) !== 'token='+value) return MASK;
  return redactRawText(value);
}
// Only actual tool-argument slots may contain an encoded JSON argument object.
// Verify JSON syntax once; replace only changed string tokens, preserving the
// surrounding source layout, punctuation, number spellings and untouched escapes.
export function redactRawArguments(value) {
  if (typeof value !== 'string') return walk(value,'structured');
  if (!/^\s*[\[{]/.test(value)) return redactRawText(value);
  try { JSON.parse(value); } catch { return redactRawText(value); }
  const stringToken = /("(?:\\[\s\S]|[^"\\])*")(?:([\s]*:[\s]*)("(?:\\[\s\S]|[^"\\])*"))?/g;
  function replace(token, safe) { return JSON.parse(token) === safe ? token : JSON.stringify(safe); }
  return value.replace(stringToken, (_,token,colon,argument) => {
    const k=JSON.parse(token), key=replace(token,redactRawText(k));
    return argument===undefined ? key : key + colon + replace(argument,credentialValue(k,JSON.parse(argument)));
  });
}
const args = new Set(['arguments','args','input']);
function walk(value,mode) {
  if (typeof value==='string') return redactRawText(value);
  if (Array.isArray(value)) return value.map(v=>walk(v,mode));
  if (value === null || typeof value !== 'object') return value;
  const out=Object.create(null);
  for(const [k,v] of Object.entries(value)) {
    const key=redactRawText(k);
    if(Object.hasOwn(out,key)) throw Object.assign(Error('raw-layer: distinct keys collide after redaction'), {code:'RAW_REDACTION_KEY_COLLISION'});
    if (mode==='assistantEvent' && k==='data') out[key]=walk(v,'assistantData');
    else if (mode==='assistantData' && k==='message') out[key]=walk(v,'assistantMessage');
    else if (mode==='assistantMessage' && k==='content' && Array.isArray(v)) out[key]=v.map(part=>walk(part,part?.type==='tool-call'?'advertisedCall':'structured'));
    else if (mode==='advertisedCall' && k==='arguments') out[key]=redactRawArguments(v);
    else if (mode==='event' && k==='data') out[key]=walk(v,'toolData');
    else if (mode==='toolData' && k==='tool') out[key]=walk(v,'toolData');
    else if (mode==='toolData' && args.has(k)) out[key]=redactRawArguments(v);
    else if (mode==='toolData' && (k==='content' || k==='result')) out[key]=walk(v,'literal');
    else out[key]=typeof v==='string' && mode!=='literal' ? credentialValue(k,v) : walk(v,mode==='literal'?'literal':'structured');
  }
  return {...out};
}
export function redactRaw(value) {
  return walk(value, value?.type==='assistant/message' ? 'assistantEvent' : typeof value?.type==='string' && value.type.startsWith('tool/') ? 'event' : 'structured');
}
export { redactRaw as redactArchiveValue };
