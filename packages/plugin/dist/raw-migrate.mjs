#!/usr/bin/env node
/**
 * raw-migrate.mjs — harnmem-raw v1 -> v3, whole tree, reversible (r2r3.11b).
 *
 * SCOPE. One thing only: take a raw ROOT whose sessions are harnmem-raw/v1 and
 * turn the whole tree into harnmem-raw/v3. Offline only: stop all writers first.
 * Backup, journal, root lock and parked/work trees live outside ROOT. No DSH
 * session store or unrelated legacy import is consulted.
 *
 * USAGE
 *   node raw-migrate.mjs check --root <RAW> --backup <DIR> [--json <FILE>]
 *   node raw-migrate.mjs apply --root <RAW> --backup <DIR> [--i-am-operating-production] [--json <FILE>]
 *   node raw-migrate.mjs undo  --root <RAW> --backup <DIR> [--i-am-operating-production] [--json <FILE>]
 *
 *   check  read-only. Gates plus a census of the source tree. Creates nothing.
 *   apply  backup -> verify -> stage v3 -> verify -> two renames -> verify.
 *   undo   verify the backup, refuse a target that changed after the migration,
 *          restore the original tree, keep the migrated tree aside.
 *
 * PATHS
 *   <root>    the raw root itself, e.g. C:\Users\me\.harnmem\raw
 *   <backup>  a private sibling directory that does NOT exist yet (or is
 *             empty). It receives a full copy of <root> and is the only thing
 *             undo trusts. Same volume as <root>, disjoint from it.
 *   <root>.raw-migrate.lock  exclusive per-root lock independent of backup
 *   <backup>.journal.json    run journal (outside both trees, so neither tree
 *                            ever holds a file the other does not)
 *
 * SAFETY MODEL
 *   - every path component from the volume down is lstat-ed; a symlink,
 *     junction or reparse point anywhere aborts with E_LINK before any write
 *   - the production root (<home>\.harnmem) needs --i-am-operating-production
 *   - the whole source tree is copied to <backup> and every file re-read and
 *     sha256-compared BEFORE the first byte of the target is touched
 *   - the v3 tree is built in a staging directory on the same volume and fully
 *     verified (per session: re-read, accounting, no fabricated seq, header and
 *     sensitivity preserved, event bodies equal up to the writer's reductions)
 *     BEFORE the swap, so the swap is two renames and nothing else
 *   - nothing unverified is ever deleted: the original tree stays on disk after
 *     apply as <root>.retired-<stamp>; the migrated tree stays after undo as
 *     <root>.v3-<stamp>
 *   - undo refuses with E_TARGET_DIRTY once anything wrote to the migrated tree
 *
 * EXIT CODES
 *   0 ok | 1 failed (verification/io) | 2 safety refusal | 3 production opt-in
 *   missing | 4 another run holds the lock | 5 the root is not a v1 tree
 *
 * ENV
 *   HARNMEM_RAW_MIGRATE_FAULT=crash-swap-a|crash-swap-b|crash-undo-a
 *   terminates the child at one rename boundary for fault tests only.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  mkdir, readdir, readFile, writeFile, copyFile, rename, rm, stat, lstat,
} from 'node:fs/promises';
import { dirname, join, resolve, parse, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import * as rawLayer from './raw-layer.js';
import {ensureRawReady} from './raw-recovery.mjs';

const V1 = 'harnmem-raw/v1';
const V3 = 'harnmem-raw/v3';

const FAULT = process.env.HARNMEM_RAW_MIGRATE_FAULT ?? '';

class Refusal extends Error {
  constructor(code, message, exit, extra) {
    super(message);
    this.code = code;
    this.exit = exit ?? 2;
    if (extra) Object.assign(this, extra);
  }
}
const refuse = (code, message, exit, extra) => new Refusal(code, message, exit, extra);
const fail = (code, message, extra) => {
  const error = new Error(message);
  error.code = code;
  error.exit = 1;
  if (extra) Object.assign(error, extra);
  return error;
};

/* ------------------------------------------------------------------ basics */

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const json = value => JSON.stringify(value);
const exists = async file => {
  try { return await lstat(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
};
const bytesOf = value => Buffer.byteLength(JSON.stringify(value), 'utf8');

function fault(point) {
  if (FAULT === 'crash-'+point) process.exit(91);
  if (FAULT === point) throw fail('E_FAULT', 'injected fault at ' + point, { injected: point });
}

/* ------------------------------------------------------------------- paths */

/** Refuse a path whose resolution crosses a symlink/junction anywhere. */
async function assertPlainPath(target, label) {
  const absolute = resolve(target);
  const base = parse(absolute).root;
  const parts = absolute.slice(base.length).split(sep).filter(Boolean);
  let current = base;
  for (const part of parts) {
    current = join(current, part);
    const info = await exists(current);
    if (!info) throw refuse('E_NOENT', label + ': missing path component ' + current, 2);
    if (info.isSymbolicLink()) throw refuse('E_LINK', label + ': symlink/junction in path at ' + current, 2);
  }
  return absolute;
}

/** Walk a tree without following links; any link inside it is fatal. */
async function walkTree(root) {
  const files = [];
  const dirs = [];
  const links = [];
  const visit = async (prefix) => {
    const entries = await readdir(join(root, prefix), { withFileTypes: true });
    for (const entry of entries) {
      const rel = prefix ? prefix + '/' + entry.name : entry.name;
      if (entry.isSymbolicLink()) { links.push(rel); continue; }
      if (entry.isDirectory()) { dirs.push(rel); await visit(rel); continue; }
      files.push(rel);
    }
  };
  await visit('');
  files.sort();
  dirs.sort();
  return { files, dirs, links };
}

async function hashTree(root) {
  const { files, dirs, links } = await walkTree(root);
  if (links.length) throw refuse('E_LINK', 'tree contains links: ' + links.slice(0, 5).join(', '), 2, { links });
  const hashes = new Map();
  let bytes = 0;
  for (const rel of files) {
    const body = await readFile(join(root, rel));
    bytes += body.length;
    hashes.set(rel, { size: body.length, sha256: sha256(body) });
  }
  for (const dir of dirs) hashes.set(dir+'/', {size:0, sha256:'directory'});
  return { files, dirs, hashes, bytes, count: files.length };
}

async function copyTree(source, destination) {
  const { files, dirs, links } = await walkTree(source);
  if (links.length) throw refuse('E_LINK', 'source tree contains links', 2);
  for (const dir of dirs) await mkdir(join(destination, dir), {recursive:true});
  let bytes = 0;
  for (const rel of files) {
    const body = await readFile(join(source, rel));
    await writeFile(join(destination, rel), body, {flag:'wx'});
    bytes += body.length;
  }
  return { count: files.length, bytes };
}

function diffHashes(left, right) {
  const missing = [], extra = [], changed = [];
  for (const [rel, value] of left) {
    const other = right.get(rel);
    if (!other) missing.push(rel);
    else if (other.sha256 !== value.sha256 || other.size !== value.size) changed.push(rel);
  }
  for (const rel of right.keys()) if (!left.has(rel)) extra.push(rel);
  return { missing, extra, changed, identical: !missing.length && !extra.length && !changed.length };
}

const overlaps = (a, b) => {
  const within = (base, child) => child === base || child.startsWith(base.endsWith(sep) ? base : base + sep);
  if (process.platform === 'win32') {a=a.toLowerCase();b=b.toLowerCase();}
  return within(a, b) || within(b, a);
};

/* -------------------------------------------------------------------- lock */

async function acquireLock(lockFile, payload) {
  await mkdir(dirname(lockFile), { recursive: true });
  const body = json({ ...payload, pid: process.pid, at: new Date().toISOString() });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await writeFile(lockFile, body, { flag: 'wx' });
      return { file: lockFile, taken: true };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      // Recovery owns dead-lock arbitration; never reclaim on a clock.
      try {await ensureRawReady(payload.root);}catch(e){if(e.code==='RAW_MIGRATING')throw refuse('E_LOCK','another run holds the root lock',4);throw e;}
      if(attempt===0)continue;
      const current={};
      throw refuse('E_LOCK', 'another run holds ' + lockFile + ' (pid ' + (current.pid ?? '?') + ', ' + (current.cmd ?? '?') + ')', 4, { lock: current });
    }
  }
  throw refuse('E_LOCK', 'could not take ' + lockFile, 4);
}

