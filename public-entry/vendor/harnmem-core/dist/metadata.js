export const ANCHOR_EXCEPTIONS = Object.freeze(['seed', 'preference', 'external', 'general']);
export function validException(value) {
    return ANCHOR_EXCEPTIONS.includes(value) ? value : undefined;
}
// Release boundary for legacy records; use creation, never last update time.
export const ANCHOR_REQUIRED_FROM = Date.parse('2026-11-22T15:59:30.002Z');
export function anchorClass(record) {
    if (record.evidenceRefs?.length) return 'anchored';
    if (validException(record.anchorException)) return 'exception';
    if (record.source?.session?.startsWith('seed-') || record.created < ANCHOR_REQUIRED_FROM) return 'legacy';
    return 'missing';
}
export function anchorCounts() {
    return { anchored: 0, exception: 0, legacy: 0, missing: 0 };
}

/** Stable, ordered set of event coordinates. Never infer a seq or coerce a string. */
export function evidenceRefs(value, allowed) {
    const whitelist = allowed && new Set(allowed.map(ref => JSON.stringify([ref.session, ref.seq])));
    const refs = new Map();
    for (const ref of Array.isArray(value) ? value : []) {
        if (typeof ref?.session !== "string" || !ref.session.trim() || !Number.isSafeInteger(ref.seq) || ref.seq < 0)
            continue;
        const key = JSON.stringify([ref.session, ref.seq]);
        if (whitelist && !whitelist.has(key)) continue;
        const prior = refs.get(key)?.verified;
        const verified = whitelist || prior === true ? true : ref.verified ?? prior;
        refs.set(key, { session: ref.session, seq: ref.seq, ...(typeof verified === 'boolean' ? { verified } : {}) });
    }
    return [...refs.values()];
}
export function aliasesOf(value) {
    return [...new Set((Array.isArray(value) ? value : []).filter(s => typeof s === "string").map(s => s.trim()).filter(Boolean))];
}
export function evidenceCount(legacy, refs, fallback = 1) {
    const count = Number.isSafeInteger(legacy) && legacy >= 0 ? legacy : Array.isArray(legacy) ? legacy.length : fallback;
    return Math.max(count, refs.length);
}
