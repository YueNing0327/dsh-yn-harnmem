// Normal desktop search keeps its own short-note rendering. Only oversized returns need
// compression to the first-step wire budget. Never remove lower-ranked IDs just to
// make more room for top-1 text; a note remains directly readable by ID.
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
