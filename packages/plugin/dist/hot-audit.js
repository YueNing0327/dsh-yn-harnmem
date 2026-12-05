/**
 * Durable hot-layer observability (dream-v1 item 7 companion).
 *
 * The injected block itself must stay byte-stable and body-free, so nothing in
 * this module ever touches the rendered text: it only appends anonymous audit
 * rows (`state/audit.jsonl`) for the events the scheduler and the replay study
 * could not see before:
 *
 *   hot_snapshot        a new snapshot was adopted (reason/bytes/tokens/ids)
 *   hot_withheld        the admitted block was withheld by its deadline
 *   hot_refresh_failed  a rebuild threw (fail closed: old bytes keep serving)
 *   hot_refresh_timeout the pre-step budget expired (old bytes keep serving)
 *   digest_bound        the transcript digest is truncating/evicting entries
 *   digest_truncation   a tool result arrived with an explicit truncation flag
 *                       (or only with a truncation marker baked into its text)
 *
 * Privacy: rows carry counts, byte sizes, reasons and ids *counts* only — never
 * a title, description, body, snippet, query or error message. `hot_coverage`
 * (core) remains the only row that lists ids, and it lists them anonymously.
 *
 * Wiring: `snapshot.js` calls `emitHotAudit` directly (it already knows the
 * engine through the `engineRef` thunk). The digest counters are cumulative and
 * are flushed by the independent hook registered in `index.js` — one additive
 * `installHotAudit(ctx, sessions, log)` line, no other module changes.
 *
 * That installation registers three pass-through observability hooks of its
 * own (`session/event`, `agent/pre-step`, `turn/end`). It never returns a
 * waterfall decision of its own: on `agent/pre-step` it forwards `next()` and
 * hands its value back untouched, so the prompt the host assembles is bit-for-bit
 * what it would be without this module.
 */

/** Kinds this module can write; anything else is refused. */
export const HOT_AUDIT_KINDS = Object.freeze([
    'hot_snapshot', 'hot_withheld', 'hot_refresh_failed', 'hot_refresh_timeout', 'digest_bound',
    'digest_truncation',
]);

/** Cap on queued writes: observability must never starve the turn. */
const MAX_PENDING = 32;

let queue = Promise.resolve();
let pending = 0;
const lastSignature = new WeakMap();
/** Local day bucket: de-duplication lasts a day, like the scheduler's key debounce. */
const dayKey = (ts) => {
    const date = new Date(ts);
    return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');
};
const signatureFor = (kind, ts, fields, dedupeKey) => kind + '\u0000' + dayKey(ts) + '\u0000' + (dedupeKey ?? JSON.stringify(fields ?? {}));

/** Test seam: forget the serialized queue and all de-duplication state. */
export function resetHotAudit() {
    queue = Promise.resolve();
    pending = 0;
}

/**
 * Append one audit row, best effort. Returns true when a row was queued.
 * `engineRef` is either an engine or a thunk returning one (SnapshotManager
 * holds the thunk). Read-only engines never write; a repeated (kind, dedupeKey)
 * is collapsed, so a rebuild that returns a byte-identical block stays silent.
 */
export function emitHotAudit(kind, fields, engineRef, dedupeKey, log, onFailure) {
    try {
        if (!HOT_AUDIT_KINDS.includes(kind)) return false;
        const engine = typeof engineRef === 'function' ? engineRef() : engineRef;
        if (!engine || typeof engine.store?.audit !== 'function') return false;
        if (engine.config?.readOnly === true || engine.store?.readOnly === true) return false;
        const ts = typeof engine.now === 'function' ? engine.now() : Date.now();
        const signature = signatureFor(kind, ts, fields, dedupeKey);
        let seen = lastSignature.get(engine);
        if (!seen) { seen = new Map(); lastSignature.set(engine, seen); }
        if (seen.get(kind) === signature) return false;
        if (pending >= MAX_PENDING) return false;
        seen.set(kind, signature);
        const row = { ts, kind, ...fields };
        pending++;
        queue = queue
            .then(() => engine.store.audit(row))
            .catch(error => {
                if (seen.get(kind) === signature) seen.delete(kind);
                onFailure?.();
                const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,31}$/.test(error.code) ? error.code : 'UNKNOWN';
                const detail = { kind, code };
                try {
                    if (typeof log?.error === 'function') log.error('hotAudit.appendFailed', detail);
                    else console.error('[dsh-harnmem] hotAudit.appendFailed', detail);
                } catch { console.error('[dsh-harnmem] hotAudit.appendFailed', detail); }
            })
            .finally(() => { pending--; });
        return true;
    }
    catch {
        return false;
    }
}

/**
 * Counters of one `TranscriptDigest`. Null when nothing was truncated or
 * evicted, so a quiet session writes no row at all.
 */
