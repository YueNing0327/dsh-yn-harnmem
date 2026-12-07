/**
 * HarnMem public API — frozen contract v1 (see docs/design/07-adapter-contract.md).
 *
 * Harness adapters (pi / dsh / claude / cli) may only depend on this file's
 * exported types and the `HarnMem` facade in `./harnmem.js`. Everything else is
 * internal and may change.
 *
 * Design rules:
 *  - zero runtime dependencies (node: builtins only)
 *  - on-disk format is the SSOT; every index file is rebuildable
 *  - the engine never writes outside `harnmem.home` except for reads
 */
export declare const HARNMEM_API_VERSION = 1;
/** A harness that talks to harnmem. Free-form string, well-known ids below. */
export type HarnessId = "pi" | "dsh" | "claude" | "cli" | (string & {});
/** Four canonical memory types (aligned with dsh-auto-memory / ZCode / Claude Code). */
export type MemoryType = "user" | "feedback" | "project" | "reference";
/** Fine-grained semantics; free-form short tag, used for weighting/display only. */
export type MemoryCategory = "profile" | "preference" | "decision" | "convention" | "lesson" | "pitfall" | "state" | "external" | (string & {});
export type MemoryScope = "user" | "project";
/**
 * Lifecycle state. `superseded` and `archived` are still on disk and readable;
 * `dropped` means moved to `trash/` (restorable until purge).
 */
