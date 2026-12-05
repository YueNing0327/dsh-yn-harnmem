/**
 * Evidence resolution for the DSH adapter (r2r3.11).
 *
 * A coordinate is {session, seq}. Resolution order follows the raw-layer design:
 * the independent HarnMem raw archive
 * (<HARNMEM_RAW_ROOT>/<project>/<sessionId>/) is asked first, and only when it
 * cannot answer does the DSH session archive
 * (<DSH_HOME>/sessions/<bucket>/<sessionId>/session*.jsonl.zstd) serve the
 * legacy coordinates that predate the raw layer.
 *
 * Sensitivity is read from the raw manifest, not only from the live header:
 * manifest.sensitive is sticky in the writer (prior.sensitive || flag ||
 * header.sensitive), so a session whose live header no longer carries the flag
 * is still a sensitive archive. A sensitive archive yields no text and never
 * falls back to the DSH archive -- a seq that is missing there must not become a
 * bypass into unmarked storage.
 *
 * Nothing here accepts a path from tool input. Sessions and projects are
 * discovered by enumerating directories under a fixed root, and only names that
 * pass SESSION_NAME are joined, so traversal and absolute paths are rejected
 * before any file is opened.
 */
import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve as resolvePath, sep } from 'node:path';
import { sourceDay } from './search-note-dates.js';
import { zstdDecompressSync } from 'node:zlib';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { digestFromEvent } from './digest.js';
import { locateEvidence, readSession as readRawSession } from './raw-layer.js';
import { redactRaw, redactRawArguments, redactRawText } from './redaction.js';
import { ensureRawReady } from './raw-recovery.mjs';

/** Session/project directory names are opaque ids, never paths. */
const SESSION_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** A project scan is bounded by the number of project directories under the root. */
const PROJECT_SCAN_LIMIT = 4096;
/** One on-demand call may fetch at most this many coordinates. */
export const MAX_EVIDENCE_REFS = 3;
/** Text returned per coordinate is clipped; evidence is a window, not a dump. */
const MAX_TEXT = 1200;
/** How many neighbouring events an audit segment includes on each side. */
const SEGMENT_WINDOW = 2;
// Do not retain decoded evidence across calls: roots and their contents may change.

function clip(value, limit = MAX_TEXT) {
    const text = typeof value === 'string' ? value : '';
    return text.length > limit ? text.slice(0, limit) + '...<' + text.length + '>' : text;
}

function inside(root, target) {
    const base = resolvePath(root);
    const path = resolvePath(target);
    return path === base || path.startsWith(base.endsWith(sep) ? base : base + sep);
}

/** Resolve coordinates by enumerating regular directories/files, never as a path from tool input. */
export async function archives(onlySession, since = -Infinity) {
    const root = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'sessions');
    const found = new Map();
    async function walk(dir, depth, session) {
        // A moved-away or never-created .dsh/sessions is "no archive", not a failure:
        // the raw layer may still hold every coordinate.
        let entries;
        try {
            entries = await fs.readdir(dir, { withFileTypes: true });
        }
        catch (err) {
            if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return;
            throw err;
        }
        for (const entry of entries) {
            const path = join(dir, entry.name);
            if (entry.isDirectory() && depth < 3) {
                if (!onlySession || depth === 0 || entry.name === onlySession)
                    await walk(path, depth + 1, entry.name);
            } else if (entry.isFile() && session && (!onlySession || session === onlySession) && /^session.*[.]jsonl[.]zstd$/.test(entry.name)) {
                if (since !== -Infinity && (await fs.stat(path)).mtimeMs < since) continue;
                if (!found.has(session)) found.set(session, []);
                found.get(session).push(path);
            }
        }
    }
    await walk(root, 0, null);
    return found;
}
function text(blocks) {
    if (typeof blocks === 'string') return blocks;
    return Array.isArray(blocks) ? blocks.filter(b => b && b.type === 'text').map(b => b.text).join('\n') : '';
}
export async function readArchive(paths, session, evidence = false, budget, strictDream = false) {
    let header, sensitiveHeader = false;
    const bySeq = new Map();
    for (const file of paths || []) {
        const packed = await (budget?.read(file) ?? fs.readFile(file));
        let carry = Buffer.alloc(0), frames = 0;
        function ingest(line) {
            if (!line.trim()) return;
            const e = JSON.parse(line);
            if (e.type === 'session') {
                if ((budget?.verbatim || e.id) && e.id !== session) throw new Error('archive session mismatch: ' + session);
                if (budget?.verbatim && header && header.projectId !== e.projectId) throw Error('archive project changed');
                if (strictDream && (e.id !== session || (header && (header.cwd !== e.cwd || header.projectId !== e.projectId)))) throw Error('ambiguous dream archive');
                sensitiveHeader ||= e.sensitive === true || (strictDream && Boolean(e.parentSession || e.delegationDepth > 0 || e.origin === 'subagent'));
                if (!header || e.origin === 'subagent') header = e;
            } else if (Number.isSafeInteger(e.seq) && e.seq >= 0) {
                if (strictDream && bySeq.has(e.seq)) throw Error('ambiguous dream coordinate');
                // Background digest/dream consumers retain their original name-only projection.
                if (evidence) {
                    if (budget?.verbatim && bySeq.has(e.seq)) throw Error('duplicate archive coordinate');
                    bySeq.set(e.seq, e); return;
                }
                const d = e.data || {};
                const message = d.message && typeof d.message === 'object' ? d.message : null;
                const body = e.type === 'user/message' ? text(d.content) : e.type === 'assistant/message'
                    ? text(message && message.content) : typeof d.name === 'string' ? d.name : text(d.content);
                const reasoning = reasoningText(message,d);
                bySeq.set(e.seq, { seq: e.seq, time: e.time, type: e.type, source: d.source && d.source.kind, id: d.id, text: body, reasoning });
            }
        }
        for (let pos = 0; pos < packed.length;) {
            const decode = budget?.decodeOptions();
            let frame;
            try { frame = zstdDecompressSync(packed.subarray(pos), {info:true, ...decode}); }
            catch (error) { budget?.failedDecode(); throw error; }
            const {buffer, engine} = frame;
            budget?.decoded(buffer.length);
            if (!(engine.bytesWritten > 0)) throw new Error('invalid zstd frame');
            pos += engine.bytesWritten;
            const bytes = carry.length ? Buffer.concat([carry, buffer]) : buffer;
            let start = 0, end;
            while ((end = bytes.indexOf(10, start)) >= 0) {
                ingest(bytes.toString('utf8', start, end));
                start = end + 1;
            }
            carry = bytes.subarray(start);
            if (++frames % 128 === 0) await yieldLoop();
        }
        ingest(carry.toString('utf8'));
    }
    return { header: sensitiveHeader ? {...header, sensitive:true} : header, events: [...bySeq.values()].sort((a, b) => a.seq - b.seq) };
}

