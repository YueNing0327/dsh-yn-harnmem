/**
 * `dsh-harnmem` — HarnMem memory for DSH.
 *
 * Plugin exports (cordis): `name`, `inject`, `Config`, `apply`. Named exports
 * only: a default export loses `inject` (see docs/research/dsh-impl-notes.md).
 *
 * Mapping design: docs/design/08-dsh-adapter.md §3–§6.
 */
import {applyConditionalRule} from './rule-trigger.js';
import { Config, resolveSettings } from "./config.js";
import { createLogger, logFilePath } from "./log.js";
import { registerPanelApi } from "./panel-api.js";
import { startDreamService } from './dream-service.js';
import { provideDreamModelHost } from './dream-model-host.js';
import { SessionManager } from "./sessions.js";
import { mountRawLayer } from "./raw-mount.js";
import { errorMessage } from "./snapshot.js";
import { installHotAudit } from "./hot-audit.js";
import { TOOL_SUFFIXES, registerTools } from "./tools.js";
import { createRetrievalTrace } from "./retrieval-trace.js";
import { createWindowTraceSink } from "./trace-window.js";
import { join } from "node:path";
export const name = "dsh-harnmem";
/**
 * Services this plugin reads. `llm` is deliberately NOT injected: a profile
 * without a provider must still mount (the engine then skips extraction with
 * `no_llm`), and `ctx.get("llm")` is optional at runtime.
 */