export type MemoryStatus = "active" | "superseded" | "archived" | "dropped";
/** Where a memory originally came from. */
export interface MemorySource {
    harness: HarnessId;
    session?: string;
    turn?: number;
    ts: number;
    /** Migration origin, if this record was imported from another system. */
    migratedFrom?: {
        system: string;
        path?: string;
        originalId?: string;
    };
}
/** A single memory record (SSOT object; persisted as one markdown file). */
export type AnchorException = 'seed' | 'preference' | 'external' | 'general';
export type AnchorCounts = Record<'anchored' | 'exception' | 'legacy' | 'missing', number>;
export interface MemoryRecord {
    triggers?: string[];
    unverified_write?: true;
    schema: 1;
    /** `mem_` + 26 Crockford Base32 chars (ULID-like, time-sortable). */
    id: string;
    type: MemoryType;
    category?: MemoryCategory;
    scope: MemoryScope;
    /** Project id (`slug-hash`) when scope === "project". */
    project?: string;
    /** Display name of the project at write time (for humans; not authoritative). */
    projectName?: string;
    /** ≤ 80 chars; shown in indexes. */
    title: string;
    /** ≤ 200 chars; one-line hook used by retrieval and injection. */
    description: string;
    /** Markdown body, ≤ 64 KB. */
    content: string;
    tags: string[];
    entities: string[];
    /** 0..10 */
    importance: number;
    /** 0..1 */
    confidence: number;
    pool: 'rule' | 'profile';
    pinned: boolean;
    status: MemoryStatus;
    created: number;
    updated: number;
    lastUsed?: number;
    usedCount: number;
    /** Bi-temporal: when the fact became true (defaults to created). */
    validFrom: number;
    /** Bi-temporal: when the fact stopped being true (null = still true). */
    validTo: number | null;
    /** When the fact was observed/stated (may differ from created on import). */
    observedAt?: number;
    /** Number of corroborating references. */
    evidence: number;
    anchorException?: AnchorException;
    evidenceRefs?: { session: string; seq: number; verified?: boolean }[];
    aliases?: string[];
    source: MemorySource;
    /** Change/merge origin chain (`harness:session#turn`). */
    provenance: string[];
    links: string[];
    supersedes: string[];
    supersededBy: string | null;
    sensitive?: boolean;
    /** Free-form extra frontmatter fields preserved for forward compatibility. */
    extra?: Record<string, unknown>;
}
/** Reasons that trigger a hot-index rebuild. */
export type ContextReason = "session_start" | "resume" | "compaction" | "day_rollover" | "valid_from" | "memory_write" | "manual" | "always";
export interface RuleCandidate { id:string; triggers:string[]; line:string }
export interface ContextBlock {
    ruleBytes?:number;
    ruleCandidates?:RuleCandidate[];
    earliestValidTo?: number | null;
    nextValidFrom?: number | null;
    warnings: string[];
    /** Structured hot-layer findings behind `warnings` (ids/counts only). */
    issues?: import('./retrieval.js').HotIssue[];
    /** Byte-stable injected text. Empty string when there is nothing to inject. */
    text: string;
    reason: ContextReason;
    /** Timestamp the snapshot was built (ms). Never embed this in per-turn text. */
    snapshotAt: number;
    /** Memory ids mentioned in the index. */
    ids: string[];
    /** Rough token estimate (chars/2.8 for mixed CJK). */
    tokensEstimate: number;
}
export interface SearchOptions {
    /** Project full body from the same committed record used for the excerpt. */
    includeContent?: boolean;
    /** Project evidence coordinates from the same visible record, on request only. */
    includeEvidenceRefs?: boolean;
    query: string;
    /** Default 8. */
    limit?: number;
    /** Default "all" (user + current project). */
    scope?: MemoryScope | "all";
    /** Override the current project shard(s). */
    project?: string;
    /** Include archived/superseded records (default false). */
    includeArchived?: boolean;
    /** Include superseded history (default false). */
    includeHistory?: boolean;
    /** Bi-temporal: only facts valid at this instant. */
    asOf?: number | string;
    /** Restrict to records mentioning this entity. */
    entity?: string;
    /** Legacy input. Authored-note rank is lexical only, independent of weights. */
    weights?: Partial<Record<"lex" | "imp" | "conf" | "rec" | "use" | "pin" | "link" | "stale", number>>;
    /** Include per-signal score breakdowns. */
    debug?: boolean;
}
export interface ScoreParts {
    /** Normalized lexical confidence signal for refusal; not the ranking score. */
    lex: number;
    imp: number;
    conf: number;
    rec: number;
    use: number;
    pin: number;
    link: number;
    stale: number;
    /** Raw positive lexical evidence used for ordering. */
    total: number;
}
export interface RedactedSearchHit { id: string; title: string; sensitive: true; }
export interface SearchHit {
    sensitive?: true;
    id: string;
    type: MemoryType;
    category?: MemoryCategory;
    scope: MemoryScope | "shared";
    project?: string;
    title: string;
    description: string;
    /** Body excerpt (~400 chars) when requested. */
    snippet?: string;
    /** Full body, only when includeContent is requested and the record is visible. */
    content?: string;
    evidenceRefs?: MemoryRecord["evidenceRefs"];
    score: number;
    status: MemoryStatus;
    pool: 'rule' | 'profile';
    pinned: boolean;
    /** True when the record is a historical (superseded) version. */
    historical: boolean;
    updated: number;
    parts?: ScoreParts;
}
export interface SearchResult {
    /** Non-enumerable evaluation timestamp for current-mode searches. */
    readonly currentAt?: number;
    query: string;
    total: number;
    /** Budget-limited, redacted display projection (legacy serialized field). */
    results: (SearchHit | RedactedSearchHit)[];
    /** Direct alias of results (non-enumerable, to avoid duplicating full bodies). */
    readonly hits: (SearchHit | RedactedSearchHit)[];
    /** Positive lexical matches in deterministic order, before display budget. */
    retrieval: { id: string; score: number; zeroEvidence: boolean }[];
    /** Authored notes never fill unused rank positions. */
    zeroEvidence: string[];
    /** Exact legacy alias endpoints only; navigation is not answer evidence. */
    navigation: { kind: 'exact-alias'; ids: string[] } | null;
    /** True when the engine decided not to recall anything (no confident match). */
    abstained: boolean;
    /** True when results are surfaced despite abstention as low-confidence evidence. */
    lowConfidence?: boolean;
    debug?: {
        candidateCount: number;
        truncated: string[];
        elapsedMs: number;
        shards: string[];
    };
}
export interface WriteInput {
    triggers?: string[];
    validTo?: number | null;
    type: MemoryType;
    category?: MemoryCategory;
    scope?: MemoryScope | "auto" | "shared";
    project?: string;
    /**
     * Internal: tolerate unknown project names with a sanitized-shard fallback
     * (import replay only). Interactive writes reject unknown projects instead
     * of creating shards no later session can resolve.
     */
    looseProject?: boolean;
    title: string;
    description: string;
    content: string;
    tags?: string[];
    entities?: string[];
    importance?: number;
    confidence?: number;
    pool?: 'rule' | 'profile';
    pinned?: boolean;
    links?: string[];
    supersedes?: string[];
    proposalId?: string;
    evidence?: string[] | number;
    anchorException?: AnchorException;
    evidenceRefs?: { session: string; seq: number; verified?: boolean }[];
    aliases?: string[];
    sensitive?: boolean;
    /** Override source metadata (defaults filled by the engine from config). */
    source?: Partial<MemorySource>;
}
export type WriteAction = "NEW" | "UPDATE" | "SKIP" | "MERGE" | "SUPERSEDE" | "LINK";
export interface DedupeSuggestion {
    kind: 'supersede' | 'merge';
    target: string;
    reason: string;
    titleSim: number;
    sim: number;
    ham: number;
}
export interface WriteResult {
    suggestion?: DedupeSuggestion;
    id: string;
    action: WriteAction;
    /** Ids of records superseded by this write. */
    superseded: string[];
    warnings: string[];
    record?: Omit<MemoryRecord,"scope"> & {scope:MemoryScope|"shared"};
}
export interface ReadOptions {
    /** Read the version valid at this instant (bi-temporal). */
    asOf?: number | string;
    /** Include the superseded history chain. */
    includeHistory?: boolean;
}
export interface ReadResult {
    record: (Omit<MemoryRecord,"scope"> & {scope: MemoryScope | "shared"}) | {id: string; sensitive: true};
    /** Ids of records that link to this one. */
    backlinks: string[];
    /** Older versions when `includeHistory` is true. */
    history?: MemoryRecord[];
}
export interface ImportOptions {
    /** Apply the same dedupe/supersede decisions as `write` (default false). */
    dedupe?: boolean;
    /** Compute decisions but don't write anything. */
    dryRun?: boolean;
}
/**
 * Bulk-import shape: like WriteInput but with explicit identity/timestamps/
 * lifecycle fields so migrations and eval corpora can materialize exact records
 * without the interactive dedupe path.
 */
