/**
 * Host-side, read-only HTTP API for the HarnMem memory browser panel.
 *
 * The browser half (`./client/*`) is served by the DSH web shell and cannot
 * touch the filesystem, so it consumes memory state through these routes. The
 * registration mechanism mirrors `.tmp/dsh-auto-memory/src/memory-api.ts`:
 * `ctx.get("connection")` is *opportunistic* — headless profiles and unit-test
 * hosts without a `connection` service must mount normally, simply without the
 * panel API. That is why `connection` is deliberately NOT listed in `inject`.
 * The provider of `connection` applies asynchronously (it waits for
 * `webServer`), so a one-shot lookup at `apply()` time is not enough: when the
 * service is not there yet, a Cordis dynamic `ctx.inject(["connection"], …)`
 * installs the routes the moment it appears.
 *
 * Contract (all routes are `GET`, JSON envelope `{ok:true,data}` / `{ok:false,
 * error}`):
 *
 * | Path                              | Data                |
 * | --------------------------------- | ------------------- |
 * | `/api/harnmem/overview.get`       | `InspectOverview`   |
 * | `/api/harnmem/memories.list`      | `InspectList`       |
 * | `/api/harnmem/memory.read`        | `InspectMemory|null`|
 * | `/api/harnmem/context.preview`    | `InspectContext`    |
 * | `/api/harnmem/index.read`         | `InspectIndexText`  |
 * | `/api/harnmem/projects.list`      | `InspectProject[]`  |
 * | `/api/harnmem/projects.all`       | `WorkspaceSummary[]`|
 *
 * Everything here is read-only: the inspector never writes, creates the home
 * directory, or opens the memory engine (see `@harnmem/core` `inspect.ts`).
 */
import type { EffectiveSettings } from "./config.js";
import type { HostContext } from "./host.js";
import type { Logger } from "./log.js";
import type { SessionManager } from "./sessions.js";
/** Route prefix. The leading `/api` is required by the host gateway. */
export declare const PANEL_API_PREFIX = "/api/harnmem";
/** Paths of the GET routes, in registration order (also the panel contract). */
export declare const PANEL_ROUTE_PATHS: readonly ["/api/harnmem/overview.get", "/api/harnmem/memories.list", "/api/harnmem/memory.read", "/api/harnmem/context.preview", "/api/harnmem/index.read", "/api/harnmem/projects.list", "/api/harnmem/projects.all"];
/** Options accepted by {@link registerPanelApi}. */
export interface PanelApiOptions {
    ctx: HostContext;
    sessions: SessionManager;
    log: Logger;
    settings: EffectiveSettings;
}
/**
 * Register the read-only panel routes on `ctx.connection.fetch`.
 *
 * The `connection` service may not exist at `apply()` time: its module applies
 * asynchronously and only exposes `fetch` after the web host is up. So this
 * function installs immediately when the service is already reachable (unit
 * tests, profiles where the module mounted first), and otherwise waits through
 * `ctx.inject(["connection"], …)`. `connection` must never join the plugin's
 * static `inject` list: in a tree without the web host that dependency would
 * stay pending and block the entire plugin (headless deployments depend on the
 * plugin mounting anyway).
 *
 * Each `register()` result is retained as a disposer and called on unload, in
 * addition to the host's own `owner.effect` cleanup: `registerFetchRoute` in
 * DSH `rpc-host.ts` (lines ~234-251) scopes removal to the owner fiber, but the
 * owner here may not be this plugin's fiber, so explicit unregistration is the
 * safe path.
 *
 * The returned dispose function is idempotent: it unregisters routes, drops the
 * lazily opened inspector, and turns a late injection callback into a no-op.
 * Without a `connection` service this is a silent no-op.
 */
export declare function registerPanelApi(options: PanelApiOptions): () => Promise<void>;
//# sourceMappingURL=panel-api.d.ts.map