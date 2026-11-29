/**
 * Per-agent session lifecycle: one HarnMem engine per root agent.
 *
 * Hook mapping (docs/design/08-dsh-adapter.md §3):
 * - `agent/created`   → open engine, sessionStart, prime snapshot
 * - `agent/pre-step`  → budgeted snapshot refresh, then next()
 * - `session/event`   → append digest entries; compaction marks dirty
 * - `turn/end`        → write counter (periodic consolidation)
 * - `agent/disposed`  → bounded sessionEnd + close
 * - `session/disposed` / `context.effect` cleanup → close everything
 */
import { createLogger, logFilePath } from './log.js';
import { recoverDigestRefs } from "./archive.js";
import { observeEvent, endObservations } from './shadow-session.js';
import { dream } from "./dream.js";
import * as localCore from "@harnmem/core";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {legacyNoticeSegments} from './rule-trigger.js';
import { TranscriptDigest, digestFromEvent } from "./digest.js";
import { createLlm } from "./llm.js";
import { PRE_STEP_BUDGET_MS, SnapshotManager, errorMessage } from "./snapshot.js";
/** Child agents (subagents) are read-only: they must not write or extract. */
export function isChildAgent(agent) {
    if (!agent)
        return false;
    const header = agent.session.header;
    if (header && typeof header.delegationDepth === "number" && header.delegationDepth > 0)
        return true;
    if (header && typeof header.parentSession === "string" && header.parentSession !== "")
        return true;
    const depth = agent.options?.subagentDepth;
    return typeof depth === "number" && depth > 0;
}
export class SessionManager {
    ctx;
    settings;
    log;
    states = new Map();
    constructor(ctx, settings, log) {
        this.ctx = ctx;
        this.settings = settings;
        this.log = log;
    }
    // Cache the selected implementation per adapter, not per session.
    core = localCore;
    coreSelection;
    async selectCore() {
        const localEntry = import.meta.resolve("@harnmem/core");
        if (localCore.HarnMem.supportsWorkspaceLayout === true && localCore.HarnMem.supportsAliases === true && localCore.HarnMem.supportsEvidenceVerification === true) {
            this.log.debug("core.selected", { entry: localEntry, source: "plugin" });
            return localCore;
        }
        const dir = process.env.DSH_PROFILE_DIR;
        // A host may export DSH_PROFILE_DIR only to tool subprocesses. In a normal
        // install also resolve from the profile that owns this plugin's node_modules.
        const roots = dir && isAbsolute(dir) ? [dir] : [];
        for (let here = dirname(fileURLToPath(import.meta.url)); here !== dirname(here); here = dirname(here)) {
            if (basename(here) === "node_modules" && existsSync(join(dirname(here), "package.json"))) {
                roots.push(dirname(here));
                break;
            }
        }
        const tried = new Set([localEntry]);
        for (const root of new Set(roots)) {
            let file;
            try { file = createRequire(join(root, "package.json")).resolve("@harnmem/core"); }
            catch (err) { if (err?.code === "MODULE_NOT_FOUND") continue; throw err; }
            const entry = pathToFileURL(file).href;
            if (tried.has(entry)) continue;
            tried.add(entry);
            const candidate = await import(entry);
            if (candidate.HarnMem?.supportsWorkspaceLayout !== true || candidate.HarnMem?.supportsAliases !== true || candidate.HarnMem?.supportsEvidenceVerification !== true) continue;
            this.log.warn("core.selected", { source: "profile", entry, skipped: localEntry });
            this.core = candidate;
            return candidate;
        }
        throw new Error(`No core with alias support and evidence verification: ${[...tried].join(", ")}; install the matching fork in the profile`);
    }
    get(sessionId) {
        return this.states.get(sessionId);
    }
    forAgent(agent) {
        if (!agent)
            return undefined;
        return this.states.get(agent.session.id);
    }
    /**
     * Synchronous text for the system-prompt section callback.
     *
     * The host assembles the prompt before `agent/pre-step` runs and before the
     * async attach finishes, so on the first turn the in-memory snapshot can
     * still be empty. Falling back to `renderHotContextSync` reads the persisted
     * index directly and keeps injection available from the first turn. Once the
     * snapshot is primed, it wins (it is byte-stable and reflects `memory_write`).
     */
    textFor(agent,context={}) {
        const state=this.forAgent(agent);
        if(!state)return '';
        const recorded=agent.session.requestContext?.();
        const generation=agent.session.surface?.contentGeneration??0;
        const previous=state.promptFrame;
        const modes=[context.preparedCall?.systemPromptUpdate, context.modelInfo?.systemPromptUpdate, recorded?.systemPromptUpdate];
        const declared=context.modelInfo?.compat?.supportsMidConvoSystemMessages===true || context.modelSelection?.compat?.supportsMidConvoSystemMessages===true;
        const selection=context.modelSelection;
        // On a route change prepareCall runs after assembly. Reuse the admitted frame
        // until the host reports the new route's update policy.
        const routeUnconfirmed=selection && recorded && (selection.provider!==recorded.provider || selection.model!==recorded.model);
        const degraded=modes.includes('in-history') || declared;
        if(routeUnconfirmed && !degraded && previous?.generation===generation)return previous.text;
        if(degraded && !state.degradedReason)state.log.warn('snapshot.degraded',{reason:'in-history-provider'});
        state.degradedReason=degraded?'in-history-provider':null;
        if(degraded && previous?.generation===generation)return previous.text;
        const text=this.currentHotText(agent);
        state.promptFrame={generation,text};return text;
    }
    currentHotText(agent) {
        const state = this.forAgent(agent);
        if (!state)
            return "";
        const snapshot = state.snapshot.text();
        // A primed nonempty block may now be withheld by its deadline. Wait for a fresh block.
        if (snapshot !== "" || state.snapshot.current?.block.text)
            return snapshot;
        try {
            if (!this.core.HarnMem.supportsWorkspaceLayout) return '';
            const location = this.core.resolveHome({...state.settings,cwd:state.cwd});
            const cold = this.core.renderHotContextSync({
                ...location, projectId:location.project?.id, now:state.snapshot.clockNow(),
                cwd: state.cwd,
                config: {
                    budget: { injectTokens: state.settings.injectMaxTokens, hotEntries: state.settings.hotEntries, ...state.settings.quotas },
                    toolPrefix: state.settings.toolPrefix,
                },
            });
            const signature = JSON.stringify(cold.warnings ?? []);
            if (state.coldWarnings !== signature) {
                state.coldWarnings = signature;
                for (const warning of cold.warnings ?? []) state.log.warn('snapshot.quota', {warning});
            }
            return cold.text;
        }
        catch (err) {
            state.log.warn("snapshot.coldStartFailed", { sessionId: state.sessionId, error: errorMessage(err) });
            return "";
        }
    }
    /** `agent/created` — open the engine and inject the first snapshot. */
    async attach(agent, reason = "session_start") {
        const existing = this.states.get(agent.session.id);
        if (existing) {
            if (reason === "resume")
                await existing.snapshot.refresh("resume", this.settings.llmTimeoutMs);
            return existing;
        }
        const log = isChildAgent(agent) ? createLogger({enabled:false},this.ctx.logger) : this.log;
        const sessionId = agent.session.id;
        const cwd = agent.session.header?.cwd ?? process.cwd();
        const readOnly = isChildAgent(agent);
        // extractLlm only re-routes purpose:'extraction' calls (see llm.js).
        const llm = readOnly ? null : createLlm(this.ctx, agent, log, this.settings.extractLlm);
        let state = null;
        const engineRef = () => state?.engine ?? null;
        state = {
            agent,
            sessionId,
            cwd,
            readOnly,
            settings: this.settings,
            log,
            llm,
            engine: null,
            opening: null,
            snapshot: new SnapshotManager(engineRef, log),
            digest: new TranscriptDigest(),
            modelWrites: 0,
            turns: 0,
            startedAt: Date.now(),
            closed: false,
            ending: null,
            catchup: null,
        };
        this.states.set(sessionId, state);
        log.debug("session.created", {
            sessionId,
            cwd,
            readOnly,
            llm: llm?.label ?? null,
            extractLlm: llm?.extractLabel ?? null,
            llmTimeoutMs: this.settings.llmTimeoutMs,
        });
        const engine = await this.open(state);
        if (!engine) {
            // Degraded mode: injection stays empty, tools report unavailable.
            log.warn("session.degraded", { sessionId });
            return state;
        }
        try {
            const block = await engine.sessionStart({ sessionId, cwd, reason });
            state.snapshot.prime(block, reason);
            state.log.debug("session.started", {
                sessionId,
                bytes: Buffer.byteLength(block.text, "utf8"),
                ids: block.ids.length,
            });
        }
        catch (err) {
            state.log.warn("session.startFailed", { sessionId, error: errorMessage(err) });
            const empty = { text: "", reason, snapshotAt: Date.now(), ids: [], tokensEstimate: 0 };
            state.snapshot.prime(empty, reason);
        }
        // Rehydrate the digest from the persisted journal: DSH resumes a session in
        // a new process without replaying old events, so a process-local digest
        // would never reach the extraction gates at the next quit (N2).
        if (!readOnly) {
            try {
                const history = await engine.readSessionJournal(sessionId);
                if (history.length > 0) {
                    state.digest.seed(history);
                    state.log.debug("digest.hydrated", {
                        sessionId,
                        entries: history.length,
                        userMessages: state.digest.userMessages(),
                    });
                }
            }
            catch (err) {
                state.log.warn("digest.hydrateFailed", { sessionId, error: errorMessage(err) });
            }
        }
        // Resume catch-up: a host that tears the provider adapters down before
        // `plugin_unload` leaves the dispose-time sessionEnd without a model. The
        // `code=NO_ADAPTER` observation came from a hot reload, NOT from a normal
        // desktop quit — a plain quit has not been reproduced failing this way, so
        // treat the catch-up as a safety net rather than the expected quit path.
        // The journal is durable: whatever the dispose could not extract is
        // finished at the *next* attach while the LLM service is alive, and core's
        // audit dedupe keeps that idempotent across processes.
        this.scheduleCatchUp(state);
        return state;
    }
    /** Start a background catch-up when a hydrated journal is worth extracting. */
    scheduleCatchUp(state) {
        if (state.readOnly || state.closed || state.catchup)
            return;
        if (state.digest.userMessages() < state.settings.minUserMessages)
            return;
        state.catchup = this.runCatchUp(state).finally(() => {
            state.catchup = null;
        });
    }
    /**
     * Bridge-safe route strings for logs. Only labelOf()-normalized values are
     * emitted: agent.options.provider/model can be adapter objects carrying
     * credentials, and a timeout log must never serialize them.
     */
    routeInfo(state) {
        const llm = state.llm;
        if (!llm)
            return { provider: null, model: null };
        return {
            provider: llm.extractProvider ?? llm.provider ?? null,
            model: llm.extractModel ?? llm.model ?? null,
        };
    }
    /**
     * Shared outcome logging for both extraction entry points.
     *
     * Core owns the only extraction deadline (write.llmTimeoutMs, 120 s default),
     * so this method never races it: it runs after sessionEnd settled, with the
     * measured result, and the engine is only closed afterwards. Truncation and
     * failure/timeout are warnings — they must survive an errors-only log level.
     */
    logExtraction(state, message, result, extra) {
        const route = this.routeInfo(state);
        // Core reports the combined "provider/model" it saw as result.model; the
        // log keeps provider and model as separate fields (the runbook groups by
        // provider) and carries the combined string as label.
        const base = {
            sessionId: state.sessionId,
            status: result.status,
            added: result.added.length,
            updated: result.updated.length,
            merged: result.merged.length,
            suggested: result.suggested,
            superseded: result.superseded.length,
            skipped: result.skipped,
            skipReason: result.skipReason ?? null,
            error: result.error ?? null,
            errorCode: result.errorCode ?? null,
            coverageStatus: result.coverageStatus ?? null,
            pendingSuperseded: result.pendingSuperseded ?? 0,
            pendingExpired: result.pendingExpired ?? 0,
            pendingExpiredBodyHashes: result.pendingExpiredBodyHashes ?? [],
            providerFailure: result.providerFailure ?? null,
            pendingCount: result.pendingCount ?? result.checkpoint?.pending.length ?? null,
            parsedRecords: result.parsedRecords ?? null,
            // null (not 0/undefined) when the model was never called: core omits
            // these fields for pre-flight skips such as no_llm/model_wrote.
            elapsedMs: Number.isFinite(result.elapsedMs) ? result.elapsedMs : null,
            maxTokens: Number.isSafeInteger(result.maxTokens) ? result.maxTokens : null,
            digestChars: Number.isSafeInteger(result.digestChars) ? result.digestChars : null,
            provider: route.provider,
            model: route.model,
            label: result.model ?? null,
            ...extra,
        };
        if (result.skipReason === 'truncated')
            state.log.warn(message + '.truncated', base);
        // A missing adapter is a configuration fault, not a quiet skip: core
        // reports it as status "skipped" (no records written) with
        // errorCode UNKNOWN_PROVIDER, so it needs the same warn treatment as a
        // truncated batch or it disappears at an errors-only log level.
        else if (result.errorCode === 'UNKNOWN_PROVIDER')
            state.log.warn(message + '.unknownProvider', base);
        else if (result.status === 'failed' || result.error)
            state.log.warn(message + '.failed', base);
        else
            state.log.info(message, base);
    }
    async runCatchUp(state) {
        const engine = state.engine;
        if (!engine)
            return;
        const startedAt = Date.now();
        try {
            // No outer race: core's deadline is the single owner. An outer window
            // would cut the call before core's measured failure — and before its
            // writes/audit — leaving a "timeout" with no provider/model/cost.
            const result = await engine.sessionEnd({
                sessionId: state.sessionId,
                cwd: state.cwd,
                messages: state.digest.snapshot(),
                prepareExtraction: messages => this.prepareExtraction(state, messages),
                reason: "resume_catchup",
            });
            this.logExtraction(state, "extract.catchup", result, {
                digestEntries: state.digest.snapshot().length,
                userMessages: state.digest.userMessages(),
                elapsedMs: Number.isFinite(result.elapsedMs) ? result.elapsedMs : Date.now() - startedAt,
            });
        }
        catch (err) {
            // Thrown before/around the core call: no result, so the measured
            // fields stay explicitly null instead of being invented.
            const route = this.routeInfo(state);
            state.log.warn("extract.catchupFailed", {
                sessionId: state.sessionId,
                ...route,
                label: route.provider && route.model ? `${route.provider}/${route.model}` : null,
                elapsedMs: Date.now() - startedAt,
                maxTokens: null,
                digestChars: null,
                errorCode: err?.code ?? null,
                error: errorMessage(err),
            });
        }
    }
    async prepareExtraction(state, messages) {
        try {
            return await recoverDigestRefs(state.sessionId, messages);
        }
        catch (err) {
            if (err?.code !== 'ENOENT')
                state.log.warn("extract.archiveReadFailed", { sessionId: state.sessionId, error: errorMessage(err) });
            return messages;
        }
    }
    /** Open (or reuse) the core engine for a state. Concurrent callers share one open. */
    async open(state) {
        if (state.engine)
            return state.engine;
        if (state.opening)
            return state.opening;
        const cfg = {
            home: state.settings.home, homeLayout: state.settings.homeLayout,
            harness: "dsh",
            sessionId: state.sessionId,
            cwd: state.cwd,
            readOnly: state.readOnly,
            ...(state.settings.shadow === undefined ? {} : { shadow: state.settings.shadow }),
            // Core records result.model from the LlmResponse the bridge returns
            // (route label), so a re-routed extraction reports who really answered.
            llm: state.llm?.fn ?? null,
            // Keep the injected SSOT footer in sync with the registered tool names.
            toolPrefix: state.settings.toolPrefix,
            budget: { injectTokens: state.settings.injectMaxTokens, hotEntries: state.settings.hotEntries, ...state.settings.quotas },
            write: {
                autoExtract: state.settings.autoExtract,
                llmTimeoutMs: state.settings.llmTimeoutMs,
                minUserMessages: state.settings.minUserMessages,
            },
            // core caps its own digest-derived budget (extract.js extractMaxTokens)
            // with this value, so the plugin ceiling is enforced on both sides and
            // core reports the same maxTokens it asked the provider for.
            ...(typeof state.settings.extractLlm?.maxTokens === "number"
                ? { extractLlm: { maxTokens: state.settings.extractLlm.maxTokens } }
                : {}),
            governance: { ...state.settings.governance, consolidateEveryWrites: state.settings.consolidateEveryWrites, autoArchive: state.settings.autoArchive, autoTrash: state.settings.autoTrash },
            log: (level, message, data) => {
                if (level === "warn" || level === "error")
                    state.log.warn(message, data);
                else if (message === "extract.evidence" || message.startsWith("consolidate."))
                    state.log.info(message, data);
                else
                    state.log.debug(message, data);
            },
        };
        const promise = (this.coreSelection ??= this.selectCore())
            .then(core => core.HarnMem.open(cfg))
            .then((engine) => {
            if (!state.readOnly && !engine.config.readOnly && engine.config.sharedDir && state.settings.log !== 'off') {
                state.log = createLogger({file:logFilePath(engine.info().home), enabled:true, level:state.settings.log === 'on' ? 'debug' : 'error'},this.ctx.logger);
                state.log.debug('session.created',{
                    sessionId:state.sessionId,
                    cwd:state.cwd,
                    readOnly:state.readOnly,
                    extractLlm: state.llm?.extractLabel ?? null,
                    llmTimeoutMs: state.settings.llmTimeoutMs,
                });
            }
            state.engine = engine;
            return engine;
        })
            .catch((err) => {
            state.log.warn("engine.openFailed", { error: errorMessage(err) });
            return null;
        })
            .finally(() => {
            state.opening = null;
        });
        state.opening = promise;
        return promise;
    }
    /** Ensure an engine exists before tool use (tools may run before attach settles). */
    async requireEngine(state) {
        if (state.closed)
            return null;
        if (state.engine)
            return state.engine;
        return this.open(state);
    }
    /**
     * `agent/pre-step` — refresh when dirty or the local day rolled over. The host
     * awaits this, so a failing refresh must never block the turn: it falls back
     * to the previous snapshot.
     */
    async preStep(state) {
        if (state.closed)
            return;
        await state.snapshot.ensureFresh("always", PRE_STEP_BUDGET_MS);
    }
    observeRuleRequest(request) {
        const state=this.states.get(request?.sessionId);
        if(state && Array.isArray(request.messages))state.legacyNoticeSegments=(state.legacyNoticeSegments??0)+legacyNoticeSegments(request.messages);
    }
    /** `session/event` — digest accumulation plus compaction-driven rebuild. */
    onSessionEvent(state, event) {
        observeEvent(state,event);
        const item = digestFromEvent(event);
        if (item)
            state.digest.add(item);
        const type = typeof event === "object" && event !== null ? event.type : undefined;
        if (type === "compaction/summary" || type === "compaction/end") {
            state.snapshot.markDirty("compaction");
            void state.snapshot.refresh("compaction", PRE_STEP_BUDGET_MS);
            state.log.debug("session.compacted", { sessionId: state.sessionId });
        }
    }
    /** `turn/end` — optional periodic consolidation. */
    onTurnEnd(state) {
        if(state.readOnly || state.engine?.config?.readOnly) return;
        state.turns += 1;
        const every = state.settings.consolidateEveryWrites;
        if (every > 0 && state.modelWrites > 0 && state.modelWrites % every === 0) {
            const engine = state.engine;
            if (!engine)
                return;
            void engine
                .consolidate({ mechanicalOnly: true, scheduled: true })
                .then((report) => state.log.debug("consolidate.done", {
                runId: report.runId,
                merged: report.merged.length,
                archived: report.archived.length,
                llmCalls: report.llmCalls,
            }))
                .catch((err) => state.log.warn("consolidate.failed", { error: errorMessage(err) }));
        }
    }
    /** Called after the model wrote a memory; keeps the injected snapshot fresh. */
    async afterModelWrite(state) {
        state.modelWrites += 1;
        // Keep the core engine cache and the adapter snapshot dirty together.
        state.engine?.noteModelWrite?.();
        state.snapshot.markDirty("memory_write");
        await state.snapshot.ensureFresh("memory_write", this.settings.llmTimeoutMs);
    }
    /**
     * `agent/disposed` — bounded extraction then close. Idempotent: the host may
     * fire both `agent/disposed` and `session/disposed` (or a reload may race a
     * dispose), and a second run must join the first instead of double-extracting.
     */
    async dispose(state, reason = "agent_disposed") {
        if (state.ending)
            return state.ending;
        state.ending = (async () => {
            // Join a catch-up that started at attach: it is the one extraction with
            // live providers, so never close the engine out from under it.
            if (state.catchup) {
                try {
                    await state.catchup;
                }
                catch {
                    // runCatchUp already logs its own failures
                }
            }
            await this.runDispose(state, reason);
        })().finally(() => {
            state.ending = null;
        });
        return state.ending;
    }
    async runDispose(state, reason) {
        if (state.closed)
            return;
        state.closed = true;
        const engine = state.engine;
        if(engine && (state.readOnly || engine.config?.readOnly)) {
            try { await engine.close(); } finally { this.states.delete(state.sessionId); }
            return;
        }
        if (engine) {
            const disposeStartedAt = Date.now();
            try { await endObservations(state,engine,reason); }
            catch(err){state.log.warn('shadow.endFailed',{error:errorMessage(err)});}
            try {
                // The digest only holds this process's events. When it falls short of
                // the extraction gate, substitute the persisted journal: a restarted
                // desktop session is exactly the normal trial case, and its old prompts
                // must not be lost to a process boundary (N2 quit path).
                let messages = state.digest.snapshot();
                if (messages.filter((message) => message.role === "user").length < state.settings.minUserMessages) {
                    try {
                        const history = await engine.readSessionJournal(state.sessionId);
                        const users = history.filter((message) => message.role === "user").length;
                        if (users > messages.filter((message) => message.role === "user").length) {
                            messages = history;
                            state.log.debug("session.endHydrated", {
                                sessionId: state.sessionId,
                                messages: history.length,
                                userMessages: users,
                            });
                        }
                    }
                    catch (err) {
                        state.log.warn("session.endHydrateFailed", {
                            sessionId: state.sessionId,
                            error: errorMessage(err),
                        });
                    }
                }
                const digest = {
                    digestEntries: messages.length,
                    userMessages: messages.filter((message) => message.role === "user").length,
                };
                // No outer race. Core's write.llmTimeoutMs is the single deadline and
                // it also owns the writes/audit that follow the model call, so cutting
                // it from here would close the engine mid-write and drop the measured
                // failure. Core always settles (its request has an AbortSignal).
                const result = await engine.sessionEnd({
                    sessionId: state.sessionId,
                    cwd: state.cwd,
                    messages,
                    prepareExtraction: messages => this.prepareExtraction(state, messages),
                    reason,
                });
                if (!state.readOnly && engine.config.governance?.autoDream === true) {
                    try {
                        const { candidates, skipped } = await dream(engine, {}, state.sessionId);
                        state.log.info('dream.end', { sessionId: state.sessionId, count: candidates.length, skipped: skipped.length });
                    } catch (err) { state.log.warn('dream.endFailed', { error: errorMessage(err) }); }
                }
                // info (not debug): extraction outcomes must survive `log: "errors"`
                // and the default host sink levels — this line is the runbook's proof.
                // logExtraction raises truncation/failure to warn and fills in the
                // measured elapsedMs/maxTokens/digestChars/provider/model.
                this.logExtraction(state, "session.end", result, {
                    ...digest,
                    turns: state.turns,
                    elapsedMs: Number.isFinite(result.elapsedMs) ? result.elapsedMs : Date.now() - disposeStartedAt,
                    sessionAgeMs: Date.now() - state.startedAt,
                    reason,
                });
            }
            catch (err) {
                // Thrown before/around core's call (journal hydration, archive read):
                // no result exists, so the measured fields stay explicitly null.
                const route = this.routeInfo(state);
                state.log.warn("session.endFailed", {
                    sessionId: state.sessionId,
                    ...route,
                    label: route.provider && route.model ? `${route.provider}/${route.model}` : null,
                    elapsedMs: Date.now() - disposeStartedAt,
                    maxTokens: null,
                    digestChars: null,
                    errorCode: err?.code ?? null,
                    error: errorMessage(err),
                });
            }
            try {
                await engine.close();
            }
            catch (err) {
                state.log.warn("engine.closeFailed", { sessionId: state.sessionId, error: errorMessage(err) });
            }
        }
        this.states.delete(state.sessionId);
        state.log.debug("session.disposed", { sessionId: state.sessionId, sessionAgeMs: Date.now() - state.startedAt });
        await state.log.flush?.();
    }
    /** Close every remaining engine (context unload / session disposed). */
    async closeAll() {
        const states = [...this.states.values()];
        for (const state of states) {
            try {
                await this.dispose(state, "plugin_unload");
            }
            catch (err) {
                this.log.warn("session.closeAllFailed", { sessionId: state.sessionId, error: errorMessage(err) });
            }
        }
    }
}
//# sourceMappingURL=sessions.js.map