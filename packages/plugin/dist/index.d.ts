/**
 * `dsh-harnmem` — HarnMem memory for DSH.
 *
 * Plugin exports (cordis): `name`, `inject`, `Config`, `apply`. Named exports
 * only: a default export loses `inject` (see docs/research/dsh-impl-notes.md).
 *
 * Mapping design: docs/design/08-dsh-adapter.md §3–§6.
 */
import { Config } from "./config.js";
import type { HostContext } from "./host.js";
export declare const name = "dsh-harnmem";
/**
 * Services this plugin reads. `llm` is deliberately NOT injected: a profile
 * without a provider must still mount (the engine then skips extraction with
 * `no_llm`), and `ctx.get("llm")` is optional at runtime.
 */
export declare const inject: string[];
export { Config };
export declare function apply(ctx: HostContext, config?: unknown): Promise<void>;
//# sourceMappingURL=index.d.ts.map