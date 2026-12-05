/**
 * raw-layer.js — HarnMem lossless PTC archive, schema harnmem-raw/v3 (r2r3.11b).
 *
 * One write path (appendEvents/appendSession) is shared by the mount hook and
 * the CLI sweep, so an archive can never be written two different ways. The
 * lossy reductions live in denoise.js and are applied here exactly once per
 * genuinely new event; a replay or a re-sweep leaves both the log and the
 * counters untouched.
 *
 * Compatibility contract with the rest of the stack:
 *  - readSession reads v1 archives too (legacy: true) and expands them fully;
 *    it also reports the legacy watermark (watermark.lastSeq/sourceEvents) so
 *    the migration subgroup can carry history forward.
 *  - appendEvents/appendSession refuse a v1 archive BEFORE creating or writing
 *    anything, with code RAW_ARCHIVE_LEGACY. This module never rewrites an
 *    archive in place: migration has exactly one entry point, in the migration
 *    subgroup, and it consumes this module's API.
 *  - restoreSession emits the shape the real host accepts: a one-line session
 *    header (type/version/id/createdAt/isSeeded/delegationDepth, never inventing
 *    a delegation depth that no evidence backs) followed by events whose seq is
 *    contiguous from 0 and whose cross references (sourceEventSeqs, title
 *    messageSeqs, surfaceOp ranges, data.throughSeq) were rewired through the
 *    same from->to map that seq-map.json records.
 *  - Restore never overwrites: every output file is created with O_EXCL (wx).
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, appendFile, stat, copyFile, rename, rm, open, readdir, mkdtemp, lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import {
  SCHEMA, LIMITS, REF, denoiseEvent, expandEvent, emptyManifestCounts, addCounts, cutUtf8, isHash,
} from './denoise.js';

import { ensureRawReady } from './raw-recovery.mjs';
import { redactRaw } from './redaction.js';

export { SCHEMA, LIMITS, cutUtf8 };

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const line = value => JSON.stringify(value) + '\n';
const OMIT = /^(heartbeat|progress|telemetry|usage\/heartbeat|agent\/progress)$/i;
const BLOB_MIN = 64 * 1024;
const BLOB = REF.blob;
const SHARED_SCHEMA = 'harnmem-raw/shared/v1';
const LEGACY_SCHEMA = 'harnmem-raw/v1';

/** Header keys the real host validates on the first frame. */
const HEADER_REQUIRED = ['type', 'version', 'id', 'createdAt', 'isSeeded'];
const LEGACY_DICTIONARY = '$rawDictionary';

function fail(code, message, extra) {
  const error = Error(message);
  error.code = code;
  if (extra) Object.assign(error, extra);
  return error;
}

/** Decompress a log made of concatenated zstd frames (any frame count, any size). */
export function decodeFrames(buffer, budget) {
  const frames = [];
  for (let pos = 0; pos < buffer.length;) {
    const decode = budget?.decodeOptions();
    let frame;
    try { frame = zstdDecompressSync(buffer.subarray(pos), {info:true, ...decode}); }
    catch (error) { budget?.failedDecode(); throw error; }
    const {buffer:bytes, engine} = frame;
    budget?.decoded(bytes.length);
    if (!engine.bytesWritten) throw Error('invalid zstd frame');
    frames.push(bytes);
    pos += engine.bytesWritten;
  }
  return frames;
}

export function parseRecords(buffer, budget) {
  return decodeFrames(buffer, budget).flatMap(frame =>
    frame.toString('utf8').split('\n').filter(Boolean).map(row => JSON.parse(row)));
}

const optional = async (operation, fallback) => {
  try { return await operation; } catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
};

async function saveJSON(file, data) {
  const temp = file + '.' + process.pid + '.' + Math.random().toString(16).slice(2) + '.tmp';
  try { await writeFile(temp, JSON.stringify(data)); await rename(temp, file); } finally { await rm(temp, { force: true }); }
}

/** Create a file only if it does not exist yet; never clobbers a previous output. */
async function writeExclusive(file, bytes) {
  await mkdir(dirname(file), { recursive: true });
  const handle = await open(file, 'wx');
  try { await handle.writeFile(bytes); } finally { await handle.close(); }
}

