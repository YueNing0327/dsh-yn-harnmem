/**
 * Retrieval: source-typed lexical search and independent deterministic hot-index assembly.
 * injection. No embeddings, no network. See docs/design/03-retrieval.md.
 */
import type { ContextBlock, ContextReason, HarnMemConfig, ReadOptions, ReadResult, ScoreParts, SearchOptions, SearchResult } from "./types.js";
import type { Store } from "./store.js";
import type { DocMeta, IndexManager, ShardIndex } from "./indexer.js";
export interface RetrievalDeps {
    store: Store;
    index: IndexManager;
    config: HarnMemConfig;
    getProjectId: () => string | undefined;
    loadSynonyms: () => Map<string, string[]>;
}
export interface RankedCandidate {
    doc: DocMeta;
    score: number;
    parts: ScoreParts;
    index: ShardIndex;
    docIdx: number;
}
export declare class Retriever {
    private readonly deps;
    private pendingUsage;
    constructor(deps: RetrievalDeps);
    setConfig(config: HarnMemConfig): void;
    now(): number;
    pendingUsageUpdates(): Map<string, {
        lastUsed: number;
        usedCount: number;
    }>;
    resetUsage(): void;
    private shards;
    private isEligible;
    private scoreParts;
    private rankAuthored;
    private aliasNavigation;
    search(opts: SearchOptions): Promise<SearchResult>;
    private shouldAbstain;
    private renderHitCost;
    private noteUsage;
    /** Read one memory (optionally as-of a historical time). */
    read(id: string, opts?: ReadOptions): Promise<ReadResult | null>;
    private findShardFor;
    /**
     * Build the injected markdown block. Deterministic given (store, config,
     * project, now-second): the adapter caches it to keep the prompt prefix
     * byte-stable between turns.
     */
    buildContext(reason?: ContextReason): Promise<ContextBlock>;
}
export declare const CONTEXT_HEADER = "## HarnMem memory (cross-harness; stable snapshot)";
/**
 * Build the injected SSOT footer for a tool-name prefix. Adapters register
 * tools under different prefixes (pi/omp/dsh default to "harnmem_", the MCP
 * servers to "harnmem_", third-party integrations to anything); the footer
 * must name the search tool exactly as the model sees it. The empty string is
 * a valid prefix (tools registered without one, e.g. plain `search`); invalid
 * values fall back to the historical "memory_" default so output stays
 * deterministic.
 */
export declare function contextFooter(toolPrefix?: string): string;
/** Footer for the default "memory_" tool names (kept for backward compatibility). */
export declare const CONTEXT_FOOTER: string;
/** Digest page summary used by the injected hot index. */
export interface HotDigest {
    name?: string;
    sources?: unknown;
    title: string;
    body: string;
}
export interface HotContextOptions {
    now: number;
    budgetTokens: number;
    maxPinned?: number;
    maxPinnedRule?: number;
    maxPinnedProfile?: number;
    legacyPinnedCap?: number;
    toolPrefix?: string;
    hotEntries: number;
    decayPerHour: number;
}
/** A structured layout finding; `code` maps to a dream-scheduler symptom kind. */
export interface HotIssue {
    code: 'sensitive' | 'sensitive_missing' | 'validTo_expired' | 'digest_stale' | 'digest_block' | 'pinned_overflow' | 'oversize' | 'hot_budget';
    /** Memory id, digest name, or pool key ('rule' | 'profile' | 'hot'). Never free text. */
    id: string;
    scope?: string;
    validTo?: number;
    since?: number;
    bytes?: number;
    byteBudget?: number;
    tokens?: number;
    tokenBudget?: number;
    pinned?: number;
    overflow?: number;
    cap?: number;
    pool?: string;
    sources?: number;
}
/** Expired active rows are excluded before allocation; warnings include validTo_expired:<id>. */
export declare function isCurrentlyValid(doc: {status?: string; validFrom?: number; validTo?: number | null}, at: number): boolean;
export interface HotContextLayout {
    ruleBytes:number;
    ruleCandidates:import('./types.js').RuleCandidate[];
    earliestValidTo: number | null;
    nextValidFrom: number | null;
    warnings: string[];
    blockedIds: string[];
    sections: string[];
    ids: string[];
    tokensEstimate: number;
    hasContent: boolean;
    /** Structured counterparts of `warnings` (ids/counts only, no bodies). */
    issues: HotIssue[];
    /** Records eligible to appear in this render (candidate set for coverage). */
    eligibleIds: string[];
    budget: { tokenBudget: number; byteBudget: number };
}
/**
 * Deterministic hot-index layout shared by the async engine path and the
 * synchronous cold-start fallback (see `hot-context.ts`). Pure function: given
 * the same docs/digests/options it renders identical bytes, which keeps the
 * injected block byte-stable across harness restarts.
 */
export declare function layoutHotContext(docs: readonly DocMeta[], digests: readonly HotDigest[], options: HotContextOptions): HotContextLayout;
/** Render the exact injected block around a hot-index layout. */
export declare function renderContextText(sections: readonly string[], footer?: string): string;
//# sourceMappingURL=retrieval.d.ts.map