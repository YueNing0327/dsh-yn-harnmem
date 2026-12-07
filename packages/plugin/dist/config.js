/**
 * Plugin configuration: schemastery schema (so the host can render/validate
 * config) plus a dependency-free resolver that `apply()` uses on every path.
 * Defaults live in `DEFAULT_SETTINGS` only — the schema mirrors them.
 */
import { resolveHome } from '@harnmem/core';
import Schema from "@deepseek-ai/schemastery";
import { DEFAULT_EVIDENCE_POLICY } from './archive.js';
import { RAW_FALLBACK_DEFAULTS } from './search-fallback.js';
export const AUTO_TYPES = ['feedback','pitfall','preference','alias'];
export function scheduleConfig(raw = {}) {
    const {maintenanceCheck=true,dreamSchedule=true,dreamTime='23:00',dreamAutoTypes=AUTO_TYPES,dreamReviewTerms=[]} = raw;
    if (typeof maintenanceCheck !== 'boolean') throw Error('invalid maintenanceCheck');
    if (typeof dreamSchedule !== 'boolean' || typeof dreamTime !== 'string' || dreamTime.length !== 5 || !/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(dreamTime)) throw Error('invalid dreamSchedule or dreamTime (HH:MM)');
    if (!Array.isArray(dreamAutoTypes) || !dreamAutoTypes.every(x=>AUTO_TYPES.includes(x))) throw Error('invalid dreamAutoTypes');
    if (!Array.isArray(dreamReviewTerms) || !dreamReviewTerms.every(x=>typeof x==='string' && x.trim())) throw Error('invalid dreamReviewTerms');
    return {maintenanceCheck,dreamSchedule,dreamTime,dreamAutoTypes:[...dreamAutoTypes],dreamReviewTerms:[...dreamReviewTerms]};
}
export const DEFAULT_SETTINGS = {
    ...RAW_FALLBACK_DEFAULTS,
    ...DEFAULT_EVIDENCE_POLICY,
    homeLayout:"per-workspace",
    ruleTrigger: false,
    dreamReadRetryCount: 4,
    dreamReadRetryBudgetMs: 250,
    dreamHistoryCount: 2,
    dreamHistoryDays: 7,
    dreamRoles: {},
    dreamReaderDenyList: [],
    inject: "snapshot",
    injectMaxTokens: 1200,
    hotEntries: 24,
    // Search result body assembly budget in characters; 0 keeps legacy snippets.
    searchContentBudget: 3000,
    searchFirstContentLimit: 8192,
    searchFold: true,
    mainAbstain: true,
    maxPinnedRule: 10,
    maxPinnedProfile: 8,
    extractEveryTurns: 3,
    compressWaitMs: 10000,
    calendarMaxWindows: 4,
    calendarBudgetMs: 30000,
    autoExtract: true,
    projectScope: true,
    // Session-end extraction is an auxiliary LLM call racing host teardown. A
    // measured deepseek-v4-flash extraction (3 memories, ~1.1 KB JSON) took
    // ~11.2 s through the plugin bridge; 8 s cut every real extraction off at the
    // dispose race (docs/research/dsh-write-silence-2026-10-23.md, N2 rerun).
    // The 20 s budget then proved too tight for the attach-time catch-up on the
    // desktop host: a 6,000-char digest through the desktop provider took
    // 33.3 s (2026-10-24, desktop GUI) and timed out. Desktop calls were then
    // measured at 71-74 s (2026-11-23), so the deadline now matches core's own
    // default: 120 s. This value is passed to core as write.llmTimeoutMs and is
    // the only deadline — the plugin never races an outer window over it, so the
    // abort, the measured failure and the writes/audit all still happen.
    llmTimeoutMs: 120000,
    // Optional extraction-only route. provider/model must be set as a pair and
    // are applied only to purpose='extraction' calls, so consolidation/synthesis
    // keep using the session route. maxTokens is an upper bound passed to core.
    extractLlm: {},
    dreamLlm: {},
    consolidateEveryWrites: 25,
    autoArchive: false,
    autoTrash: false,
    toolPrefix: "harnmem_",
    // Trial default: the silent-write incident (docs/research/dsh-write-silence-2026-10-23.md)
    // was undiagnosable because nothing was logged. `errors` is the quiet setting;
    // `on` costs ~1–2 KB per session and makes extraction skips visible.
    log: "on",
    minUserMessages: 3,
};
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function firstNonEmpty(...values) {
    for (const value of values) {
        if (typeof value === "string" && value.trim() !== "")
            return value.trim();
    }
    return undefined;
}
function toInt(value, fallback, min, max) {
    const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
    if (!Number.isFinite(parsed))
        return fallback;
    return Math.min(max, Math.max(min, Math.trunc(parsed)));
}
function toBool(value, fallback) {
    if (typeof value === "boolean")
        return value;
    if (typeof value === "string") {
        const normalized = value.trim().toLowerCase();
        if (normalized === "true" || normalized === "1" || normalized === "on")
            return true;
        if (normalized === "false" || normalized === "0" || normalized === "off")
            return false;
    }
    return fallback;
}
/**
 * Tool prefixes are model-facing identifiers: letters/digits/underscore, and
 * must start with a letter so the name is a valid tool id. Anything invalid
 * falls back to the default instead of producing unusable names.
 */
