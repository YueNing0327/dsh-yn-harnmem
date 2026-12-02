// Main-path, two-step abstention adapter.
// It consumes the ordinary search result, then proves the complete authorized
// retrieval scope from the same HarnMem shards. Any incomplete or unstable proof
// returns the ordinary wire unchanged.
import { createHash } from 'node:crypto';
import { classifyV3, sharedRecords } from '@harnmem/core';

const guards = new WeakMap();
const FIXED_BYTES = 8000;
const GAP_BYTES = 32768;
const MAX_NOTES = 8;
const MAX_RECORD_BYTES = 131072;
const h = value => createHash('sha256').update(value).digest('hex');
const text = value => typeof value === 'string' ? value : '';
const wireBytes = value => Buffer.byteLength(value, 'utf8');

function beginStamp(engine) {
  const store = engine?.store;
  return {
    home: text(store?.home),
    project: text(engine?.project?.id ?? engine?.config?.project),
    session: text(engine?.session?.id ?? engine?.config?.sessionId),
  };
}

function sameStamp(a, b) {
  return !!a && !!b && a.home === b.home && a.project === b.project && a.session === b.session;
}

export function beginMainAbstain(engine, options) {
  if (!options || typeof options !== 'object') return null;
  const stamp = beginStamp(engine);
  const store = engine?.store;
  // Capture the source generation before search. A failed or unavailable seq is
  // deliberately non-provable; ordinary search still proceeds unchanged.
  const startSeq = typeof store?.peekSeq === 'function'
    ? Promise.resolve().then(() => store.peekSeq())
    : Promise.reject(Error('source sequence unavailable'));
  const guard = { engine, stamp, startSeq, stable: !!stamp.home && !!stamp.project && !!stamp.session, used:false };
  guards.set(options, guard);
  return guard;
}

function noteFromRecord(record, complete = true) {
  const id = text(record?.id);
  if (!id) return null;
  const title = text(record?.title);
  const description = text(record?.description);
  const content = text(record?.content);
  const body = [title, description, content].join('\n');
  const sensitive = record?.sensitive === true;
  const valid = complete && !sensitive && wireBytes(body) <= MAX_RECORD_BYTES && body.trim() !== '';
  return {
    id, title, description, content, text:body,
    complete:valid, allFieldsShown:valid, sourceStatus:valid ? 'ok' : 'unavailable',
    ...(sensitive ? {sensitive:true} : {}),
    ...(valid ? {} : {visible:false}),
  };
}

function noteFromHit(hit) {
  const id = text(hit?.id);
  if (!id) return null;
  const title = text(hit?.title);
  const description = text(hit?.description);
  const content = text(hit?.content ?? hit?.snippet);
  const body = [title, description, content].join('\n');
  const complete = !!hit?.content && !hit?.truncated && !hit?.sensitive;
  return { id, title, description, content, text:body, complete, allFieldsShown:complete, sourceStatus:complete ? 'ok' : 'unavailable', ...(hit?.sensitive === true ? {sensitive:true,visible:false} : {}) };
}

function materialResult(result) {
  const hits = Array.isArray(result?.results) ? result.results.slice(0, MAX_NOTES) : [];
  return hits.map(noteFromHit).filter(Boolean);
}

function recordInShard(record, shard) {
  return !!record && record.scope === shard.scope && (shard.scope !== 'project' || record.project === shard.project);
}

function asOfValue(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return null;
  const s = value.trim();
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(s + 'T23:59:59.999Z') : Date.parse(s);
  return Number.isFinite(parsed) ? parsed : null;
}

function eligibleDefault(record, options) {
  // The ordinary search has a private time-expression parser and a fallback that
  // relaxes only that implicit window. The proof stays conservative for those
  // uncommon option paths: it cannot certify a strict refusal without an exact
  // retriever scope/filter reconstruction.
  if (options?.includeArchived || options?.includeHistory || options?.asOf !== undefined || options?.entity || options?.timeWindow) return null;
  return record?.status === 'active';
}

function shardKey(shard) { return JSON.stringify([shard?.scope ?? null, shard?.project ?? null, shard?.name ?? null]); }

