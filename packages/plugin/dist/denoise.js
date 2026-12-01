/** Schema v3: keep PTC arguments, all result parts and metadata losslessly
 * after applying the frozen credential policy. Only transient assistant streams
 * and top-level attempt chunks are omitted. Literal reference keys are escaped.
 */
import { redactRaw } from './redaction.js';
import { createHash } from 'node:crypto';

export const SCHEMA = 'harnmem-raw/v3';

/** Every threshold used by the v2 codec; pinned into each manifest as codec.limits. */
export const LIMITS = Object.freeze({
  /** system/message content and request/header tools: payloads at least this large become a shared reference. */
  sharedBytes: 1024,
  /** Strings at least this large move out of the event into a content-addressed blob (baseline behaviour). */
  blobBytes: 64 * 1024,
});

const HASH = /^[0-9a-f]{64}$/;

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

export const REF = Object.freeze({
  blob: '$rawBlob',
  shared: '$rawShared',
  cut: '$rawCut',
  escape: '$rawEsc',
});

const ESCAPE_PREFIX = REF.escape + ':';

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const byteLength = value => Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value) ?? '');

export function isHash(value) { return typeof value === 'string' && HASH.test(value); }

/** Longest prefix of a UTF-8 buffer that fits in limit bytes without splitting a character. */
export function cutUtf8(buffer, limit) {
  if (buffer.length <= limit) return buffer.toString('utf8');
  let end = Math.max(0, limit);
  let back = 0;
  while (end > 0 && back < 3 && (buffer[end] & 0xc0) === 0x80) { end -= 1; back += 1; }
  return buffer.subarray(0, end).toString('utf8');
}

/** Escape keys, never string values. Null/prototype-named JSON keys are data. */
function escapeReserved(value) {
  if (Array.isArray(value)) return value.map(escapeReserved);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k.startsWith('$raw') ? ESCAPE_PREFIX + k : k, escapeReserved(v)]));
}

function emptyCounts() {
  return {
    omitted: { event: 0, stream: 0, reasoningChunks: 0, meta: 0 },
    omittedBytes: { event: 0, stream: 0, reasoningChunks: 0, meta: 0 },
    truncated: { ptcContent: { events: 0, bytes: 0, originalBytes: 0 } },
    shared: { systemMessage: 0, requestTools: 0 },
  };
}

/**
 * Reduce one event.
 * @returns {{event: object, counts: object, shared: Array<object>}} the reduced copy,
 *   its counter deltas and any shared payloads the caller must persist.
 */
export function denoiseEvent(event, limit = LIMITS) {
  const clone = escapeReserved(redactRaw(event));
  const counts = emptyCounts();
  const shared = [];

  if (clone.type === 'assistant/message' || clone.type === 'assistant/attempt') {
    const data = clone.data ??= {};
    if (Array.isArray(data.stream) && data.stream.length) {
      counts.omitted.stream += 1;
      counts.omittedBytes.stream += byteLength(data.stream);
      for (const entry of data.stream) if (entry?.type === 'reasoning-chunks') counts.omitted.reasoningChunks += 1;
      // Emptied, never deleted: the host requires data.stream to stay an array.
    }
    data.stream = [];
    // Only a final attempt carries reasoning payloads as event-level fields; an
    // assistant/message keeps its own reasoning fields untouched.
    if (clone.type === 'assistant/attempt') {
      for (const key of ['reasoning-chunks', 'reasoningChunks', 'reasoning_chunks']) {
        if (!Object.hasOwn(data, key)) continue;
        counts.omitted.reasoningChunks += 1;
        counts.omittedBytes.reasoningChunks += byteLength(data[key]);
        delete data[key];
      }
    }
  }

  if (clone.type === 'system/message') {
    const message = clone.data?.message;
    if (message && Array.isArray(message.content) && message.content.length) {
      const body = Buffer.from(JSON.stringify(message.content), 'utf8');
      if (body.length >= limit.sharedBytes) {
        const hash = sha(body);
        message.content = { [REF.shared]: hash, kind: 'system.message.content', bytes: body.length };
        shared.push({ hash, kind: 'system.message.content', bytes: body.length, body: body.toString('utf8') });
        counts.shared.systemMessage += 1;
      }
    }
  }

  if (clone.type === 'request/header') {
    const header = clone.data?.header;
    if (header && Array.isArray(header.tools) && header.tools.length) {
      const body = Buffer.from(JSON.stringify(header.tools), 'utf8');
      if (body.length >= limit.sharedBytes) {
        const hash = sha(body);
        header.tools = { [REF.shared]: hash, kind: 'request.header.tools', bytes: body.length };
        shared.push({ hash, kind: 'request.header.tools', bytes: body.length, body: body.toString('utf8') });
        counts.shared.requestTools += 1;
      }
    }
  }

  return { event: clone, counts, shared };
}

