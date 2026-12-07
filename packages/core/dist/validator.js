// Independent A-tier validator for the dream mechanical lane.
//
// SELF-CONTAINED BY CONTRACT: this file imports only node builtins, performs no
// I/O, reads no clock, uses no randomness, and never imports another project
// file. dsh-harnmem/dist/dream-mechanical-pin.js pins these bytes; the loader reads
// them once, checks their SHA-256 against the pin, and then executes exactly those
// bytes through a data: URL. That is what closes the verify-then-load TOCTOU window: the code
// that runs is the code that was hashed.
//
// Fail-closed by default: unknown fields, kinds, grant keys, non-canonical
// header lines, duplicate keys and ambiguous values throw or report. Nothing is
// guessed, and no ambiguity resolves to a write.

import { createHash } from 'node:crypto';

export const sha256 = value => createHash('sha256').update(value).digest('hex');
const json = value => JSON.stringify(value);
/** Deterministic JSON: sorted keys, undefined/function members dropped. */
export function canonicalJSON(value) {
    if (Array.isArray(value)) return '[' + value.map(v => canonicalJSON(v === undefined ? null : v)).join(',') + ']';
    if (value && typeof value === 'object') {
        const keys = Object.keys(value).filter(k => value[k] !== undefined && typeof value[k] !== 'function').sort();
        return '{' + keys.map(k => json(k) + ':' + canonicalJSON(value[k])).join(',') + '}';
    }
    return json(value === undefined ? null : value);
}

const RULE_TAGS = ['规程', '规则', '约定', '纪律'];
const FORBIDDEN_KEYS = ['__proto__', 'constructor', 'prototype'];
const GRANT_FIELDS = ['kind', 'targetId', 'beforeSha256', 'value', 'refs', 'keepId', 'keepSha256'];
const SYMPTOMS = ['validTo_expired', 'sensitive_block', 'digest_stale', 'broken_link', 'missing_display',
    'hot_budget', 'pinned_overflow', 'oversize', 'never_presented', 'index_stale', 'index_mismatch'];
/** The five mechanical classes of DESIGN-FINAL §九, keyed by the action that carries each. */
const CLASSES = Object.freeze({
    fold_exact: 'exact_fold',
    hot_archive: 'valid_to_out_of_hot_layer',
    append_refs: 'evidence_coordinates',
    mark_sensitive: 'tightening',
    lower_pin: 'tightening',
    lower_importance: 'tightening',
    earlier_expiry: 'tightening',
    undo: 'undo_self_written',
});

/** The rule table. Its digest is what goes into the pin and the final patch. */
export const RULES = Object.freeze({
    name: 'dream-mechanical-a',
    version: 1,
    tier: 'A',
    lane: 'mechanical',
    maxItemsPerRun: 20,
    minItemsPerRun: 1,
    grantKinds: ['fold_exact', 'append_refs', 'mark_sensitive', 'lower_pin', 'lower_importance', 'earlier_expiry'],
    grantFields: [...GRANT_FIELDS],
    classes: { ...CLASSES },
    symptoms: [...SYMPTOMS],
    ruleTags: [...RULE_TAGS],
    forbiddenKeys: [...FORBIDDEN_KEYS],
    defaultAction: 'report',
    defaultAllowance: ['validTo_expired'],
});
export const RULES_SHA256 = sha256(canonicalJSON(RULES));
export function assertRules(expected) {
    if (expected !== RULES_SHA256) throw Error('mechanical rule table does not match the pin: ' + RULES_SHA256);
    return RULES_SHA256;
}

/** The two config inputs core's IndexManager.sourceKey consumes. */
export function projectConfig(config) {
    const c = config && typeof config === 'object' ? config : {};
    const fields = { title: 3, description: 2, aliases: 1, tags: 2.5, entities: 2, body: 1, ...(c.retrieval?.fields ?? {}) };
    const ttlDays = { ...(c.retrieval?.ttlDays ?? {}) };
    return { fields, ttlDays };
}
/** Digest of the search configuration A's derived cache is rebuilt with. */
export function configDigest(config) {
    return sha256(canonicalJSON(projectConfig(config)));
}

const SENSITIVE = [
    /(api[_-]?key|secret|password|passwd|token|credential)\s*[:=]\s*\S{8,}/i,
    /(身份证|护照|银行卡|信用卡)\D{0,6}\d{6,}/,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];
const looksSensitive = text => SENSITIVE.some(re => re.test(text));
function sensitiveAny(value) {
    if (typeof value === 'string') return looksSensitive(value);
    if (Array.isArray(value)) return value.some(sensitiveAny);
    if (value && typeof value === 'object') return Object.entries(value).some(([k, v]) => looksSensitive(k) || sensitiveAny(v));
    return false;
}

