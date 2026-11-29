/**
 * Post-session extraction: one bounded LLM call that turns a session digest
 * into structured memories.
 *
 * Prompt assets are data on disk: `<home>/prompts/extract.md` (user-editable)
 * overrides the shipped `prompts/extract.md`, which overrides the inline default.
 * See `assets.ts` for the file contract and `prompts/README.md` for the format.
 */
import { parseModelObject } from './model-json.js';
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { aliasesOf, evidenceRefs } from "./metadata.js";
import { fillPrompt, loadPromptAsset, deployDefaultAssets } from "./assets.js";
import { readTextIfExists, resolveHome } from "./util.js";

/** Extraction output budget bounds (tokens). */
export const EXTRACT_TOKEN_FLOOR = 4096;
export const EXTRACT_TOKEN_CEILING = 16384;
/** Hard extraction deadline; write.llmTimeoutMs overrides it explicitly. */
export const DEFAULT_EXTRACT_TIMEOUT_MS = 120000;

/**
 * Output ceiling for one extraction call.
 *
 * The digest is capped at 6,000 chars, so sizing the response by the digest
 * alone would never leave room for the memories built from it. Reserve a fixed
 * 4,096-token response allowance plus two output tokens per digest char, round
 * up to a 1 KiB step, then clamp into [FLOOR, cap]. `cap` is the configured
 * upper bound (extractLlm.maxTokens, default 16384).
 *
 * Examples: 500 chars -> 5120; 3,000 chars -> 10240; 6,000 chars -> 16384.
 */
export function extractMaxTokens(digestChars, cap = EXTRACT_TOKEN_CEILING) {
    const ceiling = Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : EXTRACT_TOKEN_CEILING;
    if (ceiling <= EXTRACT_TOKEN_FLOOR)
        return ceiling;
    const suggested = Math.ceil((EXTRACT_TOKEN_FLOOR + 2 * Math.max(0, Math.trunc(digestChars))) / 1024) * 1024;
    return Math.min(ceiling, Math.max(EXTRACT_TOKEN_FLOOR, suggested));
}
export const DEFAULT_EXTRACT_PROMPT = `You extract durable memory from a coding-assistant session transcript.
Return JSON only: {"memories": [ {"title": string, "description": string (one sentence, <=160 chars), "content": string (markdown, 3-12 lines), "type": "user"|"feedback"|"project"|"reference", "scope": "user"|"project", "category": string, "tags": string[], "entities": string[], "importance": number (0-10), "confidence": number (0-1), "links": string[] (existing memory ids only), "supersedes": string[], "evidence": string[] (role@turn-N), "evidenceRefs": [{"session": string, "seq": number}], "aliases": string[]} ]}

Rules:
1. Only durable, reusable knowledge: user identity/preferences/workflow constraints (type user), corrections and lessons that change future behavior (type feedback; always include **Why:** and **How to apply:** lines in content), project architecture/decisions/conventions/facts (type project), external pointers/URLs/docs (type reference).
2. Do NOT store: transient task state, code that is in the repo, facts already covered by AGENTS.md/project docs, secrets, or anything the user did not state or confirm.
3. Same language as the user's conversation (Chinese stays Chinese).
4. Every entry needs an Observation Date from the transcript; put it as the first line of content: "Observed: YYYY-MM-DD".
5. Avoid duplicating existing memories (see list). If related, link by id instead of restating.
6. Exhaustive extraction: cover every distinct durable fact in the digest; do not stop after the first topic. Max 6 entries.
7. If nothing is durable, return {"memories": []}.
8. Never invent ids, versions, numbers or dates.`;
export const DEFAULT_CONSOLIDATE_PROMPT = `You consolidate a personal memory store into a topical digest.
Return JSON only: {"digest": {"title": string, "content": string (markdown, <=40 lines), "sources": string[] (memory ids)}}
Merge overlapping facts, resolve contradictions in favor of the newest observation, drop stale details, keep concrete numbers and dates. Do not invent facts.`;
/**
 * Resolve a prompt asset: user copy in <home>/prompts first, shipped default
 * second, inline constant last. Returns the parsed asset so callers can use the
 * stable system text and fill the user template with data.
 */