export function digestBoundRow(digest, extra = {}) {
    const counts = digest?.statusCounts;
    if (!counts) return null;
    const truncated = Number.isInteger(counts.truncated) ? counts.truncated : 0;
    const evicted = Number.isInteger(counts.evicted) ? counts.evicted : 0;
    if (!truncated && !evicted) return null;
    return {
        truncated,
        evicted,
        entries: Number.isInteger(digest.size) ? digest.size : 0,
        userMessages: typeof digest.userMessages === 'function' ? digest.userMessages() : 0,
        ...extra,
    };
}

/**
 * Truncation markers a host tool bakes into the model-visible text. Every entry
 * is a literal from a DSH tool package, so the scan below is a fact about the
 * host rather than a guess:
 *   @deepseek-ai/dsh-tool-pwsh  "[output truncated; full output: …]"
 *   @deepseek-ai/dsh-tool-bash  same marker
 *   @deepseek-ai/dsh-tool-fs    "(Output capped. Showing lines A-B. …)" /
 *                               "… (line truncated to N chars)"
 *   @deepseek-ai/dsh-tool-web   "(Content truncated. Fetch a more specific …)" /
 *                               "(Showing the first N sources. …)"
 * Only the marker *type* is derived, never the marked text: a marker may quote a
 * spill path, so the scanned substring itself never reaches an audit row.
 */
