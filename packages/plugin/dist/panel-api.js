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
import {ruleTriggerCapability} from "./rule-trigger.js";
import { realpath, stat, lstat, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import * as localCore from "@harnmem/core";
import { errorMessage } from "./snapshot.js";
/** Route prefix. The leading `/api` is required by the host gateway. */
export const PANEL_API_PREFIX = "/api/harnmem";
/** Paths of the GET routes, in registration order (also the panel contract). */
export const PANEL_ROUTE_PATHS = [
    `${PANEL_API_PREFIX}/overview.get`,
    `${PANEL_API_PREFIX}/memories.list`,
    `${PANEL_API_PREFIX}/memory.read`,
    `${PANEL_API_PREFIX}/context.preview`,
    `${PANEL_API_PREFIX}/index.read`,
    `${PANEL_API_PREFIX}/projects.list`,
    `${PANEL_API_PREFIX}/projects.all`,
];
/** Narrow a (possibly late, possibly absent) service to {@link ConnectionService}. */
function isConnectionService(candidate) {
    if (typeof candidate !== "object" || candidate === null)
        return false;
    const fetch = candidate.fetch;
    if (typeof fetch !== "object" || fetch === null)
        return false;
    return typeof fetch.register === "function";
}
const JSON_HEADERS = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
};
function jsonResponse(body, status) {
    return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}