function splitInline(input) {
    const out = []; let cur = ''; let quote = null;
    for (const ch of input) {
        if (quote) { cur += ch; if (ch === quote) quote = null; continue; }
        if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
        if (ch === ',') { out.push(cur.trim()); cur = ''; continue; }
        cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
}
/** Strict scalar reader for the plugin's own YAML subset. */
function scalar(raw) {
    const value = raw.trim();
    if (value === '' || value === 'null' || value === '~') return null;
    if (value === 'true') return true;
    if (value === 'false') return false;
    if (/^-?\d+$/.test(value)) {
        const n = Number(value);
        if (!Number.isSafeInteger(n)) throw Error('unrepresentable integer field');
        return n;
    }
    if (/^-?\d+\.\d+$/.test(value)) {
        const n = Number(value);
        if (!Number.isFinite(n)) throw Error('unrepresentable number field');
        return n;
    }
    if (value === '{}') return {};
    if (value.startsWith('[') && value.endsWith(']')) {
        try { return JSON.parse(value); } catch { /* legacy bare list */ }
        const inner = value.slice(1, -1).trim();
        return inner ? splitInline(inner).map(item => scalar(item)) : [];
    }
    if (value.startsWith('{"') || value.startsWith('{ ')) {
        // Compact JSON objects: used only for nested single-line values.
        try { const parsed = JSON.parse(value); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed; } catch { /* not JSON */ }
        throw Error('malformed object field');
    }
    if (value.startsWith('{')) throw Error('malformed object field');
    if (value.startsWith('"') && value.endsWith('"')) {
        try { return JSON.parse(value); } catch { throw Error('malformed quoted field'); }
    }
    if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    // The legacy writer emitted bare text such as message[0]. Only a leading
    // collection or quote delimiter claims structured syntax in this subset.
    if (value.startsWith('[') || value.startsWith('"') || value.startsWith("'")) throw Error('unterminated structured field');
    return value;
}
const JSON_LIST_KEYS = new Set(['triggers', 'aliases', 'evidenceRefs']);
const KEY_LINE = /^([A-Za-z0-9_][A-Za-z0-9_.-]*):(.*)$/;

/**
 * Strict frontmatter reader: same accepted subset as the plugin writer, but
 * any structural ambiguity throws instead of degrading to a default.
 */
function headerError(id, field, line) {
    return Object.assign(Error('invalid header id='+id+' field='+field+' line='+line),{code:'INVALID_HEADER',field,line});
}
export function readHeader(header, id, fieldLines) {
    const data = Object.create(null);
    const lines = header.split('\n').map(line => line.replace(/\r$/, ''));
    const put = (target, key, value) => {
        if (Object.hasOwn(target, key)) throw Error('duplicate header field: ' + key);
        if (FORBIDDEN_KEYS.includes(key)) throw Error('forbidden header field: ' + key);
        target[key] = value;
    };
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (!line.trim() || line.trimStart().startsWith('#')) continue;
        const match = KEY_LINE.exec(line);
        if (!match) throw headerError(id,'frontmatter',i+2);
        const key = match[1];
        fieldLines?.set(key,i+2);
        if (FORBIDDEN_KEYS.includes(key)) throw headerError(id,key,i+2);
        try {
        const rest = (match[2] ?? '').trim();
        if (rest === '') {
            // One nested level only: a block list or a flat nested map.
            const nested = Object.create(null);
            const list = [];
            let sawList = false;
            while (i + 1 < lines.length) {
                const next = lines[i + 1];
                if (!/^\s+/.test(next)) break;
                i += 1;
                const trimmed = next.trim();
                if (!trimmed || trimmed.startsWith('#')) continue;
                if (trimmed.startsWith('- ')) { if(Object.keys(nested).length) throw Error("mixed collection"); sawList = true; list.push(scalar(trimmed.slice(2))); continue; }
                const kv = KEY_LINE.exec(trimmed);
                if (sawList || !kv) throw Error('bad nested entry: ' + id);
                put(nested, kv[1], scalar(kv[2] ?? ''));
            }
            put(data, key, sawList ? list : nested);
            continue;
        }
        if (JSON_LIST_KEYS.has(key)) {
            try { const parsed = JSON.parse(rest); if (Array.isArray(parsed)) { put(data, key, parsed); continue; } } catch { /* plugin writer also falls back to the subset */ }
        }
        put(data, key, scalar(rest));
        } catch { throw headerError(id,key,i+2); }
    }
    return data;
}

const asText = (value, fallback) => (typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : fallback);
const asNumber = (value, fallback) => {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value.trim())) return Number(value.trim());
    return fallback;
};
const asBool = value => (value === true || value === 'true' ? true : value === false || value === 'false' ? false : undefined);
const asTextArray = value => (Array.isArray(value) ? value.map(v => asText(v, '')).filter(v => v.length > 0) : []);
const TYPES = ['user', 'feedback', 'project', 'reference'];
const STATUSES = ['active', 'superseded', 'archived', 'dropped'];