async function releaseLock(lock) {
  if (lock?.taken) await rm(lock.file, { force: true });
}

/* ----------------------------------------------------------------- journal */

async function readJournal(backup) {
  const info = await exists(backup + '.journal.json');
  if (!info) return null;
  return JSON.parse(await readFile(backup + '.journal.json', 'utf8'));
}

async function writeJournal(backup, journal) {
  const file = backup + '.journal.json';
  const temp = file + '.' + randomBytes(4).toString('hex') + '.tmp';
  await writeFile(temp, JSON.stringify(journal, null, 2));
  await rename(temp, file);
}

/* --------------------------------------------------------------- inventory */

async function inventory(root) {
  const projects = [];
  const sessions = [];
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) throw refuse('E_LINK', 'root contains a link: ' + entry.name, 2);
    if (!entry.isDirectory()) throw refuse('E_SHAPE', 'root contains a plain file: ' + entry.name, 2);
    if (entry.name === 'shared') { projects.push({ project: 'shared', sessions: 0, sharedOnly: true }); continue; }
    const inner = await readdir(join(root, entry.name), { withFileTypes: true });
    let count = 0;
    for (const item of inner) {
      if (item.isSymbolicLink()) throw refuse('E_LINK', 'project contains a link: ' + entry.name + '/' + item.name, 2);
      if (!item.isDirectory()) throw refuse('E_SHAPE', 'project ' + entry.name + ' has a plain file: ' + item.name, 2);
      const marker = await exists(join(root, entry.name, item.name, 'manifest.json'));
      if (!marker?.isFile()) throw refuse('E_SHAPE', 'session ' + entry.name + '/' + item.name + ' has no manifest.json', 2);
      const manifest = JSON.parse(await readFile(join(root, entry.name, item.name, 'manifest.json'), 'utf8'));
      sessions.push({ project: entry.name, sessionId: item.name, manifest });
      count += 1;
    }
    projects.push({ project: entry.name, sessions: count });
  }
  return { projects, sessions };
}

function schemas(sessions) {
  const out = {};
  for (const session of sessions) {
    const key = session.manifest.schema ?? '(none)';
    out[key] = (out[key] ?? 0) + 1;
  }
  return out;
}

