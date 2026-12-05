// Budget includes the serialized model-facing payload (UTF-8, including JSON escaping).
export const SEARCH_WIRE_BYTES = 8000;
export const RAW_FALLBACK_DEFAULTS = Object.freeze({rawFallbackMinNotes: 1, rawFallbackMinScore: 0, rawFallbackMaxPercent: 30});
export const rawEvidenceBytes = text => Buffer.byteLength(JSON.stringify({rawEvidence:text}));
export const sourceKey = (session, seq) => JSON.stringify([session, seq]);
export function rawFallbackPlan(wire, result, settings = {}) {
    const {rawFallbackMinNotes, rawFallbackMinScore, rawFallbackMaxPercent} = {...RAW_FALLBACK_DEFAULTS, ...settings};
    const payload = JSON.parse(wire);
    const shown = new Set(payload.results.map(hit => hit.id));
    const notes = result.results.filter(hit => shown.has(hit.id));
    const qualified = rawFallbackMinScore === 0 ? notes.length
        : notes.filter(hit => Number.isFinite(hit.score) && hit.score >= rawFallbackMinScore).length;
    const missing = rawFallbackMinNotes - qualified;
    const maxBytes = Math.min(Math.floor(SEARCH_WIRE_BYTES * rawFallbackMaxPercent / 100), SEARCH_WIRE_BYTES - Buffer.byteLength(wire));
    if (missing <= 0 || maxBytes <= Buffer.byteLength(',"rawEvidence":""')) return null;
    const exclude = new Set(notes.flatMap(hit => (hit.evidenceRefs ?? []).map(ref => sourceKey(ref.session, ref.seq))));
    return {maxBytes, maxBlocks: missing, exclude};
}
export async function packRawFallback({wire,result,settings,search,stillEligible = () => true}) {
    const plan = rawFallbackPlan(wire, result, settings);
    if (!plan || !stillEligible()) return wire;
    const raw = await search(plan);
    if (!raw?.text || !stillEligible()) return wire;
    const payload = {...JSON.parse(wire), rawEvidence: raw.text};
    const packed = JSON.stringify(payload);
    return Buffer.byteLength(packed) - Buffer.byteLength(wire) <= plan.maxBytes ? packed : wire;
}