/** Decode and validate the storage envelope shared by normal and mechanical reads. */
export function readRecordEnvelope(raw, id) {
    if (!(raw instanceof Uint8Array)) throw Error('record bytes required: ' + id);
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw); }
    catch { throw Object.assign(Error('invalid utf-8 record: ' + id),{code:'INVALID_SOURCE'}); }
    const m = /^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/.exec(text);
    if (!m) throw headerError(id,'frontmatter',1);
    const fieldLines = new Map();
    const data = readHeader(m[2], id, fieldLines);
    const body = text.slice(m[0].length);
    if (!body.trim()) throw Object.assign(Error('empty record body: ' + id),{code:'INVALID_SOURCE'});
    if (asText(data.id, '') !== id) throw headerError(id,'id',fieldLines.get('id') ?? 1);
    for (const key of ['tags', 'entities', 'evidenceRefs', 'triggers', 'aliases', 'links', 'supersedes', 'provenance']) {
        if (data[key] !== undefined && data[key] !== null && !Array.isArray(data[key])) throw headerError(id,key,fieldLines.get(key));
    }
    return {text, data, body, header:m[2], head:m[1], tail:text.slice(m[1].length + m[2].length)};
}

/** Parse the validated source and its mechanical decision fields. */
export function parseSource(raw, id, project) {
    const envelope = readRecordEnvelope(raw,id);
    const {data,body} = envelope;
    const tags = asTextArray(data.tags);
    const created = asNumber(data.created, 0);
    const type = TYPES.includes(asText(data.type, 'project')) ? asText(data.type, 'project') : 'project';
    const record = {
        id,
        type,
        title: asText(data.title, '(untitled)'),
        description: asText(data.description, ''),
        scope: data.scope,
        project: asText(data.project, '') || undefined,
        pool: data.pool === 'rule' || tags.some(t => RULE_TAGS.includes(t)) ? 'rule' : 'profile',
        tags,
        pinned: asBool(data.pinned) === true,
        status: STATUSES.includes(asText(data.status, 'active')) ? asText(data.status, 'active') : 'active',
        importance: asNumber(data.importance, 5),
        validFrom: asNumber(data.valid_from, created),
        validTo: data.valid_to === null || data.valid_to === undefined || data.valid_to === '' ? null : asNumber(data.valid_to, 0),
        evidenceRefs: Array.isArray(data.evidenceRefs) ? data.evidenceRefs : [],
        sensitive: sensitiveAny(data) || sensitiveAny(body) || asBool(data.sensitive) === true,
    };
    const bound = project ? data.scope === 'project' && data.project === project : data.scope === 'user' && !data.project;
    return { ...envelope, raw, record, bound };
}

const report = why => ({ action: 'report', why });

/** Canonical single-line field rewrite using the header's own EOL. */
function field(source, key, value) {
    const lines = source.header.split(/(?<=\n)/);
    const pos = lines.findIndex(line => line.startsWith(key + ':'));
    const eol = source.head.endsWith('\r\n') ? '\r\n' : '\n';
    const next = key + ': ' + json(value);
    if (pos < 0) lines.push(eol + next);
    else {
        if (lines[pos + 1]?.match(/^\s+/)) return report('non-canonical field');
        lines[pos] = next + (lines[pos].match(/\r?\n$/)?.[0] ?? '');
    }
    return { action: 'edit', after: source.head + lines.join('') + source.tail, key, value };
}

/**
 * The closed A decision. Ordering matches the reviewed core policy; every
 * branch rejects rather than guesses when a precondition is missing.
 */
