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
import { extractionSource, archivedSessions, archiveHeader } from './extraction-source.js';
import { checkpointEnd } from './checkpoint-bridge.js';
import { observeEvent, endObservations } from './shadow-session.js';
import * as localCore from "@harnmem/core";
import { createRequire } from "node:module";
import {mkdir,readdir,writeFile,unlink} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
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
function writerDir(engine,id){
    return engine.store.path('state','extraction-writers',createHash('sha256').update(id).digest('hex'));
}
async function hasWriter(engine,id){
    let names;
    try{names=await readdir(writerDir(engine,id));}catch(err){if(err.code==='ENOENT')return false;throw err;}
    for(const name of names){
        const pid=Number(name.split('.')[0]);
        if(!Number.isSafeInteger(pid)||pid<=0)continue;
        try{process.kill(pid,0);return true;}catch(err){if(err.code!=='ESRCH')return true;}
    }
    return false;
}
export class SessionManager {
    ctx;
    settings;
    log;
    states = new Map();
    extractionJobs = new Map();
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
        // only after verifying expiry, integrity and authorization against the live snapshot.
        const routeUnconfirmed=selection && recorded && (selection.provider!==recorded.provider || selection.model!==recorded.model);
        const degraded=modes.includes('in-history') || declared;
        if(degraded && !state.degradedReason)state.log.warn('snapshot.degraded',{reason:'in-history-provider'});
        state.degradedReason=degraded?'in-history-provider':null;
        const now=state.snapshot.clockNow();
        const text=this.currentHotText(agent);
        const currentBlock=state.snapshot.current?.block ?? null;
        const currentIds=Array.isArray(currentBlock?.ids) ? currentBlock.ids : (state.coldIds ?? []);
        const currentEarliestValidTo=currentBlock ? (currentBlock.earliestValidTo ?? null) : (state.coldEarliestValidTo ?? null);
        const withheldOrCorrupt=state.snapshot.stagnation || state.snapshot.rebuild_required;
        const previousExpired=previous?.earliestValidTo != null && now >= previous.earliestValidTo;
        // Stable frames are reusable only while they still represent the admitted bytes.
        // A first empty frame is not evidence that a newly primed frame should be hidden.
        const sameFrame=previous?.text === text && previous?.ids?.length === currentIds.length &&
            previous.ids.every((id, i) => id === currentIds[i]) && previous.earliestValidTo === currentEarliestValidTo;
        const canReusePrevious=Boolean(
            previous && !previous.withheld &&
            previous.generation === generation &&
            !withheldOrCorrupt &&
            !previousExpired &&
            sameFrame &&
            (!state.sensitive || previous.sensitive === true)
        );
        if(routeUnconfirmed && !degraded && canReusePrevious)return previous.text;
        if(degraded && canReusePrevious)return previous.text;
        if(withheldOrCorrupt){
            state.promptFrame={generation,text:'',earliestValidTo:null,ids:[],sensitive:state.sensitive,withheld:true};
            return '';
        }
        state.promptFrame={generation,text,earliestValidTo:currentEarliestValidTo,ids:currentIds.slice(),sensitive:state.sensitive};
        return text;
    }
    currentHotText(agent) {
        const state = this.forAgent(agent);
        if (!state)
            return "";
        const snapshot = state.snapshot.text();
        // A primed nonempty block may now be withheld by its deadline or flagged for rebuild. Wait for a fresh block.
        if (snapshot !== "" || state.snapshot.rebuild_required || state.snapshot.stagnation || state.snapshot.current?.block?.text)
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
            state.coldEarliestValidTo = cold.earliestValidTo ?? null;
            state.coldIds = Array.isArray(cold.ids) ? cold.ids.slice() : [];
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
            get projectId() {return this.engine?.project?.id ?? agent.session.projectId ?? agent.session.header?.projectId;},
            get sensitive() {return agent.session.sensitive===true || agent.session.header?.sensitive===true;},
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
        if(!readOnly && !engine.config.readOnly){
            const dir=writerDir(engine,sessionId);
            await mkdir(dir,{recursive:true});
            state.writerFile=join(dir,process.pid+'.'+randomUUID());
            await writeFile(state.writerFile,'',{flag:'wx'});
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
        // Resume from the authorized raw/DSH selection, not the legacy text journal.
        if (!readOnly) {
            try {
                const history = await this.readExtraction(state);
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
        if (!readOnly && state.digest.userMessages() >= state.settings.minUserMessages)
            void this.extract(state,'resume_catchup');
        return state;
    }
    async readExtraction(state) {
        state.transcriptSource=null;state.extractionFrame=null;
        return state.engine.readSessionJournal(state.sessionId, extractionSource(state));
    }
    // A session can be attached while the calendar is processing its archive.
    serialize(id,fn) {
        const job=(this.extractionJobs.get(id)??Promise.resolve()).catch(()=>{}).then(fn);
        this.extractionJobs.set(id,job);
        return job.finally(()=>{if(this.extractionJobs.get(id)===job)this.extractionJobs.delete(id);});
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
            failureReason: result.failureReason ?? null,
            inputCount: result.inputCount ?? null,
            passedCount: result.passedCount ?? null,
            rejectionReasons: result.rejectionReasons ?? null,
            invalidAttempts: result.invalidRetry?.attempts ?? null,
            invalidRetriesRemaining: result.invalidRetry?.remaining ?? null,
            // null (not 0/undefined) when the model was never called: core omits
            // these fields for pre-flight skips such as no_llm/model_wrote.
            elapsedMs: Number.isFinite(result.elapsedMs) ? result.elapsedMs : null,
            maxTokens: Number.isSafeInteger(result.maxTokens) ? result.maxTokens : null,
            digestChars: Number.isSafeInteger(result.digestChars) ? result.digestChars : null,
            provider: route.provider,
            model: route.model,
            label: result.model ?? null,
            promptSha256: result.promptSha256 ?? null,
            promptSource: result.promptSource ?? null,
            promptChars: Number.isSafeInteger(result.promptChars) ? result.promptChars : null,
            promptAssetPath: result.promptAssetPath ?? null,
            legacyPromptIgnored: result.legacyPromptIgnored === true,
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
        else if (result.status === 'failed' || result.error || result.failureReason === 'all_invalid')
            state.log.warn(message + '.failed', base);
        else
            state.log.info(message, base);
    }
    extract(state,reason,bestEffort=false){
        return this.serialize(state.sessionId,()=>this.extractNow(state,reason,bestEffort));
    }
    async beforeCompress(state){
        const job=this.extract(state,'before_compress');
        let timer;
        try {await Promise.race([job,new Promise(resolve=>{timer=setTimeout(resolve,this.settings.compressWaitMs);})]);}
        finally {clearTimeout(timer);}
    }
    async extractNow(state,reason,bestEffort=false,calendar){
        const isEnding=()=>!!(bestEffort || state.ending || this.unloading);
        const deferred=()=>{if(calendar)calendar.complete=false;};
        if(calendar && !calendar.ready())return deferred();
        if(state.extractionDenied)return deferred();
        if(state.closed || state.readOnly || state.sensitive || !this.settings.autoExtract)return;
        try {
            await this.rawLayer?.flush(state);
            if(this.rawLayer?.blocked(state.sessionId))return deferred();
            if(!state.engine || state.engine.config.readOnly)return deferred();
            const messages=await this.readExtraction(state);
            if(!messages.length || !state.extractionFrame?.all.some(m=>m.role==='user'))return;
            // Retain the original admission policy on the complete source. Chunks
            // after admission may legitimately contain only assistant/tool rows.
            if(state.extractionFrame.all.filter(m=>m.role==='user').length < state.settings.minUserMessages)return;
            if(state.archiveOnly){
                state.llm=createLlm(this.ctx,state.agent,state.log,this.settings.extractLlm);
                state.engine.config.llm=state.llm?.fn??null;
            }
            if(!state.engine.config.llm)return deferred();
            const tip = state.extractionFrame.all.at(-1).seq;
            let result;
            do {
                if(calendar && !calendar.ready())return deferred();
                result=await checkpointEnd(state,{sessionId:state.sessionId,cwd:state.cwd,messages,reason,isEnding,calendar});
                if(isEnding() && result.errorCode==='UNKNOWN_PROVIDER')return deferred();
                // Retry on later triggers, respecting calendar admission and the durable cap.
                if ((result.error || result.errorCode || result.skipReason === 'checkpoint_unmapped') &&
                    !(result.errorCode === 'ERR_EXTRACT_ALL_INVALID' && result.invalidRetry?.remaining === 0)) deferred();
                if(result.skipReason!=='already_extracted')this.logExtraction(state,'extract.'+reason,result,{});
            } while (!isEnding() && hasLaterTurns());
            if (calendar && !calendar.ready() && hasLaterTurns()) deferred();
            function hasLaterTurns() {
                const cp = result.checkpoint;
                if (result.coverageStatus === 'done' && cp)
                    return (cp.scanWindow ?? cp.sourceWindow).through < tip;
                return result.errorCode === 'ERR_EXTRACT_ALL_INVALID' && result.invalidRetry?.remaining === 0 &&
                    result.invalidRetry.window.through < tip;
            }
            return result;
        }catch(err){
            deferred();
            state.log.warn('extract.failed',{sessionId:state.sessionId,reason,code:err.code,error:errorMessage(err)});
        }
    }
    async sweepExtraction(keepGoing=()=>true,day){
        const calendar={deadline:Date.now()+this.settings.calendarBudgetMs,remaining:this.settings.calendarMaxWindows,complete:true};
        calendar.ready=()=>!this.unloading && keepGoing() && Date.now()<calendar.deadline && calendar.remaining>0;
        calendar.admit=()=>{if(!calendar.ready())return false;calendar.remaining--;return true;};
        const seen=new Set();
        if(this.scanDay!==day || !this.scanVisited){
            this.scanDay=day;
            this.scanVisited=new Set();
            this.archivePass=new Set();
        }
        const visited=this.scanVisited;
        async function visit(id,fn){
            if(visited.has(id))return;
            const prior=calendar.complete;calendar.complete=true;
            try{await fn();if(calendar.complete)visited.add(id);}finally{calendar.complete=calendar.complete && prior;}
        }
        for(const state of this.states.values()){
            if(!calendar.ready())return false;
            seen.add(state.sessionId);
            if(this.extractionJobs.has(state.sessionId)){calendar.complete=false;continue;}
            await visit(state.sessionId,()=>this.serialize(state.sessionId,()=>this.extractNow(state,'calendar',false,calendar)));
        }
        if(!this.settings.extractLlm?.provider || !this.settings.extractLlm?.model){
            if(!this.offlineRouteReported){this.log.warn('extract.archiveSkipped',{reason:'no_explicit_extract_route'});this.offlineRouteReported=true;}
            return calendar.complete;
        }
        // Across ticks, give each pending archive one turn before retrying any of them.
        for await(const {project,id} of archivedSessions()){
            if(seen.has(id)||visited.has(id))continue;
            if(this.archivePass.has(id)){calendar.complete=false;continue;}
            if(!calendar.ready())return false;
            this.archivePass.add(id);
            if(this.extractionJobs.has(id)){calendar.complete=false;continue;}
            try{await visit(id,()=>this.serialize(id,async()=>{
                if(this.get(id)){calendar.complete=false;return;}
                const m=await archiveHeader(project,id);
                if(!m)return;
                if(this.rawLayer?.blocked(id)){calendar.complete=false;return;}
                const cwd=m.header.cwd;
                const selected=this.core.resolveHome({...this.settings,cwd});
                if(this.settings.homeLayout!=='shared' && selected.project?.id!==project)return;
                const agent={session:{id,header:m.header,seq:m.sourceEvents},options:{}};
                const state={sessionId:id,cwd,agent,archiveOnly:true,settings:this.settings,log:this.log,readOnly:false};
                const engine=await this.open(state);
                try{
                    if(!engine || await hasWriter(engine,id) || this.get(id)){calendar.complete=false;return;}
                    if(engine.project?.id===project)await this.extractNow(state,'calendar',false,calendar);
                }finally{await engine?.close();}
            }));}catch(err){calendar.complete=false;this.log.warn('extract.archiveDeferred',{sessionId:id,code:err.code??'SOURCE_UNAVAILABLE'});}
        }
        this.archivePass.clear();
        if(calendar.complete)visited.clear();
        return calendar.complete;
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
            governance: { ...state.settings.governance, dreamReadRetryCount:state.settings.dreamReadRetryCount,dreamReadRetryBudgetMs:state.settings.dreamReadRetryBudgetMs, consolidateEveryWrites: state.settings.consolidateEveryWrites, autoArchive: state.settings.autoArchive, autoTrash: state.settings.autoTrash },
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
        if(state.sensitive)state.extractionDenied=true;
        if(state.extractionDenied)return;
        if(Number.isSafeInteger(event?.seq))state.transcriptLastSeq=Math.max(state.transcriptLastSeq??-1,event.seq);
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
        if(state.turns % state.settings.extractEveryTurns === 0)void this.extract(state,'turn');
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
    async afterModelWrite(state, input) {
        state.modelWrites += 1;
        // Keep the core engine cache and the adapter snapshot dirty together.
        const covered = state.digest.snapshot().filter(m => input.evidenceRefs.some(r => r.verified && r.session === state.sessionId && r.seq === m.seq) && input.content.includes(m.text.trim()));
        state.engine?.noteModelWrite?.(covered);
        await this.refreshAfterMutation(state);
    }
    async refreshAfterMutation(state) {
        state.engine?.invalidateContext?.();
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
        state.ending = this.serialize(state.sessionId,()=>this.runDispose(state, reason)).finally(async () => {
            if(state.writerFile)await unlink(state.writerFile).catch(err=>{if(err.code!=='ENOENT')state.log.warn('extract.writerReleaseFailed',{code:err.code});});
            state.ending = null;
        });
        return state.ending;
    }
    async runDispose(state, reason) {
        if (state.closed)
            return;
        const engine = state.engine;
        if(engine && (state.readOnly || engine.config?.readOnly)) {
            try { await engine.close(); } finally { this.states.delete(state.sessionId); }
            return;
        }
        if (engine) {
            await this.extractNow(state,reason,true);
            if(!state.sensitive && !state.extractionDenied && state.extractionFrame){
                try{await state.extractionFrame.check();await endObservations(state,engine,reason);}catch(err){state.log.debug('shadow.endDeferred',{code:err.code});}
            }
            state.closed=true;
            try {
                await engine.close();
            }
            catch (err) {
                state.log.warn("engine.closeFailed", { sessionId: state.sessionId, error: errorMessage(err) });
            }
        }
        state.closed=true;
        this.states.delete(state.sessionId);
        state.log.debug("session.disposed", { sessionId: state.sessionId, sessionAgeMs: Date.now() - state.startedAt });
        await state.log.flush?.();
    }
    /** Close every remaining engine (context unload / session disposed). */
    async closeAll() {
        this.unloading=true;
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
