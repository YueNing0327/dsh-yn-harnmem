/**
 * Plugin configuration: schemastery schema (so the host can render/validate
 * config) plus a dependency-free resolver that `apply()` uses on every path.
 * Defaults live in `DEFAULT_SETTINGS` only — the schema mirrors them.
 */
import Schema from "@deepseek-ai/schemastery";
/** File-log verbosity: `off` = no file, `errors` = error-only, `on` = debug+. */
export type LogMode = "off" | "errors" | "on";
/**
 * Extraction-only model route. Applied to `purpose:'extraction'` calls only, so
 * consolidation/synthesis keep using the session's own provider/model.
 */
export interface ExtractLlmSettings {
    /** Provider id; must be set together with `model`. */
    provider?: string;
    /** Model id; must be set together with `provider`. */
    model?: string;
    /**
     * Upper bound (tokens) on the digest-sized output budget. Core scales the
     * actual request with the digest and never exceeds this ceiling.
     */
    maxTokens?: number;
}
/** Raw config as written in a profile's cordis.patch.yml (all keys optional). */
export interface DshHarnMemConfig {
    sourceBridge?: boolean;
    sourceSearch?: boolean;
    sourceAbstainPolicy?: 'fixed' | 'tier1' | 'tier1-gap';
    sourceMaintenance?: boolean;
    sourceWrite?: boolean;
    shadow?: boolean;
    retrievalTrace?: boolean;
    ruleTrigger?: boolean;
    homeLayout?: "per-workspace" | "shared";
    inject?: "snapshot" | "off";
    governance?: {autoDream?: boolean; dreamThreshold?: number; dreamSchedule?: boolean; maintenanceCheck?: boolean; dreamTime?: string; dreamAutoTypes?: Array<'feedback'|'pitfall'|'preference'|'alias'>; dreamReviewTerms?: string[]};
    allowExternalEvidence?: boolean;
    maxExternalRefs?: number;
    home?: string;
    injectMaxTokens?: number;
    hotEntries?: number;
    /** Total characters assembled into search result body snippets; 0 preserves legacy output. */
    searchContentBudget?: number;
    rawFallbackMinNotes?: number;
    rawFallbackMinScore?: number;
    rawFallbackMaxPercent?: number;
    searchFirstContentLimit?: number;
    /** Apply frozen M conversation-turn folding to explicit search rendering. */
    searchFold?: boolean;
    mainAbstain?: boolean;
    maxPinnedRule?: number;
    maxPinnedProfile?: number;
    maxPinned?: number;
    extractEveryTurns?: number;
    compressWaitMs?: number;
    calendarMaxWindows?: number;
    calendarBudgetMs?: number;
    autoExtract?: boolean;
    projectScope?: boolean;
    llmTimeoutMs?: number;
    /** Optional extraction-only route; empty keeps the session route. */
    extractLlm?: ExtractLlmSettings;
    dreamLlm?: ExtractLlmSettings;
    dreamRoles?: Partial<Record<'dream'|'review'|'backup',{provider:string;model:string}>>;
    dreamReaderDenyList?: string[];
    dreamReadRetryCount?: number;
    dreamReadRetryBudgetMs?: number;
    dreamHistoryCount?: number;
    dreamHistoryDays?: number;
    consolidateEveryWrites?: number;
    autoArchive?: boolean;
    autoTrash?: boolean;
    /**
     * Prefix for the five model-facing tools. `harnmem_` avoids the bare
     * `memory_*` names, which `dsh-auto-memory` also registers (first registrant
     * wins in DSH, so the bare names silently point at auto-memory instead).
     */
    toolPrefix?: string;
    /** File log at `<home>/logs/dsh.jsonl`. Defaults to `on` during the trial. */
    log?: LogMode;
    /**
     * Real user prompts a session must contain before extraction runs. The core
     * default is 3; lowering it trades extraction quality for coverage.
     */
    minUserMessages?: number;
}
/** Config after defaults and environment overrides. */
export interface EffectiveSettings {
    shadow?: boolean;
    retrievalTrace?: boolean;
    ruleTrigger?: boolean;
    homeLayout: "per-workspace" | "shared";
    inject: "snapshot" | "off";
    governance?: DshHarnMemConfig["governance"];
    allowExternalEvidence: boolean;
    maxExternalRefs: number;
    home: string;
    injectMaxTokens: number;
    hotEntries: number;
    searchContentBudget: number;
    rawFallbackMinNotes: number;
    rawFallbackMinScore: number;
    rawFallbackMaxPercent: number;
    searchFirstContentLimit: number;
    searchFold: boolean;
    mainAbstain: boolean;
    maxPinnedRule: number;
    maxPinnedProfile: number;
    quotas: Pick<DshHarnMemConfig, "maxPinned" | "maxPinnedRule" | "maxPinnedProfile">;
    extractEveryTurns: number;
    compressWaitMs: number;
    calendarMaxWindows: number;
    calendarBudgetMs: number;
    autoExtract: boolean;
    projectScope: boolean;
    llmTimeoutMs: number;
    extractLlm: ExtractLlmSettings;
    dreamLlm: ExtractLlmSettings;
    consolidateEveryWrites: number;
    autoArchive: boolean;
    autoTrash: boolean;
    toolPrefix: string;
    log: LogMode;
    minUserMessages: number;
}
export declare const DEFAULT_SETTINGS: Omit<EffectiveSettings, "home" | "quotas">;
/**
 * Resolve effective settings. Priority (07-adapter-contract §7):
 * `HARNMEM_HOME` > config `home` > `~/.harnmem`; `HARNMEM_TOOL_PREFIX` and
 * `HARNMEM_LOG` override the matching config keys.
 */