/** Per-event census, exactly as the writer's own reader expands it. */
async function census(root, sessions, { expand = true } = {}) {
  const byClass = {};
  const perSession = [];
  let events = 0;
  let uncompressed = 0;
  const failed = [];
  for (const session of sessions) {
    if ((session.manifest.schema ?? '') !== V1) continue;
    let archive;
    try {
      archive = await rawLayer.readSession({ root, project: session.project, sessionId: session.sessionId });
    } catch (error) {
      failed.push({ project: session.project, sessionId: session.sessionId, code: error.code ?? 'E_READ', message: String(error.message).slice(0, 200) });
      continue;
    }
    let bytes = 0;
    const bucketRow = {};
    for (const event of archive.events) {
      const type = typeof event?.type === 'string' ? event.type : '(untyped)';
      const size = bytesOf(event);
      bytes += size;
      const bucket = byClass[type] ?? (byClass[type] = { events: 0, bytes: 0 });
      bucket.events += 1;
      bucket.bytes += size;
      const own = bucketRow[type] ?? (bucketRow[type] = { events: 0, bytes: 0 });
      own.events += 1;
      own.bytes += size;
    }
    events += archive.events.length;
    uncompressed += bytes;
    perSession.push({ project: session.project, sessionId: session.sessionId, events: archive.events.length, bytes, byClass: bucketRow });
  }
  return { byClass, perSession, events, uncompressedBytes: uncompressed, failedReads: failed };
}

/* --------------------------------------------------------------- migration */

const REF_CUT = '$rawCut';
const REF_META = '$rawMeta';


/**
 * null when the stored event is equivalent to the source; otherwise why not.
 * Only the reductions denoise.js documents are allowed to pass.
 */
function diffAllowed(original, migrated) {
  if (!original) return 'event exists in the target but not in the source';
  // The v1 reader already applied the canonical redaction once. Do not mask
  // the comparison again: a second pass changing text would conceal data loss.
  const left = JSON.parse(json(original));
  const right = JSON.parse(json(migrated));
  if (left.type !== right.type) return 'type changed';
  if (left.seq !== right.seq) return 'seq changed';
  if (left.type === 'assistant/message' || left.type === 'assistant/attempt') {
    left.data ??= {};
    {
      if (!Array.isArray(right.data?.stream) || right.data.stream.length) return 'stream was not reduced';
      left.data.stream = [];
    }
    // Only an assistant/attempt carries reasoning payloads as event-level data
    // fields; denoise deletes them outright (an assistant/message keeps its own).
    if (left.type === 'assistant/attempt' && left.data && typeof left.data === 'object') {
      for (const key of ['reasoning-chunks', 'reasoningChunks', 'reasoning_chunks']) {
        if (!Object.hasOwn(left.data, key)) continue;
        if (right.data && Object.hasOwn(right.data, key)) return 'data.' + key + ' survived the reduction';
        delete left.data[key];
      }
    }
  }
  // V3 retains all PTC arguments, content and meta after common redaction.
  const leftJson = json(left), rightJson = json(right);
  if (leftJson === rightJson) {

    return null;
  }
  return 'event body differs beyond the allowed reductions at ' + firstDiff(left, right, '') + ' (type ' + left.type + ')';
}
/** Deepest path where two JSON values differ, for actionable error messages. */
function firstDiff(a, b, path) {
  const here = path || '$';
  if (a === b) return null;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return here + '.length (' + a.length + ' vs ' + b.length + ')';
    for (let index = 0; index < a.length; index += 1) {
      const found = firstDiff(a[index], b[index], here + '[' + index + ']');
      if (found) return found;
    }
    return null;
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of keys) {
      if (!Object.hasOwn(a, key)) return here + '.' + key + ' (added)';
      if (!Object.hasOwn(b, key)) return here + '.' + key + ' (removed)';
      const found = firstDiff(a[key], b[key], here + '.' + key);
      if (found) return found;
    }
    return null;
  }
  return here + ' (' + String(a).slice(0, 40) + ' vs ' + String(b).slice(0, 40) + ')';
}


/**
 * Migrate one v1 session into the staging root through the writer's public API
 * and prove the result. Throws if anything is missing, invented or reordered.
 */
