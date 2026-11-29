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
/** Budget for an async rebuild on the pre-step fast path (08 §3). */
export const PRE_STEP_BUDGET_MS = 300;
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
    constructor(engine, log, now = Date.now) {
        this.engine = engine;
        this.log = log;
        this.now = now;
    }
    get current() {
        return this.snap;
    }
    /** In-memory text only — this is the callback used by the prompt section. */
    text() {
        const block = this.snap?.block;
        if (this.withheld.has(block)) return "";
        if (block?.earliestValidTo != null && this.clockNow() >= block.earliestValidTo) {
            this.withheld.add(block);
            this.counts.withheld++;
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
        if (block !== this.snap?.block) for (const warning of block.warnings ?? []) this.log.warn('snapshot.quota', {warning});
    }
    prime(block, reason) {
        this.reportWarnings(block);
        const snapshot = {
            block,
            sha: sha256(block.text),
            dayKey: localDayKey(this.now()),
        };
        if (this.withheld.has(this.snap?.block) && !this.withheld.has(block) &&
            (block.earliestValidTo == null || this.clockNow() < block.earliestValidTo)) this.counts.recovered++;
        this.lastRefreshAt = this.now();
        this.snap = snapshot;
        this.dirty = false;
        this.dirtyReason = reason;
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
        const dayChanged = this.snap !== null && this.snap.dayKey !== localDayKey(this.now());
        // Always ask core for its current block: core checks the shared-layer
        // source signature, so another workspace can invalidate this RAM snapshot.
        // A clean core cache still returns the same block without rebuilding.
        if (!this.dirty && this.snap !== null && !dayChanged)
            reason = reason ?? "always";
        if (this.inflight) {
            await this.inflight;
            return;
        }
        const effective = dayChanged ? "day_rollover" : this.dirty ? this.dirtyReason : reason;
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