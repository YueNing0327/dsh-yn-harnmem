/**
 * Index health symptoms (S4 of the dream design) for the scheduler.
 *
 * Two tiers, because a full content scan on every render is too expensive:
 *
 *  - cheap tier (every render): manifest seq vs store seq, per-shard index seq
 *    vs shard seq, declared-vs-actual doc counts, and dangling `links` computed
 *    from the documents already in memory;
 *  - deep tier (at most once per interval per home): `freshness(store)`, which
 *    compares each index doc against the record on disk.
 *
 * Emission is decoupled from computation: the steady state writes nothing. A
 * row set is only appended when its signature changes, or when the last emit is
 * older than `reemitMs` (12 h) so a persistent symptom stays inside the
 * scheduler's 24 h key window.
 *
 * Privacy: rows carry ids, shard names, counts and causes only. Never a title,
 * description, body or path.
 */

import { freshness } from './freshness.js';

/** Deep check / re-emit cadence per home. */
export const INDEX_HEALTH_INTERVAL_MS = 3_600_000;
export const INDEX_HEALTH_REEMIT_MS = 12 * 3_600_000;
/** Dangling-link candidates resolved through the store before being reported. */
const MAX_LINK_CANDIDATES = 20;

/** home -> {sig, ts, deepTs}. Per-process only; a restart re-checks once. */
const memo = new Map();

/** Test/ops hook: forget cached signatures (e.g. after restoring a backup). */
export function resetIndexHealthMemo(home) {
    if (home == null) memo.clear();
    else memo.delete(home);
}

function sameJson(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Collect the index-health issues of one home.
 *
 * @returns {Promise<Array<{code:string,id:string} & Record<string,unknown>>>}
 *   issue list in layoutIssue shape (code + id + numeric/string details), ready
 *   for symptomRows(). Empty when the index is healthy.
 */
export async function indexHealthIssues(options = {}) {
    const {home, store, shards, indexes, docs, now = Date.now()} = options;
    if (!store || !home || !Array.isArray(shards) || !Array.isArray(indexes)) return [];
    const intervalMs = Number.isFinite(options.intervalMs) ? options.intervalMs : INDEX_HEALTH_INTERVAL_MS;
    const state = memo.get(home) ?? {sig: null, ts: 0, deepTs: 0};
    memo.set(home, state);
    const byName = new Map();
    let seq = null;
    try {
        seq = typeof store.seqState === 'function'
            ? await store.seqState()
            : {seq: await store.getSeq(), shards: {}};
    } catch { seq = null; }
    const manifest = typeof store.readManifest === 'function'
        ? await store.readManifest().catch(() => null)
        : null;
    const declared = new Map((Array.isArray(manifest?.shards) ? manifest.shards : [])
        .map(entry => [entry?.name, entry?.docs]));
    const issues = [];
    const push = (code, id, extra) => { if (id) issues.push({code, id, ...extra}); };

    // Cheap tier: index lag and declared-count drift.
    const moving = seq != null && manifest != null && Number.isFinite(manifest.seq) && manifest.seq !== seq.seq;
    if (moving) push('index_stale', 'manifest', {cause: 'manifest'});
    for (const [i, shard] of shards.entries()) {
        const index = indexes[i];
        if (!shard?.name) continue;
        byName.set(shard.name, index);
        const shardSeq = seq?.shards?.[shard.name];
        if (Number.isFinite(shardSeq) && Number.isFinite(index?.seq) && index.seq !== shardSeq) {
            push('index_stale', shard.name, {cause: 'shard'});
        }
        const claimed = declared.get(shard.name);
        const actual = Array.isArray(index?.docs) ? index.docs.length : null;
        if (Number.isFinite(claimed) && actual != null && claimed !== actual) {
            push('index_mismatch', shard.name, {declared: claimed, docs: actual});
        }
    }
    for (const [name, claimed] of declared) {
        if (byName.has(name) || !Number.isFinite(claimed)) continue;
        push('index_mismatch', name, {declared: claimed, docs: 0});
    }

    // Deep tier, throttled per home: index doc vs record on disk, plus the
    // (costlier) existence probes for links that this render cannot resolve.
    const deep = typeof options.forceDeep === 'boolean' ? options.forceDeep : now - state.deepTs >= intervalMs;
    if (deep) {
        state.deepTs = now;
        let deep = null;
        try { deep = await freshness(store); } catch { deep = null; }
        if (deep) {
            if (deep.manifestStale && !moving) push('index_stale', 'manifest', {cause: 'manifest'});
            for (const row of Array.isArray(deep.shards) ? deep.shards : []) {
                if (!row?.name) continue;
                const actual = Array.isArray(byName.get(row.name)?.docs) ? byName.get(row.name).docs.length : 0;
                if (row.shardStale && !issues.some(issue => issue.code === 'index_stale' && issue.id === row.name)) {
                    push('index_stale', row.name, {cause: 'shard'});
                }
                if (row.contentStale && !issues.some(issue => issue.code === 'index_mismatch' && issue.id === row.name)) {
                    push('index_mismatch', row.name, {declared: declared.get(row.name) ?? actual, docs: actual});
                }
            }
        }
    }

    // Dangling links from the documents this render already loaded.
    const known = new Set((Array.isArray(docs) ? docs : []).map(doc => doc?.id).filter(Boolean));
    const dangling = new Map();
    for (const doc of Array.isArray(docs) ? docs : []) {
        for (const link of Array.isArray(doc?.links) ? doc.links : []) {
            if (typeof link !== 'string' || !link || known.has(link)) continue;
            const entry = dangling.get(link) ?? {from: doc.id, links: 0};
            entry.links += 1;
            dangling.set(link, entry);
        }
    }
    let probed = 0;
    for (const [link, entry] of deep ? dangling : []) {
        if (probed >= MAX_LINK_CANDIDATES) break;
        probed += 1;
        let exists = false;
        if (typeof options.isKnownOutside === 'function') {
            try { exists = (await options.isKnownOutside(link)) === true; } catch { exists = false; }
        }
        if (!exists) push('broken_link', link, {from: entry.from, links: entry.links});
    }

    const sorted = issues.sort((a, b) => a.code.localeCompare(b.code) || String(a.id).localeCompare(String(b.id)));
    // Guard against reporting a lag that resolved while we were looking.
    let after = null;
    try { after = typeof store.getSeq === 'function' ? await store.getSeq() : null; } catch { after = null; }
    // A shard that moved while we were reading is not evidence of a lag.
    const steady = after == null || seq == null || after === seq.seq;
    return steady ? sorted : sorted.filter(issue => issue.code === 'broken_link');
}

/**
 * Decide which issue rows this render should append. Returns [] when the
 * signature is unchanged and the last emit is still inside `reemitMs`.
 */
export function admitIndexHealth(issues, options = {}) {
    const {home, now = Date.now()} = options;
    const intervalMs = Number.isFinite(options.reemitMs) ? options.reemitMs : INDEX_HEALTH_REEMIT_MS;
    const list = Array.isArray(issues) ? issues : [];
    if (!home) return list;
    const prev = memo.get(home) ?? {sig: null, ts: 0, deepTs: 0};
    const sig = JSON.stringify(list);
    if (prev.sig === sig && now - prev.ts < intervalMs) return [];
    memo.set(home, {...prev, sig, ts: now});
    return list;
}