// Recover legacy journal coordinates only from a unique matching event in this archive.
export async function recoverDigestRefs(session, messages) {
    const keyOf = message => JSON.stringify([message.role, message.text]);
    const marked = message => Number.isSafeInteger(message.seq) && message.seq >= 0;
    const missing = new Map();
    for (const message of messages) {
        if (!marked(message)) missing.set(keyOf(message), null);
    }
    if (!missing.size) return messages;
    const files = (await archives(session)).get(session);
    if (!files) return messages;
    const { header, events } = await readArchive(files, session);
    if (!header || header.id !== session || header.origin === 'subagent') return messages;
    const ambiguous = new Set();
    for (const event of events) {
        const item = digestFromEvent({
            type: event.type,
            seq: event.seq,
            data: { content: event.text, name: event.text, source: { kind: event.source } },
        });
        if (!item) continue;
        const key = keyOf(item);
        if (!missing.has(key)) continue;
        if (missing.get(key) !== null) ambiguous.add(key);
        else missing.set(key, event);
    }
    return messages.map(message => {
        if (marked(message)) return message;
        const key = keyOf(message);
        const event = missing.get(key);
        // Legacy ts was often the journal write time. It is an upper bound, not an event identity.
        if (!event || ambiguous.has(key) || !Number.isFinite(message.ts) || !Number.isFinite(event.time) || event.time > message.ts) return message;
        return { ...message, seq: event.seq, evidenceVerified: false };
    });
}
// ---------------------------------------------------------------- raw archive
/** Raw archive root; the same value the write-side mount uses. */
export function rawRoot() {
    return process.env.HARNMEM_RAW_ROOT ?? join(homedir(), '.harnmem', 'raw');
}

function validName(name) {
    return typeof name === 'string' && SESSION_NAME.test(name) && !name.includes('..');
}

/** A coordinate is only a pair of opaque ids plus a non-negative integer. */
export function validCoordinate(ref) {
    return Boolean(ref) && validName(ref.session) && Number.isSafeInteger(ref.seq) && ref.seq >= 0;
}

/** Text of a block list; a reasoning block has the same {type,text} shape. */
function blockText(blocks) {
    if (typeof blocks === 'string') return blocks;
    if (!Array.isArray(blocks)) return '';
    return blocks.filter(b => b && typeof b.text === 'string').map(b => b.text).join('\n');
}

function reasoningText(message,d) {
    if(message?.reasoning !== undefined) return blockText(message.reasoning);
    if(d.reasoning !== undefined) return blockText(d.reasoning);
    return blockText(Array.isArray(message?.content) ? message.content.filter(b=>b?.type==='reasoning'||b?.type==='thinking') : []);
}
// Only select semantic payloads. Do not stringify the envelope (headers, metadata,
// images and stream deltas are not on-demand tool text). Redact before clipping.
function printable(value, redact = redactRaw) {
    if (value === undefined || value === null) return '';
    const safe = redact(value);
    return typeof safe === 'string' ? safe : JSON.stringify(safe);
}
function errorFragment(value) {
    if (value === null || value === undefined || typeof value === 'boolean') return '';
    if (typeof value !== 'object') return printable(value);
    if (Array.isArray(value)) return value.map(errorFragment).filter(Boolean).join('\n');
    const fields = ['name','code','message','errorMessage','text','detail','description','cause','error','content'];
    return fields.flatMap(key => {
        const part = errorFragment(value[key]);
        return part ? [key + ': ' + part] : [];
    }).join('\n');
}
function resultBody(value) {
    if (typeof value === 'string') return printable(value);
    if (Array.isArray(value)) {
        const parts = value.map(b => b?.type === 'text' ? printable(b.text)
            : b?.type === 'error' ? errorFragment(b) : '').filter(Boolean);
        return parts.length > 1 ? redactRawText(parts.join('\n')) : parts[0] || '';
    }
    if (value && typeof value === 'object') return resultBody(value.content) || printable(value.text);
    return '';
}
function normalizeEvent(event) {
    const d = event.data || {}, message = d.message;
    const type = event.type;
    let body;
    if (type === 'tool/call' || type === 'tool/ptc-dispatch-start') {
        body = [printable(d.name ?? d.toolName ?? d.tool?.name),
            printable(d.arguments ?? d.args ?? d.input ?? d.tool?.arguments, redactRawArguments)].filter(Boolean).join('\n');
    } else if (type === 'tool/result' || type === 'tool/ptc-dispatch' || type === 'tool/error') {
        body = resultBody(message?.content) || resultBody(d.content) || resultBody(d.result);
    } else {
        body = printable(text(d.content) || text(message?.content) || d.name || '');
    }
    const diagnostics = [d.error, d.errorMessage, message?.error, message?.errorMessage,
        d.result?.error, d.result?.errorMessage,
        ...(type === 'turn/end' || type === 'step/end' || /(?:^|\/)error$/.test(type) ? [d.reason] : []),
        ...(/(?:^|\/)error$/.test(type) && typeof message === 'string' ? [message] : [])
    ].map(errorFragment).filter(Boolean);
    const parts = [...new Set([...diagnostics, body].filter(Boolean))];
    return { seq: event.seq, time: event.time, type, source: d.source?.kind, id: d.id,
        text: parts.join('\n'), reasoning: redactRawText(reasoningText(message,d)) };
}