function toToolPrefix(value, fallback) {
    if (typeof value !== "string")
        return fallback;
    const trimmed = value.trim();
    if (!/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(trimmed))
        return fallback;
    return trimmed.endsWith("_") ? trimmed : `${trimmed}_`;
}
function toLogMode(value, fallback) {
    const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
    return normalized === "off" || normalized === "errors" || normalized === "on" ? normalized : fallback;
}
/** Bounds for extractLlm.maxTokens: below the core floor it would starve the call. */
const EXTRACT_MAX_TOKENS_MIN = 256;
const EXTRACT_MAX_TOKENS_MAX = 32768;
/** The only accepted extractLlm keys; anything else is a typo. */
const EXTRACT_LLM_KEYS = ["provider", "model", "maxTokens"];
/**
 * Validate the extraction-only route. A half-specified route is a configuration
 * bug (silently falling back to the session model would hide it), so provider
 * and model must both be present and non-empty. Everything is optional: an
 * empty object keeps the session route and core's own output budget.
 */
function toExtractLlm(value) {
    if (value === undefined || value === null)
        return {};
    if (!isRecord(value))
        throw Error("extractLlm must be an object with provider/model/maxTokens");
    // Unknown keys are rejected: a typo ("provder", "maxTokns") would otherwise
    // be silently dropped and the call would quietly use the session route,
    // which is exactly the failure this option exists to rule out.
    const unknown = Object.keys(value).filter(key => !EXTRACT_LLM_KEYS.includes(key));
    if (unknown.length > 0)
        throw Error(`extractLlm has unknown key(s) ${unknown.join(", ")}; expected ${EXTRACT_LLM_KEYS.join("/")}`);
    const hasProvider = Object.hasOwn(value, "provider");
    const hasModel = Object.hasOwn(value, "model");
    if (hasProvider !== hasModel)
        throw Error("extractLlm.provider and extractLlm.model must be set together");
    const out = {};
    if (hasProvider) {
        const provider = firstNonEmpty(value["provider"]);
        const model = firstNonEmpty(value["model"]);
        if (!provider || !model)
            throw Error("extractLlm.provider and extractLlm.model must be non-empty strings");
        out.provider = provider;
        out.model = model;
    }
    const maxTokens = value["maxTokens"];
    if (Object.hasOwn(value, "maxTokens")) {
        const parsed = maxTokens;
        if (!Number.isSafeInteger(parsed) || parsed < EXTRACT_MAX_TOKENS_MIN || parsed > EXTRACT_MAX_TOKENS_MAX)
            throw Error(`extractLlm.maxTokens must be an integer in [${EXTRACT_MAX_TOKENS_MIN}, ${EXTRACT_MAX_TOKENS_MAX}]`);
        out.maxTokens = parsed;
    }
    return out;
}
/**
 * Normalize a configured store root: expand a leading `~` and resolve against
 * the process cwd. Without this a literal `~/.harnmem` becomes a wrong store
 * directory (or even a path-relative one) — core's resolveHome does the same.
 */
/**
 * Resolve effective settings. Priority (07-adapter-contract §7):
 * `HARNMEM_HOME` > config `home` > `~/.harnmem`; `HARNMEM_TOOL_PREFIX` and
 * `HARNMEM_LOG` override the matching config keys.
 */