async function migrateSession({ sourceRoot, stagingRoot, session }) {
  const { project, sessionId, manifest } = session;
  const archive = await rawLayer.readSession({ root: sourceRoot, project, sessionId });
  const events = archive.events;
  const before = { events: events.length, bytes: 0 };
  for (const event of events) before.bytes += bytesOf(event);

  // v1 watermarks. manifest.omitted in a v1 archive counts whole events the
  // writer's own filter dropped; sourceEvents is the source-side water level and
  // lastSeq the highest seq ever archived. None of them can be recomputed from
  // the v1 log, so they are translated into v3 terms and handed over explicitly.
  const v1 = archive.watermark;
  if (v1.storedEvents !== events.length || !Number.isSafeInteger(v1.omitted) || v1.omitted < 0 ||
      v1.sourceEvents < events.length + v1.omitted) throw fail('E_ACCOUNT', sessionId + ': inconsistent v1 manifest');
  // A header-only / empty v1 archive is legal in v3: append() accepts an empty
  // event list with a header. Nothing is invented and no event is written.
  await rawLayer.appendEvents({
    root: stagingRoot,
    project,
    sessionId,
    header: archive.header,
    events,
    sensitive: manifest.sensitive === true || archive.header?.sensitive === true,
    empty: true,
    // sourceEvents: the source-side water level. Prefer the v1 watermark; fall
    // back to "everything we could read plus what the filter dropped".
    sourceEvents: v1.sourceEvents ?? (events.length + (v1.omitted ?? 0)),
    // sourceBytes is the size of the DSH session log the archive came from, NOT
    // the compressed v1 eventBytes (that is a different quantity entirely). A
    // v1 manifest does not record it, so it is left unset instead of guessed.
    sourceBytes: manifest.sourceBytes,
    lastSeq: v1.lastSeq,
  });

  // The writer accepts the two watermarks, not old counter deltas. Only the
  // private staged manifest is augmented; no missing byte count is guessed.
  const manifestPath = join(stagingRoot,project,sessionId,'manifest.json');
  if (v1.omitted) {
    const m=JSON.parse(await readFile(manifestPath,'utf8'));
    m.omittedByClass.event += v1.omitted;
    m.omitted += v1.omitted;
    await writeFile(manifestPath, JSON.stringify(m,null,2)+'\n');
  }
  const back = await rawLayer.readSession({ root: stagingRoot, project, sessionId });
  const after = { events: back.events.length, bytes: 0 };
  for (const event of back.events) after.bytes += bytesOf(event);

  // Two separate accounting rules, both carried in the manifest:
  //   omittedByClass.event  -> the writer's own OMIT filter (whole events skipped)
  //   manifest.omitted      -> the SUM of all omission classes (event + stream +
  //                            meta ...), a byte-oriented counter that must never
  //                            be compared with storedEvents.
  const droppedByWriter = back.manifest.omittedByClass.event - v1.omitted;
  if (back.manifest.lastSeq !== v1.lastSeq || back.manifest.sourceEvents !== v1.sourceEvents ||
      back.manifest.sourceBytes !== manifest.sourceBytes) throw fail('E_WATERMARK', sessionId + ': history watermark changed');
  if (back.events.length + droppedByWriter !== events.length) {
    throw fail('E_ACCOUNT',
      sessionId + ': ' + events.length + ' source events became ' + back.events.length + ' stored + ' +
      droppedByWriter + ' dropped by the writer filter (manifest.omitted=' + (back.manifest.omitted ?? 0) + ' counts all classes and is not event-units)',
      { project, sessionId });
  }
  const sourceSeqs = new Set(events.map(event => event.seq));
  for (const event of back.events) if (!sourceSeqs.has(event.seq)) throw fail('E_FABRICATED', sessionId + ': seq ' + event.seq + ' exists in the target but not in the source', { project, sessionId });
  if (back.events.length > events.length) throw fail('E_ACCOUNT', sessionId + ': the target holds more events than the source', { project, sessionId });
  const omitted = droppedByWriter;
  if (json(back.header) !== json(archive.header)) throw fail('E_HEADER', sessionId + ': header changed during migration', { project, sessionId });
  if (manifest.sensitive === true && back.manifest.sensitive !== true) throw fail('E_SENSITIVE', sessionId + ': the sensitive flag was lost', { project, sessionId });

  const expectedSeqs=events.filter(e=>!/^(heartbeat|progress|telemetry|usage\/heartbeat|agent\/progress)$/i.test(e.type)).map(e=>e.seq);
  if(json(expectedSeqs)!==json(back.events.map(e=>e.seq))) throw fail('E_ORDER',sessionId+': retained sequence or order changed');
  const sourceBySeq = new Map(events.map(event => [event.seq, event]));
  for (const event of back.events) {
    const reason = diffAllowed(sourceBySeq.get(event.seq), event);
    if (reason) throw fail('E_CONTENT', sessionId + ' seq ' + event.seq + ': ' + reason, { project, sessionId, seq: event.seq });
  }

  return {
    project,
    sessionId,
    status: 'migrated',
    before,
    after,
    storedEvents: back.events.length,
    omitted,
    omittedByClass: back.manifest.omittedByClass ?? {},
    omittedBytesByClass: back.manifest.omittedBytesByClass ?? {},
    truncated: back.manifest.truncatedByClass?.ptcContent ?? back.manifest.truncated?.ptcContent ?? {},
    shared: back.manifest.shared ?? {},
    sensitive: back.manifest.sensitive === true,
    sourceEventsV1: v1.sourceEvents,
    lastSeqV1: manifest.lastSeq ?? null,
    lastSeqV3: back.manifest.lastSeq ?? null,
    eventBytesV1: manifest.eventBytes ?? null,
    headerHash: sha256(Buffer.from(json(archive.header) ?? 'undefined')),
  };
}

/* ------------------------------------------------------------------ report */

function classTable(before, after) {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const rows = [];
  for (const key of [...keys].sort()) {
    const left = before[key] ?? { events: 0, bytes: 0 };
    const right = after[key] ?? { events: 0, bytes: 0 };
    rows.push({
      type: key,
      eventsBefore: left.events,
      eventsAfter: right.events,
      bytesBefore: left.bytes,
      bytesAfter: right.bytes,
      keptRatio: left.bytes ? Number((right.bytes / left.bytes).toFixed(4)) : null,
    });
  }
  return rows;
}

function sumCounters(list) {
  const out = {};
  for (const counters of list) {
    for (const [key, value] of Object.entries(counters ?? {})) {
      if (typeof value === 'number') out[key] = (out[key] ?? 0) + value;
      else if (value && typeof value === 'object') out[key] = sumCounters([out[key] ?? {}, value]);
    }
  }
  return out;
}

/* --------------------------------------------------------------- commands */

/**
 * Resolve and gate the paths.
 *  - check/apply: the root must exist, the backup must be absent or empty.
 *  - undo: the root may be missing (that is exactly the crash window), and the
 *    backup is expected to be populated — it is what we restore from.
 * The production gate runs before any existence test, so a root that is only
 * momentarily absent can never be used to slip past it.
 */
