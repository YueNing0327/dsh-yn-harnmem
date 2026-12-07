/**
 * Configuration: defaults, file loading and merge order.
 *
 * Precedence (low -> high):
 *   built-in defaults
 *   <home>/config.json
 *   <projectRoot>/.harnmem.json
 *   explicit options passed to HarnMem.open()
 */
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { DEFAULT_BM25, DEFAULT_FIELDS } from "./text.js";
import { readJson } from "./util.js";
export const DEFAULT_BUDGET = {
    injectTokens: 1200,
    searchTokens: 1200,
    hotEntries: 24,
    maxPinned: 10,
    maxPinnedRule: 10,
    maxPinnedProfile: 8,
};
export const ABSTAIN_LEX_DEFAULT = 0.83;
// Persist source, version and signature together. Change the signature/version when
// the token bag, field provenance or scoring semantics change, not per corpus.
function profile(sourceType, bag, k1 = DEFAULT_BM25.k1) {
    const version = 1, b = DEFAULT_BM25.b;
    return Object.freeze({ sourceType, version, k1, b,
        signature: `harnmem/bm25f/${sourceType}/v${version}/${bag}/k${k1}b${b}` });
}
export const LEXICAL_PROFILES = Object.freeze({
    authored_note: profile('authored_note', 'han-bi-ascii-ident-title-desc-alias-body-unit-full-noexp'),
    raw_dialogue_round: profile('raw_dialogue_round', 'han-uni-bi-ascii-author-fields', 1.5),
    transcript_chunk: profile('transcript_chunk', 'han-bi-ascii-stop-author-fields'),
});
export const DEFAULT_RETRIEVAL = {
    k1: LEXICAL_PROFILES.authored_note.k1,
    b: LEXICAL_PROFILES.authored_note.b,
    weights: { lex: 1.0, imp: 0.15, conf: 0.1, rec: 0.12, use: 0.08, pin: 0.25, link: 0.3, stale: 0.3 },
    decayPerHour: 0.995,
    mmrLambda: 0.7,
    // Starting point calibrated on the 2026-11-26 frozen workspace.
    abstainLex: ABSTAIN_LEX_DEFAULT,
    ttlDays: { user: 365, feedback: 365, project: 180, reference: 365 },
    synonyms: true,
    linkDiffusion: true,
    mmr: true,
};
export const DEFAULT_WRITE = {
    autoExtract: true,
    skipExtractIfModelWrote: 1,
    minUserMessages: 3,
    minDigestChars: 500,
    maxPerRun: 5,
    minConfidence: 0.5,
    minImportance: 2,
    // A 6,000-char digest through a reasoning model needs well over 12 s; a
    // truncated late response used to be scored as a hard failure. The budget is
    // an upper bound: a call that finishes early is not delayed, and the
    // dispatcher still aborts the request at the deadline.
    llmTimeoutMs: 120000,
};
/** Extraction LLM budget: an output ceiling, not a fixed request size. */
export const DEFAULT_EXTRACT_LLM = {
    maxTokens: 16384,
};
export const DEFAULT_GOVERNANCE = {
    autoDream: false,
    dreamThreshold: 0.4,
    maxUserRecords: 500,
    maxProjectRecords: 3000,
    maxBodyBytes: 65536,
    consolidateEveryWrites: 200,
    autoArchive: false,
    autoTrash: false,
    trashGraceDays: 30,
    archiveRetention: 180,
    archiveR0: 0.3,
};
export const DEFAULT_CONFIG = {
    home: "",
    shadow: false,
    harness: "cli",
    cwd: process.cwd(),
    now: () => Date.now(),
    budget: DEFAULT_BUDGET,
    retrieval: DEFAULT_RETRIEVAL,
    write: DEFAULT_WRITE,
    governance: DEFAULT_GOVERNANCE,
    extractLlm: DEFAULT_EXTRACT_LLM,
};
export function mergeConfig(base, override) {
    if (!override)
        return base;
    const merged = { ...base, ...override };
    if (override.budget) {
        merged.budget = { ...(base.budget ?? DEFAULT_BUDGET), ...override.budget };
        // An explicitly supplied legacy cap (not DEFAULT_BUDGET.maxPinned) is a total.
        if (override.budget.maxPinned !== undefined && override.budget.maxPinnedRule === undefined && override.budget.maxPinnedProfile === undefined) {
            delete merged.budget.maxPinnedRule;
            delete merged.budget.maxPinnedProfile;
        }
    }
    if (override.retrieval) {
        const baseRetrieval = { ...DEFAULT_RETRIEVAL, ...(base.retrieval ?? {}) };
        const next = { ...baseRetrieval, ...override.retrieval };
        next.weights = { ...baseRetrieval.weights, ...(override.retrieval.weights ?? {}) };
        next.ttlDays = { ...baseRetrieval.ttlDays, ...(override.retrieval.ttlDays ?? {}) };
        merged.retrieval = next;
    }
    if (override.write)
        merged.write = { ...(base.write ?? DEFAULT_WRITE), ...override.write };
    if (override.governance)
        merged.governance = { ...(base.governance ?? DEFAULT_GOVERNANCE), ...override.governance };
    if (override.extractLlm)
        merged.extractLlm = { ...(base.extractLlm ?? DEFAULT_EXTRACT_LLM), ...override.extractLlm };
    return merged;
}
async function readConfigFile(file) {
    try {
        await fs.access(file);
    }
    catch {
        return null;
    }
    const parsed = await readJson(file, null);
    return parsed && typeof parsed === "object" ? parsed : null;
}
/**
 * Load config from the home config file and the project-local `.harnmem.json`
 * (if any), then apply explicit overrides.
 */
