// Normal desktop search keeps its own short-note rendering. Only oversized returns need
// compression to the first-step wire budget. Never remove lower-ranked IDs just to
// make more room for top-1 text; a note remains directly readable by ID.
import { createHash } from 'node:crypto';
import { cutSafe } from './search-fold.js';
import { SEARCH_WIRE_BYTES as MAX_BYTES } from './search-fallback.js';
const bytes = Buffer.byteLength;
export function fixedSearchWire(wire) {
    if (bytes(wire) <= MAX_BYTES) return wire;
    const view = JSON.parse(wire);
    view.truncated = true;
    // JSON escaping and CJK/astral characters affect the budget: measure the serialization.
    for (const field of ['snippet', 'description', 'title', 'query']) {
        const rows = field === 'query' ? [view] : view.results;
        if (!Array.isArray(rows)) continue;
        for (const cap of [520, 256, 96, 32, 0]) {
            for (const row of rows) {
                if (typeof row[field] !== 'string' || row[field].length <= cap) continue;
                row[field] = cap === 0 ? '' : cutSafe(row[field], cap - 1) + '…';
            }
            const out = JSON.stringify(view);
            if (bytes(out) <= MAX_BYTES) return out;
        }
    }
    // Even minimal rows may not fit an unusually large caller-specified limit.
    while (view.results?.length) {
        view.results.pop();
        const out = JSON.stringify(view);
        if (bytes(out) <= MAX_BYTES) return out;
    }
    return JSON.stringify({results: [], truncated:true, evidenceDecision:'unverifiable', hint:'搜索返回达到上限；可缩小范围重试。'});
}

function wireTextCorpus(parsed) {
    if (!parsed || typeof parsed !== 'object') return '';
    const chunks = [];
    if (Array.isArray(parsed.results)) {
        for (const row of parsed.results) {
            if (!row || typeof row !== 'object') continue;
            for (const key of ['title', 'description', 'snippet', 'content']) {
                if (typeof row[key] === 'string' && row[key]) chunks.push(row[key]);
            }
        }
    }
    if (Array.isArray(parsed.verbatim)) {
        for (const block of parsed.verbatim) {
            if (typeof block?.text === 'string' && block.text) chunks.push(block.text);
        }
    }
    if (typeof parsed.rawEvidence === 'string' && parsed.rawEvidence) chunks.push(parsed.rawEvidence);
    if (typeof parsed.conflict === 'string' && parsed.conflict) chunks.push(parsed.conflict);
    return chunks.join('\n');
}

function turnKey(session, seq) {
    if (typeof session !== 'string' || !session || !Number.isSafeInteger(seq) || seq < 0) return null;
    return `${session}#${seq}`;
}

/**
 * B4 counter-proof against the `used_turns` illusion:
 * Inspects ONLY the finalized wire string actually returned to the model.
 * Summary-cited `evidenceRefs` are tracked separately from turns whose verbatim
 * or raw excerpt text actually survived in the final wire payload.
 * Privacy-safe: emits IDs, coordinates, counts, hashes and byte/char metrics only.
 */
