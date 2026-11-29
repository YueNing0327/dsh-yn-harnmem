/**
 * LLM bridge: adapts the host's `llm` service to the core's zero-network
 * `LlmFn` (types.ts:345-359). The engine never touches the network; extraction
 * degrades to `{status:"no_llm"}` when no provider/model is available.
 *
 * The host's `@deepseek-ai/dsh-llm` helpers (`createUserMessage`,
 * `BlockAssembler`) are deliberately NOT imported: a linked/development copy of
 * this plugin resolves bare specifiers from its own directory, where the
 * host-internal package is unavailable (observed in a real DSH session:
 * `Cannot find package '@deepseek-ai/dsh-llm' imported from ...dist/llm.js`,
 * which the engine reported as `status:"done", added:0`). The wire shapes are
 * small and stable — one frozen user message and a chunk stream — so this
 * module reproduces them locally while tolerating future chunk types.
 */
import type { LlmFn } from "@harnmem/core";
import type { ExtractLlmSettings } from "./config.js";
import type { HostAgent, HostContext } from "./host.js";
import type { Logger } from "./log.js";
export interface LlmHandle {
    fn: LlmFn;
    /** Human-readable provider/model label for the session route. */
    label: string;
    /**
     * Extraction-only route ("provider/model") when `extractLlm.provider` and
     * `extractLlm.model` are configured; null when extraction follows the
     * session route.
     */
    extractLabel: string | null;
    /** Sanitized session provider label (null when the session has no route). */
    provider: string | null;
    /** Sanitized session model label (null when the session has no route). */
    model: string | null;
    /** Provider extraction actually uses (override wins); never a raw object. */
    extractProvider: string | null;
    /** Model extraction actually uses (override wins); never a raw object. */
    extractModel: string | null;
}
/**
 * Build the engine's LlmFn, or null when the session has no usable
 * provider/model (core then skips extraction with `no_llm`).
 *
 * `extractLlm` re-routes and caps `purpose:'extraction'` calls only;
 * consolidation/synthesis keep the session provider/model.
 */
export declare function createLlm(ctx: HostContext, agent: HostAgent, log: Logger, extractLlm?: ExtractLlmSettings): LlmHandle | null;
export declare function llmError(error: unknown): string;
//# sourceMappingURL=llm.d.ts.map