async function readAuthorizedScope(engine, options, startSeq) {
  const store = engine?.store;
  const retriever = engine?.retriever;
  if (!store || !retriever || typeof retriever.shards !== 'function' || typeof store.readShard !== 'function' || typeof store.peekSeq !== 'function') return {complete:false,reason:'api_missing'};
  // Shared overlays are part of scope=all. Read the committed shared layer
  // through the core helper; malformed shared files throw and fail closed.
  const sharedDir = engine?.config?.sharedDir;
  const shards = retriever.shards(options);
  if (!Array.isArray(shards) || !shards.length) return {complete:false,reason:'no_shards'};
  const seenShards = new Set();
  const corpus = [];
  const byId = new Map();
  const ranked = new Map();
  for (const shard of shards) {
    const key = shardKey(shard);
    if (seenShards.has(key)) return {complete:false,reason:'duplicate_shard'};
    seenShards.add(key);
    const batch = await store.readShard(shard, true);
    if (!batch || !Array.isArray(batch.records) || !Array.isArray(batch.errors) || batch.errors.length) return {complete:false,reason:'shard_read_error',errors:batch?.errors?.length ?? null};
    for (const record of batch.records) {
      if (!recordInShard(record, shard)) return {complete:false,reason:'shard_identity'};
      const eligible = eligibleDefault(record, options);
      if (eligible === null) return {complete:false,reason:'unsupported_options'};
      if (!eligible) continue;
      const id = text(record.id);
      if (!id || byId.has(id)) return {complete:false,reason:'duplicate_record'};
      if (wireBytes(text(record.content)) > MAX_RECORD_BYTES) return {complete:false,reason:'record_oversize'};
      const item = noteFromRecord(record, true);
      if (!item) return {complete:false,reason:'record_incomplete'};
      byId.set(id, item);
      corpus.push(item);
    }
  }
  if (sharedDir) {
    let shared;
    try { shared = sharedRecords(sharedDir, true, store); }
    catch { return {complete:false,reason:'shared_read_error'}; }
    if (!Array.isArray(shared)) return {complete:false,reason:'shared_read_error'};
    for (const record of shared) {
      if (record?.scope !== 'shared') return {complete:false,reason:'shared_identity'};
      if (record?.status !== 'active') continue;
      const id = text(record.id);
      if (!id || byId.has(id)) return {complete:false,reason:'duplicate_shared_record'};
      if (wireBytes(text(record.content)) > MAX_RECORD_BYTES) return {complete:false,reason:'shared_record_oversize'};
      const item = noteFromRecord(record, true);
      if (!item) return {complete:false,reason:'shared_record_incomplete'};
      byId.set(id, item);
      corpus.push(item);
    }
  }
  const endSeq = await store.peekSeq();
  if (!Number.isSafeInteger(startSeq) || !Number.isSafeInteger(endSeq) || startSeq !== endSeq) return {complete:false,reason:'seq_changed',startSeq,endSeq};
  if (corpus.length === 0) return {complete:false,reason:'empty_corpus'};
  return {complete:true, corpus, byId, readCount:corpus.length, startSeq, endSeq};
}

function fallback(wire) { return wire; }
function terminal(report) { return report?.evidenceDecision === 'strict_abstain' && report?.abstained === true; }
function strictWire(wire) {
  let ordinary;
  try { ordinary = JSON.parse(wire); } catch { return wire; }
  if (!ordinary || typeof ordinary !== 'object' || !Array.isArray(ordinary.results)) return wire;
  // Keep the exact ordinary result rows and their ranking as review candidates.
  // A strict abstention is advisory: it must not issue a forced stop action.
  delete ordinary.next;
  const hint = '库中可能没有答案，下面这些仅供核对';
  return JSON.stringify({ ...ordinary, abstained:true, lowConfidence:true, evidenceDecision:'strict_abstain', message:'当前可查记录里未找到充分依据。' + hint + '。', warning:hint });
}

function classifierInput(query, corpus, notes, ranking, readCount, variant) {
  return {
    query, corpus, ranking,
    materials:{kind:'full',items:notes},
    diagnostics:{allFieldsShown:notes.length > 0 && notes.every(x => x.allFieldsShown === true),permission:'ok',budget:'ok',trunc:false,stale:false,unverified:false,noIndex:false,readWitness:{targets:readCount,read:readCount,complete:readCount}},
    options:{variant}
  };
}

export async function mainAbstain({engine,state,options,result,wire}) {
  if (!engine || !options || typeof options.query !== 'string') return fallback(wire);
  const guard = guards.get(options);
  if (!guard || guard.used || !guard.stable || guard.engine !== engine) return fallback(wire);
  guard.used = true;
  try {
    const notes = materialResult(result);
    if (!notes.length) return fallback(wire);
    const before = beginStamp(engine);
    const startSeq = await guard.startSeq;
    if (!sameStamp(guard.stamp, before)) return fallback(wire);
    const scope = await readAuthorizedScope(engine, options, startSeq);
    if (!scope.complete) return fallback(wire);
    const fullNotes = notes.map(hit => scope.byId.get(hit.id)).filter(Boolean);
    if (fullNotes.length !== notes.length || fullNotes.some(x => x.complete !== true)) return fallback(wire);
    const corpus = scope.corpus.map(x => ({id:x.id,title:x.title,description:x.description,content:x.content,visible:x.visible !== false,sensitive:x.sensitive === true}));
    const ranking = notes.map(x => x.id);
    const report = classifyV3(classifierInput(options.query, corpus, fullNotes, ranking, scope.readCount, 'typeI-gap'));
    if (terminal(report) && wireBytes(wire) <= GAP_BYTES) return strictWire(wire);
    return fallback(wire);
  } catch { return fallback(wire); }
}