/**
 * Every raw archive that claims this session id, found by listing the fixed root
 * (never by joining a caller-supplied path). The manifest decides sensitivity.
 */
export async function rawOwners(session, readOnly = false, budget) {
    if (!validName(session)) return [];
    const root = rawRoot();
    if (readOnly) {
        const migrating = await fs.lstat(resolvePath(root) + '.raw-migrate.lock').then(() => true, err => {
            if (err.code === 'ENOENT') return false;
            throw err;
        });
        if (migrating) throw new Error('raw migration or recovery is active');
    } else await ensureRawReady(root);
    let projects;
    try {
        projects = await fs.readdir(root, { withFileTypes: true });
    }
    catch (err) {
        if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return [];
        throw err;
    }
    const owners = [];
    let scanned = 0;
    for (const entry of projects) {
        if (++scanned > PROJECT_SCAN_LIMIT) throw new Error('incomplete raw owner scan');
        if (!entry.isDirectory() || !/^[\w.~-]{1,255}$/.test(entry.name) || entry.name.includes('..')) continue;
        const dir = join(root, entry.name, session);
        if (!inside(root, dir)) continue;
        // A link keeps the path inside the root while the bytes come from
        // anywhere, so a linked session directory is not an archive we can
        // trust: it is kept as a closed (sensitive) owner that never yields text.
        let sessionStat;
        try {
            sessionStat = await fs.lstat(dir);
        }
        catch (err) {
            if (err.code === 'ENOENT' || err.code === 'ENOTDIR') continue;
            owners.push({ project: entry.name, dir, manifest: null, sensitive: true, problem: String(err.code || 'unreadable-dir') });
            continue;
        }
        if (sessionStat.isSymbolicLink() || !sessionStat.isDirectory()) {
            owners.push({ project: entry.name, dir, manifest: null, sensitive: true, problem: 'linked-session' });
            continue;
        }
        const manifestFile = join(dir, 'manifest.json');
        let manifest;
        try {
            // The manifest must be a regular file inside that directory; a link
            // would let the archive claim any sensitivity it likes.
            const manifestStat = await fs.lstat(manifestFile);
            if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
                owners.push({ project: entry.name, dir, manifest: null, sensitive: true, problem: 'linked-manifest' });
                continue;
            }
            const eventStat=await fs.lstat(join(dir,'events.jsonl.zst'));
            if(!eventStat.isFile() || eventStat.isSymbolicLink()) throw new Error('linked or invalid event log');
            manifest = JSON.parse(await (budget?.read(manifestFile, 'utf8') ?? fs.readFile(manifestFile, 'utf8')));
        }
        catch (err) {
            // A matching session directory without a readable manifest is not authority for legacy fallback.
            owners.push({ project: entry.name, dir, manifest: null, sensitive: true, problem: String(err.code || 'unreadable-manifest') });
            continue;
        }
        if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
            owners.push({ project: entry.name, dir, manifest: null, sensitive: true, problem: 'invalid-manifest' });
            continue;
        }
        if (manifest.sessionId !== session || manifest.project !== entry.name ||
            (manifest.schema === 'harnmem-raw/v3' && (manifest.header?.projectId !== entry.name || manifest.header?.id !== session)) || !['harnmem-raw/v1','harnmem-raw/v3'].includes(manifest.schema) || typeof manifest.sensitive !== 'boolean') {
            owners.push({project:entry.name,dir,manifest:null,sensitive:true,problem:'manifest-identity'});continue;
        }
        owners.push({
            project: entry.name,
            dir,
            manifest,
            // manifest.sensitive is sticky across reopen; the header is only a secondary signal.
            sensitive: Boolean(manifest && (manifest.sensitive === true || (manifest.header && manifest.header.sensitive === true))),
        });
    }
    return owners;
}

/**
 * The archive a coordinate is answered from. A closed owner (unreadable, linked
 * or otherwise broken) is never *the* owner: serving a clean sibling would turn
 * a broken archive into a silent fallback. A sensitive owner is usable only for
 * the caller that is itself that same sensitive session; everybody else sees it
 * as closed, which is what keeps "sensitive" from becoming a facade.
 */
