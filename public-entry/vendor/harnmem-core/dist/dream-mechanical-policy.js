// Closed, deterministic A validator. Inputs are exact storage bytes + a host-owned grant.
import { parseFrontmatter, recordFromFrontmatter } from './frontmatter.js';
import { createHash } from 'node:crypto';
export const sha = value => createHash('sha256').update(value).digest('hex');
const reject = why => ({ action: 'report', why });
export function readSource(raw, id, project) {
    const text = new TextDecoder('utf-8', { fatal:true, ignoreBOM:true }).decode(raw);
    const m = /^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/.exec(text);
    if (!m) throw Error('missing frontmatter: '+id);
    const { data, body, errors } = parseFrontmatter(text);
    const keys = [...m[2].matchAll(/^([\w.-]+):/gm)].map(x=>x[1]);
    if (errors.length || new Set(keys).size !== keys.length || keys.some(k=>['__proto__','constructor','prototype'].includes(k)) || data.id!==id || !body.trim()) throw Error('malformed record: '+id);
    const record = recordFromFrontmatter(data, body, id, 0);
    return { data, record, raw, text, header:m[2], head:m[1], tail:text.slice(m[1].length+m[2].length),
        bound:project ? data.scope==='project' && data.project===project : data.scope==='user' && !data.project };
}
function field(source, key, value) {
    const lines = source.header.split(/(?<=\n)/);
    const pos = lines.findIndex(line=>line.startsWith(key+':'));
    const eol = source.head.endsWith('\r\n')?'\r\n':'\n';
    const next = key+': '+JSON.stringify(value);
    if (pos<0) lines.push(eol+next);
    else {
        if (lines[pos+1]?.match(/^\s+/)) return reject('non-canonical field');
        lines[pos] = next+(lines[pos].match(/\r?\n$/)?.[0]??'');
    }
    const after = source.head+lines.join('')+source.tail;
    return {action:'edit', after};
}
const RULE_TAGS = ['规程','规则','约定','纪律'];
export function decide({source, kind, grant, now, verifiedRefs, keep}) {
    const {record:r,data:d} = source;
    if (!source.bound || d.status!=='active') return reject('not active in bound shard');
    if (r.pool==='rule' || r.tags.some(t=>RULE_TAGS.includes(t)) || r.sensitive===true) return reject('protected record');
    if (kind==='validTo_expired') {
        if (!Number.isSafeInteger(d.valid_to) || d.valid_to<=0 || d.valid_to>now) return reject('no expired valid_to');
        return {action:'hot_archive',validTo:d.valid_to,sourceSha256:sha(source.raw)};
    }
    if (!grant || grant.beforeSha256!==sha(source.raw) || grant.targetId!==r.id) return reject('no revision-bound grant');
    const extras = Object.keys(grant).filter(k=>!['kind','targetId','beforeSha256','value','refs','keepId','keepSha256'].includes(k));
    if (extras.length) return reject('unapproved grant fields');
    switch(grant.kind) {
    case 'fold_exact': {
        if (!keep?.bound || keep.record.id===r.id || sha(keep.raw)!==grant.keepSha256 || keep.record.id!==grant.keepId) return reject('unbound duplicate');
        const withoutId=s=>s.header.replace(/^id:[^\r\n]*/m,'id: <identity>');
        if (withoutId(keep)!==withoutId(source) || keep.tail!==source.tail || keep.head!==source.head) return reject('body or metadata differs');
        return field(source,'status','archived');
    }
    case 'mark_sensitive': return field(source,'sensitive',true);
    case 'lower_pin': return d.pinned===true ? field(source,'pinned',false) : reject('already unpinned');
    case 'lower_importance': return Number.isFinite(d.importance) && Number.isInteger(grant.value) && grant.value>=0 && grant.value<d.importance ? field(source,'importance',grant.value) : reject('not lower');
    case 'earlier_expiry': return Number.isSafeInteger(grant.value) && grant.value>=(r.validFrom||1) && (d.valid_to==null || Number.isSafeInteger(d.valid_to) && grant.value<d.valid_to) ? field(source,'valid_to',grant.value) : reject('not earlier');
    case 'append_refs': {
        if (!verifiedRefs?.length || !Array.isArray(d.evidenceRefs??[])) return reject('no verified coordinates');
        const refs = d.evidenceRefs??[];
        const added = verifiedRefs.filter(v=>!refs.some(r=>r.session===v.session && r.seq===v.seq));
        return added.length ? field(source,'evidenceRefs',[...refs,...added]) : reject('no additional coordinates');
    }
    default: return reject('outside A whitelist');
    }
}