async function common(options, { allowMissingRoot = false, requireEmptyBackup = true } = {}) {
  if (!options.root) throw refuse('E_ARGS', 'missing --root <RAW>', 2);
  const root = resolve(options.root);
  const isProduction = overlaps(resolve(homedir() + sep + '.harnmem'), root);
  if (isProduction && !options.production) {
    throw refuse('E_PROD', 'refusing to operate on ' + root + ' without --i-am-operating-production', 3);
  }
  const info = await exists(root);
  if (info) {
    if (info.isSymbolicLink()) throw refuse('E_LINK', 'root is a link: ' + root, 2);
    if (!info.isDirectory()) throw refuse('E_ARGS', 'root is not a directory: ' + root, 2);
    await assertPlainPath(root, 'root');
  } else if (allowMissingRoot) {
    await assertPlainPath(dirname(root), 'root parent');
  } else {
    throw refuse('E_NOENT', 'root does not exist: ' + root, 2);
  }
  let backup = null;
  if (options.backup) {
    backup = resolve(options.backup);
    if (overlaps(root, backup)) throw refuse('E_PATH', 'root and backup overlap: ' + root + ' <-> ' + backup, 2);
    if (overlaps(backup,lockPath(root, options)) || overlaps(root,backup+'.journal.json')) throw refuse('E_PATH','backup overlaps transaction paths');
    if (!options.production && overlaps(resolve(homedir(),'.harnmem'),backup)) throw refuse('E_PROD','production backup requires opt-in',3);
    if (parse(root).root !== parse(backup).root) throw refuse('E_VOLUME', 'backup must be on the same volume as root', 2);
    await assertPlainPath(dirname(backup), 'backup parent');
    const existing = await exists(backup);
    if (existing && existing.isSymbolicLink()) throw refuse('E_LINK', 'backup is a link: ' + backup, 2);
    if (existing && !existing.isDirectory()) throw refuse('E_ARGS', 'backup exists and is not a directory: ' + backup, 2);
    if (requireEmptyBackup && existing && (await readdir(backup)).length) {
      throw refuse('E_BACKUP_EXISTS', 'backup directory is not empty: ' + backup, 2);
    }
    if (!requireEmptyBackup && !existing) {
      throw refuse('E_NO_BACKUP', 'backup directory does not exist: ' + backup, 2);
    }
  } else if (options.command !== 'check') {
    throw refuse('E_ARGS', 'missing --backup <DIR>', 2);
  }
  return { root, backup, isProduction };
}

/**
 * One lock per ROOT, not per backup, so two runs against the same tree cannot
 * both pass by inventing different backup directories. It sits next to the
 * root; it cannot be overridden by CLI flags.
 */
function lockPath(root, options) {

  const parent = dirname(root);
  const base = root.split(sep).pop();
  return join(parent, base + '.raw-migrate.lock');
}

async function cmdCheck(options) {
  const { root, backup, isProduction } = await common(options);
  if(await exists(lockPath(root,options)))throw refuse('E_LOCK','check refused during migration; use startup recovery first',4);
  const inv = await inventory(root);
  const shapes = schemas(inv.sessions);
  const v1 = inv.sessions.filter(session => session.manifest.schema === V1);
  const censusOut = await census(root, v1, { expand: true });
  const tree = await hashTree(root);
  return {
    command: 'check',
    ok: censusOut.failedReads.length === 0 && v1.length > 0 && v1.length === inv.sessions.length,
    root,
    backup,
    production: isProduction,
    optIn: Boolean(options.production),
    schemaCounts: shapes,
    projects: inv.projects,
    counts: { projects: inv.projects.filter(project => !project.sharedOnly).length, sessions: inv.sessions.length, v1Sessions: v1.length },
    events: censusOut.events,
    disk: { files: tree.count, bytes: tree.bytes, dirs: tree.dirs.length },
    uncompressed: { bytes: censusOut.uncompressedBytes },
    byClass: classTable(censusOut.byClass, {}),
    sessionsList: inv.sessions.map(session => ({
      project: session.project,
      sessionId: session.sessionId,
      schema: session.manifest.schema,
      sensitive: session.manifest.sensitive === true,
      storedEvents: session.manifest.storedEvents ?? null,
      eventBytes: session.manifest.eventBytes ?? null,
    })),
    failedReads: censusOut.failedReads,
    gates: { links: 0, overlap: false, productionOptIn: !isProduction || Boolean(options.production), backupEmptyOrAbsent: true },
  };
}