export interface ImportRecord {
    id?: string;
    type: MemoryType;
    title: string;
    description?: string;
    content?: string;
    category?: MemoryCategory;
    scope?: MemoryScope;
    project?: string;
    projectName?: string;
    tags?: string[];
    entities?: string[];
    importance?: number;
    confidence?: number;
    pool?: 'rule' | 'profile';
    pinned?: boolean;
    status?: MemoryStatus;
    created?: number;
    updated?: number;
    lastUsed?: number;
    usedCount?: number;
    validFrom?: number;
    validTo?: number | null;
    observedAt?: number;
    evidence?: number;
    anchorException?: AnchorException;
    evidenceRefs?: { session: string; seq: number; verified?: boolean }[];
    aliases?: string[];
    source?: Partial<MemorySource>;
    provenance?: string[];
    links?: string[];
    supersedes?: string[];
    supersededBy?: string | null;
    sensitive?: boolean;
    extra?: Record<string, unknown>;
}
export interface ImportResult {
    ids: string[];
    skipped: number;
    superseded: string[];
    warnings: string[];
}
export interface ForgetResult {
    id: string;
    ok: boolean;
    mode: "trash" | "hard";
    dryRun?: boolean;
    code?: "memory_not_found";
}
export interface RestoreResult {
    code?: 'ERR_RESTORE_ENCODING' | 'ERR_RESTORE_UNPARSEABLE' | 'ERR_RESTORE_ID_MISMATCH' | 'ERR_RESTORE_TARGET_CONFLICT';
    id: string;
    ok: boolean;
}
export interface TranscriptMessage {
    seq?: number;
    /** Adapter-set false for coordinates recovered from archived events. */
    evidenceVerified?: boolean;
    role: "user" | "assistant" | "tool" | "system";
    text: string;
    ts?: number;
    /** Tool name for role=tool. */
    name?: string;
}
export interface SessionEndInput {
    sessionId?: string;
    cwd?: string;
    /** Recent conversation, oldest first. Engine truncates as needed. */
    messages: TranscriptMessage[];
    /** Adapter may enrich a copy of the transcript with archived coordinates before extraction. */
    prepareExtraction?: (messages: TranscriptMessage[]) => Promise<TranscriptMessage[]>;
    /** Adapter requires a verified source coordinate before attempting a write. */
    requireVerifiedEvidence?: boolean;
    /** Free-form reason ("quit" | "session_end" | ...). */
    reason?: string;
    /** The caller can rebuild this window from its own durable source; a window below minUserMessages then skips the session journal (r2r3.15). */
    sourceRebuildable?: boolean;
    /** Skip extraction even if autoExtract is on. */
    skipExtract?: boolean;
}
export type ExtractStatus = "skipped" | "done" | "failed" | "no_llm";
export interface ExtractResult {
    status: ExtractStatus;
    coverageStatus?:'done';
    windowState?:'supplement_exhausted'|null;
    retryCondition?:'new_message_or_changed_window'|null;
    pendingCount?:number;
    writeErrors?:{index:number;code:string}[];
    pendingSuperseded?:number;
    pendingExpired?:number;
    pendingExpiredBodyHashes?:(string|null)[];
    providerFailure?:string;
    rejectedNoEvidence?:number;
    evidenceErrors?:{index:number;code:"ERR_EVIDENCE_REQUIRED"}[];
    /** New facts (NEW and LINK), excluding version successors. */
    added: string[];
    updated: string[];
    merged: string[];
    /** NEW records with a non-executing relation recommendation; subset of added. */
    suggested: number;
    /** IDs of predecessor records retired by version changes. */
    superseded: string[];
    skipped: number;
    error?: string;
    /** Machine-readable failure code, e.g. "EXTRACT_TIMEOUT". */
    errorCode?: string;
    /** Why extraction was skipped (when status = skipped). "truncated" included. */
    skipReason?: string;
    /** Records the model returned before the all-or-nothing truncated drop. */
    parsedRecords?: number;
    failureReason?: 'all_invalid';
    inputCount?: number;
    passedCount?: number;
    rejectionReasons?: Record<string, number>;
    /** Wall-clock cost of the model call, measured inside core. */
    elapsedMs?: number;
    /** Output ceiling actually requested for this call. */
    maxTokens?: number;
    /** Bounded digest length in chars that sized the request. */
    digestChars?: number;
    /** Model that answered ("provider/model") when the adapter reports it. */
    model?: string | null;
}
export interface ProcessTimings {
    searchSamples: number;
    indexRebuilds: number;
    searchP50Ms: number | null;
    searchP95Ms: number | null;
    lastIndexColdLoadMs: number | null;
    lastIndexRebuildMs: number | null;
}
export interface Stats {
    timings: ProcessTimings;
    layers?: {private:number;shared:number};
    sourceReads: {complete:boolean;privateUnreadable:number;sharedUnreadable:number};
    version: 1;
    home: string;
    project: string | null;
    shards: Array<{
        name: string;
        scope: MemoryScope;
        total: number;
        active: number;
        superseded: number;
        archived: number;
        pinned: number;
        bytes: number;
    }>;
    index: {
        residency: { entries: number; weight: number; rejected: number; evicted: number; maxWeight: number };
        seq: number;
        builtAt: number;
        stale: boolean;
        manifestStale: boolean;
        shardStale: boolean;
        contentStale: boolean;
        shards: Array<{name: string; shardStale: boolean; contentStale: boolean}>;
        sizeBytes: number;
        overhead: number;
    };
    health: {
        anchors: AnchorCounts;
        overBudget: boolean;
        duplicateCandidates: number;
        orphans: number;
        lastConsolidate: number | null;
    };
    extraction: {
        pending: number;
        failed: number;
        skipReasons: Record<string, number>;
    };
}
export interface ConsolidateOptions {
    dryRun?: boolean;
    /** Only mechanical passes (no LLM). */
    mechanicalOnly?: boolean;
    /** Background runs must never move files to trash. */
    scheduled?: boolean;
    maxLlmCalls?: number;
}
export interface ConsolidationReport {
    runId: string;
    startedAt: number;
    finishedAt: number;
    merged: Array<{
        into: string;
        from: string[];
    }>;
    suggestions: Array<{into:string; from:string[]}>;
    supersededChainsCompressed: number;
    archived: Array<{ id: string; title: string; type: MemoryType; importance: number; usedCount: number; idleDays: number; retention: number; reason: "decayed" | "capacity" }>;
    digestsWritten: string[];
    skipped: number;
    llmCalls: number;
    dryRun: boolean;
}
/** LLM bridge supplied by the harness adapter. Engine never does network I/O. */
export interface LlmRequest {
    purpose?: 'extraction' | 'consolidation';
    system: string;
    prompt: string;
    maxTokens?: number;
    temperature?: number;
    reasoningEffort?: "low" | "medium" | "high";
    /** Abort support when the harness can cancel. */
    signal?: AbortSignal;
    /**
     * Caller-side cost hints for adapter logs. Never sent to the provider; an
     * adapter that lacks it falls back to the prompt length.
     */
    meta?: {
        /** Bounded transcript digest length in chars (extraction only). */
        digestChars?: number;
    };
}
export interface LlmResponse {
    finish?: string;
    text: string;
    promptTokens?: number;
    completionTokens?: number;
    /** Provider/model label the adapter actually used ("provider/model"). */
    model?: string;
}
export type LlmFn = (req: LlmRequest) => Promise<LlmResponse>;
export interface BudgetConfig {
    /** Max tokens for injected hot index (default 1200). */
    injectTokens: number;
    /** Max tokens for search tool results (default 1200). */
    searchTokens: number;
    /** Max entries in the hot index (default 24). */
    hotEntries: number;
    /** Max pinned entries in injection (default 10). */
    maxPinned: number;
    maxPinnedRule: number;
    maxPinnedProfile: number;
}
export interface RetrievalConfig {
    k1: number;
    b: number;
    weights: {
        lex: number;
        imp: number;
        conf: number;
        rec: number;
        use: number;
        pin: number;
        link: number;
        stale: number;
    };
    decayPerHour: number;
    mmrLambda: number;
    abstainLex: number;
    ttlDays: {
        user: number;
        feedback: number;
        project: number;
        reference: number;
    };
    synonyms: boolean;
    /** Field weights for BM25F (title/description/tags/entities/body). */
    fields?: Partial<{
        title: number;
        description: number;
        aliases: number;
        tags: number;
        entities: number;
        body: number;
    }>;
    /** Disable 2-hop link diffusion (ablation A4). */
    linkDiffusion: boolean;
    /** Disable MMR diversity (ablation A5). */
    mmr: boolean;
}
export interface WriteConfig {
    autoExtract: boolean;
    /** Skip auto-extraction when the model already wrote this many memories. */
    skipExtractIfModelWrote: number;
    /** Minimum real user messages for extraction. */
    minUserMessages: number;
    /** Minimum digest length in chars. */
    minDigestChars: number;
    /** Max memories per extraction run. */
    maxPerRun: number;
    /** Extraction confidence floor. */
    minConfidence: number;
    /**
     * Extraction deadline in ms (adapter may enforce its own lower bound).
     * Defaults to 120000; an explicit value always wins.
     */
    llmTimeoutMs: number;
}
/**
 * Extraction model budget. Every field is an upper bound or an override; the
 * engine never raises a caller-supplied ceiling.
 */