/** Manifest counter block for a fresh session archive. */
export function emptyManifestCounts() {
  const counts = emptyCounts();
  return {
    omittedByClass: counts.omitted,
    omittedBytesByClass: counts.omittedBytes,
    truncatedByClass: counts.truncated,
    shared: counts.shared,
  };
}

export function addCounts(target, counts) {
  for (const [kind, value] of Object.entries(counts.omitted)) target.omittedByClass[kind] = (target.omittedByClass[kind] ?? 0) + value;
  for (const [kind, value] of Object.entries(counts.omittedBytes)) target.omittedBytesByClass[kind] = (target.omittedBytesByClass[kind] ?? 0) + value;
  target.truncatedByClass.ptcContent.events += counts.truncated.ptcContent.events;
  target.truncatedByClass.ptcContent.bytes += counts.truncated.ptcContent.bytes;
  target.truncatedByClass.ptcContent.originalBytes += counts.truncated.ptcContent.originalBytes;
  target.shared.systemMessage += counts.shared.systemMessage;
  target.shared.requestTools += counts.shared.requestTools;
  return target;
}

/**
 * Inverse of the reductions above. References resolve only against the archive's
 * own content-addressed store, so look-alike content is never resolved (and was
 * escaped on the way in, so it round-trips unchanged).
 *
 * @param {object} event stored event
 * @param {{shared?: {get: Function}, blobs?: {get: Function}}} store
 */
export function expandEvent(event, store = {}) {
  const resolve = (hash, what) => {
    if (!isHash(hash)) {
      const error = Error('raw-layer: ' + what + ' reference is not a sha256 hash');
      error.code = 'RAW_BAD_REFERENCE';
      throw error;
    }
    const body = (typeof store[what] === 'function' ? store[what](hash) : undefined)
      ?? store.shared?.get?.(hash) ?? store.blobs?.get?.(hash);
    if (body === undefined) {
      const error = Error('raw-layer: missing ' + what + ' ' + hash);
      error.code = what === 'blob' ? 'RAW_MISSING_BLOB' : 'RAW_MISSING_SHARED';
      error.hash = hash;
      throw error;
    }
    return typeof body === 'string' ? body : body.toString('utf8');
  };
  const walk = value => {
    if (Array.isArray(value)) return value.map(walk);
    if (!isPlainObject(value)) return value;
    const out = Object.create(null);
    for (const [key, inner] of Object.entries(value)) {
      // Restore-side markers carry accounting only; a restored event never
      // contains them, so the log the host reads stays plain.
      if (key === REF.cut) continue;
      if (key.startsWith(ESCAPE_PREFIX)) { out[key.slice(ESCAPE_PREFIX.length)] = walk(inner); continue; }
      if (key === REF.blob) return resolve(inner, 'blob');
      if (key === REF.shared) {
        const body = resolve(inner, 'shared');
        let parsed;
        try { parsed = JSON.parse(body); } catch (error) {
          const bad = Error('raw-layer: shared payload ' + inner + ' is not valid JSON');
          bad.code = 'RAW_BAD_SHARED_PAYLOAD';
          throw bad;
        }
        return walk(parsed);
      }
      out[key] = walk(inner);
    }
    return { ...out };
  };
  return walk(event);
}