function pickOwner(owners, projectId, allowSensitive = false) {
    if (!owners.length) return null;
    const usable = owners.filter(o => !o.problem && (o.sensitive !== true || allowSensitive === true));
    if (projectId) {
        const own = usable.find(o => o.project === projectId);
        if (own) return own;
    }
    return usable.length === 1 ? usable[0] : null;
}

async function locateRaw(owner, seq, noteArchives, budget) {
    return locateEvidence({root:rawRoot(),project:owner.project,sessionId:owner.manifest.sessionId,seq,noteArchives,budget});
}
/**
 * One decode per session per call: the memo holds the in-flight promise.
 * Returns {header, events} or null -- the header must survive, because a legacy
 * archive can be flagged sensitive only there.
 */
async function loadArchive(session, memo, budget) {
    if (memo && memo.has(session)) return memo.get(session);
    const pending = (async () => {
        const files = (await archives(session)).get(session);
        if (!files) return null;
        const { header, events } = await readArchive(files, session, true, budget);
        return { header, events };
    })();
    if (memo) memo.set(session, pending);
    return pending;
}

/**
 * Resolve one coordinate.
 *
 * Returns {session, seq, status, source, sensitive, project, type, time, text, textDenied}.
 * status is one of: located | missing-seq | missing-session | blocked-sensitive |
 * unreadable-archive | invalid-coordinate.
 *
 * Text is returned only when asked for and only inside the caller's authority:
 * a sensitive archive never yields text, and a DSH-archive fallback is
 * text-eligible only for the caller's own session because that fallback carries
 * no project attribution.
 */
export async function resolveEvidence(ref, context, options) {
    const scope = context || {};
    const wantText = Boolean(options && options.wantText === true);
    const base = { session: ref && ref.session !== undefined ? ref.session : null, seq: ref && ref.seq !== undefined ? ref.seq : null };
    if (!validCoordinate(ref)) return { ...base, status: 'invalid-coordinate', source: null, sensitive: false, text: null, textDenied: 'invalid-coordinate' };
    if (scope.searchScope !== undefined && !['all','project'].includes(scope.searchScope))
        return {...base,status:'unavailable',source:null,sensitive:false,text:null,textDenied:'scope'};
    const owners = await (scope.readRawOwners?.(ref.session) ?? rawOwners(ref.session));
    const sensitive = owners.some(o => o.sensitive === true);
    const sameSession = typeof scope.sessionId === 'string' && scope.sessionId === ref.session;
    // Only a sensitive session may read its own sensitive archive; the grant is
    // session-scoped, never project-scoped (m00312).
    if (owners.some(o=>o.problem)) return {...base,status:'unreadable-archive',source:'raw',sensitive:true,text:null,textDenied:'unreadable'};
    if (sensitive && !(sameSession && sensitiveCaller(scope))) return {...base,status:'blocked-sensitive',source:'raw',sensitive:true,text:null,textDenied:'archive-sensitive'};
    const owner = pickOwner(owners, scope.projectId, sensitiveCaller(scope) && sameSession);
    if(owners.length && !owner) return {...base,status:'ambiguous-session',source:'raw',sensitive,text:null,textDenied:'ambiguous-session'};
    let event = null, source = null, project = null, headerSensitive = false;
    if (owner) {
        // A sensitive archive is terminal: the raw copy may confirm that the seq
        // exists, but it yields no text and never falls back into unmarked storage.
        try {
            event = await locateRaw(owner, ref.seq, options?.noteArchives, options?.noteBudget);
        }
        catch (err) {
            return { ...base, status: 'unreadable-archive', source: 'raw', sensitive: sensitive, project: owner.project, text: null, textDenied: 'unreadable', error: String(err.code || err.message || 'error') };
        }
        if (event) { source = 'raw'; project = owner.project; }
        else if (sensitive) {
            return { ...base, status: 'blocked-sensitive', source: 'raw', sensitive: true, project: owner.project, type: null, time: null, text: null, textDenied: 'archive-sensitive' };
        }
    }
    if (!event) {
        // A raw miss is not the end: a legacy coordinate may live only in the DSH
        // archive. The fallback keeps its own header so its sensitivity travels.
        const loaded = await loadArchive(ref.session, scope.memo, options?.noteBudget).catch(() => null);
        const events = loaded ? loaded.events : null;
        headerSensitive = Boolean(loaded && loaded.header && loaded.header.sensitive === true);
        const hit = events ? (events.find(e => e.seq === ref.seq) || null) : null;
        const flagged = sensitive || headerSensitive;
        if (!hit) {
            return {
                ...base,
                status: events || owner ? 'missing-seq' : 'missing-session',
                source: events ? 'archive' : (owner ? 'raw' : null),
                sensitive: flagged,
                project,
                text: null,
                textDenied: 'unavailable',
            };
        }
        if (sensitive) {
            // The raw archive says this session is sensitive: the unmarked copy is
            // not a bypass, in either direction.
            return { ...base, status: 'blocked-sensitive', source: 'raw', sensitive: true, project: owners[0] && owners[0].project, type: null, time: null, text: null, textDenied: 'archive-sensitive' };
        }
        event = hit;
        source = 'archive';
    }
    const flagged = sensitive || headerSensitive;
    let textDenied = null;
    let reasoningDenied = null;
    if (!wantText) { textDenied = 'not-requested'; reasoningDenied = 'not-requested'; }
    // A sensitive caller unlocks sensitive text for its OWN session only: being a
    // sensitive session is not authority over another sensitive session, even in
    // the same project (m00312).
    else if (flagged && !(sensitiveCaller(scope) && sameSession)) { textDenied = 'archive-sensitive'; reasoningDenied = 'archive-sensitive'; }
    else if (source === 'raw') {
        if (owner?.manifest.schema === 'harnmem-raw/v3' ? (!scope.projectId || owner.manifest.header?.projectId !== scope.projectId) : !(sameSession || (project !== null && scope.projectId === project))) { textDenied = 'cross-project'; reasoningDenied = 'cross-project'; }
    }
    else if (!sameSession) { textDenied = 'archive-fallback-other-session'; reasoningDenied = 'archive-fallback-other-session'; }
    // A reasoning block is the same material as a message body: it passes the
    // same authority checks and is absent (not empty-stringed) when the event
    // carries none.
    const normalized = textDenied ? { type: event.type, time: event.time } : normalizeEvent(event);
    const body = typeof normalized.text === 'string' && normalized.text !== '' ? clip(normalized.text) : null;
    const thinking = typeof normalized.reasoning === 'string' && normalized.reasoning !== '' ? clip(normalized.reasoning) : null;
    return {
        ...base,
        status: 'located',
        source,
        sensitive: flagged,
        project,
        type: normalized.type,
        time: normalized.time,
        text: textDenied ? null : body,
        textDenied,
        ...(body === null ? { empty: true } : {}),
        ...(options?.noteBudget && normalized.text?.length > MAX_TEXT ? {textClipped: true} : {}),
        ...(thinking === null ? {} : { reasoning: reasoningDenied ? null : thinking, reasoningDenied: thinking === null ? null : reasoningDenied }),
    };
}