async function cmdApply(options) {
  const { root, backup, isProduction } = await common(options);
  const lock = await acquireLock(lockPath(root, options), { cmd: 'apply', root, backup });
  const started = Date.now();
  const parent = dirname(root);
  const base = root.split(sep).pop();
  const tag = stamp();
  const staging = join(parent, base + '.staging-' + tag);
  const retired = join(parent, base + '.retired-' + tag);
  const journal = {
    version: 1,
    command: 'apply',
    root,
    backup,
    staging,
    retired,
    startedAt: new Date().toISOString(),
    state: 'planned',
    schema: { from: V1, to: V3 },
    lock: lock.file,
    fault: FAULT || null,
  };
  let moved = false;
  try {
    if(await exists(backup+'.journal.json')) throw refuse('E_JOURNAL_EXISTS','use a fresh backup and journal');
    const inv = await inventory(root);
    const shapes = schemas(inv.sessions);
    const foreign = Object.keys(shapes).filter(key => key !== V1);
    if (foreign.length) {
      throw refuse('E_NOT_V1', 'root holds non-v1 sessions (' + foreign.map(key => key + ' x' + shapes[key]).join(', ') + '); this tool migrates a pure v1 tree', 5, { shapes });
    }
    if (!inv.sessions.length) throw refuse('E_EMPTY', 'root has no sessions', 2);

    // 1. full backup, verified byte for byte before the target is touched
    journal.state = 'backup';
    // Different ROOTs sharing a backup must not race and overwrite its journal.
    await writeFile(backup+'.journal.json',JSON.stringify(journal),{flag:'wx'});
    journal.startedWriting=true;
    await mkdir(backup, { recursive: true });
    await copyTree(root, backup);
    fault('backup');
    const sourceTree = await hashTree(root);
    const backupTree = await hashTree(backup);
    const backupDiff = diffHashes(sourceTree.hashes, backupTree.hashes);
    if (!backupDiff.identical) throw fail('E_BACKUP', 'the backup copy does not match the source tree', { diff: backupDiff });
    journal.sourceHashes = Object.fromEntries(sourceTree.hashes);
    journal.sourceDisk = { files: sourceTree.count, bytes: sourceTree.bytes };
    journal.backupVerifiedAt = new Date().toISOString();
    journal.state = 'backed-up';
    await writeJournal(backup, journal);

    // 2. build the v3 tree in staging, from the verified backup
    journal.state = 'staging';
    await writeJournal(backup, journal);
    await mkdir(staging);
    for (const p of inv.projects.filter(p=>!p.sharedOnly)) await mkdir(join(staging,p.project));
    const units = [];
    for (const session of inv.sessions) {
      units.push(await migrateSession({ sourceRoot: backup, stagingRoot: staging, session }));
    }
    fault('stage');
    journal.units = units.map(unit => ({
      project: unit.project, sessionId: unit.sessionId, status: unit.status,
      eventsBefore: unit.before.events, eventsAfter: unit.after.events,
      omitted: unit.omitted ?? 0, sensitive: unit.sensitive, headerHash: unit.headerHash,
    }));
    journal.stagingBuiltAt = new Date().toISOString();
    journal.state = 'staged';
    await writeJournal(backup, journal);

    // 3. verify the staged tree as a whole before the swap
    const stagedTree = await hashTree(staging);
    let stagedEvents = 0;
    for (const unit of units) {
      if (unit.status !== 'migrated') { stagedEvents += unit.before.events; continue; }
      const read = await rawLayer.readSession({ root: staging, project: unit.project, sessionId: unit.sessionId });
      if (read.manifest.schema !== V3) throw fail('E_STAGE', unit.sessionId + ': the staged archive is not v3');
      if (read.events.length !== unit.after.events) throw fail('E_STAGE', unit.sessionId + ': staged event count moved after writing');
      stagedEvents += read.events.length;
    }
    const sourceCensus = await census(backup, inv.sessions, { expand: true });
    const targetCensus = await census(staging, inv.sessions, { expand: true });
    if (targetCensus.events !== stagedEvents) throw fail('E_STAGE', 'staged tree total (' + targetCensus.events + ') does not match the per-session accounting (' + stagedEvents + ')');
    if (targetCensus.failedReads.length) throw fail('E_STAGE', 'the staged tree does not read back cleanly', { failed: targetCensus.failedReads });
    journal.stagedDisk = { files: stagedTree.count, bytes: stagedTree.bytes };
    journal.targetHashes = Object.fromEntries(stagedTree.hashes);
    journal.verifiedAt = new Date().toISOString();

    // 3b. the source must still be exactly what was backed up. Anything that
    // wrote to the tree while we were staging would be silently swapped away by
    // the rename, so re-hash the live root first and abort cleanly if it moved.
    const liveBefore = await hashTree(root);
    const driftDiff = diffHashes(sourceTree.hashes, liveBefore.hashes);
    if (!driftDiff.identical) {
      journal.state = 'failed-source-changed';
      journal.drift = {
        changed: driftDiff.changed.slice(0, 20), added: driftDiff.extra.slice(0, 20), removed: driftDiff.missing.slice(0, 20),
        counts: { changed: driftDiff.changed.length, added: driftDiff.extra.length, removed: driftDiff.missing.length },
      };
      throw refuse('E_SOURCE_CHANGED',
        'the source tree changed while it was being staged (' + driftDiff.changed.length + ' changed, ' + driftDiff.extra.length + ' added, ' + driftDiff.missing.length + ' removed); nothing was swapped, the backup is stale — re-run apply against the new tree',
        2, { diff: driftDiff });
    }

    // 4. the swap: two renames, no copy and no delete
    journal.state = 'swapping';
    await writeJournal(backup, journal);
    if(await exists(retired)) throw refuse('E_PATH','retired destination already exists');
    await rename(root, retired);
    moved = true;
    fault('swap-a');
    await rename(staging, root);
    fault('swap-b');

    // 5. verify what actually landed
    const liveTree = await hashTree(root);
    const liveDiff = diffHashes(stagedTree.hashes, liveTree.hashes);
    if (!liveDiff.identical) throw fail('E_POST', 'the live tree differs from the verified staging tree', { diff: liveDiff });
    const retiredTree = await hashTree(retired);
    const retiredDiff = diffHashes(sourceTree.hashes, retiredTree.hashes);
    if (!retiredDiff.identical) throw fail('E_POST', 'the retired tree differs from the verified source tree', { diff: retiredDiff });
    journal.state = 'applied';
    journal.appliedAt = new Date().toISOString();
    await writeJournal(backup, journal);
    moved = false;

    return {
      command: 'apply',
      ok: true,
      root,
      backup,
      retired,
      production: isProduction,
      schemaCounts: { before: shapes, after: { [V3]: inv.sessions.length } },
      counts: { projects: inv.projects.filter(project => !project.sharedOnly).length, sessions: inv.sessions.length },
      units: journal.units,
      events: { source: sourceCensus.events, targetStored: targetCensus.events, omitted: units.reduce((sum, unit) => sum + (unit.omitted ?? 0), 0) },
      disk: { before: sourceTree.bytes, after: liveTree.bytes, filesBefore: sourceTree.count, filesAfter: liveTree.count },
      uncompressed: { before: sourceCensus.uncompressedBytes, after: targetCensus.uncompressedBytes },
      byClass: classTable(sourceCensus.byClass, targetCensus.byClass),
      reductions: {
        omittedByClass: sumCounters(units.map(unit => unit.omittedByClass)),
        omittedBytesByClass: sumCounters(units.map(unit => unit.omittedBytesByClass)),
        truncated: units.reduce((acc, unit) => {
          acc.events += unit.truncated?.events ?? 0;
          acc.bytes += unit.truncated?.bytes ?? 0;
          acc.originalBytes += unit.truncated?.originalBytes ?? 0;
          return acc;
        }, { events: 0, bytes: 0, originalBytes: 0 }),
        shared: sumCounters(units.map(unit => unit.shared)),
      },
      sensitive: {
        sessions: inv.sessions.filter(session => session.manifest.sensitive === true).length,
        migrated: units.filter(unit => unit.sensitive).length,
      },
      verify: {
        backupMatchesSource: backupDiff.identical,
        stagedMatchesLive: liveDiff.identical,
        retiredMatchesSource: retiredDiff.identical,
        sourceUntouched: retiredDiff.identical,
        accountingBalanced: true,
        headerPreserved: true,
        sensitivePreserved: true,
      },
      durationMs: Date.now() - started,
    };
  } catch (error) {
    journal.error = { code: error.code ?? 'E_FAIL', message: String(error.message).slice(0, 400) };
    // Crash window: the original tree is parked in `retired` and the new one has
    // not landed. Put the original back before anything else.
    if (moved) {
      try {
        if (!(await exists(root)) && (await exists(retired))) {
          await rename(retired, root);
          journal.recovered = 'renamed ' + retired + ' back to ' + root;
          journal.state = 'failed-recovered';
        } else {
          journal.state = 'failed-needs-attention';
          journal.recovery = 'both ' + root + ' and ' + retired + ' exist; inspect before touching either';
        }
      } catch (inner) {
        journal.state = 'failed-needs-attention';
        journal.recovery = 'manual: rename "' + retired + '" back to "' + root + '" (' + inner.message + ')';
      }
    } else {
      journal.state = journal.state === 'applied' ? 'applied' : 'failed';
      journal.recovery = 'the root was never renamed in this run; the backup and any staging directory are inert';
    }
    if (journal.state==='failed-needs-attention') lock.taken=false; // keep startup recovery marker
    if (journal.startedWriting) await writeJournal(backup, journal).catch(() => {});
    error.journal = backup + '.journal.json';
    throw error;
  } finally {
    await releaseLock(lock);
  }
}