export function resolveSettings(raw, env = process.env) {
    const input = isRecord(raw) ? raw : {};
    const maxExternalRefs = input.maxExternalRefs === undefined ? DEFAULT_SETTINGS.maxExternalRefs : input.maxExternalRefs;
    if (!Number.isSafeInteger(maxExternalRefs) || maxExternalRefs < 0) throw Error('maxExternalRefs must be a nonnegative safe integer');
    // `governance.autoDream` / `governance.dreamThreshold` are retired legacy
    // knobs kept only as config passthrough (exact value preserved, no plugin
    // behaviour branches on them). They are deliberately NOT validated here:
    // the live dream path in dream.js re-checks the threshold it actually uses,
    // so an out-of-range legacy value must not make apply() fail.
    const homeLayout = input.homeLayout ?? DEFAULT_SETTINGS.homeLayout;
    if (!["shared","per-workspace"].includes(homeLayout)) throw Error("invalid homeLayout");
    const quotas = {};
    for (const key of ['maxPinnedRule', 'maxPinnedProfile', 'maxPinned']) {
        if (input[key] === undefined) continue;
        if (!Number.isSafeInteger(input[key]) || input[key] < 1 || (key !== 'maxPinned' && input[key] > 50)) throw Error('invalid '+key);
        quotas[key] = input[key];
    }
    const inject = input.inject ?? DEFAULT_SETTINGS.inject;
    if (!["snapshot", "off"].includes(inject)) throw Error("invalid inject (expected snapshot or off)");
    const home = resolveHome(firstNonEmpty(env["HARNMEM_HOME"], input["home"]));
    return {
        home, homeLayout, inject, quotas,
        retrievalTrace: input.retrievalTrace === true,
        ruleTrigger: toBool(input.ruleTrigger,false),
        maxPinnedRule: input.maxPinnedRule ?? DEFAULT_SETTINGS.maxPinnedRule,
        maxPinnedProfile: input.maxPinnedProfile ?? DEFAULT_SETTINGS.maxPinnedProfile,
        ...(input.shadow === undefined ? {} : { shadow: input.shadow === true }),
        allowExternalEvidence: toBool(input.allowExternalEvidence, DEFAULT_SETTINGS.allowExternalEvidence),
        maxExternalRefs,
        governance: {
            ...scheduleConfig(input.governance),
            ...(typeof input.governance?.autoDream === "boolean" ? {autoDream: input.governance.autoDream} : {}),
            ...(typeof input.governance?.dreamThreshold === "number" ? {dreamThreshold: input.governance.dreamThreshold} : {}),
        },
        injectMaxTokens: toInt(input["injectMaxTokens"], DEFAULT_SETTINGS.injectMaxTokens, 200, 8000),
        hotEntries: toInt(input["hotEntries"], DEFAULT_SETTINGS.hotEntries, 4, 200),
        searchContentBudget: toInt(input["searchContentBudget"], DEFAULT_SETTINGS.searchContentBudget, 0, 1_000_000),
        searchFirstContentLimit: toInt(input["searchFirstContentLimit"], DEFAULT_SETTINGS.searchFirstContentLimit, 0, 1_000_000),
        rawFallbackMinNotes: toInt(input.rawFallbackMinNotes, DEFAULT_SETTINGS.rawFallbackMinNotes, 0, 50),
        rawFallbackMinScore: typeof input.rawFallbackMinScore === 'number' && Number.isFinite(input.rawFallbackMinScore)
            ? Math.max(0, input.rawFallbackMinScore) : DEFAULT_SETTINGS.rawFallbackMinScore,
        rawFallbackMaxPercent: toInt(input.rawFallbackMaxPercent, DEFAULT_SETTINGS.rawFallbackMaxPercent, 0, 49),
        searchFold: toBool(input["searchFold"], DEFAULT_SETTINGS.searchFold),
        mainAbstain: toBool(input["mainAbstain"], DEFAULT_SETTINGS.mainAbstain),
        extractEveryTurns: toInt(input.extractEveryTurns, DEFAULT_SETTINGS.extractEveryTurns, 1, 100),
        compressWaitMs: toInt(input.compressWaitMs, DEFAULT_SETTINGS.compressWaitMs, 1, 60000),
        calendarMaxWindows: toInt(input.calendarMaxWindows, DEFAULT_SETTINGS.calendarMaxWindows, 1, 100),
        calendarBudgetMs: toInt(input.calendarBudgetMs, DEFAULT_SETTINGS.calendarBudgetMs, 1, 300000),
        autoExtract: toBool(input["autoExtract"], DEFAULT_SETTINGS.autoExtract),
        projectScope: toBool(input["projectScope"], DEFAULT_SETTINGS.projectScope),
        llmTimeoutMs: toInt(input["llmTimeoutMs"], DEFAULT_SETTINGS.llmTimeoutMs, 1000, 120_000),
        extractLlm: toExtractLlm(input["extractLlm"]),
        dreamReadRetryCount: toInt(input.dreamReadRetryCount,4,0,12),
        dreamReadRetryBudgetMs: toInt(input.dreamReadRetryBudgetMs,250,0,10000),
        dreamHistoryCount: toInt(input.dreamHistoryCount,2,0,50),
        dreamHistoryDays: toInt(input.dreamHistoryDays,7,0,365),
        dreamLlm: toDreamRoute(input.dreamLlm),
        dreamRoles: Object.fromEntries(['dream','review','backup'].map(role=>{
            const explicit=input.dreamRoles?.[role];
            const fallback=role==='review' && explicit==null && input.dreamRoles?.dream && input.dreamRoles?.backup
                ? {provider:'kedaya', model:'gpt-6.2-sol'} : undefined;
            return [role,resolveRole(explicit??fallback)];
        })),
        dreamReaderDenyList: Array.isArray(input.dreamReaderDenyList)?input.dreamReaderDenyList.filter(x=>typeof x==='string'):[],
        consolidateEveryWrites: toInt(input["consolidateEveryWrites"], DEFAULT_SETTINGS.consolidateEveryWrites, 0, 1000),
        autoArchive: toBool(input["autoArchive"], DEFAULT_SETTINGS.autoArchive),
        autoTrash: toBool(input["autoTrash"], DEFAULT_SETTINGS.autoTrash),
        toolPrefix: toToolPrefix(env["HARNMEM_TOOL_PREFIX"] ?? input["toolPrefix"], DEFAULT_SETTINGS.toolPrefix),
        log: toLogMode(env["HARNMEM_LOG"] ?? input["log"], DEFAULT_SETTINGS.log),
        minUserMessages: toInt(input["minUserMessages"], DEFAULT_SETTINGS.minUserMessages, 1, 100),
    };
}
// ---------------------------------------------------------------------------
// schemastery schema (exported to the host for config validation/rendering)
// ---------------------------------------------------------------------------
/**
 * Plugin config schema exported to the host. Every key mirrors
 * `DEFAULT_SETTINGS` and is optional, so an empty profile config is valid.
 */