/** Verify one coordinate for the write path. Raw first, DSH archive for legacy coordinates. */
export async function verifyCoordinate(session, seq, context) {
    return resolveEvidence({ session, seq }, context, { wantText: false });
}
/**
 * A session that is itself flagged sensitive may open its own archive text; every
 * other caller stays under the default denial. Kept as one named predicate so the
 * rule lives next to the checks that consume it.
 */
export function sensitiveCaller(context) {
    return Boolean(context && context.sensitive === true);
}

/**
 * Authority for one tool-supplied coordinate, checked before any archive is read.
 * The caller may name its own session, or a session in its own project; every
 * other coordinate is refused without touching the filesystem, so a guess cannot
 * even prove existence. Sensitivity is decided later, per archive.
 */
async function authorizedRef(ref, scope) {
    if (!validCoordinate(ref)) return { ok: false, why: 'invalid-coordinate' };
    if (typeof scope.sessionId === 'string' && scope.sessionId === ref.session) return { ok: true };
    const projectId = scope.projectId;
    if (!projectId) return { ok: false, why: 'untrusted-session' };
    const owners = await (scope.readRawOwners?.(ref.session) ?? rawOwners(ref.session)).catch(() => []);
    // Only a clean (non-sensitive, readable) archive in the caller's own project
    // authorizes a foreign session coordinate; anything else stays closed, and a
    // session with no archive at all is not authorized either.
    const own = owners.find(o => o.project === projectId && o.sensitive !== true && !o.problem);
    return own ? { ok: true } : { ok: false, why: 'untrusted-session' };
}

// Only resolve cited coordinates for H2, without indexing or modifying archives.
export const NOTE_SOURCE_LIMITS = Object.freeze({sessions:8, refs:24, packed:2*1024*1024, decoded:8*1024*1024});
function verifiedUtterances(events, scope) {
    let last = -1, lastTime = -Infinity;
    const rows = new Map();
    for (const event of events) {
        if (!Number.isSafeInteger(event.seq) || event.seq <= last) throw Error('invalid archive order');
        last = event.seq;
        const d = event.data ?? {};
        const time = event.time ?? event.ts ?? d.message?.timestamp;
        const ms = typeof time === 'number' ? time : Date.parse(time);
        if (time != null) {
            if (!Number.isFinite(ms) || ms < lastTime) throw Error('invalid archive time order');
            lastTime = ms;
        }
        if (!['user/message', 'assistant/message'].includes(event.type)) continue;
        const role = event.type.split('/')[0];
        const day = sourceDay(time);
        if (!day || !Number.isFinite(ms) || ms > scope.latest || (d.role && d.role !== role) ||
            (d.message?.role && d.message.role !== role) || (role === 'user' && d.source?.kind && d.source.kind !== 'user')) continue;
        const content = d.message?.content ?? d.content;
        const blocks = Array.isArray(content) ? content.filter(part => part?.type === 'text') : null;
        const body = blocks ? (blocks.length === 1 ? blocks[0].text : null) : content;
        if (typeof body !== 'string' || !body.trim() || /\x00|harnmem:hot-index|HarnMem memory \(cross-harness; stable snapshot\)/iu.test(body)) continue;
        const text = redactRawText(body);
        if (!text.replace(/\[已脱敏\]/g, '').trim()) continue;
        const redactedSpans = Array.from(text.matchAll(/\[已脱敏\]/g), m => ({start:m.index, end:m.index + m[0].length, placeholder:m[0]}));
        rows.set(event.seq, redactedSpans.length ? {time, day, role, text, redacted:true, redactedSpans} : {time, day, role, text});
    }
    return rows;
}

function queryHeader(header, session) {
    return header?.id === session && !header.sensitive && !header.parentSession &&
        header.origin !== 'subagent' && !(header.delegationDepth > 0);
}

