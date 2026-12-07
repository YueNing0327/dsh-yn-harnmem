/**
 * Structured hot-layer symptoms for the dream scheduler (SCHED-CONTRACT.md §readSignals).
 *
 * The injected block must stay byte-stable, so this module never touches the
 * rendered text: it only turns the per-render `layoutHotContext` findings into
 * machine-readable audit rows (`state/audit.jsonl`) whose `kind` + `targetId`
 * match the scheduler's mechanical signal kinds, plus one `hot_coverage` row per
 * render carrying the candidate-minus-presented id sets.
 *
 * Privacy rules enforced here (see HOT-COVERAGE-CONTRACT.md):
 *   - rows carry ids, digest names, counts and budgets only; never a title,
 *     description, body, snippet or query;
 *   - detail keys are allowlisted, so a stray field on an issue cannot leak;
 *   - sensitive records stay out of every row except the historical
 *     `sensitive_block` id list (compat with the pre-0.4.56 audit line).
 */

/** Hard byte ceiling of the injected block (matches layoutHotContext). */
export const HOT_BUDGET_BYTES = 10240;
/** Per-pool byte ceilings (规矩 / 画像). */
export const RULE_BYTES_CAP = 4096;
export const PROFILE_BYTES_CAP = 6144;

/** Kinds this module can emit; all are read back by dream-signals.readDreamSignals. */
export const SYMPTOM_KINDS = Object.freeze([
    'sensitive_block', 'sensitive_missing', 'validTo_expired', 'digest_stale',
    'digest_block', 'pinned_overflow', 'oversize', 'hot_budget',
    'broken_link', 'index_stale', 'index_mismatch',
]);

/** Only these keys survive from an issue onto an audit row (no free text). */
const DETAIL_KEYS = ['since', 'bytes', 'byteBudget', 'tokens', 'tokenBudget', 'pinned', 'overflow', 'cap', 'pool', 'sources', 'consecutiveMisses',
    'cause', 'declared', 'docs', 'from', 'links'];

/** Layout code -> scheduler symptom kind. Unknown codes stay layout-only. */
const KIND_BY_CODE = Object.freeze({
    sensitive: 'sensitive_block',
    sensitive_missing: 'sensitive_missing',
    validTo_expired: 'validTo_expired',
    digest_stale: 'digest_stale',
    digest_block: 'digest_block',
    pinned_overflow: 'pinned_overflow',
    oversize: 'oversize',
    hot_budget: 'hot_budget',
    // Index health (see index-health.js)
    broken_link: 'broken_link',
    index_stale: 'index_stale',
    index_mismatch: 'index_mismatch',
});

/** Token/byte ceilings for one render; single source of truth for both paths. */
export function hotBudgetCaps(budgetTokens) {
    const tokens = Number.isFinite(budgetTokens) && budgetTokens > 0 ? Math.floor(budgetTokens) : 0;
    return {
        tokenBudget: tokens,
        byteBudget: Math.min(HOT_BUDGET_BYTES, Math.floor(tokens * 5.2)),
        ruleBytesCap: RULE_BYTES_CAP,
        profileBytesCap: PROFILE_BYTES_CAP,
    };
}

function detailOf(issue) {
    const out = {};
    for (const key of DETAIL_KEYS) {
        const value = issue[key];
        if (value == null) continue;
        if (typeof value === 'number' ? !Number.isFinite(value) : typeof value !== 'string') continue;
        out[key] = value;
    }
    return out;
}

/**
 * One audit row per distinct (kind, targetId) finding of this render.
 * `ts` is the write time (readers window on it); `since` keeps the onset.
 */
export function symptomRows(layout, options = {}) {
    const now = Number.isFinite(options.ts) ? options.ts : (Number.isFinite(options.now) ? options.now : Date.now());
    const rows = new Map();
    const issues = Array.isArray(layout?.issues) ? layout.issues : [];
    for (const issue of (Array.isArray(options.extraIssues) ? issues.concat(options.extraIssues) : issues)) {
        if (!issue || typeof issue !== 'object') continue;
        const kind = KIND_BY_CODE[issue.code];
        if (!kind) continue;
        const targetId = typeof issue.id === 'string' && issue.id ? issue.id : (typeof issue.name === 'string' && issue.name ? issue.name : null);
        if (!targetId) continue;
        const key = kind + '\u0000' + targetId;
        if (rows.has(key)) continue;
        const row = { ts: now, kind, targetId };
        if (Number.isFinite(issue.validTo)) row.since = issue.validTo;
        Object.assign(row, detailOf(issue));
        if (options.reason && kind !== 'sensitive_block') row.reason = options.reason;
        rows.set(key, row);
    }
    return [...rows.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.targetId.localeCompare(b.targetId));
}

/**
 * Candidate-minus-presented coverage for one render. `eligibleIds` are exactly
 * the records that were allowed to be shown (active, non-sensitive, not
 * expired, deduplicated); `presentedIds` are the ids actually in the block.
 * Readers derive never_presented / missing_display from consecutive rows.
 */
export function coverageRow(layout, options = {}) {
    const eligibleIds = Array.isArray(layout?.eligibleIds) ? [...layout.eligibleIds] : [];
    const presentedIds = Array.isArray(layout?.ids) ? [...layout.ids] : [];
    if (!eligibleIds.length && !presentedIds.length) return null;
    const now = Number.isFinite(options.ts) ? options.ts : (Number.isFinite(options.now) ? options.now : Date.now());
    const caps = layout?.budget ?? {};
    const shown = new Set(presentedIds);
    const row = {
        ts: now,
        kind: 'hot_coverage',
        eligibleCount: eligibleIds.length, presentedCount: presentedIds.length,
        pinnedDroppedIds: (layout?.pinnedEligibleIds ?? []).filter(id => !shown.has(id)),
        tokens: Number.isFinite(options.tokens) ? options.tokens : (Number.isFinite(layout?.tokensEstimate) ? layout.tokensEstimate : 0),
        bytes: Number.isFinite(options.bytes) ? options.bytes : (Number.isFinite(layout?.bytes) ? layout.bytes : 0),
    };
    if (Number.isFinite(caps.tokenBudget)) row.tokenBudget = caps.tokenBudget;
    if (Number.isFinite(caps.byteBudget)) row.byteBudget = caps.byteBudget;
    if (options.reason) row.reason = options.reason;
    return row;
}

/**
 * All audit rows for one render, in a stable order: the historical
 * `sensitive_block` line first (byte-for-byte compatible with 0.4.55), then the
 * per-kind symptom rows, then the coverage row.
 */
export function layoutAuditRows(layout, options = {}) {
    const rows = [];
    const now = Number.isFinite(options.ts) ? options.ts : (Number.isFinite(options.now) ? options.now : Date.now());
    if (Array.isArray(layout?.blockedIds) && layout.blockedIds.length) {
        rows.push({ ts: now, kind: 'sensitive_block', ids: [...layout.blockedIds] });
    }
    rows.push(...symptomRows(layout, options));
    const coverage = coverageRow(layout, options);
    if (coverage) rows.push(coverage);
    return rows;
}
