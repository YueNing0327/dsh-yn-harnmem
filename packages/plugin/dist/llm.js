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
import { randomUUID } from "node:crypto";
import { errorMessage } from "./snapshot.js";
function isLlmStreamService(value) {
    return typeof value === "object" && value !== null && typeof value.stream === "function";
}
function labelOf(value) {
    if (typeof value === "string")
        return value;
    if (typeof value === "object" && value !== null) {
        const record = value;
        const id = record["id"];
        if (typeof id === "string")
            return id;
    }
    return "?";
}
// Reasoning ladder negotiation (r2r3.15). Keyed by the provider/model label and
// kept in module scope, which is process scope: the host rebuilds the bridge on
// reload but the lessons learned from a provider stay valid. Nothing here widens
// the ladder — a tier is only ever removed after the provider itself rejected it.
const EFFORTS = ["none", "minimal", "low", undefined];
const effortKey = (effort) => effort ?? "default";
const reasoningLadders = new Map();
function reasoningLadder(label) {
    let state = reasoningLadders.get(label);
    if (!state)
        reasoningLadders.set(label, (state = { worked: null, rejected: new Set() }));
    return state;
}
/** The original ladder minus rejected tiers, with the working tier first. */
function ladderOrder(state) {
    // Every tier was rejected last time: nothing cached is usable, so forget the
    // route's rejections and walk the original ladder again, as r2r3.14 does.
    if (EFFORTS.every((effort) => state.rejected.has(effortKey(effort))))
        state.rejected = new Set();
    const open = EFFORTS.filter((effort) => !state.rejected.has(effortKey(effort)));
    if (state.worked === null)
        return open;
    const first = open.findIndex((effort) => effortKey(effort) === state.worked);
    if (first <= 0)
        return open;
    return [open[first], ...open.slice(0, first), ...open.slice(first + 1)];
}
function acceptEffort(state, effort) {
    state.worked = effortKey(effort);
}
/** Returns true when the rejected tier was the one known to work. */
function rejectEffort(state, effort) {
    const key = effortKey(effort);
    state.rejected.add(key);
    // A tier that worked once and is rejected later is a provider change, not a
    // reason to keep preferring it.
    if (state.worked !== key)
        return false;
    state.worked = null;
    return true;
}
/** Structural user message accepted by the host's `llm` service. */
function userMessage(text) {
    return {
        id: randomUUID(),
        role: "user",
        content: [{ type: "text", text }],
        source: { kind: "dsh-harnmem" },
    };
}
function describeFailure(failure) {
    if (typeof failure !== "object" || failure === null)
        return String(failure);
    const record = failure;
    const parts = [];
    for (const key of ["code", "message", "status"]) {
        const value = record[key];
        if (value !== undefined && value !== null)
            parts.push(`${key}=${String(value)}`);
    }
    return parts.length > 0 ? parts.join(" ") : JSON.stringify(failure).slice(0, 300);
}
/** Minimal chunk assembler: collect assistant text and the terminal reason. */
class TextAssembler {
    text = "";
    reasoningChars = 0;
    finishReason;
    failureDetail;
    push(chunk) {
        if (typeof chunk !== "object" || chunk === null)
            return;
        const record = chunk;
        switch (record["type"]) {
            case "text-delta": {
                const delta = record["text"];
                if (typeof delta === "string")
                    this.text += delta;
                return;
            }
            case "reasoning-delta": {
                const delta = record["text"];
                if (typeof delta === "string")
                    this.reasoningChars += delta.length;
                return;
            }
            case "finish": {
                const reason = record["reason"];
                if (typeof reason === "object" && reason !== null) {
                    const kind = reason["kind"];
                    this.finishReason = { kind: typeof kind === "string" ? kind : "unknown" };
                    this.failureDetail = reason["failure"];
                }
                return;
            }
            // block-start/block-end/tool-call-delta/usage carry no assistant prose we
            // need for extraction; unknown future types are ignored.
            default:
                return;
        }
    }
    get finish() {
        return this.finishReason;
    }
    get failure() {
        return this.failureDetail;
    }
    get reasoning() {
        return this.reasoningChars;
    }
    blocks() {
        return this.text.length > 0 ? [{ type: "text", text: this.text }] : [];
    }
}
/**
 * Build the engine's LlmFn, or null when the session has no usable
 * provider/model (core then skips extraction with `no_llm`).
 */