export interface ExtractLlmConfig {
    /**
     * Output ceiling in tokens (default 16384). The actual request scales with
     * the digest: clamp(ceil((4096 + 2*digestChars)/1024)*1024, 4096, maxTokens).
     */
    maxTokens: number;
}
export interface GovernanceConfig {
    autoDream: boolean;
    dreamThreshold: number;
    maxUserRecords: number;
    maxProjectRecords: number;
    maxBodyBytes: number;
    consolidateEveryWrites: number;
    autoArchive: boolean;
    autoTrash: boolean;
    trashGraceDays: number;
    archiveRetention: number;
    archiveR0: number;
}
export interface HarnMemConfig {
    /** Append per-project router decisions to state/router-shadow.jsonl. Default false. */
    shadow?: boolean;
    homeLayout?: "shared" | "per-workspace";
    /** Root directory (default `$HARNMEM_HOME` or `~/.harnmem`). */
    home?: string;
    harness: HarnessId;
    sessionId?: string;
    /** Working directory used to resolve the current project. */
    cwd: string;
    /** Explicit project id (skips project resolution). */
    project?: string;
    now?: () => number;
    llm?: LlmFn | null;
    budget?: Partial<BudgetConfig>;
    retrieval?: Partial<Omit<RetrievalConfig, "weights" | "ttlDays">> & {
        weights?: Partial<RetrievalConfig["weights"]>;
        ttlDays?: Partial<RetrievalConfig["ttlDays"]>;
    };
    write?: Partial<WriteConfig>;
    extractLlm?: Partial<ExtractLlmConfig>;
    governance?: Partial<GovernanceConfig>;
    /** Disable all automatic extraction (tool writes still work). */
    readOnly?: boolean;
    /**
     * Tool-name prefix the hosting adapter registers (default "memory_"). The
     * injected SSOT footer names the search tool as `${toolPrefix}search`;
     * adapters that register tools under another prefix (e.g. "harnmem_") set
     * this so the footer matches the tools the model actually sees.
     */
    toolPrefix?: string;
    /** Extra debug logging sink (optional). */
    log?: (level: "debug" | "info" | "warn" | "error", msg: string, data?: unknown) => void;
}
//# sourceMappingURL=types.d.ts.map