function ok(data) {
    return jsonResponse({ ok: true, data }, 200);
}
function fail(error, status) {
    return jsonResponse({ ok: false, error }, status);
}
/** Thrown for malformed query parameters; mapped to a 400 by {@link QueryHandler}. */
class BadRequest extends Error {
}
function optionalString(url, name) {
    const raw = url.searchParams.get(name);
    if (raw === null || raw.trim() === "")
        return undefined;
    return raw.trim();
}
function parsePositiveInt(url, name) {
    const raw = optionalString(url, name);
    if (raw === undefined)
        return undefined;
    if (!/^\d+$/u.test(raw))
        throw new BadRequest(`${name} must be a positive integer`);
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value <= 0)
        throw new BadRequest(`${name} must be a positive integer`);
    return value;
}
function parseFlag(url, name) {
    const raw = optionalString(url, name);
    if (raw === undefined)
        return undefined;
    if (raw === "1" || raw === "true")
        return true;
    if (raw === "0" || raw === "false")
        return false;
    throw new BadRequest(`${name} must be 0 or 1`);
}
function finiteOr(value, fallback) {
    return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
function recentSessionCwd(sessions) {
    const states = sessions.states;
    if (!(states instanceof Map) || states.size === 0)
        return undefined;
    let best;
    for (const state of states.values()) {
        if (typeof state?.cwd !== "string" || state.cwd === "")
            continue;
        const score = [
            state.closed === true ? 0 : 1,
            finiteOr(state.turns, 0),
            Math.max(finiteOr(state.updatedAt, 0), finiteOr(state.startedAt, 0)),
        ];
        if (best === undefined || compareScore(score, best.score) > 0)
            best = { cwd: state.cwd, score };
    }
    return best?.cwd;
}
function compareScore(left, right) {
    for (let index = 0; index < left.length; index += 1) {
        const a = left[index] ?? 0;
        const b = right[index] ?? 0;
        if (a !== b)
            return a - b;
    }
    return 0;
}
/** Wrap one query handler: GET-only, envelope-encoded, never throws to the route. */
function routeHandler(target, handle, log) {
    return async (request) => {
        if (request.method !== "GET")
            return fail("method not allowed", 405);
        let url;
        try {
            url = new URL(request.url);
        }
        catch {
            return fail("invalid request url", 400);
        }
        try {
            return ok(await handle(url, request));
        }
        catch (error) {
            if (error instanceof BadRequest)
                return fail(error.message, 400);
            log.warn("panel.api.failed", { route: target, error: errorMessage(error) });
            return fail(errorMessage(error), 500);
        }
    };
}
// Refuse relative and parent segments before core canonicalizes cwd. Keep its
// longest registered root match for legitimate session subdirectories.
function validateCwd(cwd) {
    if (!isAbsolute(cwd) || cwd.split(/[\\/]/u).includes(".."))
        throw new BadRequest("workspace cwd must be absolute without parent segments");
}
async function checkedHome(base, id) {
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]+$/u.test(id))
        throw new BadRequest("unsafe registered workspace id");
    const ws = join(base, "ws");
    const home = join(ws, id);
    // Check each component even for cached inspectors. A junction must not
    // redirect a registered id to a sibling workspace or outside the root.
    for (const dir of [ws, home]) {
        try {
            if ((await lstat(dir)).isSymbolicLink()) throw new BadRequest("unsafe workspace directory");
        } catch (err) { if (err.code !== "ENOENT") throw err; }
    }
    return home;
}
/** Resolve the working directory: explicit query parameter first, session fallback second. */
function cwdKey(cwd) {
    if (!cwd) return '';
    return process.platform==='win32' ? cwd.replaceAll('\\','/').replace(/\/+$/,'').toLowerCase() : cwd.replace(/\/+$/,'');
}
async function canonicalCwd(cwd) {
    if(!cwd)return cwd;
    validateCwd(cwd);
    const sep=String.fromCharCode(92),prefix=sep+sep+'?'+sep;
    if(process.platform==='win32' && cwd.startsWith(prefix)){
        const tail=cwd.slice(4);cwd=tail.toUpperCase().startsWith('UNC'+sep)?sep+sep+tail.slice(4):tail;
    }
    try{return await realpath(cwd)}catch(err){if(err.code!=='ENOENT')throw err;return cwd}
}
function resolveCwd(url, sessions) {
    return optionalString(url, "cwd") ?? recentSessionCwd(sessions);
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
export function registerPanelApi(options) {
    const { ctx, sessions, log, settings, resolveDreamOperator } = options;
    async function dreamOperator(request, cwd) {
        if (typeof resolveDreamOperator !== 'function') return null;
        return resolveDreamOperator({request, cwd});
    }
    let installed = false;
    let disposed = false;
    const unregister = [];
    const inspectors = new Map();
    const selectedCore = () => sessions.selectCore ? (sessions.coreSelection ??= sessions.selectCore()) : localCore;
    const openInspector = (core, home, sharedDir, workspaceRoot) => {
        const key = JSON.stringify([home, sharedDir, workspaceRoot]);
        if (!inspectors.has(key)) {
            inspectors.set(key, core.MemoryInspector.open({home, sharedDir, cacheTtlMs:0, cwd:workspaceRoot, budget:{ injectTokens:settings.injectMaxTokens, hotEntries:settings.hotEntries, ...settings.quotas }, toolPrefix:settings.toolPrefix})
                .catch(err => { inspectors.delete(key); throw err; }));
        }
        return inspectors.get(key);
    };
    async function registeredCwd(core,path) {
        if(!path)return path;
        const canonical=await canonicalCwd(path);
        let registry;
        try{registry=JSON.parse(await readFile(join(core.resolveHome(settings.home),'projects.json'),'utf8'))}
        catch(err){if(err.code==='ENOENT')return canonical;throw err}
        const roots = [];
        for (const entry of Object.values(registry.projects ?? {})) {
            for (const root of entry.paths ?? []) roots.push({root, path: await canonicalCwd(root)});
        }
        // Walk from the leaf so a nested registered workspace wins over its parent.
        for (let dir = canonical; ; dir = dirname(dir)) {
            const match = roots.find(r => cwdKey(r.path) === cwdKey(dir));
            if (match) return match.root;
            try {
                const info = await stat(dir, {bigint:true});
                for (const r of roots) {
                    const other = await stat(r.path, {bigint:true}).catch(err => {
                        if (err.code !== 'ENOENT') throw err;
                    });
                    if (info.ino !== 0n && info.ino === other?.ino && info.dev === other.dev) return r.root;
                }
            } catch (err) { if (err.code !== 'ENOENT') throw err; }
            if (dirname(dir) === dir) break;
        }
        return canonical;
    }
    const inspector = async (url) => {
        const core = await selectedCore();
        const explicit = optionalString(url, "cwd");
        const shared = settings.homeLayout === "shared";
        const cwd = await registeredCwd(core,explicit ?? (shared ? recentSessionCwd(sessions) ?? process.cwd() : undefined));
        if (!cwd) throw new BadRequest("workspace cwd is required");
        validateCwd(cwd);
        // Legacy single-home mode has no cross-workspace selection. Keep the
        // existing no-cwd fallback and allow a known session's unregistered cwd.
        if (shared && (!explicit || [...(sessions.states?.values() ?? [])].some(s => cwdKey(s.cwd) === cwdKey(cwd))))
            return openInspector(core, core.resolveHome(settings.home), undefined, cwd);
        let resolved;
        try { resolved = core.resolveHome({...settings, homeLayout:"per-workspace", cwd}); }
        catch (err) {
            if (err.message === "unsafe registered project id") throw new BadRequest("unsafe registered workspace id");
            throw err;
        }
        if (!resolved.project) throw new BadRequest("workspace not yet registered");
        const home = await checkedHome(resolved.base, resolved.project.id);
        return shared ? openInspector(core, resolved.base, undefined, resolved.project.root) : openInspector(core, home, resolved.sharedDir, resolved.project.root);
    };
    const allProjects = async (url) => {
        if (url.searchParams.has("cwd")) throw new BadRequest("projects.all does not accept cwd");
        if (settings.homeLayout === "shared") return [];
        const core = await selectedCore();
        const base = core.resolveHome(settings.home);
        let registry;
        try { registry = JSON.parse(await readFile(join(base, "projects.json"), "utf8")); }
        catch (err) { if (err.code === "ENOENT") return []; throw err; }
        const result = [];
        for (const {id, name, paths} of Object.values(registry.projects)) {
            const home = await checkedHome(base, id);
            const reader = await openInspector(core, home, join(base, "shared"));
            // Workspace totals use only private user and project shards.
            // The shared browser view is selected explicitly and counted separately.
            const {rows, total} = await reader.list({includeInactive:true});
            let pinned = 0, lastUpdated = null;
            for (const row of rows) {
                if (row.pinned && row.status === "active") pinned++;
                if (lastUpdated === null || row.updated > lastUpdated) lastUpdated = row.updated;
            }
            result.push({id, name, paths, total, pinned, lastUpdated});
        }
        return result;
    };
    const routes = [
        ...(typeof resolveDreamOperator==='function'?[{
            path: PANEL_API_PREFIX+'/dream.undo',
            methods:['POST'],requestBody:'buffered',
            fetch:async request=>{
                if(request.method!=='POST')return fail('method not allowed',405);
                const url=new URL(request.url);
                if(request.headers.get('origin')!==url.origin || request.headers.get('x-harnmem-action')!=='dream-undo')return fail('forbidden',403);
                try {
                    const text=await request.text();
                    if(text.length>2048)return fail('invalid body',400);
                    const {batch,key}=JSON.parse(text);
                    if(typeof batch!=='string'||!/^[0-9a-f-]{36}$/.test(batch)||(key!==undefined&&(typeof key!=='string'||!/^[a-z0-9_-]{1,48}$/.test(key))))return fail('invalid batch or item',400);
                    const cwd=await registeredCwd(await selectedCore(),resolveCwd(url,sessions));
                    const operator=await dreamOperator(request,cwd);
                    if(!operator)return fail('forbidden',403);
                    return ok(await operator.undo(batch,key));
                } catch(error) {
                    if(error.code==='UNDO_MODIFIED')return fail('记录已有前台改动，撤回已中止',409);
                    if(error.code==='MAINTAINER_DENIED')return fail('forbidden',403);
                    if(error instanceof SyntaxError || error instanceof BadRequest)return fail('invalid request',400);
                    log.warn('panel.dreamUndoFailed',{code:'DREAM_UNDO_FAILED'});
                    return fail('dream undo failed',500);
                }
            },
        }]:[]),
        {
            path: `${PANEL_API_PREFIX}/overview.get`,
            methods: ["GET"],
            requestBody: "buffered",
            fetch: routeHandler("overview", async (url, request) => {
                const cwd = await registeredCwd(await selectedCore(),resolveCwd(url, sessions));
                const overview = await (await inspector(url)).overview({cwd});
                const snapshot = {statusCounts:{withheld:0,failed:0,timeout:0,recovered:0},lastRefreshAt:null,stagnation:false};
                const ruleTrigger = {...ruleTriggerCapability(settings),legacyNoticeSegments:0};
                for (const s of sessions.states?.values() ?? []) {
                    if (cwdKey(await registeredCwd(await selectedCore(),s.cwd)) !== cwdKey(cwd)) continue;
                    const sm=s.snapshot;
                    for(const key of Object.keys(snapshot.statusCounts)) snapshot.statusCounts[key]+=sm?.statusCounts?.[key] ?? 0;
                    if(sm?.lastRefreshAt!=null) snapshot.lastRefreshAt=Math.max(snapshot.lastRefreshAt??0,sm.lastRefreshAt);
                    snapshot.stagnation ||= sm?.stagnation===true;
                    if(s.degradedReason)snapshot.degradedReason=s.degradedReason;
                    if (s.ruleCapability && !ruleTrigger.enabled) Object.assign(ruleTrigger, s.ruleCapability);
                    ruleTrigger.legacyNoticeSegments+=s.legacyNoticeSegments??0;
                }
                const {dreamHealth}=await import('./dream-health.js');
                const dream=await dreamHealth(settings,sessions.dreamCapability,sessions.dreamSemantic);
                const operator=await dreamOperator(request,cwd);
                if(operator){
                    dream.undoEntries=await operator.listUndo();
                    if(operator.listReports)dream.reports=await operator.listReports();
                }
                return {...overview,snapshot,ruleTrigger,dream};
            }, log),
        },
        {
            path: `${PANEL_API_PREFIX}/memories.list`,
            methods: ["GET"],
            requestBody: "buffered",
            fetch: routeHandler("memories.list", async (url) => {
                const shard = optionalString(url, "shard") ?? "all";
                const includeInactive = parseFlag(url, "includeInactive");
                return (await inspector(url)).list({ shard, includeInactive });
            }, log),
        },
        {
            path: `${PANEL_API_PREFIX}/memory.read`,
            methods: ["GET"],
            requestBody: "buffered",
            fetch: routeHandler("memory.read", async (url) => {
                const id = optionalString(url, "id");
                if (id === undefined)
                    throw new BadRequest("id is required");
                const history = parseFlag(url, "history") ?? false;
                const shard = optionalString(url, "shard");
                if (settings.homeLayout !== "shared" && !url.searchParams.has("cwd")) {
                    // An id-only link may resolve public-to-all-workspaces memory only.
                    const core = await selectedCore();
                    const dir = join(core.resolveHome(settings.home), "shared");
                    const reader = await openInspector(core, dir, dir);
                    const memory = await reader.read({ id, history, shard: "shared" });
                    if (memory?.scope === "shared") return memory.sensitive === true ? null : memory;
                    throw new BadRequest("workspace cwd is required");
                }
                const memory = await (await inspector(url)).read({ id, history, shard });
                return memory?.sensitive === true ? null : memory;
            }, log),
        },
        {
            path: `${PANEL_API_PREFIX}/context.preview`,
            methods: ["GET"],
            requestBody: "buffered",
            fetch: routeHandler("context.preview", async (url) => {
                const cwd = await registeredCwd(await selectedCore(),resolveCwd(url, sessions));
                const budgetTokens = parsePositiveInt(url, "budgetTokens") ?? settings.injectMaxTokens;
                const hotEntries = parsePositiveInt(url, "hotEntries") ?? settings.hotEntries;
                return (await inspector(url)).context({ cwd, budgetTokens, hotEntries });
            }, log),
        },
        {
            path: `${PANEL_API_PREFIX}/index.read`,
            methods: ["GET"],
            requestBody: "buffered",
            fetch: routeHandler("index.read", async (url) => {
                const shard = optionalString(url, "shard") ?? "all";
                return (await inspector(url)).indexText({ shard });
            }, log),
        },
        {
            path: `${PANEL_API_PREFIX}/projects.list`,
            methods: ["GET"],
            requestBody: "buffered",
            fetch: routeHandler("projects.list", async (url) => (await inspector(url)).projects(), log),
        },
        {
            path: `${PANEL_API_PREFIX}/projects.all`,
            methods: ["GET"],
            requestBody: "buffered",
            fetch: routeHandler("projects.all", allProjects, log),
        },
    ];
    /**
     * Install the routes against whichever context exposes the service. Called
     * either immediately (fast path) or later by the dynamic injection callback;
     * idempotent and inert after unload.
     */
    const install = (scope) => {
        if (installed || disposed)
            return;
        let service;
        try {
            service = scope.get("connection");
        }
        catch (error) {
            log.warn("panel.api.lookupFailed", { error: errorMessage(error) });
            return;
        }
        if (!isConnectionService(service)) {
            // Headless/test host: the panel simply does not exist. Not a warning.
            log.debug("panel.api.unavailable", { reason: "no connection.fetch service" });
            return;
        }
        installed = true;
        const register = service.fetch.register.bind(service.fetch);
        let registered = 0;
        for (const route of routes) {
            try {
                const disposer = register(route);
                if (typeof disposer === "function")
                    unregister.push(disposer);
                registered += 1;
            }
            catch (error) {
                // One bad route must not take the rest of the panel down.
                log.warn("panel.api.routeFailed", { path: route.path, error: errorMessage(error) });
            }
        }
        log.debug("panel.api.ready", { routes: registered, prefix: PANEL_API_PREFIX, home: settings.home });
    };
    // Fast path first: the service is reachable already. When it is not, wait for
    // it through dynamic injection instead of polling or blocking `apply()`.
    let immediate;
    let lookupFailed = false;
    try {
        immediate = ctx.get("connection");
    }
    catch (error) {
        lookupFailed = true;
        log.warn("panel.api.lookupFailed", { error: errorMessage(error) });
    }
    if (lookupFailed) {
        // `ctx.get` itself is broken; injection would be built on the same lookup.
    }
    else if (isConnectionService(immediate)) {
        install(ctx);
    }
    else if (immediate !== undefined) {
        // Present but unusable: injection would hand us the same object.
        log.debug("panel.api.unavailable", { reason: "no connection.fetch service" });
    }
    else if (typeof ctx.inject === "function") {
        try {
            ctx.inject(["connection"], (scope) => install(scope));
        }
        catch (error) {
            log.warn("panel.api.injectFailed", { error: errorMessage(error) });
        }
    }
    else {
        // No injection support on this host: the panel is absent, plugin is fine.
        log.debug("panel.api.unavailable", { reason: "no connection.inject support" });
    }
    return async () => {
        disposed = true;
        while (unregister.length > 0) {
            const disposeRoute = unregister.pop();
            if (disposeRoute === undefined)
                continue;
            try {
                await disposeRoute();
            }
            catch (error) {
                log.debug("panel.api.unregisterFailed", { error: errorMessage(error) });
            }
        }
        await Promise.allSettled([...inspectors.values()].map(async p=>(await p).close()));
        inspectors.clear();
    };
}
//# sourceMappingURL=panel-api.js.map