const sessionDir = (root, project, sessionId) => join(root, project, sessionId);
const sharedDir = (root, project) => join(root, project, 'shared');

/* ------------------------------------------------------------------ blobs */

function pushBlobs(event, blobs) {
  const walk = value => {
    if (typeof value === 'string' && Buffer.byteLength(value) >= BLOB_MIN && value.isWellFormed()) {
      const bytes = Buffer.from(value, 'utf8');
      const hash = sha(bytes);
      blobs.set(hash, bytes);
      return { [BLOB]: hash, encoding: 'utf8' };
    }
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object') {
      const copy = Object.create(null);
      for (const [key, inner] of Object.entries(value)) copy[key] = walk(inner);
      return copy;
    }
    return value;
  };
  return walk(event);
}

function blobRefs(rows) {
  const hashes = new Set();
  const walk = value => {
    if (Array.isArray(value)) { value.forEach(walk); return; }
    if (value && typeof value === 'object') {
      if (Object.hasOwn(value, BLOB)) hashes.add(value[BLOB]);
      else Object.values(value).forEach(walk);
    }
  };
  rows.forEach(walk);
  return hashes;
}

async function writeBlob(dir, hash, bytes) {
  const file = join(dir, 'blobs', hash.slice(0, 2), hash);

  // Concurrent writers of the same content hash race on wx; the loser only has
  // to confirm the winner produced the same bytes.
  try {
    await writeExclusive(file, bytes);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const existing = await readFile(file);
    if (sha(existing) !== hash) throw fail('RAW_BLOB_CORRUPT', 'raw-layer: blob ' + hash + ' does not match its content address', { hash });
  }
}

/* ----------------------------------------------------------- shared store */

async function readSharedIndex(root, project, initialize = false, read = readFile) {
  const file = join(sharedDir(root, project), 'index.json');
  const body = await optional(read(file, 'utf8'), null);
  if (body === null) {
    if (initialize && (await readdir(sharedDir(root, project))).every(name => name === '.index.lock')) return { schema: SHARED_SCHEMA, entries: {} };
    throw fail('RAW_SHARED_INDEX_MISSING', 'raw-layer: missing shared/index.json');
  }
  let parsed;
  try { parsed = JSON.parse(body); } catch (error) {
    throw fail('RAW_SHARED_INDEX_CORRUPT', 'raw-layer: shared/index.json is not valid JSON');
  }
  if (parsed?.schema !== SHARED_SCHEMA || !parsed.entries || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries) || Object.entries(parsed.entries).some(([hash, entry]) => !isHash(hash) || !Number.isSafeInteger(entry?.bytes) || entry.bytes < 0 || !Number.isSafeInteger(entry.refs) || entry.refs < 1)) {
    throw fail('RAW_SHARED_INDEX_CORRUPT', 'raw-layer: shared/index.json has no entries map');
  }
  return parsed;
}

async function writeSharedPayload(root, project, payload) {
  const file = join(sharedDir(root, project), payload.hash.slice(0, 2), payload.hash + '.json');
  const verify = async () => {
    const existing = await readFile(file);
    if (sha(existing) !== payload.hash) {
      throw fail('RAW_SHARED_CORRUPT', 'raw-layer: shared payload ' + payload.hash + ' does not match its content address', { hash: payload.hash });
    }
    return false;
  };
  if (await optional(stat(file), null)) return verify();
  try { await writeExclusive(file, payload.body); } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return verify();
  }
  return true;
}

