/**
 * Per-agent session lifecycle: one HarnMem engine per root agent.
 *
 * Hook mapping (docs/design/08-dsh-adapter.md §3):
 * - `agent/created`   → open engine, sessionStart, prime snapshot
 * - `agent/pre-step`  → budgeted snapshot refresh, then next()
 * - `session/event`   → append digest entries; compaction marks dirty
 * - `turn/end`        → write counter (periodic consolidation)
 * - `agent/disposed`  → bounded sessionEnd + close
 * - `session/disposed` / `context.effect` cleanup → close everything
 */
import { HarnMem, type LlmFn } from "@harnmem/core";
import type { EffectiveSettings } from "./config.js";
import { TranscriptDigest } from "./digest.js";
import type { HostAgent, HostContext } from "./host.js";
import { Logger } from "./log.js";
import { type LlmHandle } from "./llm.js";
import { SnapshotManager } from "./snapshot.js";
/** Child agents (subagents) are read-only: they must not write or extract. */
export declare function isChildAgent(agent: HostAgent | undefined): boolean;
export interface AgentSession {
    agent: HostAgent;
    sessionId: string;
    cwd: string;
    readOnly: boolean;
    settings: EffectiveSettings;
    log: Logger;
    llm: LlmHandle | null;
    engine: HarnMem | null;
    opening: Promise<HarnMem | null> | null;
    snapshot: SnapshotManager;
    legacyNoticeSegments?:number;
    degradedReason?:'in-history-provider'|null;
    ruleLogPending?:Promise<void>;
    digest: TranscriptDigest;
    /** memory_write actions performed by the model in this session. */
    modelWrites: number;
    turns: number;
    startedAt: number;
    closed: boolean;
    coldWarnings?: string;
    /** In-flight dispose; concurrent callers (agent + session events) share it. */
    ending: Promise<void> | null;
    /** In-flight resume catch-up extraction; dispose joins it before closing. */
    catchup: Promise<void> | null;
}
export declare class SessionManager {
    private readonly ctx;
    private readonly settings;
    private readonly log;
    private readonly states;
    constructor(ctx: HostContext, settings: EffectiveSettings, log: Logger);
    get(sessionId: string): AgentSession | undefined;
    forAgent(agent: HostAgent | undefined): AgentSession | undefined;
    /**
     * Synchronous text for the system-prompt section callback.
     *
     * The host assembles the prompt before `agent/pre-step` runs and before the
     * async attach finishes, so on the first turn the in-memory snapshot can
     * still be empty. Falling back to `renderHotContextSync` reads the persisted
     * index directly and keeps injection available from the first turn. Once the
     * snapshot is primed, it wins (it is byte-stable and reflects `memory_write`).
     */
    textFor(agent: HostAgent | undefined): string;
    /** `agent/created` — open the engine and inject the first snapshot. */
    attach(agent: HostAgent, reason?: "session_start" | "resume"): Promise<AgentSession>;
    private serialize;
    private extractNow;
    extract(state: AgentSession, reason: string, bestEffort?: boolean): Promise<unknown>;
    unloading?: boolean;
    beforeCompress(state: AgentSession): Promise<void>;
    sweepExtraction(keepGoing?: () => boolean, day?: string): Promise<boolean>;
    /**
     * Bridge-safe provider/model strings for logs (never the raw adapter
     * objects, which can carry credentials).
     */
    private routeInfo;
    /**
     * Shared result logging for `session.end` and `extract.catchup`. Runs after
     * core's single deadline settled; a `skipReason:'truncated'` or failed run
     * logs at warn level (message + ".truncated" / ".failed").
     */
    private logExtraction;
    private readExtraction;
    /** Open (or reuse) the core engine for a state. Concurrent callers share one open. */
    private open;
    /** Ensure an engine exists before tool use (tools may run before attach settles). */
    requireEngine(state: AgentSession): Promise<HarnMem | null>;
    /**
     * `agent/pre-step` — refresh when dirty or the local day rolled over. The host
     * awaits this, so a failing refresh must never block the turn: it falls back
     * to the previous snapshot.
     */
    preStep(state: AgentSession): Promise<void>;
    observeRuleRequest(request:{sessionId?:string;messages?:unknown[]}):void;
    /** `session/event` — digest accumulation plus compaction-driven rebuild. */
    onSessionEvent(state: AgentSession, event: unknown): void;
    /** `turn/end` — optional periodic consolidation. */
    onTurnEnd(state: AgentSession): void;
    /** Called after the model wrote a memory; keeps the injected snapshot fresh. */
    afterModelWrite(state: AgentSession): Promise<void>;
    /**
     * `agent/disposed` — bounded extraction then close. Idempotent: the host may
     * fire both `agent/disposed` and `session/disposed` (or a reload may race a
     * dispose), and a second run must join the first instead of double-extracting.
     */
    dispose(state: AgentSession, reason?: string): Promise<void>;
    private runDispose;
    /** Close every remaining engine (context unload / session disposed). */
    closeAll(): Promise<void>;
}
export type { LlmFn };
//# sourceMappingURL=sessions.d.ts.map