export function inspectWireDelivery(finalWire, context = {}) {
    const wire = typeof finalWire === 'string' ? finalWire : '';
    const wireBytes = bytes(wire);
    const wireSha256 = createHash('sha256').update(wire, 'utf8').digest('hex');
    let parsed = null;
    try { parsed = JSON.parse(wire); } catch { parsed = null; }
    const candidateRows = Array.isArray(context.result?.results) ? context.result.results : [];
    const candidateNoteIds = candidateRows.map(hit => hit?.id).filter(Boolean);
    const deliveredRows = Array.isArray(parsed?.results) ? parsed.results : [];
    const deliveredNoteIds = deliveredRows.map(row => row?.id).filter(Boolean);
    const deliveredSet = new Set(deliveredNoteIds);
    const droppedNoteIds = candidateNoteIds.filter(id => !deliveredSet.has(id));
    const summaryCitedSet = new Set();
    for (const hit of candidateRows) {
        if (!deliveredSet.has(hit?.id)) continue;
        for (const ref of hit?.evidenceRefs ?? []) {
            const k = turnKey(ref?.session, ref?.seq);
            if (k) summaryCitedSet.add(k);
        }
    }
    const verbatimTurns = [];
    const verbatimSet = new Set();
    if (Array.isArray(parsed?.verbatim)) {
        for (const block of parsed.verbatim) {
            const k = turnKey(block?.ref?.session, block?.ref?.seq);
            const textChars = typeof block?.text === 'string' ? block.text.trim().length : 0;
            if (!k || !textChars) continue;
            verbatimSet.add(k);
            verbatimTurns.push({
                turn: k,
                textChars,
                complete: !/\[已截断\]/.test(String(block?.header ?? '')),
            });
        }
    }
    const rawExcerptTurns = [];
    const rawExcerptSet = new Set();
    const hasRawText = typeof parsed?.rawEvidence === 'string' && parsed.rawEvidence.trim().length > 0;
    if (hasRawText && Array.isArray(parsed?.rawCoordinates)) {
        for (const coord of parsed.rawCoordinates) {
            if (typeof coord !== 'string') continue;
            const m = /\bsession=([^\s]+)\s+seq=(\d+)\b/.exec(coord);
            if (!m) continue;
            const k = turnKey(m[1], Number(m[2]));
            if (!k || rawExcerptSet.has(k)) continue;
            rawExcerptSet.add(k);
            rawExcerptTurns.push({
                turn: k,
                complete: !/\[展示片段|\[来源仅余前缀/.test(coord),
            });
        }
    }
    const summaryCitedTurns = [...summaryCitedSet].sort();
    const summaryOnlyTurns = summaryCitedTurns.filter(t => !verbatimSet.has(t) && !rawExcerptSet.has(t));
    const deliveredText = wireTextCorpus(parsed);
    return {
        deliveryBasis: 'final_wire_text',
        observation: context.observation ?? null,
        clockAt: Number.isFinite(context.clock) ? new Date(context.clock).toISOString() : null,
        wireBytes,
        wireSha256,
        wireTruncated: Boolean(parsed?.truncated),
        candidateNoteCount: candidateNoteIds.length,
        deliveredNoteIds,
        droppedNoteIds,
        summaryCitedTurns,
        verbatimTurns,
        rawExcerptTurns,
        summaryOnlyTurns,
        turnOverlapIllusion: summaryOnlyTurns.length > 0,
        deliveredTextChars: deliveredText.length,
    };
}

/**
 * Verify whether required factual fragments actually exist in the final wire text.
 * Never substitutes `used_turns` intersection or candidate hit IDs for wire text.
 */
export function verifyTextDelivered(finalWire, expectedFragments = [], summaryCitedTurns = []) {
    const wire = typeof finalWire === 'string' ? finalWire : '';
    const wireBytes = bytes(wire);
    const wireSha256 = createHash('sha256').update(wire, 'utf8').digest('hex');
    let parsed = null;
    try { parsed = JSON.parse(wire); } catch { parsed = null; }
    const norm = s => String(s ?? '').normalize('NFKC').replace(/\s+/gu, ' ').toLowerCase();
    const corpus = norm(wireTextCorpus(parsed));
    const fragments = Array.isArray(expectedFragments) ? expectedFragments.filter(f => typeof f === 'string' && f.trim()) : [];
    const matched = [];
    const missing = [];
    for (const fragment of fragments) {
        if (corpus.includes(norm(fragment))) matched.push(fragment);
        else missing.push(fragment);
    }
    return {
        delivered: fragments.length > 0 && missing.length === 0,
        basis: 'final_wire_text',
        matched,
        missing,
        wireBytes,
        wireSha256,
        wireTruncated: Boolean(parsed?.truncated),
        turnOverlapOnly: missing.length > 0 && Array.isArray(summaryCitedTurns) && summaryCitedTurns.length > 0,
    };
}
