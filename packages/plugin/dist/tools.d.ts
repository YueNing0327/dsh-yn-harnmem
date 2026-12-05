/**
 * The five model-facing tools (08 §5). Every tool is a thin wrapper over the
 * core engine — no retrieval logic lives in this package. Registration failures
 * degrade the adapter to "injection only" (the plugin must never break a turn).
 *
 * Names carry a configurable prefix (default `harnmem_`) because the bare
 * `memory_*` names collide with `dsh-auto-memory`, which registers first and
 * silently wins: the model then writes into auto-memory instead of HarnMem
 * (docs/research/dsh-write-silence-2026-10-23.md §2.1).
 */
import type { ContextBlock, SearchResult } from "@harnmem/core";
import type { SessionManager } from "./sessions.js";
import type { HostContext } from "./host.js";
import { Logger } from "./log.js";
/** 03 §5.4 compact result payload, rendered as one JSON string. */
export declare function renderSearch(result: SearchResult, readTool?: string, searchContentBudget?: number, searchFirstContentLimit?: number, searchFold?: boolean): string;
export interface ToolDeps {
    evidencePolicy?: Pick<import('./config.js').EffectiveSettings, 'allowExternalEvidence' | 'maxExternalRefs'>;
    mainAbstain?: boolean;
    rawLayer?: { blocked: (session: string) => boolean; health: () => object };
    ctx: HostContext;
    sessions: SessionManager;
    log: Logger;
    /** Prefix for the five tool names (default `harnmem_`; see config.ts). */
    toolPrefix: string;
    searchContentBudget?: number;
    rawFallbackMinNotes?: number;
    rawFallbackMinScore?: number;
    rawFallbackMaxPercent?: number;
    searchFirstContentLimit?: number;
    searchFold?: boolean;
}
/** Tool suffixes in registration order; the prefix comes from user config. */
export declare const TOOL_SUFFIXES: readonly ["write", "search", "read", "forget", "status", "dream", "audit", "consolidate"];
export type ToolSuffix = (typeof TOOL_SUFFIXES)[number];
/** Concrete tool names for one prefix. */
export declare function toolNames(prefix: string): string[];
export declare function registerTools(deps: ToolDeps): Promise<boolean>;
export type { ContextBlock };
//# sourceMappingURL=tools.d.ts.map