async function cmdUndo(options) {
  // undo is the one command that must work with the root missing: that is the
  // crash window between the two renames.
  const { root, backup, isProduction } = await common(options, { allowMissingRoot: true, requireEmptyBackup: false });

  const lock = await acquireLock(lockPath(root, options), { cmd: 'undo', root, backup });
  const parent = dirname(root);
  const base = root.split(sep).pop();
  const tag = stamp();
  const discard = join(parent, base + '.v3-' + tag);
  const restore = join(parent, base + '.restore-' + tag);
  try {
    const journal = await readJournal(backup);
    if (!journal || resolve(journal.root)!==root || resolve(journal.backup)!==backup) throw refuse('E_NO_JOURNAL','no matching root/backup journal');
    if (!['swapping','failed-needs-attention','applied','undoing','undo-needs-attention'].includes(journal.state) || !journal.sourceHashes || !journal.targetHashes)
      throw refuse('E_JOURNAL_STATE','journal is not a recoverable swap: '+journal.state);
    // 1. the backup must still be exactly what was verified before the swap
    const backupTree = await hashTree(backup);
    const expected = new Map(Object.entries(journal.sourceHashes ?? {}));
    const backupDiff = diffHashes(expected, backupTree.hashes);
    if (!backupDiff.identical) {
      throw refuse('E_BACKUP', 'the backup no longer matches the verified snapshot; restore manually from ' + backup, 2, { diff: backupDiff });
    }

    // A hard interruption on either side of either rename: never trust or
    // overwrite a parked directory. Rebuild the absent root from verified BAK.
    if (!(await exists(root))) {
      await mkdir(restore);
      await copyTree(backup, restore);
      if (!diffHashes(expected,(await hashTree(restore)).hashes).identical) throw fail('E_RESTORE','recovery copy differs');
      if(await exists(root)) throw refuse('E_TARGET_DIRTY','root reappeared during recovery');
      await rename(restore,root);
      journal.state='undone'; await writeJournal(backup,journal);
      return {command:'undo',ok:true,action:'recovered-crash-window',byteIdenticalToSnapshot:true};
    }
    // 2. the live tree must still be exactly what apply wrote
    const liveTree = await hashTree(root);
    if (journal.state==='undoing' && diffHashes(expected,liveTree.hashes).identical) {
      journal.state='undone'; await writeJournal(backup,journal); return {command:'undo',ok:true,action:'already-restored',byteIdenticalToSnapshot:true};
    }
    const target = new Map(Object.entries(journal.targetHashes ?? {}));
    const liveDiff = diffHashes(target, liveTree.hashes);
    if (!liveDiff.identical) {
      throw refuse('E_TARGET_DIRTY',
        'the migrated tree changed after the migration (' + liveDiff.changed.length + ' changed, ' + liveDiff.extra.length + ' added, ' + liveDiff.missing.length + ' removed); refusing to overwrite it — that is real new data',
        2, { diff: liveDiff });
    }

    // 3. restore from the backup into a staging copy, verify, then swap
    await mkdir(restore);
    await copyTree(backup, restore);
    const restoreTree = await hashTree(restore);
    const restoreDiff = diffHashes(expected, restoreTree.hashes);
    if (!restoreDiff.identical) throw fail('E_RESTORE', 'the restored copy does not match the verified snapshot', { diff: restoreDiff });

    if(!diffHashes(target,(await hashTree(root)).hashes).identical) throw refuse('E_TARGET_DIRTY','target changed during preparation');
    journal.restore=restore; journal.discarded=discard;
    journal.state = 'undoing';
    await writeJournal(backup, journal);
    if (await exists(discard)) throw refuse('E_PATH','parked destination already exists');
    await rename(root, discard);
    lock.taken=false; // unfinished swap must remain startup-visible, including thrown I/O errors
    fault('undo-a');
    try {
      await rename(restore, root);
    } catch (error) {
      if (!(await exists(root))) await rename(discard, root);
      throw error;
    }
    const finalTree = await hashTree(root);
    const finalDiff = diffHashes(expected, finalTree.hashes);
    if (!finalDiff.identical) {
      journal.state = 'undo-needs-attention';
      await writeJournal(backup, journal);
      throw fail('E_UNDO_VERIFY', 'the restored tree does not match the snapshot', { diff: finalDiff });
    }
    journal.state = 'undone';
    journal.undoneAt = new Date().toISOString();
    journal.discarded = discard;
    await writeJournal(backup, journal);
    lock.taken=true;
    return {
      command: 'undo',
      ok: true,
      root,
      backup,
      production: isProduction,
      action: 'restored',
      keptMigratedTreeAt: discard,
      files: { restored: finalTree.count, migrated: liveTree.count },
      bytes: { restored: finalTree.bytes, migrated: liveTree.bytes },
      byteIdenticalToSnapshot: finalDiff.identical,
    };
  } finally {
    await releaseLock(lock);
  }
}

