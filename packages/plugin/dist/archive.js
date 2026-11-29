import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { digestFromEvent } from './digest.js';

// Resolve coordinates by enumerating regular directories/files, never as a path from tool input.
export async function archives(onlySession, since = -Infinity) {
    const root = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'sessions');
    const found = new Map();
    async function walk(dir, depth, session) {
        for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
            const path = join(dir, entry.name);
            if (entry.isDirectory() && depth < 3) {
                if (!onlySession || depth === 0 || entry.name === onlySession)
                    await walk(path, depth + 1, entry.name);
            } else if (entry.isFile() && session && (!onlySession || session === onlySession) && /^session.*\.jsonl\.zstd$/.test(entry.name)) {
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
    return Array.isArray(blocks) ? blocks.filter(b => b?.type === 'text').map(b => b.text).join('\n') : '';
}
export async function readArchive(paths, session) {
    let header;
    const bySeq = new Map();
    for (const file of paths || []) {
        const packed = await fs.readFile(file);
        let carry = Buffer.alloc(0), frames = 0;
        function ingest(line) {
            if (!line.trim()) return;
            const e = JSON.parse(line);
            if (e.type === 'session') {
                if (e.id && e.id !== session) throw new Error('archive session mismatch: ' + session);
                if (!header || e.origin === 'subagent') header = e;
            } else if (Number.isSafeInteger(e.seq) && e.seq >= 0) {
                const d = e.data || {};
                const body = e.type === 'user/message' ? text(d.content) : e.type === 'assistant/message'
                    ? text(d.message?.content) : typeof d.name === 'string' ? d.name : text(d.content);
                bySeq.set(e.seq, { seq: e.seq, time: e.time, type: e.type, source: d.source?.kind, id:d.id, text: body });
            }
        }
        for (let pos = 0; pos < packed.length;) {
            const { buffer, engine } = zstdDecompressSync(packed.subarray(pos), { info: true });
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
    return { header, events: [...bySeq.values()].sort((a, b) => a.seq - b.seq) };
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
    if (header?.id !== session || header.origin === 'subagent') return messages;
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

// Cache both success and failure for one operation, including a damaged archive.
function lookup() {
    const cache = new Map();
    async function load(session) {
        const files = (await archives(session)).get(session);
        return files ? (await readArchive(files, session)).events : null;
    }
    return session => {
        if (!cache.has(session)) cache.set(session, load(session));
        return cache.get(session);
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
        if (r.session !== state.sessionId) external.add(JSON.stringify([r.session, r.seq]));
    }
    if (external.size && !policy.allowExternalEvidence) throw new Error('unobserved evidenceRefs');
    if (external.size > policy.maxExternalRefs) throw new Error('external evidenceRefs exceed maxExternalRefs=' + policy.maxExternalRefs);

    const seen = new Set(state.digest.snapshot().map(m => m.seq)), load = lookup();
    const refs = [], missing = [];
    for (const { session, seq } of input) {
        let verified = false;
        if (session !== state.sessionId) {
            // Archive availability is best effort only for external references.
            const events = await load(session).catch(() => null);
            verified = events?.some(e => e.seq === seq) ?? false;
        } else if (seen.has(seq)) {
            verified = true;
        } else {
            const events = await load(session);
            if (!events?.some(e => e.seq === seq)) {
                missing.push(session + '#' + seq + (events ? ' (missing seq)' : ' (missing session)')); continue;
            }
        }
        refs.push({ session, seq, verified });
    }
    if (missing.length) throw new Error(missing.join('; '));
    return refs;
}
export async function auditMemory(record) {
    const { id, title, description, content } = record;
    const memory = { id, title, description, content }, evidence = [], load = lookup();
    for (const ref of record.evidenceRefs || []) {
        let events;
        try { events = await load(ref.session); }
        catch (err) {
            if (err.code !== 'ENOENT') {
                evidence.push({ ...ref, status: 'unreadable-archive', segment: [] });
                continue;
            }
        }
        const i = events?.findIndex(e => e.seq === ref.seq) ?? -1;
        const status = i >= 0 ? 'located' : events ? 'missing-seq' : 'missing-session';
        const segment = i < 0 ? [] : events.slice(Math.max(0, i - 2), i + 3).map(({seq, type, time, text}) => ({seq, type, time, text}));
        evidence.push({ ...ref, status, segment });
    }
    return { memory, status: !evidence.length ? 'no-evidence' : evidence.every(e => e.status === 'located') ? 'located' : 'missing-evidence', evidence };
}
