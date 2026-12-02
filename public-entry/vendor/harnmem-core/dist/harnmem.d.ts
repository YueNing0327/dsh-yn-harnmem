import type { MemoryRecord, ConsolidateOptions, ConsolidationReport, ContextBlock, ContextReason, HarnMemConfig, ExtractResult, ForgetResult, ImportOptions, ImportRecord, ImportResult, ReadOptions, ReadResult, RestoreResult, SearchOptions, SearchResult, SessionEndInput, Stats, TranscriptMessage, WriteInput, WriteResult } from "./types.js";
import { type ProjectInfo } from "./project.js";
import { Store } from "./store.js";
export interface SessionStartInput {
    sessionId?: string;
    cwd?: string;
    reason?: Extract<ContextReason, "session_start" | "resume">;
    date?: string;
}
export declare class HarnMem {
    static supportsWorkspaceLayout: boolean;
    static supportsAliases: boolean;
    static supportsEvidenceVerification: boolean;
    readonly apiVersion = 1;
    readonly config: HarnMemConfig;
    readonly store: Store;
    readonly project: ProjectInfo;
    private readonly index;
    private readonly retriever;
    private readonly consolidator;
    private synonyms;
    private session;
    private constructor();
    static open(options: HarnMemConfig): Promise<HarnMem>;
    private setUsage;
    private now;
    ownsWorkspace(cwd?: string): boolean;
    info(): {
        apiVersion: number;
        home: string;
        project: string;
        harness: string;
        sessionId: string;
    };
    sessionStart(input?: SessionStartInput): Promise<ContextBlock>;
    /** Cached, byte-stable context; rebuild only when dirty or the day changed. */
    ensureContext(reason?: ContextReason): Promise<ContextBlock>;
    /** Adapter calls this after the model itself wrote a memory this turn. */
    noteModelWrite(): void;
    invalidateContext(): void;
    private auditInjection;
    pendingAliases(options?:{id?:string;alias?:string;hours?:number;apply?:boolean}):Promise<unknown>;
    reviewHot(options?:{id?:string;action?:'retire'|'set-validTo'|'rewrite-then-supersede';apply?:boolean;validTo?:number;title?:string;description?:string;content?:string}):Promise<unknown>;
    writeDream(input: WriteInput, receipt: string, aliasTarget?: string): Promise<string | null>;
    write(input: WriteInput): Promise<WriteResult>;
    /** @deprecated Disabled since 0.4.27. Rejects with ERR_ENTRY_DISABLED. */
    importRecords(records: ImportRecord[], opts?: ImportOptions): Promise<never>;
    forget(id: string, opts?: {
        hard?: false;
        dryRun?: boolean;
    }): Promise<ForgetResult>;
    resolveSuggestion(review:{id:string;verdict:'keep-both'|'dismissed'}):Promise<void>;
    restore(id: string): Promise<RestoreResult>;
    search(opts: SearchOptions): Promise<SearchResult>;
    read(id: string, opts?: ReadOptions): Promise<ReadResult | null>;
    retire(opts: {action:'archive'|'supersedeTo'; id:string; targetId?:string; reason:string; dryRun?:boolean}): Promise<{action:string;id:string;reason:string;dryRun:boolean;changes:Array<{id:string;before:Partial<MemoryRecord>;after:Partial<MemoryRecord>}>}>;
    synthesize(opts?: { only?:string[]; scope?: 'project' | 'user'; apply?: false; includePinned?: boolean; refresh?: boolean; limit?: number }): Promise<{apply:boolean; scope:string; excluded:number; excludedGroups:Array<{sourceIds:string[];reason:string}>; clusters:Array<{sourceIds:string[]; sources:Array<{id:string;title:string}>; newId:string|null; ratio:number|null; attempts:number; retryReason:'content exceeds'|null; trimmed:boolean; cached:boolean; draftLength:number|null; status:string; draft: Partial<WriteInput>|null; error?:string}>}>;
    consolidate(opts?: ConsolidateOptions): Promise<ConsolidationReport>;
    rebuildIndex(): Promise<void>;
    stats(): Promise<Stats>;
    private lastAuditTs;
    /**
     * How many messages the newest completed (`status: "done"`) extraction for
     * this session already covered; `null` when none ever completed.
     *
     * This is the durable counterpart of the in-memory `extracted` flag: a
     * restarted process (or a resume catch-up) must not call the model again for
     * a journal prefix that was already extracted, but must still process turns
     * that happened after the last extraction.
     */
    private extractedMessageCount;
    /**
     * Persisted session journal for one session id, oldest first (bounded to the
     * last 200 messages). Adapters use it to rehydrate a process-local transcript
     * after a restart: DSH resumes a session in a new process without replaying
     * earlier events, so the digest would otherwise never reach the extraction
     * gates (N2 quit path).
     */
    readSessionJournal(sessionId?: string, source?: {sessionId: string; readRaw(): Promise<TranscriptMessage[] | null>; readDsh(): Promise<TranscriptMessage[]>}): Promise<TranscriptMessage[]>;
    /**
     * Public extraction entry point. Every attempt — including every skip — is
     * persisted to `state/audit.jsonl` as `kind: "extract"` (ROADMAP N13), so a
     * silent no-op is impossible to miss when debugging an adapter.
     */
    sessionEnd(input: SessionEndInput): Promise<ExtractResult>;
    private sessionEndRecorded;
    /**
     * Persist one `extract` audit line per session-end attempt. Audit writes are
     * advisory: a failure here must never surface as an extraction failure.
     */
    private auditExtract;
    private existingRefs;
    close(): Promise<void>;
    private autoFlushUsage;
    private shardFor;
    private resolveProjectId;
    /** Import replay path: tolerate legacy project names with a sanitized shard. */
    private resolveProjectIdLoose;
    private loadSynonyms;
}
//# sourceMappingURL=harnmem.d.ts.map