export function evaluate({ source, kind, grant, now, verifiedRefs, keep }) {
    if (!source || typeof source !== 'object' || !source.record) return report('missing source');
    if (!Number.isSafeInteger(now) || now <= 0) return report('invalid clock');
    if (!isSymptom(kind)) return report('unknown symptom');
    const r = source.record, d = source.data;
    // Raw status, not the normalised one: an unrecognised status must report, not
    // silently read as active.
    if (!source.bound || d.status !== 'active') return report('not active in bound shard');
    if (r.pool === 'rule' || r.tags.some(t => RULE_TAGS.includes(t)) || r.sensitive === true) return report('protected record');
    if (kind === 'validTo_expired') {
        if (!Number.isSafeInteger(d.valid_to) || d.valid_to <= 0 || d.valid_to > now) return report('no expired valid_to');
        return { action: 'hot_archive', validTo: d.valid_to, sourceSha256: sha256(source.raw) };
    }
    if (!grant || typeof grant !== 'object') return report('no revision-bound grant');
    if (grant.beforeSha256 !== sha256(source.raw) || grant.targetId !== r.id) return report('no revision-bound grant');
    if (Object.keys(grant).some(k => !GRANT_FIELDS.includes(k))) return report('unapproved grant fields');
    switch (grant.kind) {
    case 'fold_exact': {
        if (!keep || !keep.record || !keep.bound || keep.record.id === r.id) return report('unbound duplicate');
        if (sha256(keep.raw) !== grant.keepSha256 || keep.record.id !== grant.keepId) return report('unbound duplicate');
        const withoutId = s => s.header.replace(/^id:[^\r\n]*/m, 'id: <identity>');
        if (withoutId(keep) !== withoutId(source) || keep.tail !== source.tail || keep.head !== source.head) return report('body or metadata differs');
        return field(source, 'status', 'archived');
    }
    case 'mark_sensitive': return d.sensitive === true ? report('already sensitive') : field(source, 'sensitive', true);
    case 'lower_pin': return d.pinned === true ? field(source, 'pinned', false) : report('already unpinned');
    case 'lower_importance': return Number.isFinite(d.importance) && Number.isInteger(grant.value) && grant.value >= 0 && grant.value < d.importance ? field(source, 'importance', grant.value) : report('not lower');
    case 'earlier_expiry': return Number.isSafeInteger(grant.value) && grant.value >= (r.validFrom || 1) && (d.valid_to == null || (Number.isSafeInteger(d.valid_to) && grant.value < d.valid_to)) ? field(source, 'valid_to', grant.value) : report('not earlier');
    case 'append_refs': {
        if (!Array.isArray(verifiedRefs) || !verifiedRefs.length) return report('no verified coordinates');
        const refs = Array.isArray(d.evidenceRefs) ? d.evidenceRefs : [];
        const added = verifiedRefs.filter(v => !refs.some(r2 => r2 && r2.session === v.session && r2.seq === v.seq));
        return added.length ? field(source, 'evidenceRefs', [...refs, ...added]) : report('no additional coordinates');
    }
    default: return report('outside A whitelist');
    }
}

/**
 * Byte-level projection of one approved edit into the human-readable index.
 * Ambiguity never resolves to an edit: a line that appears twice cannot be
 * attributed to one record, so the index is left byte-identical and reported.
 */
export function projectIndex({ markdown, beforeLine, afterLine, kind }) {
    if (typeof markdown !== 'string' || typeof beforeLine !== 'string' || typeof afterLine !== 'string') return report('no index projection');
    if (kind !== 'fold_exact' && kind !== 'lower_pin') return report('index projection not approved for ' + kind);
    const lines = markdown.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    let hits = 0;
    const text = lines.map(line => {
        if (line.replace(/\r?\n$/, '') !== beforeLine) return line;
        hits += 1;
        return kind === 'fold_exact' ? '' : afterLine + (line.match(/\r?\n$/)?.[0] ?? '');
    }).join('');
    if (hits === 0) return { action: 'unchanged' };
    if (hits > 1) return report('ambiguous index line');
    return text === markdown ? { action: 'unchanged' } : { action: 'edit', after: text };
}

/** Class of one executed action, used for per-class receipts and tests. */
export const classOf = action => CLASSES[action] ?? null;
export const isSymptom = kind => SYMPTOMS.includes(kind);

/** Pure self-check of the closed rules and the byte-level edits. */
export function selfTest() {
    const src = '---\nid: mem_x\nstatus: active\nscope: user\ncreated: 1\nvalid_from: 1\nvalid_to: 99\n---\n\nbody\n';
    const parsed = parseSource(Buffer.from(src), 'mem_x', undefined);
    const expired = evaluate({ source: parsed, kind: 'validTo_expired', now: 100 });
    const denied = evaluate({ source: parsed, kind: 'broken_link', grant: null, now: 100 });
    return [
        ['parse id', parsed.record.id === 'mem_x'],
        ['bound user', parsed.bound === true],
        ['expired archives', expired.action === 'hot_archive' && expired.validTo === 99],
        ['ungranted reports', denied.action === 'report' && denied.why === 'no revision-bound grant'],
        ['rules digest', /^[0-9a-f]{64}$/.test(RULES_SHA256)],
        ['index edit', projectIndex({ markdown: '- [a](mem_x.md)\n- [b](mem_y.md)\n', beforeLine: '- [a](mem_x.md)', afterLine: '- [A](mem_x.md)', kind: 'lower_pin' }).action === 'edit'],
        ['index ambiguous', projectIndex({ markdown: '- [a](mem_x.md)\n- [a](mem_x.md)\n', beforeLine: '- [a](mem_x.md)', afterLine: '- [A](mem_x.md)', kind: 'lower_pin' }).why === 'ambiguous index line'],
    ];
}
