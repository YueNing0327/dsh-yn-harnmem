/**
 * Post-session extraction: one bounded LLM call that turns a session digest
 * into structured memories.
 *
 * Prompt assets are data on disk: `<home>/prompts/extract.md` (user-editable)
 * overrides the shipped `prompts/extract.md`, which overrides the inline default.
 * See `assets.ts` for the file contract and `prompts/README.md` for the format.
 */
import { parseModelObject } from './model-json.js';
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { aliasesOf, evidenceRefs } from "./metadata.js";
import { fillPrompt, loadPromptAsset, readAssetRaw, parsePromptAsset, deployDefaultAssets } from "./assets.js";
import { readTextIfExists, resolveHome } from "./util.js";

/** Extraction output budget bounds (tokens). */
export const EXTRACT_TOKEN_FLOOR = 4096;
export const EXTRACT_TOKEN_CEILING = 16384;
/** Hard extraction deadline; write.llmTimeoutMs overrides it explicitly. */
export const DEFAULT_EXTRACT_TIMEOUT_MS = 120000;

/** Hard ceiling on extracted units per run (B2 extraction gate). */
export const MAX_EXTRACT_UNITS = 5;
/** Exact wikilink coordinate: [[path:line]], [[path:a-b]], [[session#seq]], or [[mem_id]]. */
export const EXACT_WIKILINK_RE = /\[\[(?:[^\[\]\r\n|]+:(?:\d+(?:-\d+)?)|[A-Za-z0-9_~.-]+#\d+|mem_[0-9A-Za-z_-]{6,})(?:\|[^\[\]\r\n]+)?\]\]/;
const BARE_RELATION_LINE_RE = /^\s*(?:[-*•]\s*)?(?:relations?|关系|关联)\s*[:：]\s*(.+)$/i;
const BARE_WIKILINK_LINE_RE = /^\s*(?:[-*•]\s*)?\[\[[^\[\]\r\n]+\]\]\s*$/;
const OBSERVED_HEADER_RE = /^\s*Observed\s*:\s*\d{4}-\d{2}-\d{2}\s*$/i;
const WEAK_REJECTION_REASONS = new Set(['below_min_confidence', 'below_min_importance', 'weak_content']);
function meaningfulProseLen(text) {
    return String(text ?? '')
        .replace(/\[\[[^\[\]\r\n]+\]\]/g, ' ')
        .replace(/[\s\-*•#:：,，。.!！?？;；()（）\[\]【】"'`~]/g, '')
        .length;
}
export function hasRelationSentenceWithWikilink(content) {
    if (typeof content !== 'string' || !content.trim()) return false;
    for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || OBSERVED_HEADER_RE.test(line)) continue;
        if (EXACT_WIKILINK_RE.test(line) && meaningfulProseLen(line) >= 6) return true;
    }
    return false;
}
function validateRelationExpression(item, content) {
    if (Object.hasOwn(item, 'relation') && item.relation !== undefined) return 'bare_relation_field';
    if (Object.hasOwn(item, 'relations') && item.relations !== undefined) return 'bare_relation_field';
    for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (BARE_WIKILINK_LINE_RE.test(line)) return 'bare_relation_expression';
        const m = BARE_RELATION_LINE_RE.exec(line);
        if (m && !(EXACT_WIKILINK_RE.test(m[1]) && meaningfulProseLen(m[1]) >= 6)) return 'bare_relation_expression';
    }
    const hasLinkTargets = (Array.isArray(item.links) && item.links.some(t => typeof t === 'string' && t.trim()))
        || (Array.isArray(item.supersedes) && item.supersedes.some(t => typeof t === 'string' && t.trim()));
    if (hasLinkTargets && !hasRelationSentenceWithWikilink(content)) return 'missing_relation_sentence_wikilink';
    return null;
}
function isWeakContent(content) {
    const body = content.split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line && !OBSERVED_HEADER_RE.test(line))
        .join(' ');
    return meaningfulProseLen(body) < 6;
}
/** Budget at most 640 tokens per entry plus the JSON envelope. */
export function extractMaxTokens(_digestChars, cap = 4096, slots = MAX_EXTRACT_UNITS) {
    return Math.min(cap, 256 + 640 * Math.min(MAX_EXTRACT_UNITS, Math.max(1, slots)));
}
export const DEFAULT_EXTRACT_PROMPT = `You extract durable memory from a session transcript. Sessions come from two kinds of work: software-engineering sessions with a coding assistant, and personal-assistant sessions about everyday life (trips, purchases, health, work, hobbies, people). Extract durable knowledge of both kinds.
Return JSON only: {"memories": [ {"title": string, "description": string (one sentence, <=160 chars), "content": string (markdown, 3-12 lines), "type": "user"|"feedback"|"project"|"reference", "scope": "user"|"project", "category": string, "tags": string[], "entities": string[], "importance": number (0-10), "confidence": number (0-1), "links": string[] (existing memory ids only), "supersedes": string[], "evidence": string[] (role@turn-N), "evidenceRefs": [{"session": string, "seq": number}], "aliases": string[]} ]}

Rules:
1. Engineering knowledge: user identity/preferences/workflow constraints (type "user"); corrections and lessons that change future behavior (type "feedback"; always include **Why:** and **How to apply:** lines in content); project architecture/decisions/conventions/facts (type "project"); external pointers/URLs/docs (type "reference").
2. Personal facts: facts the user states about themselves — places they visited or plan to visit, purchases and counts, people and pets they mention, dates, health and routine details, preferences and habits — are durable personal facts; store them as type "user", even when they are one-off or conversational.
3. Assistant-provided concrete facts the user may ask about later (how many subjects a study had, how much something costs, what a place or product is called) are type "reference".
4. Do NOT store: transient task state, code that is in the repo, facts already covered by AGENTS.md/project docs, or secrets. Store only what the transcript supports; never invent.
5. Same language as the user's conversation (Chinese stays Chinese).
6. Every entry needs an Observation Date from the transcript; put it as the first line of content: "Observed: YYYY-MM-DD".
7. Avoid duplicating existing memories (see list). Do NOT emit bare "relation" or "relations" fields. Whenever a memory relates to, refines, or supersedes an existing memory or source, express the relationship in content as a complete sentence containing an exact wikilink coordinate ([[path:line]], [[session#seq]], or [[mem_id]]), e.g. "Replaces the prior policy in [[mem_01...]] based on [[session#42]].", and list only existing memory ids in "links".
8. Extraction gate (fewer is better than weak): return at most 5 high-signal durable entries per run (max_units <= 5). Drop speculative, trivial, redundant, or low-confidence candidates here — never pass weak candidates downstream.
9. Returning {"memories": []} is completely valid and preferred when nothing clearly durable is present; never pad output.
10. Never invent ids, versions, numbers or dates.`;
export const DEFAULT_CONSOLIDATE_PROMPT = `You consolidate a personal memory store into a topical digest.
Return JSON only: {"digest": {"title": string, "content": string (markdown, <=40 lines), "sources": string[] (memory ids)}}
Merge overlapping facts, resolve contradictions in favor of the newest observation, drop stale details, keep concrete numbers and dates. Do not invent facts.`;
/**
 * Resolve a prompt asset: user copy in <home>/prompts first, shipped default
 * second, inline constant last. Returns the parsed asset so callers can use the
 * stable system text and fill the user template with data.
 */
// The installed v1 default was copied to <home> by older releases. Treat
// only that exact default as a legacy default, not as a custom override.
const legacyExtractAsset = "95c52ba32d3fd40069cba46bf618cd6c3ea6202681d72431dc7c38997a64c22b";
function sha256Text(text) {
    return createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}
export function resolvePrompt(home, name, fallbackSystem) {
    const userPath = join(home, "prompts", `${name}.md`);
    const raw = name === "extract" ? readAssetRaw(home, "prompts/extract.md") : null;
    let legacyPromptIgnored = false;
    let ignoredAssetSha256 = null;
    let ignoredAssetPath = null;
    let asset = null;
    if (name !== "extract") {
        asset = loadPromptAsset(home, name);
    } else if (raw) {
        const rawSha = sha256Text(raw.text);
        if (rawSha === legacyExtractAsset) {
            legacyPromptIgnored = true;
            ignoredAssetSha256 = rawSha;
            ignoredAssetPath = raw.source;
        } else {
            asset = parsePromptAsset(name, raw.text, raw.source);
        }
    }
    if (asset && asset.system.trim()) {
        const promptSource = asset.source === userPath ? "user_override" : "shipped";
        return {
            ...asset,
            promptSource,
            promptSha256: sha256Text(asset.system),
            promptChars: asset.system.length,
            legacyPromptIgnored: false,
        };
    }
    return {
        name,
        version: 0,
        system: fallbackSystem,
        user: null,
        source: "(built-in)",
        promptSource: legacyPromptIgnored ? "legacy_ignored" : "built_in",
        promptSha256: sha256Text(fallbackSystem),
        promptChars: fallbackSystem.length,
        legacyPromptIgnored,
        ...(legacyPromptIgnored ? { ignoredAssetSha256, ignoredAssetPath } : {}),
    };
}
export const EXTRACT_WINDOW = "head-tail-12000/1200";
export const LEGACY_EXTRACT_WINDOW = "tail-6000/1200";
const DIGEST_CHARS = 12000, LINE_CHARS = 1200;
const tailBudgetOf = maxChars => Math.floor(maxChars * 0.6);
/** Build the bounded transcript digest sent to the extraction model. */
export function buildDigest(messages, maxChars, window = EXTRACT_WINDOW) {
    return extractionDigest(messages, undefined, window, maxChars).text;
}
function extractionDigest(messages, session, window = EXTRACT_WINDOW, maxChars) {
    if (window === LEGACY_EXTRACT_WINDOW) return digestBatchLegacy(messages, maxChars ?? 6000, session);
    if (window !== EXTRACT_WINDOW) throw Error("unknown extraction window");
    return digestBatch(messages, maxChars ?? DIGEST_CHARS, session);
}
function digestLine(message, text) {
    const marked = Number.isSafeInteger(message.seq) && message.seq >= 0;
    return `${marked ? `[turn ${message.seq}] ` : ""}${message.role}: ${text.slice(0, LINE_CHARS)}`;
}
function digestBatch(messages, maxChars, session) {
    // Head+tail packing: reserve 40% of the budget for the oldest turns and 60%
    // for the newest ones, so early-session facts are not evicted by long tails.
    const entries = [];
    for (let i = 0; i < messages.length; i++) {
        const message = messages[i];
        const prefix = message.role;
        const text = (message.text ?? "").replace(/\s+/g, " ").trim();
        if (!text)
            continue;
        const [ref] = evidenceRefs([{ session, seq: message.seq }]);
        const line = digestLine(message, text);
        entries.push({ line, ref, role: prefix, verified: message.evidenceVerified !== false });
    }
    const tailBudget = tailBudgetOf(maxChars);
    const headBudget = maxChars - tailBudget;
    const picked = new Set();
    let tailUsed = 0;
    for (let i = entries.length - 1; i >= 0; i--) {
        const e = entries[i];
        if (tailUsed + e.line.length > tailBudget)
            break;
        picked.add(i); tailUsed += e.line.length + 1;
    }
    let headUsed = 0;
    for (let i = 0; i < entries.length; i++) {
        if (picked.has(i))
            continue;
        const e = entries[i];
        if (headUsed + e.line.length > headBudget)
            break;
        picked.add(i); headUsed += e.line.length + 1;
    }
    const chosen = [...picked].sort((a, b) => a - b);
    const refs = [];
    for (const i of chosen) {
        const e = entries[i];
        if (e.ref)
            refs.push({ ...e.ref, role: e.role, verified: e.verified });
    }
    const text = chosen.map((i) => entries[i].line).join("\n");
    return { text, refs, lineCount: chosen.length };
}
function digestBatchLegacy(messages, maxChars, session) {
    const refs = [];
    const lines = [];
    let used = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        const prefix = message.role;
        const text = (message.text ?? "").replace(/\s+/g, " ").trim();
        if (!text)
            continue;
        const [ref] = evidenceRefs([{ session, seq: message.seq }]);
        const marked = Number.isSafeInteger(message.seq) && message.seq >= 0;
        const line = `${marked ? `[turn ${message.seq}] ` : ""}${prefix}: ${text.slice(0, 1200)}`;
        if (used + line.length > maxChars)
            break;
        // refs run newest to oldest; text runs oldest to newest. Never pair them by index.
        if (ref) refs.push({ ...ref, role: prefix, verified: message.evidenceVerified !== false });
        lines.unshift(line);
        used += line.length + 1;
    }
    return { text: lines.join("\n"), refs, lineCount: lines.length };
}
/** Longest fitting prefix before the first rejected row. No uncovered middle. */
export function extractionDigestPrefix(messages) {
    const lengths = [];
    const tailBudget = tailBudgetOf(DIGEST_CHARS);
    const headBudget = DIGEST_CHARS - tailBudget;
    let total = 0, tail = 0, split = 0;
    for (const m of messages) {
        const text = m.text.replace(/\s+/g, " ").trim();
        const length = text ? digestLine(m, text).length + 1 : 0;
        lengths.push(length);
        total += length;
        tail += length;
        // A packed side pays for its inter-line separators, not a trailing LF.
        while (tail > tailBudget + 1) tail -= lengths[split++];
        if (total > DIGEST_CHARS + 1 || total - tail > headBudget + 1) return messages.slice(0, lengths.length - 1);
    }
    return messages.slice();
}
/** Existing-memory list for dedupe context: `[id] (type) title — description`. */
export function buildExistingList(existing, max = 8) {
    return existing
        .slice(0, max)
        .map((m) => `- [${m.id}] (${m.type}) ${m.title} — ${m.description}`)
        .join("\n");
}
function createLocatorLookup(allowed) {
    const byRole = new Map();
    const bySeq = new Map();
    const byCoordinate = new Map();
    const add = (map, key, ref) => {
        if (!map.has(key)) map.set(key, ref);
        else if (map.get(key)?.session !== ref.session) map.set(key, null);
        else if (ref.verified === true) map.set(key, ref);
    };
    for (const ref of allowed) {
        const coordinate = JSON.stringify([ref.session, ref.seq]);
        const trusted = { session: ref.session, seq: ref.seq, verified: ref.verified !== false || byCoordinate.get(coordinate)?.verified === true };
        byCoordinate.set(coordinate, trusted);
        add(byRole, ref.role + '@' + ref.seq, trusted);
        add(bySeq, ref.seq, trusted);
    }
    return {
        text(locator) {
            if (typeof locator !== 'string') return;
            const match = /^(?:(user|assistant|system|tool)\s*@\s*)?(?:turn\s*-?\s*|#\s*)([0-9]+)$/i.exec(locator.trim());
            if (!match) return;
            const [, role, digits] = match;
            const seq = Number(digits);
            if (!Number.isSafeInteger(seq)) return;
            return role ? byRole.get(role.toLowerCase() + '@' + seq) : bySeq.get(seq);
        },
        coordinate(ref) {
            if (typeof ref?.session !== 'string' || !Number.isSafeInteger(ref.seq) || ref.seq < 0) return;
            return byCoordinate.get(JSON.stringify([ref.session, ref.seq]));
        },
    };
}

/** Parse the JSON payload from a (possibly chatty) model response. */
export function parseExtractionResponse(text, allowed = []) {
    return parseExtraction(text, allowed).records;
}

// Only accept consecutive, fully parseable object children of the root memories array.
// JSON.parse validates each slice; braces inside escaped strings never affect depth.
function completeMemoryPrefix(text) {
    const header = /^\{\s*"memories"\s*:\s*\[\s*/.exec(text);
    const memories = [];
    if (!header) return memories;
    let i = header[0].length;
    while (text[i] === '{') {
        const start = i;
        let depth = 0, quoted = false;
        do {
            const ch = text[i++];
            if (quoted && ch === '\\') i++;
            else if (ch === '"') quoted = !quoted;
            else if (!quoted && ch === '{') depth++;
            else if (!quoted && ch === '}') depth--;
        } while (depth && i < text.length);
        if (depth) break;
        try { memories.push(JSON.parse(text.slice(start, i))); }
        catch { break; }
        while (/\s/.test(text[i] ?? 'X')) i++;
        if (text[i++] !== ',') break;
        while (/\s/.test(text[i] ?? 'X')) i++;
    }
    return memories;
}

function parseExtraction(text, allowed, maxRecords = MAX_EXTRACT_UNITS, finish, validation = {}) {
    const records = [];
    const cap = Number.isFinite(maxRecords) ? Math.min(MAX_EXTRACT_UNITS, Math.max(0, Math.trunc(maxRecords))) : MAX_EXTRACT_UNITS;
    const minConfidence = Number.isFinite(validation.minConfidence) ? validation.minConfidence : 0.5;
    const minImportance = Number.isFinite(validation.minImportance) ? validation.minImportance : 2;
    const summary = { responseStatus: 'invalid-json', locatorsRejected: 0, recordsWithoutLocator: 0,
        inputCount: 0, passedCount: 0, rejectionReasons: {} };
    const reject = reason => { summary.rejectionReasons[reason] = (summary.rejectionReasons[reason] ?? 0) + 1; };
    let memories;
    try {
        // Process even a complete payload at the token limit, then mark it for retry below.
        memories = parseModelObject(text)?.memories;
        summary.responseStatus = Array.isArray(memories) ? 'ok' : 'invalid-schema';
    }
    catch {
        const start = typeof text === 'string' ? text.indexOf('{') : -1;
        memories = start < 0 ? [] : completeMemoryPrefix(text.slice(start));
    }
    if (finish === 'max-tokens') summary.responseStatus = 'truncated';
    if (!Array.isArray(memories)) return { records, summary };
    summary.inputCount = memories.length;
    const locators = createLocatorLookup(allowed);
    const types = ["user", "feedback", "project", "reference"];
    for (const raw of memories) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { reject('invalid_item'); continue; }
        const item = raw;
        const title = typeof item.title === "string" ? item.title.trim() : "";
        const content = typeof item.content === "string" ? item.content.trim() : "";
        if (!title || !content) { reject('missing_title_or_content'); continue; }
        const relationError = validateRelationExpression(item, content);
        if (relationError) { reject(relationError); continue; }
        if (isWeakContent(content)) { reject('weak_content'); continue; }
        const typeRaw = typeof item.type === "string" ? item.type : "project";
        const type = types.includes(typeRaw) ? typeRaw : "project";
        const scopeRaw = typeof item.scope === "string" ? item.scope : type === "user" ? "user" : "project";
        const offered = [
            ...(Array.isArray(item.evidenceRefs) ? item.evidenceRefs.map(locators.coordinate) : item.evidenceRefs == null ? [] : [undefined]),
            ...(Array.isArray(item.evidence) ? item.evidence.map(locators.text) : item.evidence == null ? [] : [undefined]),
        ];
        if (!offered.length) summary.recordsWithoutLocator++;
        const matched = offered.filter(Boolean);
        summary.locatorsRejected += offered.length - matched.length;
        const refs = validation.requireVerifiedEvidence ? matched.filter(ref => ref.verified === true) : matched;
        if (validation.requireVerifiedEvidence && !refs.length) { reject('missing_verified_evidence'); continue; }
        const confidence = typeof item.confidence === 'number' && Number.isFinite(item.confidence) ? Math.max(0, Math.min(1, item.confidence)) : 0.7;
        if (confidence < minConfidence) { reject('below_min_confidence'); continue; }
        const importance = typeof item.importance === "number" && Number.isFinite(item.importance) ? Math.max(0, Math.min(10, item.importance)) : 5;
        if (importance < minImportance) { reject('below_min_importance'); continue; }
        if (records.length >= cap) { reject('exceeds_max_units'); continue; }
        summary.passedCount++;
        records.push({
            title: title.slice(0, 200),
            description: typeof item.description === "string" ? item.description.slice(0, 200) : title.slice(0, 200),
            content: content.slice(0, 8000),
            type,
            scope: scopeRaw === "user" ? "user" : "project",
            category: typeof item.category === "string" ? item.category : undefined,
            tags: Array.isArray(item.tags) ? item.tags.filter((t) => typeof t === "string").slice(0, 12) : [],
            entities: Array.isArray(item.entities) ? item.entities.filter((t) => typeof t === "string").slice(0, 12) : [],
            importance,
            confidence,
            links: Array.isArray(item.links) ? item.links.filter((t) => typeof t === "string").slice(0, 8) : [],
            supersedes: Array.isArray(item.supersedes)
                ? item.supersedes.filter((t) => typeof t === "string" && /^mem_[0-9A-Z]{26}$/i.test(t)).slice(0, 8)
                : [],
            evidenceRefs: evidenceRefs(refs),
            aliases: aliasesOf(item.aliases),
            ...(typeof item.pendingKey === 'string' ? {pendingKey:item.pendingKey} : {}),
        });
    }
    if (summary.responseStatus === 'ok' && summary.inputCount > 0 && summary.passedCount === 0) {
        const reasons = Object.keys(summary.rejectionReasons);
        const weakOnly = reasons.length > 0 && reasons.every(reason => WEAK_REJECTION_REASONS.has(reason));
        if (!weakOnly) summary.responseStatus = 'all_invalid';
    }
    return { records, summary };
}
/** One bounded extraction call. Returns [] when the LLM is absent or output is unusable. */
export async function runExtraction(llm, config, input) {
    return (await runExtractionAttempt(llm, config, input)).records;
}

/**
 * The session owner needs completion status as well as salvageable records.
 *
 * Completion contract:
 *  - truncated: the model hit its output ceiling. The whole batch is dropped
 *    (zero writes) so a half-parsed array never becomes half a memory set; the
 *    caller reports skipReason "truncated" and a later run retries the session.
 *  - timeout: the attempt ran past write.llmTimeoutMs (default 120 s). The
 *    request is aborted and any late answer is ignored, so nothing is written
 *    after the caller stopped waiting.
 * Every attempt also returns its measured cost (elapsedMs, maxTokens,
 * digestChars, model) for the audit line.
 */
/** Deadline failure with an explicit code: never inferred from message text. */
class ExtractionDeadlineError extends Error {
    constructor(timeoutMs) {
        super(`extraction timed out after ${timeoutMs}ms`);
        this.name = 'ExtractionDeadlineError';
        this.code = 'EXTRACT_TIMEOUT';
        this.timeoutMs = timeoutMs;
    }
}
/**
 * Attach failure metadata without ever throwing a second error.
 *
 * A DOMException has a read-only numeric `code`, a thrown string is not an
 * Error at all, and a frozen error rejects every assignment. In each case the
 * original is wrapped in a fresh Error that carries the tags, so the caller
 * always gets an inspectable failure with a string code.
 */
function failureWith(cause, fields) {
    const base = cause instanceof Error
        ? cause
        : new Error(typeof cause === 'string' && cause.trim() ? cause : 'extraction failed');
    const apply = (target) => {
        for (const [key, value] of Object.entries(fields)) {
            if (value !== undefined) target[key] = value;
        }
    };
    try {
        apply(base);
        return base;
    }
    catch {
        const rebuilt = new Error(base.message || 'extraction failed');
        rebuilt.name = base.name || 'Error';
        try { rebuilt.cause = base; } catch { /* read-only cause */ }
        try { apply(rebuilt); } catch { /* metadata stays partial */ }
        return rebuilt;
    }
}
export async function runExtractionAttempt(llm, config, input) {
    const startedAt = Date.now();
    if (!llm)
        return { records: [], responseStatus: 'no-llm' };
    const { text: digest, refs, lineCount } = extractionDigest(input.messages, input.sessionId, input.digestWindow);
    const digestChars = digest.length;
    if (digestChars < (config.write?.minDigestChars ?? 500))
        return { records: [], responseStatus: 'digest-too-small' };
    // extractLlm.maxTokens is an upper bound, not the requested size: scale the
    // ask with the digest so short sessions stay cheap and long ones get room.
    const capRaw = config.extractLlm?.maxTokens;
    const cap = Number.isFinite(capRaw) && capRaw > 0 ? Math.floor(capRaw) : EXTRACT_TOKEN_CEILING;
    const maxTokens = extractMaxTokens(digestChars, cap, input.evidenceOnly?.length ?? MAX_EXTRACT_UNITS);
    const home = config.home ?? resolveHome();
    const asset = resolvePrompt(home, "extract", DEFAULT_EXTRACT_PROMPT);
    const promptAudit = {
        promptSha256: asset.promptSha256,
        promptSource: asset.promptSource,
        promptChars: asset.promptChars,
        promptVersion: asset.version,
        promptAssetPath: asset.source,
        ...(asset.legacyPromptIgnored ? {
            legacyPromptIgnored: true,
            ignoredAssetSha256: asset.ignoredAssetSha256,
            ignoredAssetPath: asset.ignoredAssetPath,
        } : {}),
    };
    const existingList = buildExistingList(input.existing) || "(none)";
    const legacyUserPrompt = [
        `Project: ${input.projectName ?? "(unknown)"}`,
        `Session date: ${input.date}`,
        "",
        "Existing memories (link ids, do not duplicate):",
        existingList,
        "",
        "Transcript digest:",
        digest,
    ].join("\n");
    const userPrompt = asset.user
        ? fillPrompt(asset.user, {
            observation_date: input.date,
            existing_memories: existingList,
            transcript: digest,
        })
        : legacyUserPrompt;
    // One abort channel for both deadlines: the outer caller (session teardown)
    // and this attempt's own deadline. The adapter is *asked* to stop, but an
    // adapter is free to ignore the signal, so the attempt re-checks `aborted`
    // after the race and drops anything that lands late instead of trusting it.
    const controller = new AbortController();
    let aborted = false;
    let abortReason = null;
    // Rejects as soon as either deadline fires, so we stop waiting even when the
    // adapter ignores the abort signal; the result it eventually returns is then
    // dropped by the `aborted` guard below.
    let rejectAbort;
    const abortedPromise = new Promise((_, reject) => { rejectAbort = reject; });
    // The abort channel is a rejection with no consumer until the race below
    // attaches one, and the race is never built when an adapter throws
    // synchronously. Swallow that one rejection so a sync-throwing adapter
    // cannot surface as an unhandled rejection and take the host down.
    abortedPromise.catch(() => { /* observed by the race, or intentionally dropped */ });
    // "deadline" and "caller" are tracked separately so the failure code is a
    // fact, not a guess made from an arbitrary thrown value.
    let abortedBy = null;
    const abort = (reason, by = 'deadline') => {
        if (aborted) return;
        aborted = true;
        abortedBy = by;
        abortReason = reason ?? new Error('extraction aborted');
        try { controller.abort(abortReason); }
        catch { /* an already-aborted signal is not an error */ }
        try { rejectAbort(abortReason); }
        catch { /* none */ }
    };
    const onOuterAbort = () => abort(input.signal?.reason ?? new Error('extraction aborted by caller'), 'caller');
    if (input.signal) {
        if (input.signal.aborted) onOuterAbort();
        else input.signal.addEventListener('abort', onOuterAbort, { once: true });
    }
    const request = {
        // Caller hint only: adapters fall back to prompt.length when absent.
        meta: { digestChars },
        system: `${asset.system}\n${asset.system === DEFAULT_EXTRACT_PROMPT ? "" : "Extend the output schema and examples above with evidenceRefs and aliases. "}The session is ${JSON.stringify(input.sessionId ?? null)}. In [turn N], N is the event sequence number, not a conversation turn number. Do not use N to infer conversation length. Every memory supported by marked lines must include 1–3 locators copied from those lines as evidence: ["role@turn-N"] or evidenceRefs: [{"session": session, "seq": N}]. For example, [turn 1234] user: ... becomes "user@turn-1234". If only unmarked lines support the memory, use []. Never invent locators. Required field on each memory: "aliases": string[]. Copy short alternative user phrasings supported by the transcript, e.g. {"title":"原文区","aliases":["会话备份放哪"]}. Use [] without a supported phrasing. Max 5 durable entries per run; returning {"memories": []} is valid; omit weak candidates. Never emit bare "relation" or "relations" fields; express any relationship in content as a complete sentence with an exact wikilink ([[path:line]], [[session#seq]], or [[mem_id]]).`,
        prompt: input.evidenceOnly ? userPrompt+'\nResolve only the following pending slots using supported event coordinates. Copy the slot key into pendingKey, even if you rewrite the title. Omit unrelated memories: '+JSON.stringify(input.evidenceOnly) : userPrompt,
        temperature: 0,
        purpose: 'extraction',
        maxTokens,
        signal: controller.signal,
    };
    const timeoutMs = config.write?.llmTimeoutMs ?? DEFAULT_EXTRACT_TIMEOUT_MS;
    const cost = () => ({
        elapsedMs: Date.now() - startedAt,
        maxTokens,
        tokenCap: cap,
        digestChars,
        digestLines: lineCount,
        timeoutMs,
        ...promptAudit,
    });
    let response;
    try {
        // The deadline is this attempt's own settled promise, so "timed out" is a
        // fact we own rather than a message we pattern-match afterwards.
        let timer;
        const deadline = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new ExtractionDeadlineError(timeoutMs)), timeoutMs);
        });
        // Settle into a promise first: a synchronous throw from the adapter must
        // travel the same path as a rejection, and a loser of the race must not
        // leave an unhandled rejection behind.
        const call = Promise.resolve().then(() => llm(request));
        call.catch(() => { /* observed by the race, or dropped after the deadline */ });
        deadline.catch(() => { /* cleared timer race loser */ });
        try {
            response = await Promise.race([call, deadline, abortedPromise]);
        }
        finally {
            clearTimeout(timer);
        }
    }
    catch (error) {
        // Stop the in-flight call before returning: a response that lands later
        // must not be parsed, logged as usable, or turned into writes.
        abort(error, error instanceof ExtractionDeadlineError || error?.code === 'EXTRACT_TIMEOUT' ? 'deadline' : 'provider');
        // Keep a provider code the adapter already set (e.g. UNKNOWN_PROVIDER);
        // the deadline and an explicit caller abort are the only cases where core
        // supplies its own code.
        const isDeadline = error instanceof ExtractionDeadlineError || error?.code === 'EXTRACT_TIMEOUT' || abortedBy === 'deadline';
        const code = isDeadline
            ? 'EXTRACT_TIMEOUT'
            : abortedBy === 'caller'
                ? 'EXTRACT_ABORTED'
                : (typeof error?.code === 'string' ? error.code : 'EXTRACT_FAILED');
        // Never assign onto a foreign, frozen or DOMException-style error: a
        // read-only `code` would otherwise throw a second, unrelated failure.
        throw failureWith(error, {
            providerFailure: abortedBy !== 'caller' ? code : undefined,
            code,
            elapsedMs: Date.now() - startedAt,
            digestChars,
            maxTokens,
            timeoutMs,
            ...promptAudit,
        });
    }
    finally {
        if (input.signal) input.signal.removeEventListener?.('abort', onOuterAbort);
    }
    // An adapter may ignore the abort signal entirely. Anything that arrives
    // after our own deadline or after the caller aborted is discarded here, so
    // a late answer can never be parsed, logged as usable, or written.
    if (aborted) {
        const code = abortedBy === 'caller' ? 'EXTRACT_ABORTED' : 'EXTRACT_TIMEOUT';
        throw failureWith(abortReason ?? new Error('extraction aborted'), {
            code,
            elapsedMs: Date.now() - startedAt,
            digestChars,
            maxTokens,
            timeoutMs,
            ...promptAudit,
        });
    }
    const validation = {
        requireVerifiedEvidence: Boolean(input.requireVerifiedEvidence),
        minConfidence: config.write?.minConfidence ?? 0.5,
        minImportance: config.write?.minImportance ?? 2,
    };
    const maxUnits = Math.min(MAX_EXTRACT_UNITS, Math.max(0, Math.trunc(config.write?.maxPerRun ?? MAX_EXTRACT_UNITS)));
    const { records, summary } = parseExtraction(response.text, refs, maxUnits, response.finish, validation);
    const counts = {inputCount: summary.inputCount, passedCount: summary.passedCount, rejectionReasons: summary.rejectionReasons};
    const measured = { ...cost(), finish: response.finish ?? null, responseChars: response.text.length, model: response.model ?? null };
    try {
        config.log?.('info', 'extract.evidence', {
            sessionId: input.sessionId,
            records: summary.responseStatus === 'truncated' ? 0 : records.length,
            parsedRecords: records.length,
            withRefs: summary.responseStatus === 'truncated' ? 0 : records.filter(record => record.evidenceRefs.length > 0).length,
            digestLines: lineCount,
            digestWithSeq: refs.length,
            ...measured,
            ...summary,
        });
    }
    catch {
        // Observability must not change extraction results.
    }
    // Truncated output is all-or-nothing: a salvable prefix is parsed for the
    // log, but the caller must not persist half a batch. Warn (not info) so the
    // condition survives log levels that only keep warnings and errors.
    if (summary.responseStatus === 'truncated') {
        try {
            config.log?.('warn', 'extract.truncated', {
                sessionId: input.sessionId,
                // The warn names its own reason: a truncated batch is a skip, and
                // an errors-only log level must still show why nothing was written.
                skipReason: 'truncated',
                parsedRecords: records.length,
                ...measured,
            });
        }
        catch {
            // Observability must not change extraction results.
        }
        return { records: [], parsedRecords: records.length, responseStatus: 'truncated', ...counts, ...measured };
    }
    return { records, responseStatus: summary.responseStatus, ...counts, ...measured };
}
/** Read a session journal file back into messages (adapter-free harnesses). */
export async function readSessionJournal(file) {
    const raw = await readTextIfExists(file);
    if (!raw)
        return [];
    const out = [];
    for (const rawLine of raw.split(/\r?\n/)) {
        // Tolerate a UTF-8 BOM from hand-edited / PowerShell-written journals.
        const line = rawLine.replace(/^\uFEFF/, "");
        if (!line.trim())
            continue;
        try {
            const parsed = JSON.parse(line);
            if (parsed.role && parsed.text)
                out.push({ role: parsed.role, text: parsed.text, ts: parsed.ts, ...(Number.isSafeInteger(parsed.seq) && parsed.seq >= 0 ? { seq: parsed.seq } : {}) });
        }
        catch {
            // tolerate truncated journal lines
        }
    }
    return out;
}
export async function ensurePromptFiles(home) {
    await fs.mkdir(join(home, "prompts"), { recursive: true });
    // Copy shipped prompt/data defaults on first run so users have editable copies.
    deployDefaultAssets(home);
}
//# sourceMappingURL=extract.js.map