const TRUNCATION_MARKERS = Object.freeze([
    ['spill', /\[output truncated; full output: /],
    ['capped', /\(Output capped\. Showing lines /],
    ['line', /\.\.\. \(line truncated to /],
    ['content', /\(Content truncated\./],
    ['sources', /\(Showing the first \d+ sources\./],
]);

/**
 * Structured truncation evidence carried by a tool result, as a stable bitmask
 * (counts into the audit row, never into the prompt):
 *   1 pwsh/bash stdout.truncated   2 pwsh/bash stderr.truncated
 *   4 fs meta.truncatedByBytes     8 web meta.truncated
 *  16 the result is itself a spill/job continuation row
 */
export const TRUNCATION_FLAGS = Object.freeze({ stream: 1, stderr: 2, bytes: 4, content: 8, spill: 16 });

/** Whether any structured truncation flag is set on a tool result payload. */
function structuralTruncation(data) {
    const meta = typeof data?.meta === 'object' && data.meta !== null ? data.meta : null;
    let bits = 0;
    if (data?.stdout?.truncated === true) bits |= TRUNCATION_FLAGS.stream;
    if (data?.stderr?.truncated === true) bits |= TRUNCATION_FLAGS.stderr;
    if (meta?.truncatedByBytes === true) bits |= TRUNCATION_FLAGS.bytes;
    if (meta?.truncated === true) bits |= TRUNCATION_FLAGS.content;
    if (data?.promoted === true || data?.kind === 'promoted') bits |= TRUNCATION_FLAGS.spill;
    return bits;
}

/** Model-visible text of a tool result, bounded: only the tail is scanned. */
function resultText(data) {
    const content = data?.message?.content ?? data?.content;
    const text = typeof content === 'string' ? content : Array.isArray(content)
        ? content.map((part) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '')).join('\n')
        : '';
    return text.length > 4000 ? text.slice(-4000) : text;
}

/** Classify one tool result: marker kinds + structural flag bits + payload size. */
export function truncationOf(data) {
    const text = resultText(data);
    const kinds = [];
    for (const [kind, pattern] of TRUNCATION_MARKERS) if (pattern.test(text)) kinds.push(kind);
    const flags = structuralTruncation(data);
    if (!kinds.length && !flags) return null;
    return {
        markers: kinds.join('+') || 'none',
        flags,
        chars: text.length,
        name: typeof data?.message?.name === 'string' ? data.message.name
            : typeof data?.name === 'string' ? data.name
            : undefined,
    };
}

/** Best-effort agent -> session id, mirroring the host payload shapes. */
function sessionIdOf(payload) {
    if (typeof payload !== 'object' || payload === null) return undefined;
    const agent = payload.agent;
    if (agent && typeof agent === 'object') {
        const session = agent.session;
        if (session && typeof session === 'object' && typeof session.id === 'string') return session.id;
    }
    const session = payload.session;
    if (session && typeof session === 'object' && typeof session.id === 'string') return session.id;
    // `session/event` delivers the session object itself, exactly like the
    // adapter's own `extractSessionId` (index.js): `payload.session ?? payload`.
    if (typeof payload.id === 'string') return payload.id;
    return undefined;
}

/**
 * Independent, pure hook registration: flush the digest counters at turn end
 * and dispose. It reads only in-memory state and writes only audit rows, so it
 * cannot change the injected block, the extraction gate or the tool surface.
 */
export function installHotAudit(ctx, sessions, log) {
    if (!ctx || typeof ctx.on !== 'function' || !sessions || typeof sessions.get !== 'function')
        return () => {};
    const retryDigest = new WeakMap();
    /** Per-session tally of tool results that arrived already truncated. */
    const truncations = new Map();
    const warn = (message, detail) => { try { log?.warn?.(message, detail); } catch { /* logger is optional */ } };
    const flush = (sessionId, reason) => {
        try {
            const state = sessionId ? sessions.get(sessionId) : undefined;
            const digest = state?.digest;
            if (!digest) return;
            const enqueue = row => emitHotAudit('digest_bound', row, () => state.engine ?? null,
                JSON.stringify(row), log, () => retryDigest.set(digest, row));
            const retry = retryDigest.get(digest);
            if (retry && enqueue(retry)) retryDigest.delete(digest);
            // Per-turn delta when the digest supports it, so a later turn that
            // truncates nothing is not masked by an earlier turn's counters.
            const delta = typeof state.digest.takeCounts === 'function' ? state.digest.takeCounts() : null;
            const row = delta
                ? (delta.truncated || delta.evicted || delta.userEvicted
                    ? { ...delta, entries: state.digest.size, userMessages: state.digest.userMessages(), reason }
                    : null)
                : digestBoundRow(state.digest, { reason });
            if (row) enqueue(row);
        }
        catch (err) {
            warn('hotAudit.flushFailed', { error: err instanceof Error ? err.message : String(err) });
        }
    };
    /**
     * session/event — count tool results that carry truncation evidence. The
     * digest keeps only the tool *name*, so without this the bounded-output path
     * is invisible: a truncated result and a short one look identical later.
     */
    const observe = (payload, event) => {
        try {
            if (!event || event.type !== 'tool/result') return;
            const hit = truncationOf(event.data);
            if (!hit) return;
            const state = sessionIdOf(payload);
            const sid = state ?? (typeof payload === 'string' ? payload : 'root');
            const tally = truncations.get(sid) ?? { count: 0, flags: 0, markers: new Set(), chars: 0 };
            tally.count++;
            tally.flags |= hit.flags;
            tally.chars += hit.chars;
            if (hit.markers !== 'none') tally.markers.add(hit.markers);
            truncations.set(sid, tally);
        }
        catch (err) {
            warn('hotAudit.observeFailed', { error: err instanceof Error ? err.message : String(err) });
        }
    };
    /** Persist and reset one session's truncation tally (turn end or dispose). */
    const flushTruncations = (sessionId, reason) => {
        try {
            const key = sessionId ?? 'root';
            const tally = truncations.get(key);
            if (!tally || tally.count === 0) return;
            truncations.delete(key);
            const state = sessionId ? sessions.get(sessionId) : undefined;
            emitHotAudit('digest_truncation', {
                reason,
                results: tally.count,
                flags: tally.flags,
                markers: [...tally.markers].sort().join('+') || 'none',
                chars: tally.chars,
            }, () => state?.engine ?? null, key + '|' + tally.count + '|' + tally.flags + '|' + tally.chars, log);
        }
        catch (err) {
            warn('hotAudit.truncationFailed', { error: err instanceof Error ? err.message : String(err) });
        }
    };
    const disposers = [];
    const on = (event, handler) => {
        try {
            const off = ctx.on(event, handler);
            if (typeof off === 'function') disposers.push(off);
        }
        catch (err) {
            warn('hotAudit.registerFailed', { event, error: err instanceof Error ? err.message : String(err) });
        }
    };
    // session/event is the only carrier of tool-result payloads; it is observed
    // purely (no return value, no decision), so the adapter's own handler stays
    // the single owner of digest accumulation.
    on('session/event', (...args) => { observe(args[0], args[1]); });
    // agent/pre-step — a pass-through: forward next() and return it untouched.
    on('agent/pre-step', (...args) => {
        const next = args[1];
        return typeof next === 'function' ? next() : undefined;
    });
    on('turn/end', (...args) => {
        const id = sessionIdOf(args[0]);
        flushTruncations(id, 'turn_end');
        flush(id, 'turn_end');
    });
    on('agent/disposed', (...args) => {
        const id = sessionIdOf(args[0]);
        flushTruncations(id, 'agent_disposed');
        flush(id, 'agent_disposed');
    });
    on('session/disposed', (...args) => {
        const payload = args[0];
        const id = typeof payload === 'string' ? payload : sessionIdOf(payload);
        flushTruncations(id, 'session_disposed');
        flush(id, 'session_disposed');
    });
    return () => { for (const off of disposers) { try { off(); } catch { /* disposal is best effort */ } } };
}