export function resolvePrompt(home, name, fallbackSystem) {
    const asset = loadPromptAsset(home, name);
    if (asset && asset.system.trim())
        return asset;
    return { name, version: 0, system: fallbackSystem, user: null, source: "(built-in)" };
}
/** Build the bounded transcript digest sent to the extraction model. */
export function buildDigest(messages, maxChars = 6000) {
    return digestBatch(messages, maxChars).text;
}
function digestBatch(messages, maxChars, session) {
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
/** Existing-memory list for dedupe context: `[id] (type) title — description`. */
export function buildExistingList(existing, max = 60) {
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

function parseExtraction(text, allowed, maxRecords = Infinity, finish) {
    const records = [];
    const summary = { responseStatus: 'invalid-json', locatorsRejected: 0, recordsWithoutLocator: 0 };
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
    const locators = createLocatorLookup(allowed);
    const types = ["user", "feedback", "project", "reference"];
    for (const raw of memories) {
        if (!raw || typeof raw !== "object")
            continue;
        const item = raw;
        const title = typeof item.title === "string" ? item.title.trim() : "";
        const content = typeof item.content === "string" ? item.content.trim() : "";
        if (!title || !content)
            continue;
        const typeRaw = typeof item.type === "string" ? item.type : "project";
        const type = types.includes(typeRaw) ? typeRaw : "project";
        const scopeRaw = typeof item.scope === "string" ? item.scope : type === "user" ? "user" : "project";
        if (records.length >= maxRecords)
            break;
        const offered = [
            ...(Array.isArray(item.evidenceRefs) ? item.evidenceRefs.map(locators.coordinate) : item.evidenceRefs == null ? [] : [undefined]),
            ...(Array.isArray(item.evidence) ? item.evidence.map(locators.text) : item.evidence == null ? [] : [undefined]),
        ];
        if (!offered.length) summary.recordsWithoutLocator++;
        const matched = offered.filter(Boolean);
        summary.locatorsRejected += offered.length - matched.length;
        records.push({
            title: title.slice(0, 200),
            description: typeof item.description === "string" ? item.description.slice(0, 200) : title.slice(0, 200),
            content: content.slice(0, 8000),
            type,
            scope: scopeRaw === "user" ? "user" : "project",
            category: typeof item.category === "string" ? item.category : undefined,
            tags: Array.isArray(item.tags) ? item.tags.filter((t) => typeof t === "string").slice(0, 12) : [],
            entities: Array.isArray(item.entities) ? item.entities.filter((t) => typeof t === "string").slice(0, 12) : [],
            importance: typeof item.importance === "number" ? Math.max(0, Math.min(10, item.importance)) : 5,
            confidence: typeof item.confidence === "number" ? Math.max(0, Math.min(1, item.confidence)) : 0.7,
            links: Array.isArray(item.links) ? item.links.filter((t) => typeof t === "string").slice(0, 8) : [],
            supersedes: Array.isArray(item.supersedes)
                ? item.supersedes.filter((t) => typeof t === "string" && /^mem_[0-9A-Z]{26}$/i.test(t)).slice(0, 8)
                : [],
            evidenceRefs: evidenceRefs(matched),
            aliases: aliasesOf(item.aliases),
            ...(typeof item.pendingKey === 'string' ? {pendingKey:item.pendingKey} : {}),
        });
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
    const { text: digest, refs, lineCount } = digestBatch(input.messages, 6000, input.sessionId);
    const digestChars = digest.length;
    if (digestChars < (config.write?.minDigestChars ?? 500))
        return { records: [], responseStatus: 'digest-too-small' };
    // extractLlm.maxTokens is an upper bound, not the requested size: scale the
    // ask with the digest so short sessions stay cheap and long ones get room.
    const capRaw = config.extractLlm?.maxTokens;
    const cap = Number.isFinite(capRaw) && capRaw > 0 ? Math.floor(capRaw) : EXTRACT_TOKEN_CEILING;
    const maxTokens = extractMaxTokens(digestChars, cap);
    const home = config.home ?? resolveHome();
    const asset = resolvePrompt(home, "extract", DEFAULT_EXTRACT_PROMPT);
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
        system: `${asset.system}\nExtend the output schema and examples above with evidenceRefs and aliases. The session is ${JSON.stringify(input.sessionId ?? null)}. In [turn N], N is the event sequence number, not a conversation turn number. Do not use N to infer conversation length. Every memory supported by marked lines must include 1–3 locators copied from those lines as evidence: ["role@turn-N"] or evidenceRefs: [{"session": session, "seq": N}]. For example, [turn 1234] user: ... becomes "user@turn-1234". If only unmarked lines support the memory, use []. Never invent locators. aliases is an array of user query phrasings; use [] when unsupported.`,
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
        });
    }
    const { records, summary } = parseExtraction(response.text, refs, config.write?.maxPerRun ?? 6, response.finish);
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
        return { records: [], parsedRecords: records.length, responseStatus: 'truncated', ...measured };
    }
    return { records, responseStatus: summary.responseStatus, ...measured };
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