async function recordShared(root, project, shared, sessionId) {
  if (!shared.length) return 0;
  const dir = sharedDir(root, project), lock = join(dir, '.index.lock');
  await mkdir(dir, { recursive: true });
  const deadline = Date.now() + 15000;
  for (;;) {
    try { await mkdir(lock); break; } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (Date.now() >= deadline) throw fail('RAW_SHARED_INDEX_BUSY', 'raw-layer: shared index is locked');
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  try {
    const index = await readSharedIndex(root, project, true);
    let written = 0;
    const now = new Date().toISOString();
    for (const payload of shared) {
      let entry = index.entries[payload.hash];
      const file = join(dir, payload.hash.slice(0, 2), payload.hash + '.json');
      const exists = !!await optional(stat(file), null);
      if (!!entry !== exists || (entry && entry.bytes !== payload.bytes)) throw fail('RAW_SHARED_INDEX_CORRUPT', 'raw-layer: shared index does not match payload ' + payload.hash);
      if (await writeSharedPayload(root, project, payload)) written++;
      entry ??= index.entries[payload.hash] = { kind: payload.kind, bytes: payload.bytes, refs: 0, firstSession: sessionId, firstSeen: now };
      entry.refs++;
      entry.updatedAt = now;
    }
    await saveJSON(join(dir, 'index.json'), index);
    return written;
  } finally { await rm(lock, { recursive: true }); }
}

function collectShared(rows) {
  const hashes = new Set();
  const walk = value => {
    if (Array.isArray(value)) { value.forEach(walk); return; }
    if (value && typeof value === 'object') {
      if (Object.hasOwn(value, REF.shared)) hashes.add(value[REF.shared]);
      else Object.values(value).forEach(walk);
    }
  };
  rows.forEach(walk);
  return hashes;
}

async function loadStore(root, project, dir, rows, read = readFile) {
  const shared = new Map(), blobs = new Map();
  const hashes = collectShared(rows);
  const index = hashes.size ? await readSharedIndex(root, project, false, read) : null;
  for (const hash of hashes) {
    if (!isHash(hash)) throw fail('RAW_BAD_REFERENCE', 'raw-layer: shared reference is not a sha256 hash', { hash });
    const file = join(sharedDir(root, project), hash.slice(0, 2), hash + '.json');
    const body = await optional(read(file), null);
    if (body === null) throw fail('RAW_MISSING_SHARED', 'raw-layer: missing shared payload ' + hash, { hash });
    // Read-side verification: a payload is usable only while it still hashes to
    // the name it was stored under.
    if (sha(body) !== hash) {
      throw fail('RAW_SHARED_CORRUPT', 'raw-layer: shared payload ' + hash + ' does not match its content address', { hash });
    }
    if (index.entries[hash]?.bytes !== Buffer.byteLength(body)) throw fail('RAW_SHARED_INDEX_CORRUPT', 'raw-layer: shared index missing or inconsistent for ' + hash);
    shared.set(hash, body.toString('utf8'));
  }
  for (const hash of blobRefs(rows)) {
    if (!isHash(hash)) throw fail('RAW_BAD_REFERENCE', 'raw-layer: blob reference is not a sha256 hash', { hash });
    const body = await optional(read(join(dir, 'blobs', hash.slice(0, 2), hash)), null);
    if (body === null) throw fail('RAW_MISSING_BLOB', 'raw-layer: missing blob ' + hash, { hash });
    if (sha(body) !== hash) throw fail('RAW_BLOB_CORRUPT', 'raw-layer: blob ' + hash + ' does not match its content address', { hash });
    blobs.set(hash, body);
  }
  return { shared: { get: hash => shared.get(hash) }, blobs: { get: hash => blobs.get(hash) } };
}

/* ---------------------------------------------------------------- writing */

function incompatible(schema) {
  return schema === 'harnmem-raw/v2' ? fail('RAW_LOSSY_V2', 'raw-layer: v2 may already lack PTC tails and metadata; rebuild v3 from v1 or original DSH, not from lossy v2') : fail('RAW_UNKNOWN_SCHEMA', 'raw-layer: unsupported raw archive schema');
}
function legacyRefusal(dir) {
  const shown = dir.split('\\').join('/');
  return fail('RAW_ARCHIVE_LEGACY',
    'raw-layer: ' + shown + ' is a harnmem-raw/v1 archive; run the migration subgroup entry point before writing (nothing was written)');
}

/**
 * Append events. An empty event list is accepted and only refreshes the snapshot
 * (header/watermark): a session can legitimately be archived with no events.
 */
async function append({ root, project, sessionId, header, events, sensitive, sourceBytes, empty, sourceEvents, lastSeq: inheritedLast }) {
  const rows = Array.isArray(events) ? events : [];
  header = redactRaw(header);
  if (!rows.length && !empty && !header) throw Error('append requires events, a header, or empty:true');
  const dir = sessionDir(root, project, sessionId);
  const eventFile = join(dir, 'events.jsonl.zst');
  const manifestFile = join(dir, 'manifest.json');
  const prior = JSON.parse(await optional(readFile(manifestFile, 'utf8'), 'null'));
  // A v1 archive is refused before anything is created on disk, so no archive
  // can become a v1/v2 hybrid or mix two accounting rules.
  if (prior && prior.schema !== SCHEMA) {
    if (prior.schema === LEGACY_SCHEMA) throw legacyRefusal(dir);
    throw incompatible(prior.schema);
  }
  if (!prior && await optional(stat(eventFile), null)) throw fail('RAW_ARCHIVE_INCOMPLETE', 'raw-layer: event data without schema manifest');
  await mkdir(dir, { recursive: true });
  const size = (await optional(stat(eventFile), null))?.size ?? 0;
  if (!size && prior?.storedEvents) throw Error('archived events missing');

  // Watermark before this batch: an event at or below it was already accounted
  // for (stored or deliberately omitted), so a replay must not count it again.
  const priorLast = prior?.lastSeq ?? -1;
  let last = priorLast;
  const check = sourceBytes !== undefined || size !== (prior?.eventBytes ?? 0)
    || rows.some(event => Number.isSafeInteger(event?.seq) && event.seq <= last);
  const existing = check && size ? parseRecords(await readFile(eventFile)) : [];
  if (check) last = existing.reduce((value, event) => Math.max(value, event.seq ?? -1), last);
  const stored = new Map(existing.map(event => [event.seq, JSON.stringify(event)]));

  const ordered = rows.slice().sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  const counts = emptyManifestCounts();
  const blobs = new Map(), sharedBodies = [], added = [], seenInBatch = new Set();

  for (const event of ordered) {
    if (!Number.isSafeInteger(event?.seq)) continue;
    if (seenInBatch.has(event.seq)) continue;
    seenInBatch.add(event.seq);
    last = Math.max(last, event.seq);
    if (OMIT.test(event.type ?? '')) {
      // An omitted event never reaches the log, but it still advances lastSeq so
      // a later sweep sees the archive as current instead of backfilling it.
      if (event.seq > priorLast) {
        counts.omittedByClass.event += 1;
        counts.omittedBytesByClass.event += Buffer.byteLength(JSON.stringify(event));
      }
      continue;
    }
    const reduced = denoiseEvent(event, LIMITS);
    const row = pushBlobs(reduced.event, blobs);
    const serialized = JSON.stringify(row);
    const previous = stored.get(event.seq);
    if (previous !== undefined) {
      if (previous !== serialized) throw fail('RAW_SEQ_CONFLICT', 'seq conflict ' + event.seq, { seq: event.seq });
      continue;
    }
    stored.set(event.seq, serialized);
    addCounts(counts, reduced.counts);
    for (const payload of reduced.shared) sharedBodies.push(payload);
    added.push(row);
  }

  if (check && existing.length) await loadStore(root, project, dir, existing);
  for (const [hash, bytes] of blobs) await writeBlob(dir, hash, bytes);
  const sharedWritten = await recordShared(root, project, sharedBodies, sessionId);

  const frame = added.length ? zstdCompressSync(Buffer.from(added.map(line).join(''))) : Buffer.alloc(0);
  if (frame.length || !size) await appendFile(eventFile, frame);

  // Only the deltas computed above are added to the prior counters, so a replay
  // that adds nothing cannot inflate the manifest.
  const omittedByClass = { ...counts.omittedByClass };
  const omittedBytesByClass = { ...counts.omittedBytesByClass };
  const truncatedByClass = { ptcContent: { ...counts.truncatedByClass.ptcContent } };
  const shared = { ...counts.shared };
  if (prior) {
    for (const key of Object.keys(omittedByClass)) omittedByClass[key] += prior.omittedByClass?.[key] ?? 0;
    for (const key of Object.keys(omittedBytesByClass)) omittedBytesByClass[key] += prior.omittedBytesByClass?.[key] ?? 0;
    for (const key of Object.keys(truncatedByClass.ptcContent)) truncatedByClass.ptcContent[key] += prior.truncatedByClass?.ptcContent?.[key] ?? 0;
    shared.systemMessage += prior.shared?.systemMessage ?? 0;
    shared.requestTools += prior.shared?.requestTools ?? 0;
  }
  const omitted = Object.values(omittedByClass).reduce((sum, value) => sum + value, 0);
  const storedEvents = (check ? existing.length : prior?.storedEvents ?? 0) + added.length;
  // Source-side water level: every source event is either stored or was dropped
  // whole (omittedByClass.event). Field-level reductions are not events and are
  // never counted here. A migrated archive can pass its inherited level
  // explicitly, and an existing level is never lowered.
  const sourceLevel = Math.max(
    storedEvents + omittedByClass.event,
    Number.isSafeInteger(sourceEvents) ? sourceEvents : 0,
    (prior?.sourceEvents ?? 0) + added.length + counts.omittedByClass.event,
  );
  const manifest = {
    ...prior,
    schema: SCHEMA,
    project,
    sessionId,
    header: prior?.header ?? header,
    sensitive: prior?.sensitive === true || sensitive === true || header?.sensitive === true,
    lastSeq: Math.max(last, Number.isSafeInteger(inheritedLast) ? inheritedLast : -1),
    eventBytes: size + frame.length,
    storedEvents,
    sourceEvents: sourceLevel,
    omitted,
    omittedByClass,
    omittedBytesByClass,
    truncatedByClass,
    shared,
    codec: { name: 'denoise', module: 'denoise.js', schema: SCHEMA, limits: { ...LIMITS } },
    updatedAt: new Date().toISOString(),
  };
  if (sourceBytes !== undefined) manifest.sourceBytes = sourceBytes;
  await saveJSON(manifestFile, manifest);
  return { manifest, added: added.length, sourceBytes, storedBytes: manifest.eventBytes, sharedWritten };
}

export async function appendEvents(options) { await ensureRawReady(options.root); return append(options); }

/**
 * Archive a whole v4 session log (header line + events).
 * @returns {Promise<object>} the append result; a header-only log appends 0 events.
 */
export async function appendSession(options) {
  await ensureRawReady(options.root);
  const source = await readFile(options.sourcePath);
  const [header, ...events] = parseRecords(source);
  if (!header) throw Error('session log has no header');
  // A v4 session log is cumulative, so its event count is the source-side level.
  return append({ ...options, header, events, sourceBytes: source.length, sourceEvents: events.length, empty: true });
}

/* ---------------------------------------------------------------- reading */

/** Read a v1 archive without writing: full events plus the history watermark. */
export async function readLegacySession({ root, project, sessionId }) {
  await ensureRawReady(root);
  const dir = sessionDir(root, project, sessionId);
  const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
  if (manifest.schema !== LEGACY_SCHEMA) {
    throw fail('RAW_NOT_LEGACY', 'raw-layer: archive is ' + manifest.schema + ', not ' + LEGACY_SCHEMA, { schema: manifest.schema });
  }
  return readLegacy(dir, manifest);
}

async function readLegacy(dir, manifest, read = readFile, budget) {
  const dictionary = JSON.parse(await optional(read(join(dir, 'dictionary.json'), 'utf8'), '{}'));
  const rows = parseRecords(await read(join(dir, 'events.jsonl.zst')), budget);
  for (const row of rows) {
    if (/^(system\/prompt|tools?\/register)$/.test(row.type) && row.data && Object.hasOwn(row.data, LEGACY_DICTIONARY)) {
      const hash = row.data[LEGACY_DICTIONARY];
      if (!Object.hasOwn(dictionary, hash)) throw fail('RAW_MISSING_SHARED', 'raw-layer: missing dictionary ' + hash);
      row.data = dictionary[hash];
    }
  }
  const blobs = new Map();
  for (const hash of blobRefs(rows)) {
    if (!isHash(hash)) throw fail('RAW_BAD_REFERENCE', 'raw-layer: invalid legacy blob hash');
    const bytes = await optional(read(join(dir, 'blobs', hash.slice(0, 2), hash)), null);
    if (!bytes) throw fail('RAW_MISSING_BLOB', 'raw-layer: missing blob ' + hash);
    if (sha(bytes) !== hash) throw fail('RAW_BLOB_CORRUPT', 'raw-layer: corrupt legacy blob ' + hash);
    blobs.set(hash, bytes.toString('utf8'));
  }
  const walk = value => Array.isArray(value) ? value.map(walk) : value && typeof value === 'object'
    ? Object.hasOwn(value, BLOB) ? blobs.get(value[BLOB]) : Object.fromEntries(Object.entries(value).map(([k,v]) => [k, walk(v)])) : value;
  const events = rows.map(row => redactRaw(walk(row)));
  manifest = redactRaw(manifest);
  // In original v1 omitted was strictly whole events. Classified manifests
  // instead expose the whole-event component explicitly.
  const omitted = manifest.omittedByClass?.event ?? manifest.omitted ?? 0;
  const sourceEvents = manifest.sourceEvents ?? (manifest.storedEvents ?? events.length) + omitted;
  return {
    manifest: { ...manifest, sourceEvents },
    header: manifest.header,
    events,
    schema: manifest.schema,
    legacy: true,
    // History the v2 side cannot recompute: how far the v1 log ever got.
    watermark: {
      lastSeq: manifest.lastSeq ?? (events.length ? Math.max(...events.map(event => event.seq ?? -1)) : -1),
      sourceEvents,
      storedEvents: manifest.storedEvents ?? events.length,
      omitted,
    },
  };
}

// Search projects two event types. Inline v3 messages are already plain JSON. Only
// storage markers (or Unicode escapes which can spell a marker) need restoration.
// Resolve referenced message payloads with the same integrity checks as full reads.
async function readMessages(root, project, dir, buffer, read, budget) {
  const events = [], encoded = [], positions = [];
  for (const frame of decodeFrames(buffer, budget)) {
    for (const line of frame.toString('utf8').split('\n')) {
      if (!line) continue;
      const row = JSON.parse(line);
      if (row.type !== 'user/message' && row.type !== 'assistant/message') continue;
      if (line.includes('$raw') || line.includes('\\u')) {
        encoded.push(row);
        positions.push(events.length);
      }
      events.push(row);
    }
  }
  if (encoded.length) {
    const store = await loadStore(root, project, dir, encoded, read);
    for (let i = 0; i < encoded.length; ++i) events[positions[i]] = expandEvent(encoded[i], store);
  }
  return events;
}

export async function readSession({ root, project, sessionId, read = readFile, messagesOnly = false, readOnly = false, budget }) {
  if (!readOnly) await ensureRawReady(root);
  const dir = sessionDir(root, project, sessionId);
  const manifest = JSON.parse(await read(join(dir, 'manifest.json'), 'utf8'));
  if (manifest.schema === LEGACY_SCHEMA) return readLegacy(dir, manifest, read, budget);
  if (manifest.schema !== SCHEMA) {
    throw incompatible(manifest.schema);
  }
  let buffer = await read(join(dir, 'events.jsonl.zst'));
  if (messagesOnly) {
    const committedBytes = manifest.eventBytes;
    if (!Number.isSafeInteger(committedBytes) || committedBytes < 0 || committedBytes > buffer.length) throw fail('RAW_MANIFEST_WATERMARK', 'invalid eventBytes watermark');
    buffer = buffer.subarray(0, committedBytes);
    const events = (await readMessages(root, project, dir, buffer, read, budget))
      .filter(event => Number.isSafeInteger(event.seq) && event.seq <= manifest.lastSeq);
    return { manifest, header: manifest.header, events, schema: manifest.schema, legacy: false };
  }
  const rows = parseRecords(buffer);
  const store = await loadStore(root, project, dir, rows, read);
  const events = rows.map(row => expandEvent(row, store));
  return { manifest, header: manifest.header, events, schema: manifest.schema, legacy: false };
}

/* ---------------------------------------------------------------- restore */

/**
 * Header the real host will accept.
 *
 * `type` is always the session marker (the host needs it to recognise the
 * header line at all). `delegationDepth` is only filled when the archive is
 * missing it AND nothing marks the session as a subagent (origin/parentSession);
 * a subagent header without a depth is left missing on purpose so the caller
 * sees the gap instead of a silently invented 0.
 */
export function normalizeHeader(header = {}) {
  const out = { ...header };
  const patched = [];
  if (out.type !== 'session') { out.type = 'session'; patched.push('type'); }
  const subagent = out.origin === 'subagent' || out.parentSession !== undefined;
  if (out.delegationDepth === undefined && !subagent) {
    out.delegationDepth = 0;
    patched.push('delegationDepth');
  }
  const missing = HEADER_REQUIRED.filter(key => out[key] === undefined);
  return { header: out, patched, missing, subagent, depthGap: out.delegationDepth === undefined };
}

/**
 * Rewrite every "points at an earlier event" coordinate through `forward`.
 * The four carriers are sourceEventSeqs, session/title data.messageSeqs,
 * surfaceOp.startSeq/endSeq and data.throughSeq.
 */
function remapReferences(event, forward) {
  let touched = 0;
  const mapRef = ref => {
    if (!forward.has(ref)) throw fail('RAW_DANGLING_SEQ', 'raw-layer: cannot remap source seq ' + ref);
    touched++;
    return forward.get(ref);
  };
  if (Array.isArray(event.sourceEventSeqs)) event.sourceEventSeqs = event.sourceEventSeqs.map(ref =>
    Array.isArray(ref) && ref.length === 2 ? ref.map(mapRef) : mapRef(ref));
  if (event.type === 'session/title' && Array.isArray(event.data?.messageSeqs)) event.data.messageSeqs = event.data.messageSeqs.map(mapRef);
  if (typeof event.data?.throughSeq === 'number') event.data.throughSeq = mapRef(event.data.throughSeq);
  if (event.surfaceOp && typeof event.surfaceOp === 'object') {
    for (const key of ['startSeq', 'endSeq']) if (typeof event.surfaceOp[key] === 'number') event.surfaceOp[key] = mapRef(event.surfaceOp[key]);
  }
  return touched;
}

/**
 * Write a session.v4.jsonl.zstd the real host loads and projects with no
 * post-processing. Never overwrites: O_EXCL on every file it writes.
 */
export async function restoreSession({ root, project, sessionId, toDir }) {
  const archive = await readSession({ root, project, sessionId });
  if (!archive.header || typeof archive.header !== 'object') throw fail('RAW_NO_HEADER', 'raw-layer: archive has no header');
  const normalized = normalizeHeader(archive.header);
  const out = join(toDir, sessionId);
  const file = join(out, 'session.v4.jsonl.zstd');
  const existsError = () => fail('RAW_RESTORE_EXISTS', 'raw-layer: destination already exists; restore never overwrites', { file });
  if (await optional(lstat(out), null)) throw existsError();

  // The harness asserts seq === cursor + index, i.e. a log that starts at 0 with
  // no holes. Omitted events and sweeps that begin mid-session both break that,
  // so the restored log is renumbered instead of failing at load time.
  const ordered = archive.events.slice().sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  const contiguous = ordered.every((event, index) => event.seq === index);
  const forward = contiguous ? null : new Map(ordered.map((event, index) => [event.seq, index]));
  if (forward && (forward.size !== ordered.length || ordered.some(row => !Number.isSafeInteger(row.seq) || row.seq < 0))) throw fail('RAW_BAD_SEQ', 'raw-layer: invalid or duplicate source seq');
  let refRemapped = 0;
  const rows = ordered.map((event, index) => {
    if (contiguous) return event;
    refRemapped += remapReferences(event, forward);
    return { ...event, seq: index };
  });

  // Same framing rule as the harness: the header is exactly one line in its own
  // frame, then event frames of at most 1 MiB split on line boundaries.
  const frames = [zstdCompressSync(Buffer.from(line(normalized.header)))];
  let chunks = [], size = 0;
  for (const row of rows) {
    const bytes = Buffer.from(line(row));
    if (size + bytes.length > 1024 * 1024 && chunks.length) {
      frames.push(zstdCompressSync(Buffer.concat(chunks)));
      chunks = [];
      size = 0;
    }
    chunks.push(bytes);
    size += bytes.length;
  }
  if (chunks.length) frames.push(zstdCompressSync(Buffer.concat(chunks)));
  await mkdir(toDir, { recursive: true });
  const stage = await mkdtemp(join(toDir, '.raw-restore-'));
  try {
    await writeExclusive(join(stage, 'session.v4.jsonl.zstd'), Buffer.concat(frames));
    if (!contiguous) await writeExclusive(join(stage, 'seq-map.json'), JSON.stringify({
      sessionId, renumbered: true, refsRemapped: refRemapped,
      mapping: ordered.map((event, index) => ({ from: event.seq, to: index })),
    }));
    await writeExclusive(join(stage, 'workspace-registration.json'), JSON.stringify({
      step: 'Register the session ID in the destination workspace storages/workspace.json sessionIds after review.',
      sessionId, renumbered: !contiguous,
    }));
    if (await optional(lstat(out), null)) throw existsError();
    try { await rename(stage, out); } catch (error) {
      if (await optional(lstat(out), null)) throw existsError();
      throw error;
    }
  } finally { await rm(stage, { recursive: true, force: true }); }
  return {
    file,
    events: rows.length,
    turns: new Set(rows.filter(event => event.type === 'turn/start').map(event => event.data?.turn)).size,
    frames: frames.length,
    renumbered: !contiguous,
    legacy: archive.legacy === true,
    headerPatched: normalized.patched,
    headerMissing: normalized.missing,
    delegationDepthGap: normalized.depthGap,
  };
}

/* ---------------------------------------------------------------- queries */

export async function locateEvidence({ root, project, sessionId, seq, noteArchives, budget }) {
  if (!noteArchives) return (await readSession({ root, project, sessionId })).events.find(e => e.seq === seq) ?? null;
  const key = JSON.stringify([project, sessionId]);
  if (!noteArchives.has(key)) noteArchives.set(key, readSession({ root, project, sessionId, messagesOnly: true, readOnly: true, read:budget?.read, budget })
    .then(({events}) => new Map(events.map(e => [e.seq, e]))));
  return (await noteArchives.get(key)).get(seq) ?? null;
}

export async function verifyArchive({ root, project, sessionId }) {
  const session = await readSession({ root, project, sessionId });
  const ordered = session.events.slice().sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  // gaps counts stored positions whose seq is not the 0-based position; the
  // first mismatch is where an omitted or missed event left its hole.
  const gaps = ordered.reduce((count, event, index) => (event.seq === index ? count : count + 1), 0);
  const firstGap = gaps === 0 ? null : ordered.findIndex((event, index) => event.seq !== index);
  const header = normalizeHeader(session.header);
  return {
    header: session.header,
    schema: session.schema,
    legacy: session.legacy === true,
    events: session.events.length,
    storedEvents: session.manifest.storedEvents,
    contiguous: gaps === 0,
    gaps,
    firstGap,
    turnStarts: session.events.filter(event => event.type === 'turn/start').length,
    turnEnds: session.events.filter(event => event.type === 'turn/end').length,
    sensitive: session.manifest.sensitive === true,
    omittedByClass: session.manifest.omittedByClass ?? null,
    truncatedByClass: session.manifest.truncatedByClass ?? null,
    shared: session.manifest.shared ?? null,
    headerGaps: header.missing,
    delegationDepthGap: header.depthGap,
  };
}

export async function copySample(source, dest) {
  await mkdir(dirname(dest), { recursive: true });
  await copyFile(source, dest);
}