function resolveRole(value) {
    return typeof value?.provider === 'string' && typeof value?.model === 'string'
        ? {provider:value.provider.trim(),model:value.model.trim()} : {};
}
function toDreamRoute(value) {
    if (value == null) return {};
    try { return toExtractLlm(value); }
    catch (e) { throw Error(e.message.replaceAll('extractLlm','dreamLlm')); }
}
export const Config = Schema.object({
    dreamReadRetryCount: Schema.number().default(4),
    dreamReadRetryBudgetMs: Schema.number().default(250),
    dreamHistoryCount: Schema.number().default(2),
    dreamHistoryDays: Schema.number().default(7),
    dreamRoles: Schema.object(Object.fromEntries(['dream','review','backup'].map(role=>[role,Schema.object({provider:Schema.string(),model:Schema.string()})]))),
    dreamReaderDenyList: Schema.array(String).default([]),
    dreamLlm: Schema.transform(Schema.any(), toDreamRoute),
    sourceBridge: Schema.boolean().default(false),
    sourceSearch: Schema.boolean().default(false),
    sourceAbstainPolicy: Schema.union(['fixed', 'tier1', 'tier1-gap']).default('fixed'),
    sourceMaintenance: Schema.boolean().default(false),
    sourceWrite: Schema.boolean().default(false),
    governance: Schema.object({ autoDream: Schema.boolean(), dreamThreshold: Schema.number(), dreamSchedule: Schema.boolean().default(true), maintenanceCheck: Schema.boolean().default(true), dreamTime: Schema.string().pattern(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$(?![\s\S])/).default("23:00"), dreamAutoTypes: Schema.array(Schema.union(AUTO_TYPES)).default(AUTO_TYPES), dreamReviewTerms: Schema.array(String).default([]) }),
    allowExternalEvidence: Schema.boolean().default(DEFAULT_SETTINGS.allowExternalEvidence),
    maxExternalRefs: Schema.number().default(DEFAULT_SETTINGS.maxExternalRefs),
    shadow: Schema.boolean(),
    retrievalTrace: Schema.boolean().default(false),
    ruleTrigger: Schema.boolean().default(false).description('Requires request-only host transport'),
    homeLayout: Schema.union(['shared','per-workspace']).default(DEFAULT_SETTINGS.homeLayout),
    inject: Schema.union(['snapshot','off']).default(DEFAULT_SETTINGS.inject),
    home: Schema.string().default(""),
    injectMaxTokens: Schema.number().default(DEFAULT_SETTINGS.injectMaxTokens),
    // Leave raw fields optional: schema materialization must not hide a legacy-only cap.
    maxPinnedRule: Schema.number().min(1).max(50).step(1).description('规矩池置顶名额（默认 10）'),
    maxPinnedProfile: Schema.number().min(1).max(50).step(1).description('画像池置顶名额（默认 8）'),
    maxPinned: Schema.number().min(1).step(1),
    hotEntries: Schema.number().default(DEFAULT_SETTINGS.hotEntries),
    rawFallbackMinNotes: Schema.number().min(0).max(50).default(DEFAULT_SETTINGS.rawFallbackMinNotes)
        .description('入箱笔记条数门槛（默认 1，0 关闭回退）'),
    rawFallbackMinScore: Schema.number().min(0).default(DEFAULT_SETTINGS.rawFallbackMinScore)
        .description('计为合格笔记的最低分（默认 0，不设分数门槛）'),
    rawFallbackMaxPercent: Schema.number().min(0).max(49).default(DEFAULT_SETTINGS.rawFallbackMaxPercent),
    searchContentBudget: Schema.number().min(0).max(1_000_000).step(1).default(DEFAULT_SETTINGS.searchContentBudget),
    searchFirstContentLimit: Schema.number().min(0).max(1_000_000).step(1).default(DEFAULT_SETTINGS.searchFirstContentLimit),
    searchFold: Schema.boolean().default(DEFAULT_SETTINGS.searchFold),
    mainAbstain: Schema.boolean().default(DEFAULT_SETTINGS.mainAbstain).description("在默认笔记工具中仅对可能缺证的查询核实原文；关闭则保留旧搜索。"),
    extractEveryTurns: Schema.number().min(1).max(100).step(1).default(DEFAULT_SETTINGS.extractEveryTurns),
    compressWaitMs: Schema.number().min(1).max(60000).step(1).default(DEFAULT_SETTINGS.compressWaitMs),
    calendarMaxWindows: Schema.number().min(1).max(100).step(1).default(DEFAULT_SETTINGS.calendarMaxWindows),
    calendarBudgetMs: Schema.number().min(1).max(300000).step(1).default(DEFAULT_SETTINGS.calendarBudgetMs),
    autoExtract: Schema.boolean().default(DEFAULT_SETTINGS.autoExtract),
    projectScope: Schema.boolean().default(DEFAULT_SETTINGS.projectScope),
    llmTimeoutMs: Schema.number().default(DEFAULT_SETTINGS.llmTimeoutMs),
    // Extraction-only route/budget. Validated again by resolveSettings, which is
    // the path apply() actually uses (the schema only renders/validates config).
    // The host renders/validates this schema, so it must reject what
    // resolveSettings would throw on instead of passing a value through: a
    // half-specified route, blank strings, and an out-of-range ceiling. Every
    // field stays optional — an absent extractLlm means "follow the session".
    extractLlm: Schema.intersect([
        Schema.object({
            provider: Schema.string().pattern(/\S/),
            model: Schema.string().pattern(/\S/),
            maxTokens: Schema.number()
                .min(EXTRACT_MAX_TOKENS_MIN)
                .max(EXTRACT_MAX_TOKENS_MAX)
                .step(1),
        }),
        // Validate the raw object before unknown keys can be dropped by the
        // typed branch. Also enforce the provider/model pair here.
        Schema.transform(Schema.any(), toExtractLlm),
    ]),
    consolidateEveryWrites: Schema.number().default(DEFAULT_SETTINGS.consolidateEveryWrites),
    autoArchive: Schema.boolean().default(DEFAULT_SETTINGS.autoArchive),
    autoTrash: Schema.boolean().default(DEFAULT_SETTINGS.autoTrash),
    toolPrefix: Schema.string().default(DEFAULT_SETTINGS.toolPrefix),
    log: Schema.string().default(DEFAULT_SETTINGS.log),
    minUserMessages: Schema.number().default(DEFAULT_SETTINGS.minUserMessages),
});
//# sourceMappingURL=config.js.map