export function createLlm(ctx, agent, log, extractLlm) {
    let service;
    try {
        service = ctx.get("llm");
    }
    catch {
        service = undefined;
    }
    const provider = agent.options?.provider;
    const model = agent.options?.model;
    if (!isLlmStreamService(service)) {
        log.debug("llm.unavailable", { reason: "no llm service" });
        return null;
    }
    // Extraction-only override. resolveSettings rejects a half-specified route, so
    // reaching here with one field means the route is complete; anything else is
    // ignored rather than silently applied to consolidation/synthesis calls.
    const overrideProvider = extractLlm?.provider;
    const overrideModel = extractLlm?.model;
    const overrideMaxTokens = extractLlm?.maxTokens;
    const hasOverride = typeof overrideProvider === "string" && overrideProvider.trim() !== "" && typeof overrideModel === "string" && overrideModel.trim() !== "";
    const hasSessionRoute = provider !== undefined && provider !== null && model !== undefined && model !== null;
    // A configured extraction route is enough to extract: the session route is
    // only needed by the non-extraction purposes, which report their own error.
    if (!hasSessionRoute && !hasOverride) {
        log.debug("llm.unavailable", { reason: "no provider/model on agent options" });
        return null;
    }
    const streamService = service;
    // provider/model may be adapter objects carrying credentials: only the
    // normalized label ever reaches a log line, never the raw value.
    const sessionLabel = hasSessionRoute ? `${labelOf(provider)}/${labelOf(model)}` : "none";
    const label = sessionLabel;
    const overrideLabel = hasOverride ? `${String(overrideProvider).trim()}/${String(overrideModel).trim()}` : sessionLabel;
    /**
     * Pick the route for one request. Only extraction can be re-routed: the same
     * bridge also serves consolidation/synthesis, which must keep the session's
     * own provider so a broken extraction route cannot disable them.
     */
    const routeFor = (req) => {
        if (req.purpose === "extraction" && hasOverride)
            return {
                provider: overrideProvider,
                model: overrideModel,
                label: overrideLabel,
                // labelOf() normalized halves: logs report provider and model
                // separately, and neither may be the raw adapter object.
                providerName: String(overrideProvider).trim(),
                modelName: String(overrideModel).trim(),
            };
        if (!hasSessionRoute) {
            const missing = new Error(`harnmem: no session provider/model for ${req.purpose ?? "unclassified"} request`);
            missing.code = "NO_SESSION_ROUTE";
            throw missing;
        }
        return { provider, model, label: sessionLabel, providerName: labelOf(provider), modelName: labelOf(model) };
    };
    // Historical context: a reasoning model once exhausted 4096 tokens mid-array,
    // which is why non-extraction calls keep a 4096 floor. Extraction instead
    // trusts the budget core derived from the digest.
    const attempt = async (effort, req, maxTokens, route) => {
        const request = {
            provider: route.provider,
            model: route.model,
            messages: [userMessage(`${req.system}\n\n${req.prompt}`)],
            maxTokens,
            sessionId: agent.session.id,
            signal: req.signal,
            ...(effort === undefined ? {} : { reasoningEffort: effort }),
        };
        const assembler = new TextAssembler();
        for await (const chunk of streamService.stream(request))
            assembler.push(chunk);
        const text = assembler
            .blocks()
            .filter((block) => block?.type === "text" && typeof block.text === "string")
            .map((block) => block.text ?? "")
            .join("\n");
        return {
            text,
            finishKind: assembler.finish?.kind,
            failure: assembler.failure,
            reasoningChars: assembler.reasoning,
        };
    };
    const failureCode = (failure) => {
        if (typeof failure !== "object" || failure === null)
            return undefined;
        const code = failure["code"];
        return typeof code === "string" ? code : undefined;
    };
    const call = async (req) => {
        const startedAt = Date.now();
        const extract = req.purpose === 'extraction';
        const route = routeFor(req);
        // One reasoning negotiation per provider/model, remembered for the life of
        // the process (r2r3.15): a tier that answered UNSUPPORTED_REASONING_EFFORT
        // is not asked again, and the tier that worked is tried first. For a route
        // seen for the first time the order is the untouched original ladder.
        const ladder = reasoningLadder(route.label);
        // Core sizes the extraction request from the digest (extract.js
        // extractMaxTokens, 4096..16384) and sends that number as maxTokens, so
        // it is the authoritative ask: raising it here would desync core's
        // logged budget from the wire value. The fallback only covers a caller
        // that sends no budget at all, and matches core's own default.
        // extractLlm.maxTokens then applies to extraction as a ceiling, never a
        // raise, and never touches consolidation/synthesis.
        const asked = Number.isSafeInteger(req.maxTokens) && req.maxTokens > 0 ? req.maxTokens : null;
        // Non-extraction calls keep the historical floor: consolidation output is
        // large and a 2000-token ask would truncate it. Extraction trusts core's
        // digest-scaled budget and only falls back when none was provided.
        const automatic = extract ? (asked ?? 2048) : Math.max(asked ?? 0, 4096);
        const ceiling = extract && typeof overrideMaxTokens === "number" && overrideMaxTokens > 0 ? overrideMaxTokens : null;
        const maxTokens = ceiling === null ? automatic : Math.min(automatic, ceiling);
        // digestChars is a caller hint (core sends meta.digestChars); adapters that
        // lack it fall back to the prompt length so the field is never absent.
        const digestChars = Number.isSafeInteger(req.meta?.digestChars) ? req.meta.digestChars : req.prompt.length;
        // provider/model are logged as separate sanitized halves (the runbook
        // groups by provider); route.label is the combined "provider/model". The
        // raw values may be adapter objects holding credentials — never log them.
        const cost = { elapsedMs: 0, provider: route.providerName, model: route.modelName, digestChars, maxTokens };
        log.debug("llm.call", {
            label: route.label,
            purpose: req.purpose,
            systemChars: req.system.length,
            promptChars: req.prompt.length,
            ...cost,
        });
        // Auxiliary extraction is latency-bound (it races session teardown) and
        // does not need the interactive reasoning budget: ask for no reasoning
        // first, then the lowest explicit efforts, then the model default. Providers
        // signal unsupported efforts with finish kind "error" + UNSUPPORTED_REASONING_EFFORT.
        let result;
        try {
            const order = ladderOrder(ladder), tried = new Set();
            let changed = false;
            for (let i = 0; i < order.length; i++) {
                const effort = order[i];
                tried.add(effortKey(effort));
                result = await attempt(effort, req, maxTokens, route);
                if (result.finishKind === "error" && failureCode(result.failure) === "UNSUPPORTED_REASONING_EFFORT") {
                    log.debug("llm.reasoningUnsupported", { label: route.label, effort: effort ?? "default" });
                    if (rejectEffort(ladder, effort))
                        changed = true;
                    // The known-working tier stopped working and the cached
                    // candidates ran out: the route changed, so forget the older
                    // rejections and walk the rest of the original ladder once.
                    if (changed && i === order.length - 1) {
                        changed = false;
                        ladder.rejected = new Set(tried);
                        order.push(...EFFORTS.filter((e) => !tried.has(effortKey(e))));
                    }
                    continue;
                }
                acceptEffort(ladder, effort);
                break;
            }
            if (!result)
                result = await attempt(undefined, req, maxTokens, route);
        }
        catch (err) {
            // A throw from the stream itself (adapter timeout, transport error)
            // bypasses the measured block below; attach the same numbers here so
            // the failure log never reports null provider/model/budget.
            throw Object.assign(err instanceof Error ? err : new Error(String(err)), {
                ...cost,
                elapsedMs: Date.now() - startedAt,
            });
        }
        const outcome = result;
        const measured = { ...cost, elapsedMs: Date.now() - startedAt };
        log.debug("llm.response", {
            purpose: req.purpose,
            label: route.label,
            ...measured,
            chars: outcome.text.length,
            reasoningChars: outcome.reasoningChars,
            finish: outcome.finishKind ?? null,
            preview: outcome.text.slice(0, 400),
        });
        if (outcome.finishKind === "error") {
            const failure = new Error(`harnmem: llm call failed (${route.label}): ${describeFailure(outcome.failure)}`);
            // Keep the adapter's own code on the thrown error: core copies
            // error.code onto its result (EXTRACT_FAILED otherwise) and the
            // caller distinguishes a missing adapter from a transport failure.
            const code = failureCode(outcome.failure);
            throw Object.assign(failure, measured, code === undefined ? {} : { code });
        }
        if (outcome.finishKind === "aborted") {
            const aborted = req.signal?.reason instanceof Error ? req.signal.reason : new Error(`harnmem: llm call aborted (${route.label})`);
            throw Object.assign(aborted, measured);
        }
        if (!outcome.text.trim() && req.purpose !== 'consolidation' && !(req.purpose === 'extraction' && outcome.finishKind === 'max-tokens'))
            throw Object.assign(new Error(`harnmem: empty llm response (${route.label})`), measured);
        // A max-tokens finish means core drops the whole batch (skipReason
        // "truncated"). Warn rather than info: this is the one extraction outcome
        // that survives an errors-only log level and it explains a zero-write run.
        if (outcome.finishKind === 'max-tokens')
            log.warn("llm.truncated", { purpose: req.purpose, label: route.label, skipReason: "truncated", ...measured });
        // provider/model/model-report let core record which route answered.
        return { text: outcome.text, finish: outcome.finishKind, model: route.label };
    };
    const fn = async (req) => {
        try {
            return await call(req);
        }
        catch (err) {
            // Core's runExtraction swallows LLM failures (returns []), which is how
            // `status:"done", added:0` hid a broken aux call. Surface it in dsh.jsonl.
            const message = errorMessage(err);
            // routeFor throws when the session has no route and the request is not
            // an extraction one; the label then stays null instead of guessing.
            let route = { label: null, providerName: null, modelName: null };
            try {
                route = routeFor(req);
            }
            catch {
                route = { label: null, providerName: null, modelName: null };
            }
            const measured = {
                elapsedMs: Number.isFinite(err?.elapsedMs) ? err.elapsedMs : null,
                provider: route.providerName,
                model: route.modelName,
                digestChars: Number.isSafeInteger(req.meta?.digestChars) ? req.meta.digestChars : req.prompt.length,
                maxTokens: Number.isFinite(err?.maxTokens) ? err.maxTokens : null,
            };
            // A provider code wins over the message heuristic: an adapter may
            // report NO_ADAPTER with wording this regex would miss (or vice versa).
            const providerCode = typeof err?.code === "string" ? err.code : null;
            if (providerCode === "UNKNOWN_PROVIDER" || providerCode === "NO_ADAPTER" || (!providerCode && /NO_ADAPTER|no adapter registered|unknown provider/i.test(message))) {
                const unknown = new Error(`unknown provider for ${route.label}: ${message}`);
                unknown.code = "UNKNOWN_PROVIDER";
                if (!req.isEnding?.()) log.warn("llm.unknownProvider", { label: route.label, ...measured, reason: message, adapterCode: providerCode });
                throw unknown;
            }
            const timedOut = /timed out after/i.test(message);
            if (timedOut)
                log.warn("llm.timeout", { label: route.label, ...measured, error: message });
            else
                log.error("llm.callFailed", { label: route.label, ...measured, error: message });
            throw err;
        }
    };
    // The handle's label is the session route; extraction may use another one, so
    // expose it separately instead of pretending the session label covers both.
    // provider/model are the sanitized strings (never the raw adapter objects, which
    // may carry credentials) that the session log and extract results report.
    const extractProvider = hasOverride ? String(overrideProvider).trim() : (hasSessionRoute ? labelOf(provider) : null);
    const extractModel = hasOverride ? String(overrideModel).trim() : (hasSessionRoute ? labelOf(model) : null);
    return {
        fn,
        label,
        extractLabel: hasOverride ? overrideLabel : null,
        provider: hasSessionRoute ? labelOf(provider) : null,
        model: hasSessionRoute ? labelOf(model) : null,
        extractProvider,
        extractModel,
    };
}
export function llmError(error) {
    return errorMessage(error);
}
//# sourceMappingURL=llm.js.map