/* -------------------------------------------------------------------- main */

class Usage extends Error {}

function parseArgs(argv) {
  const options = { command: '', root: null, backup: null, lock: null, production: false, out: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];

    if (item === '--root') options.root = argv[++index];
    else if (item === '--backup') options.backup = argv[++index];
    else if (item === '--i-am-operating-production') options.production = true;

    else if (item === '--json') options.out = argv[++index];
    else if (item === '--help' || item === '-h') options.help = true;
    else if (item.startsWith('-')) throw new Usage('unknown argument: ' + item);
    else if (!options.command) options.command = item;
    else throw new Usage('unexpected argument: ' + item);
  }
  return options;
}

const HELP = [
  'usage:',
  '  node raw-migrate.mjs check --root <RAW> --backup <DIR> [--json <FILE>]',
  '  node raw-migrate.mjs apply --root <RAW> --backup <DIR> [--i-am-operating-production] [--json <FILE>]',
  '  node raw-migrate.mjs undo  --root <RAW> --backup <DIR> [--i-am-operating-production] [--json <FILE>]',
].join(String.fromCharCode(10));

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help || !options.command) { process.stdout.write(HELP + String.fromCharCode(10)); return 0; }
  if(options.out){
    const out=resolve(options.out);
    await assertPlainPath(dirname(out),'report parent');
    if (overlaps(out,resolve(options.root)) || (options.backup && overlaps(out,resolve(options.backup))) || await exists(out)) throw refuse('E_REPORT','report must be a fresh file outside both trees');
    if(!options.production && overlaps(out,resolve(homedir(),'.harnmem'))) throw refuse('E_PROD','production report requires opt-in',3);
    const lock=lockPath(resolve(options.root),options);
    if([lock,lock+'.reclaim',options.backup && resolve(options.backup)+'.journal.json'].some(p=>p && overlaps(out,p))) throw refuse('E_REPORT','report overlaps transaction metadata');
  }
  let result;
  if (options.command === 'check') result = await cmdCheck(options);
  else if (options.command === 'apply') result = await cmdApply(options);
  else if (options.command === 'undo') result = await cmdUndo(options);
  else throw new Usage('unknown command: ' + options.command);

  const body = JSON.stringify(result, null, 2);
  if (options.out) {
    await writeFile(resolve(options.out), body + String.fromCharCode(10),{flag:'wx'});
  }
  process.stdout.write(JSON.stringify(result) + String.fromCharCode(10));
  return result.ok ? 0 : 1;
}

const entry = process.argv[1] ? resolve(process.argv[1]) : '';
const self = resolve(fileURLToPath(import.meta.url));
if (entry && entry === self) {
  main().then(code => { process.exitCode = code; }).catch(error => {
    const payload = {
      ok: false,
      code: error.code ?? (error instanceof Usage ? 'E_ARGS' : 'E_FAIL'),
      message: String(error.message).slice(0, 2000),
      exit: error.exit ?? (error instanceof Usage ? 2 : 1),
    };
    if (error.diff) payload.diff = {
      changed: (error.diff.changed ?? []).slice(0, 20),
      added: (error.diff.extra ?? []).slice(0, 20),
      removed: (error.diff.missing ?? []).slice(0, 20),
    };
    if (error.journal) payload.journal = error.journal;
    process.stderr.write(JSON.stringify(payload) + String.fromCharCode(10));
    process.exit(payload.exit);
  });
}

export { cmdCheck, cmdApply, cmdUndo, hashTree, copyTree, diffHashes, diffAllowed };
