import { ttlDays } from "./config.js";
import { termFreq } from "./text.js";
import { trustOf } from "./indexer.js";
import { charNgrams, clamp, dayKey, jaccard, sha256Hex, simhash64, hamming64, } from "./util.js";
const DAY = 86400000;
import {exactBody} from './frontmatter.js';
// Display limits never establish identity. Compare the literal source tuple.
import {identity, validatedProof} from './record-policy.js';
export {identity};
function fields(input) {
    const proof = validatedProof(input);
    return [proof?.title ?? input.title, proof?.description ?? input.description, exactBody(input)];
}
export function exactFieldsEqual(a,b) { return literalMatch(a,b,false); }
function literalMatch(a,b,subjectOnly) {
    for (const record of [a,b]) {
        const proof = validatedProof(record);
        if (proof?.truncated || (!proof && (record[identity] || record.title?.length === 200 || record.description?.length === 400 || exactBody(record)?.endsWith('…')))) return false;
    }
    const left = fields(a), right = fields(b);
    return left.every((value,i) => (subjectOnly && i === 1) || value === right[i]);
}
export function contentHashOf(input) { return sha256Hex(JSON.stringify(fields(input))); }
export function simhashOf(input) {
    const weights = new Map();
    const add = (text, factor) => {
        for (const [token, n] of termFreq(text))
            weights.set(token, (weights.get(token) ?? 0) + n * factor);
    };
    add(input.title, 3);
    add(input.description ?? "", 2);
    add(input.content ?? "", 1);
    return simhash64(weights);
}
/** Record-level simhash (same weighting). */
export function recordSimhash(record) {
    return simhashOf(record);
}
/** Jaccard over character 3-grams of title+description+body. */
export function contentSimilarity(a, b) {
    const gramsA = charNgrams(`${a.title} ${a.description ?? ""} ${a.content ?? ""}`);
    const gramsB = charNgrams(`${b.title} ${b.description ?? ""} ${b.content ?? ""}`);
    return jaccard(gramsA, gramsB);
}
/** Value in [0,1]: importance, confidence, usage, pin, source trust, recency. */
export function valueScore(record, now) {
    const importance = clamp(record.importance / 10, 0, 1);
    const confidence = clamp(record.confidence, 0, 1);
    const usage = clamp(Math.log1p(record.usedCount) / Math.log1p(20), 0, 1);
    const pinned = record.pinned ? 1 : 0;
    const trust = trustOf(record.source.harness);
    const ageDays = Math.max(0, (now - (record.lastUsed || record.updated || record.created)) / DAY);
    const recency = Math.exp(-ageDays / 90);
    return clamp(0.35 * importance + 0.2 * confidence + 0.15 * usage + 0.15 * pinned + 0.1 * trust + 0.05 * recency, 0, 1);
}
/** Ebbinghaus strength S in days; grows with value and usage. */
export function strengthDays(record, now) {
    if (record.pinned)
        return Number.POSITIVE_INFINITY;
    const value = valueScore(record, now);
    return 14 * (0.5 + 2 * value) * (1 + Math.min(record.usedCount, 20) * 0.1);
}
/** Retention probability R = exp(-t/S). */
export function retention(record, now) {
    if (record.pinned)
        return 1;
    const s = strengthDays(record, now);
    const t = Math.max(0, (now - (record.lastUsed || record.updated || record.created)) / DAY);
    return Math.exp(-t / s);
}
/** Decide whether a record should move down one lifecycle state. */
export function retentionDecision(record, now) {
    if (record.pinned || record.status !== "active")
        return "keep";
    if (record.type === "user" || record.type === "feedback") {
        // Durable preferences: archive only after a very long idle period; never auto-trash.
        const idleDays = (now - (record.lastUsed || record.updated || record.created)) / DAY;
        return idleDays > 730 ? "archive" : "keep";
    }
    const r = retention(record, now);
    if (r < 0.3)
        return "archive";
    return "keep";
}
/** Archived records that are cold and unused can be moved to trash. */
export function trashDecision(record, now) {
    if (record.pinned || record.status !== "archived")
        return false;
    const idleDays = (now - (record.lastUsed || record.updated || record.created)) / DAY;
    return idleDays > 90 && retention(record, now) < 0.05;
}
/** True when the record is past its type TTL (stale signal in ranking). */
export function isStale(record, now, config) {
    if (record.pinned)
        return false;
    const ttl = ttlDays(config, record.type) * DAY;
    return now - (record.lastUsed || record.updated || record.created) > ttl;
}
// Read fact-bearing fields separately. A merge annotation is provenance, not a date claim.
const VALUE_RE = /(?:(?:[<>]=?|[≤≥≈=])\s*)?[+-]?(?:\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?|v?\d+(?:,\d{3})*(?:\.\d+)*(?:-[a-z][\w.-]*)?(?:%|‰)?)/gi;
function factText(text) {
    return (text ?? '').normalize('NFKC').toLowerCase().trim();
}
function valueTokens(text) {
    return (factText(text).match(VALUE_RE) ?? []).map(v => v.replace(/\s+/g, ''));
}
export function extractValues(text) {
    return new Set(valueTokens(text));
}
const FIELDS = ['title', 'description', 'content'];
const TRANSITION = /不再|改为|改用|改成|不是[^。；\n]*而是|\b(?:no longer|instead of|switched to)\b/;
const POLARITY = /禁止|禁用|关闭|停用|不允许|不得|不要|不能|\b(?:off|disabled|forbidden|never|not)\b/;
// Compare simple assignments only when the same key occurs on both sides.
function assignments(text) {
    const out = new Map();
    for (const clause of text.split(/[。；;\n]/)) {
        const m = clause.trim().match(/^([\p{L}\w ._-]{1,64}?)\s*(?:[:=]|设置为|设为|改为|改用|改成|采用|使用|为)\s*([\p{L}\w.+-]{1,32})[.!！]?$/u);
        if (m) out.set(m[1].trim(), m[2]);
    }
    return out;
}
function claims(input) {
    return FIELDS.map(key => {
        // pickFresherBody appends equivalent wordings. Compare the latest wording,
        // so provenance dates and repeated numeric claims do not create conflicts.
        const latest = key === 'content' ? input.content?.split(/\n\n<!-- merged [^>]*-->\n/).at(-1) : input[key];
        const text = factText(latest);
        return { text, values: valueTokens(text), assignments: assignments(text) };
    });
}
function conflictReason(before, after) {
    for (let i = 0; i < FIELDS.length; i++) {
        const a = before[i], b = after[i];
        if (a.text === b.text) continue;
        if (a.values.join('|') !== b.values.join('|')) return 'changed numeric/date/version tokens in ' + FIELDS[i];
        if (TRANSITION.test(a.text) !== TRANSITION.test(b.text) || POLARITY.test(a.text) !== POLARITY.test(b.text))
            return 'changed replacement or negation in ' + FIELDS[i];
        for (const [key, value] of b.assignments) {
            if (a.assignments.has(key) && a.assignments.get(key) !== value) return 'changed assignment in ' + FIELDS[i];
        }
    }
}
// Compare claims without letting a repeated description or introductory sentence
// supply all the overlap. Use the latest wording of an already-merged fact.
function bodyClauses(text) {
    return text.split(/[。！？；;!?\n]+/u).map(s => s.trim()).filter(Boolean);
}
function bodyEvidence(left, right) {
    if (!left.length || !right.length) return false;
    let i = 0;
    while (i < left.length - 1 && i < right.length - 1 && left[i] === right[i]) i++;
    const a = left.slice(i).join(' '), b = right.slice(i).join(' ');
    if (a === b) return true;
    const grams = s => charNgrams(s, 2);
    if (jaccard(grams(a), grams(b)) >= 0.45) return true;
    if (Math.max(a.length,b.length) > 40) return false;
    // Short revisions can change the whole value while preserving a literal key,
    // or explicitly quote the former selection (采用 X -> 不是 X 而是 Y).
    const keys = assignments(b);
    for (const [key, value] of assignments(a)) {
        const next = keys.get(key);
        if (next && (key !== '默认' || value.at(-1) === next.at(-1))) return true;
    }
    const previousChoice = s => s.match(/^(?:采用|使用)(.{2,})$/u)?.[1];
    const rejectedChoice = s => s.match(/^不是(.{2,}?)而是.+$/u)?.[1];
    if ((previousChoice(a) && previousChoice(a) === rejectedChoice(b)) ||
        (previousChoice(b) && previousChoice(b) === rejectedChoice(a))) return true;
    // For a short paraphrase require two separate matching spans, not just one
    // shared object name. Count distinct letter bigrams, excluding punctuation.
    const pairs = s => {
        const chars = Array.from(s);
        return chars.slice(1).map((ch, j) => chars[j] + ch);
    };
    const tokens = s => new Set(pairs(s).filter(x => /^\p{L}{2}$/u.test(x)));
    const x = tokens(a), y = tokens(b), shared = new Set([...x].filter(t => y.has(t)));
    const runs = s => pairs(s).map(t => shared.has(t) ? '1' : '0').join('').match(/1+/g)?.length ?? 0;
    return shared.size >= 4 && shared.size >= 0.4 * Math.min(x.size,y.size) && runs(a) >= 2 && runs(b) >= 2;
}
import { validException, aliasesOf, evidenceCount, evidenceRefs } from './metadata.js';
// Evidence and identity use the same case-sensitive literal fields for all write paths.
const coordKey = ref => JSON.stringify([ref.session, ref.seq]);
/** Identify the subject first, then resolve conflict before any fuzzy merge. */
export function decideDedupe(source, candidates, now) {
    const input = source;
    const pool = candidates.filter(r => r.status === 'active' && r.type === (input.type ?? 'project') &&
        (!input.scope || r.scope === input.scope) && (r.scope !== 'project' || !input.project || r.project === input.project));
    const after = claims(input);
    const body = bodyClauses(after[2].text);
    const refs = new Set(evidenceRefs(input.evidenceRefs).map(coordKey));
    const explicit = pool.find(r => input.supersedes?.includes(r.id));
    if (explicit) return {action:'supersede', target:explicit, links:[], reason:'explicit supersedes'};
    const fingerprint = simhashOf(input);
    const titleGrams = charNgrams(input.title);
    const links = [];
    // An event can support several facts. Its coordinate strengthens an already
    // corroborated match; it never establishes the topic on its own.
    const sharesEvent = record => refs.size > 0 && evidenceRefs(record.evidenceRefs).some(ref => refs.has(coordKey(ref)));
    let near, conflict, exact;
    for (const record of pool) {
        const sameBody = literalMatch(input,record,true);
        const sameHash = exactFieldsEqual(input,record);
        const sim = contentSimilarity(input, record);
        const ham = hamming64(fingerprint, recordSimhash(record));
        const titleSim = jaccard(titleGrams, charNgrams(record.title));
        const before = claims(record);
        const bodiesMatch = bodyEvidence(bodyClauses(before[2].text), body);
        const isNear = bodiesMatch && ham <= 3 && sim >= 0.82;
        const related = bodiesMatch && ham <= 8;
        const sameTopic = (sameHash && bodiesMatch) || isNear || (related && titleSim >= 0.4);
        const explicitRevision = sameBody && before[1].text !== after[1].text && /^(?:corrected|correction|修正|更正)\s*[:：]/iu.test(after[1].text);
        const reason = explicitRevision ? 'explicit correction in description' : ((sameBody || (related && sameTopic)) && conflictReason(before, after));
        if (reason) {
            if (!conflict || sim > conflict.sim) conflict = {kind:'supersede', target:record.id, reason, titleSim, sim, ham};
        } else if (sameHash) {
            if (!exact || sharesEvent(record)) exact = record;
        } else if (isNear || (sameTopic && sharesEvent(record))) {
            if (!near || sim > near.sim)
                near = {kind:'merge', target:record.id, reason:isNear ? 'near-duplicate' : 'same topic and shared event', titleSim, sim, ham};
        }
        else if (ham <= 8 && sim >= 0.6) links.push(record.id);
    }
    if (exact) {
        const newRef = JSON.stringify(evidenceRefs([...(exact.evidenceRefs ?? []), ...(input.evidenceRefs ?? [])])) !== JSON.stringify(exact.evidenceRefs ?? []);
        const newAlias = aliasesOf(input.aliases).some(s => !exact.aliases?.includes(s));
        if (newRef || newAlias || (input.sensitive && !exact.sensitive))
            return {action:'merge', target:exact, reason:'corroborated exact content', links:[], merged:mergeIntoRecord(exact, input, now)};
        return {action:'skip', target:exact, reason:'exact content hash', links:[]};
    }
    const suggestion = conflict ?? near;
    if (suggestion) return {action:'add', reason:suggestion.reason, links:[...new Set([suggestion.target,...links])], suggestion};
    if (links.length) return {action:'link', reason:'related memories', links};
    return {action:'add', reason:'no similar memory', links:[]};
}
/** Merge new input into an existing record, keeping the old id stable. */
export function mergeIntoRecord(old, input) {
    return {...old, [identity]:validatedProof(input) ?? validatedProof(old),
        contentCommittedAt: Number.isFinite(old.contentCommittedAt) ? old.contentCommittedAt : (Number.isFinite(old.updated) ? old.updated : old.created),
        evidenceRefs:evidenceRefs([...(old.evidenceRefs ?? []), ...(input.evidenceRefs ?? [])]),
        aliases:aliasesOf([...(old.aliases ?? []), ...(input.aliases ?? [])]),
        sensitive:input.sensitive ? true : old.sensitive};
}
/** Apply a supersede transition to the old record without altering its content revision time. */
export function supersedeOld(old, newId, now) {
    const contentCommittedAt = Number.isFinite(old.contentCommittedAt)
        ? old.contentCommittedAt
        : (Number.isFinite(old.updated) ? old.updated : old.created);
    return {
        ...old,
        status: "superseded",
        validTo: now,
        supersededBy: newId,
        contentCommittedAt,
        retiredAt: now,
        updated: now,
    };
}
//# sourceMappingURL=lifecycle.js.map