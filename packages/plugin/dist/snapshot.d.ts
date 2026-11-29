/**
 * Byte-stable hot-index snapshot ("Option P", 08 §4).
 *
 * The injected text must be identical across turns so the provider prefix cache
 * stays warm. This manager therefore does no I/O on the steady-state path: it
 * serves the cached `ContextBlock.text` and rebuilds only when marked dirty
 * (memory_write/compaction/manual) or when the local calendar day changed.
 * Rebuilds go through `HarnMem.ensureContext()`, which is itself deterministic.
 */
import type { ContextBlock, ContextReason, HarnMem } from "@harnmem/core";
import type { Logger } from "./log.js";
/** Budget for an async rebuild on the pre-step fast path (08 §3). */
export declare const PRE_STEP_BUDGET_MS = 300;
export interface Snapshot {
    block: ContextBlock;
    /** sha256 of block.text; logged for byte-stability assertions. */
    sha: string;
    /** Local day the snapshot was built (YYYY-MM-DD); used for day_rollover. */
    dayKey: string;
}
export declare function sha256(text: string): string;
export declare function localDayKey(now: number): string;
export declare class SnapshotManager {
    private readonly engine;
    private readonly log;
    private readonly now;
    private snap;
    private dirty;
    private dirtyReason;
    private inflight;
    private reportWarnings;
    constructor(engine: () => HarnMem | null, log: Logger, now?: () => number);
    lastRefreshAt:number|null;
    get stagnation():boolean;
    clockNow(): number;
    get statusCounts(): Readonly<{withheld:number; failed:number; timeout:number; recovered:number}>;
    get current(): Snapshot | null;
    /** In-memory text only — this is the callback used by the prompt section. */
    text(): string;
    markDirty(reason: ContextReason): void;
    /** Adopt a block that was already built (session start) — no extra disk read. */
    prime(block: ContextBlock, reason: ContextReason): Snapshot;
    /**
     * Refresh only when dirty / missing / crossed a local day. Budgeted on the
     * pre-step path; on timeout or failure the previous snapshot keeps serving.
     */
    ensureFresh(reason: ContextReason, budgetMs?: number): Promise<void>;
    /** Force a rebuild now (compaction, resume, manual consolidation). */
    refresh(reason: ContextReason, budgetMs?: number): Promise<void>;
}
export declare function errorMessage(error: unknown): string;
//# sourceMappingURL=snapshot.d.ts.map