export const inject = ["systemPrompt", "tools", "sessions"];
export { Config };
/** Best-effort extraction of a host agent from an event payload. */
function extractAgent(payload) {
    if (typeof payload !== "object" || payload === null)
        return undefined;
    const record = payload;
    const agent = record["agent"];
    if (typeof agent === "object" && agent !== null) {
        const session = agent["session"];
        if (typeof session === "object" && session !== null && typeof session["id"] === "string") {
            return agent;
        }
    }
    const session = record["session"];
    if (typeof session === "object" && session !== null) {
        const inner = session;
        if (typeof inner["id"] === "string")
            return { session: inner };
    }
    return undefined;
}
function extractSessionId(payload) {
    if (typeof payload !== "object" || payload === null)
        return undefined;
    const record = payload;
    const candidate = record["session"] ?? record;
    if (typeof candidate === "object" && candidate !== null) {
        const id = candidate["id"];
        if (typeof id === "string")
            return id;
    }
    return undefined;
}
export async function apply(ctx, config) {
    // An explicitly requested R3 writer must never fall through to the legacy direct writer.
    if(config?.sourceWrite===true && config.sourceBridge!==true) throw Error('sourceWrite requires sourceBridge');
    const registry = provideDreamModelHost(ctx);
    const traceSink = config?.retrievalTrace === true
        ? createWindowTraceSink(join(resolveSettings(config).home,'logs','retrieval-trace.jsonl')) : undefined;
    const trace = traceSink ? createRetrievalTrace(traceSink.push) : undefined;
    if (trace) {
        const observe = (event, handler) => { try { ctx.on(event,handler); } catch {} };
        const {isAgentLoopRequest} = await import('@deepseek-ai/dsh-llm').catch(()=>({}));
        observe('llm/stream',(request,next)=>{
            if (isAgentLoopRequest?.(request) === true) trace.request(request);
            return next();
        });
        observe('session/event',(session,event)=>trace.event(extractSessionId(session),event));
        observe('session/disposed',session=>trace.dispose(extractSessionId(session)));
        try { ctx.effect?.(function* flushTrace(){ yield traceSink.flush; }); } catch {}
    }
    // The feature gate precedes every legacy constructor and every side effect.
    if (config?.sourceBridge === true) {
        const loadedCore=await import('@harnmem/core');
        if(typeof loadedCore.assertSourceAdapterVersion!=='function')throw Error('incompatible source core');
        const {default: manifest} = await import('../package.json', {with:{type:'json'}});
        await loadedCore.assertSourceAdapterVersion(manifest.dependencies['@harnmem/core']);
        const { registerSourceTools } = await import('./source-tools.js');
        const host = ctx.get?.('harnmemSourceHost');
        const opts=resolveSettings(config);
        if (host?.pinHot && config.inject !== 'off' && ctx.systemPrompt?.section) {
            const {renderSourceHot} = await import('@harnmem/core');
            ctx.systemPrompt.section({name:'harnmem:hot-index',order:4050,text:exec=>renderSourceHot(host,exec,{toolPrefix:opts.toolPrefix,budget:{injectTokens:opts.injectMaxTokens,hotEntries:opts.hotEntries,...opts.quotas}})});
        }
        const maintenance = config.sourceMaintenance === true && host?.maintenanceSurface === true;
        // No DB, scheduler or subscription is created by a reader. A write host must be provisioned separately.
        const writer = maintenance && config.sourceWrite === true ? ctx.get?.('harnmemDreamWriter') : undefined;
        const abstainPolicy = config.sourceAbstainPolicy ?? 'fixed';
        if (!['fixed', 'tier1', 'tier1-gap'].includes(abstainPolicy)) throw Error('invalid sourceAbstainPolicy');
        await registerSourceTools({tools:ctx.tools ?? ctx.get?.('tools'),host,toolPrefix:opts.toolPrefix,sourceSearch:config.sourceSearch === true,abstainPolicy,maintenance,writer,trace});
        if (writer && typeof writer.stage === 'function') {
            // Subscription is owned/disposed by the Cordis effect. Its source is a trusted host event producer, not a model tool.
            const producer = ctx.get?.('harnmemDreamProducer') ?? (await import('./source-dream-producer.js')).adaptDreamCandidates(ctx.get?.('harnmemDreamCandidates'));
            if (typeof producer?.subscribe === 'function' && typeof ctx.effect === 'function')
                ctx.effect(() => producer.subscribe((exec, delivery, draft) => writer.stage(exec, delivery, draft)));
        }
        if (maintenance && writer && config.sourceWrite === true) {
            const service = await startDreamService(ctx,{settings:opts,log:ctx.logger},{registry});
            ctx.effect?.(function* disposeDream(){yield () => service.close();});
        }
        return;
    }
    const settings = resolveSettings(config);
    // The file sink is the DSH counterpart of pi's ~/.harnmem/logs/pi.jsonl: it
    // makes extraction outcomes and registration failures observable (N2).
    const logFile = settings.log === "off" || settings.homeLayout !== "shared" ? undefined : logFilePath(settings.home);
    const log = createLogger({
        ...(logFile ? { file: logFile } : {}),
        enabled: settings.log !== "off",
        level: settings.log === "on" ? "debug" : "error",
    }, ctx.logger);
    const sessions = new SessionManager(ctx, settings, log);
    const rawLayer = mountRawLayer(ctx, sessions, log);
    sessions.rawLayer=rawLayer;
    // Independent, pure hook: flushes the digest bound counters to audit. It
    // registers no engine/scheduler state and touches no injected text, so a
    // failure here can never affect injection or extraction.
    installHotAudit(ctx, sessions, log);
    const scheduler = await startDreamService(ctx,sessions,{registry});
    log.debug("plugin.apply", {
        home: settings.home,
        inject: settings.inject,
        injectMaxTokens: settings.injectMaxTokens,
        hotEntries: settings.hotEntries,
        autoExtract: settings.autoExtract,
        projectScope: settings.projectScope,
        llmTimeoutMs: settings.llmTimeoutMs,
        // Records the extraction route at apply time: a misconfigured pair is
        // rejected earlier, so this line is also proof the route took effect.
        extractLlm: settings.extractLlm.provider
            ? `${settings.extractLlm.provider}/${settings.extractLlm.model}${settings.extractLlm.maxTokens ? ` (max ${settings.extractLlm.maxTokens})` : ""}`
            : null,
        toolPrefix: settings.toolPrefix,
        log: settings.log,
        logFile: logFile ?? null,
    });
    // --- injection section (08 §4): synchronous, in-memory, byte-stable -------
    // `inject: off` disables only this prompt section; the session engine and all
    // tools/hooks remain mounted for storage, extraction, dream and audit.
    if (settings.inject !== "off") try {
        const systemPrompt = ctx.systemPrompt;
        if (systemPrompt) {
            systemPrompt.section({
                name: "harnmem:hot-index",
                // 4000 is dsh-auto-memory's section order; 4050 keeps the composed
                // prompt deterministic when both plugins are installed (auto-memory
                // first, then HarnMem's live hot index).
                order: 4050,
                text: (context) => sessions.textFor(context?.agent,context),
            });
        }
        else {
            log.warn("systemPrompt.unavailable", { reason: "ctx.systemPrompt is missing; injection-only skipped" });
        }
    }
    catch (err) {
        log.warn("section.registerFailed", { error: err instanceof Error ? err.message : String(err) });
    }
    // --- event hooks ---------------------------------------------------------
    const on = (event, handler) => {
        try {
            ctx.on(event, handler);
        }
        catch (err) {
            log.warn("event.registerFailed", { event, error: err instanceof Error ? err.message : String(err) });
        }
    };
    on("agent/created", (...args) => {
        const agent = extractAgent(args[0]);
        if (!agent)
            return;
        void sessions.attach(agent, "session_start").then(()=>scheduler.wake()).catch((err) => {
            log.warn("session.attachFailed", { error: err instanceof Error ? err.message : String(err) });
        });
    });
    // `agent/session-start` is unverified in DSH 0.2.1 (R3): registered
    // defensively; resume refreshes the snapshot in place.
    on("agent/session-start", (...args) => {
        const agent = extractAgent(args[0]);
        if (!agent)
            return;
        void sessions.attach(agent, "resume").then(()=>scheduler.wake()).catch((err) => {
            log.warn("session.resumeFailed", { error: err instanceof Error ? err.message : String(err) });
        });
    });
    on("agent/pre-step", async (...args) => {
        const payload = args[0];
        const next = args[1];
        const agent = extractAgent(payload);
        const state = agent ? sessions.forAgent(agent) : undefined;
        if (state) {
            try {
                await sessions.preStep(state);
            }
            catch (err) {
                // fail closed: the previous snapshot keeps serving this turn.
                log.warn("preStep.failed", { error: err instanceof Error ? err.message : String(err) });
            }
        }
        const decision=typeof next==='function' ? await next() : undefined;
        if(state && decision?.kind!=='reject' && decision?.messages?.length){
            try{applyConditionalRule(settings,payload.requestOnlySections,state,decision)}
            catch(err){log.warn('ruleTrigger.failed',{error:errorMessage(err)})}
        }
        return decision;
    });
    on('llm/stream',(request,next)=>{
        try { sessions.observeRuleRequest(request); }
        catch(err) { log.warn('shadow.ruleTriggerFailed',{error:errorMessage(err)}); }
        return next();
    });
    on("session/event", (...args) => {
        const sessionId = extractSessionId(args[0]);
        const event = args[1];
        if (!sessionId)
            return;
        const state = sessions.get(sessionId);
        if (!state)
            return;
        try {
            if (event?.type==='user/message' && event.data?.source?.kind==='user') state.lastActive=Date.now();
            sessions.onSessionEvent(state, event);
            if(event?.type==='turn/end')sessions.onTurnEnd(state);
            if(event?.type==='compaction/start')void sessions.extract(state,'compaction_start');
        }
        catch (err) {
            log.warn("session.eventFailed", { error: err instanceof Error ? err.message : String(err) });
        }
    });
    on('tools/pre-execute',async(exec,next)=>{
        const gate=await next();
        const state=exec.name==='compress' && sessions.forAgent(exec.agent);
        if(state && gate?.kind==='allow')await sessions.beforeCompress(state);
        return gate;
    });
    on("agent/disposed", (...args) => {
        const agent = extractAgent(args[0]);
        const state = agent ? sessions.forAgent(agent) : undefined;
        if (!state)
            return;
        // Return the promise: hosts that await event handlers then wait for the
        // bounded extraction instead of racing process teardown (N2, 08 §3.4).
        return sessions.dispose(state, "agent_disposed").catch((err) => {
            log.warn("session.disposeFailed", { error: errorMessage(err) });
        });
    });
    on("session/disposed", (...args) => {
        const sessionId = extractSessionId(args[0]);
        const state = sessionId ? sessions.get(sessionId) : undefined;
        if (!state)
            return;
        return sessions.dispose(state, "session_disposed").catch((err) => {
            log.warn("session.disposeFailed", { error: errorMessage(err) });
        });
    });
    // --- tools (08 §5): failure degrades to injection-only --------------------
    try {
        await registerTools({ ctx, sessions, log, rawLayer, trace, evidencePolicy: settings, toolPrefix: settings.toolPrefix, searchContentBudget: settings.searchContentBudget, searchFirstContentLimit: settings.searchFirstContentLimit, searchFold: settings.searchFold, mainAbstain: settings.mainAbstain, rawFallbackMinNotes: settings.rawFallbackMinNotes, rawFallbackMinScore: settings.rawFallbackMinScore, rawFallbackMaxPercent: settings.rawFallbackMaxPercent });
    }
    catch (err) {
        log.warn("tools.setupFailed", { error: errorMessage(err) });
    }
    // --- panel API (read-only): installs now, or when `connection` shows up ----
    // Registered after the tools so a failed tool bootstrap never hides the panel,
    // and before the cleanup effect so its dispose joins the same unload path.
    // `connection` may mount asynchronously; panel-api waits for it via ctx.inject
    // and stays a silent no-op in hosts that never provide it.
    const disposePanelApi = registerPanelApi({ctx,sessions,log,settings,resolveDreamOperator:async input=>{
        let operator;
        try { operator=ctx.get?.('harnmemDreamOperator'); } catch { return null; }
        return operator?.resolve?.(input)??null;
    }});
    // --- unload cleanup: never leave engines open, never lose queued log lines -
    try {
        ctx.effect?.(function* cleanup() {
            yield async () => {
                sessions.unloading = true;
                try {
                    await disposePanelApi();
                }
                catch (err) {
                    log.warn("panel.api.disposeFailed", { error: errorMessage(err) });
                }
                try {
                    await scheduler.close();
                    await sessions.closeAll();
                }
                finally {
                    await log.flush();
                }
            };
        });
    }
    catch (err) {
        log.warn("effect.registerFailed", { error: errorMessage(err) });
    }
    log.debug("plugin.ready", { tools: TOOL_SUFFIXES.length, toolPrefix: settings.toolPrefix });
}
//# sourceMappingURL=index.js.map