async function queryUtterance(ref, scope, archives, budget) {
    if (!['all','project'].includes(scope.searchScope) || !scope.projectId || scope.sensitive) return null;
    if (!archives.has(ref.session)) archives.set(ref.session, (async () => {
        const owners = await scope.readRawOwners(ref.session);
        if (owners.length) {
            const [owner] = owners;
            if (owners.length !== 1 || owner.problem || owner.sensitive || owner.project !== scope.projectId ||
                owner.manifest?.header?.projectId !== scope.projectId || !queryHeader(owner.manifest.header, ref.session) || owner.manifest.schema !== 'harnmem-raw/v3' ||
                !Number.isSafeInteger(owner.manifest.lastSeq)) return null;
            const a = await readRawSession({root:rawRoot(), project:owner.project, sessionId:ref.session,
                messagesOnly:true, readOnly:true, read:budget.read, budget});
            if (JSON.stringify(a.manifest) !== JSON.stringify(owner.manifest)) return null;
            return verifiedUtterances(a.events, scope);
        }
        if (ref.session !== scope.sessionId) return null;
        const a = await loadArchive(ref.session, scope.memo, budget);
        if (!queryHeader(a?.header, ref.session) || a.header.projectId !== scope.projectId) return null;
        return verifiedUtterances(a.events, scope);
    })());
    return (await archives.get(ref.session))?.get(ref.seq) ?? null;
}

export function noteSourceReader(scope, blocked = () => false, verbatim = false) {
    const owners = new Map(), noteArchives = new Map(), cache = new Map(), sessions = new Set();
    let packed = NOTE_SOURCE_LIMITS.packed, decoded = NOTE_SOURCE_LIMITS.decoded;
    const deny = () => Error('note source budget');
    const budget = {
        verbatim,
        async read(path, encoding) {
            if (!packed) throw deny();
            let before;
            if (verbatim) {
                const normalized = resolvePath(path);
                const actual = await fs.realpath(normalized);
                const key = value => process.platform === 'win32' ? value.toLowerCase() : value;
                before = await fs.lstat(normalized);
                if (key(actual) !== key(normalized) || before.isSymbolicLink() || !before.isFile() || before.nlink !== 1) throw deny();
            }
            const file = await fs.open(path, 'r');
            try {
                const {size, dev, ino, mtimeMs, ctimeMs} = await file.stat();
                if (before && (dev !== before.dev || ino !== before.ino || mtimeMs !== before.mtimeMs || ctimeMs !== before.ctimeMs)) throw deny();
                if (size > packed) { packed = 0; throw deny(); }
                const bytes = Buffer.alloc(size);
                // A file growing after stat can never cause an unbounded read.
                packed -= size;
                for (let pos = 0; pos < size;) {
                    const {bytesRead} = await file.read(bytes, pos, size-pos, pos);
                    if (!bytesRead) throw Error('note source changed');
                    pos += bytesRead;
                }
                const after = await file.stat();
                if (after.size !== size || (verbatim && (after.mtimeMs !== mtimeMs || after.ctimeMs !== ctimeMs))) throw Error('note source changed');
                return encoding ? bytes.toString(encoding) : bytes;
            } finally { await file.close(); }
        },
        decodeOptions() {
            if (!decoded) throw deny();
            return {maxOutputLength:decoded};
        },
        decoded(bytes) { decoded -= bytes; },
        failedDecode() { decoded = 0; },
    };
    const ctx = {...scope, memo: new Map(), readRawOwners(session) {
        if (!owners.has(session)) owners.set(session, rawOwners(session, true, budget));
        return owners.get(session);
    }};
    let queue = Promise.resolve();
    async function readRefs(refs) {
        const rows = [], unique = new Map(), incomplete = {complete:false, rows:[]};
        if ((verbatim || scope.searchScope !== undefined) && !['all','project'].includes(scope.searchScope)) return incomplete;
        for (const ref of refs) {
            if (!validCoordinate(ref) || blocked(ref.session)) return incomplete;
            unique.set(JSON.stringify([ref.session, ref.seq]), ref);
            if (unique.size > NOTE_SOURCE_LIMITS.refs) return incomplete;
        }
        const pending = [...unique].filter(([key]) => !cache.has(key));
        const next = new Set([...sessions, ...pending.map(([,ref]) => ref.session)]);
        if (next.size > NOTE_SOURCE_LIMITS.sessions || cache.size + pending.length > NOTE_SOURCE_LIMITS.refs) return incomplete;
        for (const [key, ref] of pending) {
            sessions.add(ref.session);
            let source = null;
            try {
                if (verbatim) source = await queryUtterance(ref, ctx, noteArchives, budget);
                else if ((await authorizedRef(ref, ctx)).ok) {
                    const row = await resolveEvidence(ref, ctx, {wantText:true, noteArchives, noteBudget:budget});
                    if (row.status === 'located' && !row.textDenied && !row.textClipped && row.text &&
                        ['user/message','assistant/message'].includes(row.type)) source = {time:row.time, text:row.text};
                }
            } catch { /* Indistinguishable from other incomplete proofs. */ }
            cache.set(key, source);
        }
        for (const [key, ref] of unique) {
            if (!cache.get(key) || blocked(ref.session)) return incomplete;
            rows.push(cache.get(key));
        }
        return {complete:true, rows};
    }
    return refs => {
        const next = queue.then(() => readRefs(refs));
        queue = next.then(() => {}, () => {});
        return next;
    };
}
export const DEFAULT_EVIDENCE_POLICY = Object.freeze({ allowExternalEvidence: true, maxExternalRefs: 3 });
export async function validateRefs(input, state, policy = DEFAULT_EVIDENCE_POLICY) {
    if (!Array.isArray(input)) throw new Error('evidenceRefs must be an array');
    if (!input.length) return [];
    const external = new Set();
    for (const r of input) {
        if (typeof r?.session !== 'string' || !r.session.trim() || !Number.isSafeInteger(r.seq) || r.seq < 0)
            throw new Error('invalid coordinate ' + JSON.stringify(r));
        if (!validCoordinate(r)) throw new Error('invalid coordinate ' + JSON.stringify(r));
        if (r.session !== state.sessionId) external.add(JSON.stringify([r.session, r.seq]));
    }
    if (external.size && !policy.allowExternalEvidence) throw new Error('unobserved evidenceRefs');
    if (external.size > policy.maxExternalRefs) throw new Error('external evidenceRefs exceed maxExternalRefs=' + policy.maxExternalRefs);

    const digest = state.digest && state.digest.snapshot ? state.digest.snapshot() : [];
    const seen = new Set(digest.map(m => m.seq));
    const context = { sessionId: state.sessionId, projectId: state.projectId ?? null, sensitive:state.sensitive===true, memo: new Map() };
    const refs = [], missing = [];
    for (const { session, seq } of input) {
        let verified = false;
        const sensitiveScope = state.sensitive === true;
        if (session !== state.sessionId) {
            // Archive availability is best effort only for external references,
            // and a sensitive archive can never back an observed citation.
            const resolved = await verifyCoordinate(session, seq, context).catch(() => null);
            verified = Boolean(resolved && resolved.status === 'located' && resolved.sensitive !== true);
            if (resolved && resolved.sensitive === true) {
                missing.push(session + '#' + seq + ' (sensitive archive: no fallback)'); continue;
            }
        } else if (seen.has(seq)) {
            verified = true;
        } else {
            const resolved = await verifyCoordinate(session, seq, context);
            // A sensitive archive only vouches for a seq it actually stores, and
            // only to a caller that is itself sensitive. A seq the digest does not
            // hold but the raw archive does is a real location, not a guess.
            if (resolved.status === 'blocked-sensitive' || (resolved.sensitive === true && !sensitiveScope)) {
                missing.push(session + '#' + seq + ' (sensitive archive: no fallback)'); continue;
            }
            if (resolved.status !== 'located') {
                const unavailable = resolved.status === 'missing-session' || resolved.status === 'unreadable-archive';
                missing.push(session + '#' + seq + (unavailable ? ' (missing session)' : ' (missing seq)')); continue;
            }
            verified = true;
        }
        refs.push({ session, seq, verified });
    }
    if (missing.length) throw new Error(missing.join('; '));
    return refs;
}

