/**
 * Byte-stable hot-index snapshot ("Option P", 08 §4).
 *
 * The injected text must be identical across turns so the provider prefix cache
 * stays warm. This manager therefore does no I/O on the steady-state path: it
 * serves the cached `ContextBlock.text` and rebuilds only when marked dirty
 * (memory_write/compaction/manual) or when the local calendar day changed.
 * Rebuilds go through `HarnMem.ensureContext()`, which is itself deterministic.
 */
import { createHash } from "node:crypto";
import { emitHotAudit } from "./hot-audit.js";
/** Budget for an async rebuild on the pre-step fast path (08 §3). */
export const PRE_STEP_BUDGET_MS = 300;
/** Rebuild reasons that may name themselves in an audit row; all else is "other". */
const AUDIT_REASONS = new Set(["session_start", "resume", "compaction", "memory_write", "day_rollover", "valid_from", "always"]);
const auditReason = (reason) => AUDIT_REASONS.has(reason) ? reason : "other";
export function sha256(text) {
    return createHash("sha256").update(text, "utf8").digest("hex");
}
export function localDayKey(now) {
    const date = new Date(now);
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
}
export class SnapshotManager {
    engine;
    log;
    now;
    snap = null;
    withheld = new WeakSet();
    counts = {withheld:0, failed:0, timeout:0, recovered:0};
    refreshSequence = 0;
    clockNow() { return this.now(); }
    lastRefreshAt = null;
    get stagnation() { return this.withheld.has(this.snap?.block); }
    get statusCounts() { return {...this.counts}; }
    dirty = true;
    dirtyReason = "session_start";
    inflight = null;
    rebuild_required = false;
    lastWarningsSig = null;
    constructor(engine, log, now = Date.now) {
        this.engine = engine;
        this.log = log;
        this.now = now;
    }
    get current() {
        return this.snap;
    }
    get sha() {
        return this.snap?.sha ?? null;
    }
    get rebuildRequired() {
        return this.rebuild_required;
    }
    /** Verify in-memory snapshot integrity against its primed digests. */
    verifyIntegrity() {
        if (!this.snap) return false;
        const block = this.snap.block;
        const textValid = typeof block?.text === "string" && sha256(block.text) === this.snap.sha;
        const idsValid = Array.isArray(block?.ids) && sha256(JSON.stringify(block.ids)) === this.snap.idsSha;
        if (!textValid || !idsValid) {
            this.rebuild_required = true;
            this.dirty = true;
            this.dirtyReason = "corrupted";
            this.engine()?.invalidateContext?.();
            return true;
        }
        return false;
    }
    /** In-memory text only — this is the callback used by the prompt section. */
    text() {
        if (this.verifyIntegrity()) return "";
        const block = this.snap?.block;
        if (this.withheld.has(block)) return "";
        if (block?.earliestValidTo != null && this.clockNow() >= block.earliestValidTo) {
            this.withheld.add(block);
            this.counts.withheld++;
            // Durable counterpart of the in-memory counter: the scheduler and the
            // replay study need the moment injection went dark, not just a number
            // that dies with the process.
            emitHotAudit("hot_withheld", {
                reason: "deadline",
                since: block.earliestValidTo,
                bytes: Buffer.byteLength(block.text ?? "", "utf8"),
                tokens: Number.isFinite(block.tokensEstimate) ? block.tokensEstimate : 0,
                ids: Array.isArray(block.ids) ? block.ids.length : 0,
            }, this.engine, "withheld|" + (this.snap?.sha ?? "block"), this.log);
            return "";
        }
        return block?.text ?? "";
    }
    markDirty(reason) {
        this.dirty = true;
        this.dirtyReason = reason;
    }
    /** Adopt a block that was already built (session start) — no extra disk read. */
    reportWarnings(block) {
        const warnings = block.warnings ?? [];
        const sig = JSON.stringify(warnings);
        if (sig !== this.lastWarningsSig) {
            this.lastWarningsSig = sig;
            for (const warning of warnings) this.log.warn('snapshot.quota', {warning});
        }
    }
    prime(block, reason) {
        this.reportWarnings(block);
        const ids = Array.isArray(block.ids) ? block.ids : [];
        const snapshot = {
            block,
            sha: sha256(block.text ?? ""),
            idsSha: sha256(JSON.stringify(ids)),
            dayKey: localDayKey(this.now()),
        };
        if (this.withheld.has(this.snap?.block) && !this.withheld.has(block) &&
            (block.earliestValidTo == null || this.clockNow() < block.earliestValidTo)) this.counts.recovered++;
        this.lastRefreshAt = this.now();
        this.snap = snapshot;
        this.rebuild_required = false;
        this.dirty = false;
        this.dirtyReason = reason;
        // De-duplicated by the block hash: a rebuild that returns byte-identical
        // content writes nothing, so a long clean session stays quiet.
        emitHotAudit("hot_snapshot", {
            reason: auditReason(reason),
            bytes: Buffer.byteLength(block.text ?? "", "utf8"),
            tokens: Number.isFinite(block.tokensEstimate) ? block.tokensEstimate : 0,
            ids: Array.isArray(block.ids) ? block.ids.length : 0,
            withheld: this.withheld.has(block) ? 1 : 0,
        }, this.engine, snapshot.sha, this.log);
        return snapshot;
    }
    /**
     * Refresh only when dirty / missing / crossed a local day. Budgeted on the
     * pre-step path; on timeout or failure the previous snapshot keeps serving.
     */
    async ensureFresh(reason, budgetMs = Number.POSITIVE_INFINITY) {
        const engine = this.engine();
        if (!engine)
            return;
        const corrupted = this.verifyIntegrity();
        const dayChanged = this.snap !== null && this.snap.dayKey !== localDayKey(this.now());
        // Always ask core for its current block: core checks the shared-layer
        // source signature, so another workspace can invalidate this RAM snapshot.
        // A clean core cache still returns the same block without rebuilding.
        if (!this.dirty && !corrupted && this.snap !== null && !dayChanged)
            reason = reason ?? "always";
        if (this.inflight) {
            await this.inflight;
            return;
        }
        const block = this.snap?.block;
        const activationDue = block?.nextValidFrom != null && this.clockNow() >= block.nextValidFrom;
        const effective = corrupted ? "corrupted" : dayChanged ? "day_rollover" : this.dirty ? this.dirtyReason : activationDue ? "valid_from" : reason;
        if (corrupted || this.rebuild_required) engine.invalidateContext?.();
        const sequence = ++this.refreshSequence;
        const work = (async () => {
            const startedAt = this.now();
            try {
                const block = await engine.ensureContext(effective);
                if (sequence !== this.refreshSequence) return;
                const snapshot = this.prime(block, effective);
                this.log.debug("snapshot.rebuilt", {
                    reason: effective,
                    sha: snapshot.sha,
                    bytes: Buffer.byteLength(block.text, "utf8"),
                    tokensEstimate: block.tokensEstimate,
                    ids: block.ids.length,
                    elapsedMs: this.now() - startedAt,
                });
            }
            catch (err) {
                // fail closed: keep the previous bytes, retry on the next trigger.
                this.counts.failed++;
                this.log.warn("snapshot.failed", { reason: effective, error: errorMessage(err) });
                // Code only: an error message can carry a path or a record body.
                const code = typeof err?.code === "string" && /^[A-Z][A-Z0-9_]{1,31}$/.test(err.code) ? err.code : null;
                emitHotAudit("hot_refresh_failed", { reason: auditReason(effective), code }, this.engine, code ?? "failed", this.log);
            }
        })();
        this.inflight = work;
        try {
            if (Number.isFinite(budgetMs)) {
                const timeout = new Promise((resolve) => {
                    const timer = setTimeout(() => resolve("timeout"), budgetMs);
                    timer.unref?.();
                });
                const outcome = await Promise.race([work, timeout]);
                if (outcome === "timeout") {
                    this.counts.timeout++;
                    this.log.warn("snapshot.timeout", { reason: effective, budgetMs });
                    emitHotAudit("hot_refresh_timeout", {
                        reason: auditReason(effective),
                        budgetMs,
                        bytes: Buffer.byteLength(this.snap?.block?.text ?? "", "utf8"),
                    }, this.engine, auditReason(effective) + "|" + budgetMs, this.log);
                    // Keep `dirty` so the next pre-step retries; `work` keeps running in
                    // the background and its result is adopted when it settles.
                }
            }
            else {
                await work;
            }
        }
        finally {
            this.inflight = null;
        }
    }
    /** Force a rebuild now (compaction, resume, manual consolidation). */
    async refresh(reason, budgetMs = Number.POSITIVE_INFINITY) {
        this.dirty = true;
        this.dirtyReason = reason;
        await this.ensureFresh(reason, budgetMs);
    }
}
export function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
//# sourceMappingURL=snapshot.js.map