export declare function resolveSettings(raw: unknown, env?: Record<string, string | undefined>): EffectiveSettings;
/**
 * Plugin config schema exported to the host. Every key mirrors
 * `DEFAULT_SETTINGS` and is optional, so an empty profile config is valid.
 */
export declare const Config: Schema<Schemastery.ObjectS<NoInfer<{
    governance: Schema<{autoDream?: boolean; dreamThreshold?: number; dreamSchedule?: boolean; maintenanceCheck?: boolean; dreamTime?: string; dreamAutoTypes?: Array<'feedback'|'pitfall'|'preference'|'alias'>; dreamReviewTerms?: string[]}>;
    allowExternalEvidence: Schema<boolean, boolean, "defined">;
    maxExternalRefs: Schema<number, number, "defined">;
    shadow: Schema<boolean>;
    retrievalTrace: Schema<boolean>;
    homeLayout: Schema<"per-workspace" | "shared">;
    inject: Schema<"snapshot" | "off">;
    home: Schema<string, string, "defined">;
    injectMaxTokens: Schema<number, number, "defined">;
    hotEntries: Schema<number, number, "defined">;
    searchContentBudget: Schema<number, number, "defined">;
    rawFallbackMinNotes: Schema<number, number, "defined">;
    rawFallbackMinScore: Schema<number, number, "defined">;
    rawFallbackMaxPercent: Schema<number, number, "defined">;
    searchFirstContentLimit: Schema<number, number, "defined">;
    maxPinnedRule: Schema<number>;
    maxPinnedProfile: Schema<number>;
    maxPinned: Schema<number>;
    extractEveryTurns: Schema<number, number, "defined">;
    compressWaitMs: Schema<number, number, "defined">;
    calendarMaxWindows: Schema<number, number, "defined">;
    calendarBudgetMs: Schema<number, number, "defined">;
    autoExtract: Schema<boolean, boolean, "defined">;
    projectScope: Schema<boolean, boolean, "defined">;
    llmTimeoutMs: Schema<number, number, "defined">;
    dreamLlm: Schema<ExtractLlmSettings>;
    extractLlm: Schema<{
        provider?: string;
        model?: string;
        maxTokens?: number;
    }>;
    consolidateEveryWrites: Schema<number, number, "defined">;
    autoArchive: Schema<boolean, boolean, "defined">;
    autoTrash: Schema<boolean, boolean, "defined">;
    toolPrefix: Schema<string, string, "defined">;
    log: Schema<string, string, "defined">;
    minUserMessages: Schema<number, number, "defined">;
}>>, Schemastery.ObjectT<NoInfer<{
    governance: Schema<{autoDream?: boolean; dreamThreshold?: number; dreamSchedule?: boolean; maintenanceCheck?: boolean; dreamTime?: string; dreamAutoTypes?: Array<'feedback'|'pitfall'|'preference'|'alias'>; dreamReviewTerms?: string[]}>;
    allowExternalEvidence: Schema<boolean, boolean, "defined">;
    maxExternalRefs: Schema<number, number, "defined">;
    shadow: Schema<boolean>;
    retrievalTrace: Schema<boolean>;
    homeLayout: Schema<"per-workspace" | "shared">;
    inject: Schema<"snapshot" | "off">;
    home: Schema<string, string, "defined">;
    injectMaxTokens: Schema<number, number, "defined">;
    hotEntries: Schema<number, number, "defined">;
    searchContentBudget: Schema<number, number, "defined">;
    rawFallbackMinNotes: Schema<number, number, "defined">;
    rawFallbackMinScore: Schema<number, number, "defined">;
    rawFallbackMaxPercent: Schema<number, number, "defined">;
    searchFirstContentLimit: Schema<number, number, "defined">;
    maxPinnedRule: Schema<number>;
    maxPinnedProfile: Schema<number>;
    maxPinned: Schema<number>;
    extractEveryTurns: Schema<number, number, "defined">;
    compressWaitMs: Schema<number, number, "defined">;
    calendarMaxWindows: Schema<number, number, "defined">;
    calendarBudgetMs: Schema<number, number, "defined">;
    autoExtract: Schema<boolean, boolean, "defined">;
    projectScope: Schema<boolean, boolean, "defined">;
    llmTimeoutMs: Schema<number, number, "defined">;
    dreamLlm: Schema<ExtractLlmSettings>;
    extractLlm: Schema<{
        provider?: string;
        model?: string;
        maxTokens?: number;
    }>;
    consolidateEveryWrites: Schema<number, number, "defined">;
    autoArchive: Schema<boolean, boolean, "defined">;
    autoTrash: Schema<boolean, boolean, "defined">;
    toolPrefix: Schema<string, string, "defined">;
    log: Schema<string, string, "defined">;
    minUserMessages: Schema<number, number, "defined">;
}>>, "plain">;
//# sourceMappingURL=config.d.ts.map