/**
 * Locate each referenced event and return a small window around it for review.
 *
 * Two independent privacy rules apply, because this surface is model-facing:
 *  - a sensitive *archive* is terminal: coordinates stay, no segment, no fallback;
 *  - a sensitive *memory* returns only its id and sensitivity, without opening evidence.
 * Text from another project's raw archive is withheld for the same reason the
 * read tool withholds it: a coordinate alone does not grant cross-project text.
 */
export async function auditMemory(record, options) {
    const opts = options || {};
    const { id, title, description, content } = record;
    if (record.sensitive === true) return {memory:{id,sensitive:true},status:'blocked-sensitive',evidence:[],memorySensitive:true};
    const window = Number.isSafeInteger(opts.window) ? Math.max(0, Math.min(4, opts.window)) : SEGMENT_WINDOW;
    const memo = new Map();
    const memory = { id, title, description, content }, evidence = [];
    for (const ref of record.evidenceRefs || []) {
        if (!validCoordinate(ref)) {
            evidence.push({ ...ref, status: 'invalid-coordinate', source: null, segment: [] });
            continue;
        }
        const owners = await rawOwners(ref.session);
        const sensitive = owners.some(o => o.sensitive === true);
        const sameSession = typeof opts.sessionId === 'string' && opts.sessionId === ref.session;
        if (owners.some(o=>o.problem) || (sensitive && !(sameSession && opts.sensitive===true))) {evidence.push({...ref,status:'blocked-sensitive',source:'raw',segment:[]});continue;}
        const owner = pickOwner(owners, opts.projectId, opts.sensitive === true && sameSession);
        if(owners.length && !owner){evidence.push({...ref,status:'ambiguous-session',source:'raw',segment:[]});continue;}
        const inProject = Boolean(owner && opts.projectId && owner.project === opts.projectId);
        // Authority first: a memory's coordinates are not a grant to open any
        // session, and a sensitive archive belongs to nobody but itself.
        if (!sameSession && !(inProject && sensitive !== true)) {
            evidence.push({ ...ref, status: sensitive ? 'blocked-sensitive' : 'blocked-session', source: null, segment: [] });
            continue;
        }
        let timeline = null, source = null, headerSensitive = false;
        if (owner) {
            source = 'raw';
            try {
                const raw = await readRawSession({ root: rawRoot(), project: owner.project, sessionId: ref.session });
                timeline = raw.events;
            }
            catch (err) {
                if (err.code === 'ENOENT' && !sensitive) source = null;
                else if (err.code === 'ENOENT') {
                    evidence.push({ ...ref, status: 'blocked-sensitive', source, segment: [] });
                    continue;
                }
                else {
                    evidence.push({ ...ref, status: 'unreadable-archive', source, segment: [], error: String(err.code || err.message || 'error') });
                    continue;
                }
            }
        }
        const flaggedEarly = sensitive;
        // A raw seq miss is not the end when the archive is clean: a legacy
        // coordinate may live only in the DSH archive. The fallback keeps that
        // archive's header, because it can be flagged sensitive only there.
        const needFallback = () => !timeline || (timeline.findIndex(e => e.seq === ref.seq) < 0);
        if (needFallback() && !flaggedEarly) {
            const loaded = await loadArchive(ref.session, memo).catch(() => null);
            if (loaded && loaded.events) {
                const fallbackIndex = loaded.events.findIndex(e => e.seq === ref.seq);
                // Only take over when the fallback actually holds the coordinate.
                if (!timeline || fallbackIndex >= 0) {
                    source = 'archive';
                    headerSensitive = Boolean(loaded.header && loaded.header.sensitive === true);
                    timeline = loaded.events;
                }
            }
        }
        if (!timeline) {
            evidence.push({ ...ref, status: 'missing-session', source: null, segment: [] });
            continue;
        }
        const flagged = sensitive || headerSensitive;
        const i = timeline.findIndex(e => e.seq === ref.seq);
        if (i < 0) {
            evidence.push({ ...ref, status: flagged ? 'blocked-sensitive' : 'missing-seq', source, segment: [] });
            continue;
        }
        const unlocked = flagged && opts.sensitive === true && sameSession;
        const denyText = Boolean((flagged && !unlocked) || (!sameSession && (!inProject || source==='archive')));
        const segment = timeline.slice(Math.max(0, i - window), i + window + 1)
            .map(event => denyText ? { seq: event.seq, type: event.type, time: event.time } : normalizeEvent(event))
            .map(({ seq, type, time, text, reasoning }) => ({
                seq, type, time,
                text: denyText ? null : clip(text),
                ...(reasoning ? { reasoning: denyText ? null : clip(reasoning) } : {}),
            }));
        const row = { ...ref, status: 'located', source, segment };
        if (flagged && !unlocked) row.redacted = 'archive-sensitive';
        else if (!sameSession && (!inProject || source==='archive')) row.redacted = 'cross-session';
        evidence.push(row);
    }
    return {
        memory,
        status: !evidence.length ? 'no-evidence' : evidence.every(e => e.status === 'located') ? 'located' : 'missing-evidence',
        evidence,
    };
}