export async function loadConfig(home, projectRoot, explicit) {
    let config = { ...DEFAULT_CONFIG, home };
    const globalFile = await readConfigFile(join(home, "config.json"));
    if (globalFile)
        config = mergeConfig(config, globalFile);
    if (projectRoot) {
        const localFile = await readConfigFile(join(projectRoot, ".harnmem.json"));
        if (localFile)
            config = mergeConfig(config, localFile);
    }
    config = mergeConfig(config, explicit);
    const threshold = config.governance?.dreamThreshold;
    if (threshold !== undefined && (!Number.isFinite(threshold) || threshold < 0 || threshold > 1)) throw Error('dreamThreshold must be in [0,1]');
    config.home = home;
    return config;
}
export function fieldsOf(config) {
    return { ...DEFAULT_FIELDS, ...(config.retrieval?.fields ?? {}) };
}
/** Resolved ttl days for a type. */
export function ttlDays(config, type) {
    const ttl = config.retrieval?.ttlDays;
    if (!ttl)
        return 180;
    return ttl[type] ?? 180;
}
/** Resolved retrieval config with all defaults applied. */
export function retrievalOf(config) {
    return { ...DEFAULT_RETRIEVAL, ...(config.retrieval ?? {}), weights: { ...DEFAULT_RETRIEVAL.weights, ...(config.retrieval?.weights ?? {}) }, ttlDays: { ...DEFAULT_RETRIEVAL.ttlDays, ...(config.retrieval?.ttlDays ?? {}) } };
}
export function writeOf(config) {
    return { ...DEFAULT_WRITE, ...(config.write ?? {}) };
}
export function governanceOf(config) {
    return { ...DEFAULT_GOVERNANCE, ...(config.governance ?? {}) };
}
export function budgetOf(config) {
    const b = config.budget ?? {};
    const resolved = { ...DEFAULT_BUDGET, ...b };
    if (b.maxPinned !== undefined && b.maxPinnedRule === undefined && b.maxPinnedProfile === undefined) resolved.legacyPinnedCap = b.maxPinned;
    for (const key of ['maxPinnedRule','maxPinnedProfile']) {
        if (!Number.isInteger(resolved[key]) || resolved[key] < 1 || resolved[key] > 50) throw Error(key+' must be an integer in [1,50]');
    }
    return resolved;
}
export function extractLlmOf(config) {
    return { ...DEFAULT_EXTRACT_LLM, ...(config.extractLlm ?? {}) };
}
//# sourceMappingURL=config.js.map