/**
 * Data for the model-facing read tool: verify the stored coordinates, then
 * fetch original text on demand for at most MAX_EVIDENCE_REFS coordinates.
 * The caller renders it; text already passed the authority checks above, and a
 * sensitive memory never returns evidence text through this entry.
 */
export async function evidenceReport(record, context, options) {
    const scope = context || {}, opts = options || {};
    const memorySensitive = record?.sensitive === true;
    const memo = new Map();
    // A sensitive caller (a sensitive session) may still read its own archive text.
    const ctx = { ...scope, memo };
    const rows = [], index = new Map(), fetched = new Set();
    async function push(ref, wantText) {
        if (!validCoordinate(ref)) {
            const row = { session: ref?.session ?? null, seq: ref?.seq ?? null, status: 'invalid-coordinate', source: null, sensitive: false, text: null, textDenied: 'invalid-coordinate' };
            rows.push(row);
            return;
        }
        const key = ref.session + '\u0000' + ref.seq;
        const existing = index.get(key);
        // A verified-only row is upgraded in place when the same coordinate is
        // then requested with text, so one coordinate costs one resolution.
        if (existing && (!wantText || fetched.has(key))) return;
        // On-demand text needs authority over the coordinate before any file is
        // opened; the stored-coordinate verification below is not text access.
        let denial = null;
        if (wantText) {
            const permitted = await authorizedRef(ref, ctx);
            if (!permitted.ok) denial = permitted.why;
        }
        const resolved = denial
            ? { session: ref.session, seq: ref.seq, status: denial === 'invalid-coordinate' ? 'invalid-coordinate' : 'blocked-session', source: null, sensitive: false, project: null, text: null, textDenied: denial }
            : await resolveEvidence(ref, ctx, { wantText });
        const keepText = Boolean(wantText && !memorySensitive && typeof resolved.text === 'string');
        const row = {
            ...resolved,
            text: keepText ? resolved.text : null,
            textDenied: keepText ? null : (memorySensitive && wantText ? 'memory-sensitive' : resolved.textDenied),
        };
        // Reasoning follows the same switch as the body text: withheld whenever
        // the body is withheld, and never reported as an empty field.
        if ('reasoning' in row) {
            const keepThinking = Boolean(wantText && !memorySensitive && typeof row.reasoning === 'string');
            row.reasoning = keepThinking ? row.reasoning : null;
            row.reasoningDenied = keepThinking ? null : row.reasoningDenied ?? row.textDenied;
            if (row.reasoning === null) delete row.reasoning;
        }
        if (existing) {
            Object.assign(existing, row);
        } else {
            index.set(key, row);
            rows.push(row);
        }
        if (wantText) fetched.add(key);
    }
    if (opts.verify !== false)
        for (const ref of (record?.evidenceRefs ?? []).slice(0, MAX_EVIDENCE_REFS * 4)) await push(ref, false);
    for (const ref of (opts.refs ?? []).slice(0, MAX_EVIDENCE_REFS)) await push(ref, true);
    return { memorySensitive, maxRefs: MAX_EVIDENCE_REFS, refs: rows };
}
