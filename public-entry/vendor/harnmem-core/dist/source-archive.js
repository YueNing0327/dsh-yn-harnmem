/**
 * source-archive.js — R1 读档器（0455 修正版）
 *
 * 与旧版的关键差异：
 * 1) 不再用 magic 扫描找帧边界：按 zstd 规范逐帧读 frame header / block header 取长度，
 *    解压时再用 engine.bytesWritten 反证解析出的帧长（逐帧等价性自检）。
 * 2) 所有物理读（帧头、块头、正文、续读探测、重试）都经 FrameReader 记账进
 *    usage.readBytes / meter.bytesRead；预算 = min(perCall, perQuestion 剩余)，触顶即停。
 * 3) 窗口只按 user/assistant 消息单位计数；tool/system/嵌入 kind 不进 events、不占窗口。
 * 4) continuation 带可信物理偏移 nextOffset 与文件版本指纹；版本不符从 0 重启。
 * 5) 帧偏移 cache 只存偏移（不存正文），目标每次都必须重新读 + 解压。
 *
 * 同步、不抛异常：一切失败都映射成 status。
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';

const MIB = 1024 * 1024;
const ZSTD_MAGIC = 0xfd2fb528;
const SKIPPABLE_MASK = 0xfffffff0;
const SKIPPABLE_BASE = 0x184d2a50;
const FILL_CHUNK = 4096;            // 流式缓冲预取粒度（计入真实 I/O）
const READ_CHUNK = 64 * 1024;       // 单次物理 pread 上限
const MAX_BAD_LINE_RATIO = 0.05;
const FRAME_CACHE_MAX = 4;          // 最多 4 个文件的帧偏移表
const FRAME_CACHE_MAX_OFFSETS = 200000;
const CONTINUATION_VERSION = 2;
const RING_MAX = 512;

const FINGERPRINT_ALGO = 'sha256-nfkc-utf8';
const EVENT_KEY_ALGO = 'sha256-nfkc-utf8';

const STATUS = Object.freeze({
  OK: 'ok',
  NO_TEXT: 'no_text',
  PARTIAL: 'partial',
  STALE: 'stale',
  MISSING: 'missing',
  CORRUPT: 'corrupt',
  INVALID: 'invalid',
  BUSY: 'busy',
});

const DEFAULT_LIMITS = Object.freeze({
  perCall: Object.freeze({
    maxFrames: 1280,
    // 名字沿用 R0，含义收紧为「全部物理输入字节」：帧头 + 块头 + 正文 + 探测 + 重试。
    maxCompressedBytes: 10_485_760,
    maxDecompressedBytes: 12_582_912,
    timeoutMs: 2000,
  }),
  perQuestion: Object.freeze({
    maxCalls: 4,                    // 最多 4 窗
    maxFrames: 2560,
    maxCompressedBytes: 20_971_520,
    maxDecompressedBytes: 25_165_824,
    timeoutMs: 4000,
  }),
  maxWindow: 200,
  maxConcurrent: 1,
});

// ---------- 基础工具 ----------

function nowMs() {
  return Date.now();
}

function sha256Hex(s) {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

function isInt(v) {
  return typeof v === 'number' && Number.isSafeInteger(v);
}

function isNonNegInt(v) {
  return isInt(v) && v >= 0;
}

function collapse(s) {
  return s.replace(/\s+/g, ' ').trim();
}

function timeIso(ms) {
  return isInt(ms) ? new Date(ms).toISOString() : null;
}

function toStr(v) {
  return typeof v === 'bigint' ? v.toString() : String(v);
}

function round2(n) {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

// ---------- 账本 ----------

function cloneLimits(over) {
  const src = over && typeof over === 'object' ? over : {};
  const perCall = Object.assign({}, DEFAULT_LIMITS.perCall, src.perCall || {});
  const perQuestion = Object.assign({}, DEFAULT_LIMITS.perQuestion, src.perQuestion || {});
  for (const k of ['maxFrames', 'maxCompressedBytes', 'maxDecompressedBytes', 'timeoutMs']) {
    if (!isNonNegInt(perCall[k])) perCall[k] = DEFAULT_LIMITS.perCall[k];
    if (!isNonNegInt(perQuestion[k])) perQuestion[k] = DEFAULT_LIMITS.perQuestion[k];
  }
  if (!isNonNegInt(perQuestion.maxCalls) || perQuestion.maxCalls < 1) perQuestion.maxCalls = DEFAULT_LIMITS.perQuestion.maxCalls;
  const maxWindow = isNonNegInt(src.maxWindow) && src.maxWindow > 0 ? src.maxWindow : DEFAULT_LIMITS.maxWindow;
  const maxConcurrent = isNonNegInt(src.maxConcurrent) && src.maxConcurrent > 0 ? src.maxConcurrent : DEFAULT_LIMITS.maxConcurrent;
  return { perCall, perQuestion, maxWindow, maxConcurrent };
}

export function createMeter(overrides) {
  return {
    limits: cloneLimits(overrides),
    calls: 0,
    framesDecoded: 0,
    bytesRead: 0,
    compressedBytes: 0,
    decompressedBytes: 0,
    elapsedMs: 0,
    active: 0,
    peakActive: 0,
  };
}

function ensureMeter(raw, diagnostics) {
  if (!raw || typeof raw !== 'object') return createMeter();
  const meter = raw;
  if (!meter.limits || typeof meter.limits !== 'object') {
    meter.limits = cloneLimits(null);
    diagnostics.push('meter-limits-defaulted');
  }
  for (const k of ['calls', 'framesDecoded', 'bytesRead', 'compressedBytes', 'decompressedBytes', 'elapsedMs', 'active', 'peakActive']) {
    if (!isNonNegInt(meter[k])) meter[k] = 0;
  }
  return meter;
}

function callBudget(meter) {
  const pc = meter.limits.perCall;
  const pq = meter.limits.perQuestion;
  return {
    maxFrames: Math.max(0, Math.min(pc.maxFrames, pq.maxFrames - meter.framesDecoded)),
    maxInputBytes: Math.max(0, Math.min(pc.maxCompressedBytes, pq.maxCompressedBytes - meter.bytesRead)),
    maxDecompressedBytes: Math.max(0, Math.min(pc.maxDecompressedBytes, pq.maxDecompressedBytes - meter.decompressedBytes)),
  };
}

export function describeMeter(meter) {
  const m = ensureMeter(meter, []);
  const pq = m.limits.perQuestion;
  return {
    calls: m.calls,
    maxCalls: pq.maxCalls,
    framesDecoded: m.framesDecoded,
    maxFrames: pq.maxFrames,
    mib: {
      input: round2(m.bytesRead / MIB),
      framePayload: round2(m.compressedBytes / MIB),
      decompressed: round2(m.decompressedBytes / MIB),
    },
    utilization: {
      calls: round2(m.calls / Math.max(1, pq.maxCalls)),
      frames: round2(m.framesDecoded / Math.max(1, pq.maxFrames)),
      input: round2(m.bytesRead / Math.max(1, pq.maxCompressedBytes)),
      decompressed: round2(m.decompressedBytes / Math.max(1, pq.maxDecompressedBytes)),
      time: round2(m.elapsedMs / Math.max(1, pq.timeoutMs)),
    },
    active: m.active,
    peakActive: m.peakActive,
    limits: cloneLimits(m.limits),
  };
}

// ---------- 文件身份 ----------

function identityOf(st) {
  return {
    size: toStr(st.size),
    mtimeNs: toStr(st.mtimeNs),
    ctimeNs: toStr(st.ctimeNs),
    dev: toStr(st.dev),
    ino: toStr(st.ino),
  };
}

function versionOf(identity) {
  const sec = Number(BigInt(identity.mtimeNs) / 1000000n);
  return identity.size + ':' + sec;
}

function identityEqual(a, b) {
  return !!a && !!b
    && a.size === b.size
    && a.mtimeNs === b.mtimeNs
    && a.ctimeNs === b.ctimeNs
    && a.dev === b.dev
    && a.ino === b.ino;
}

// ---------- 只读缓存：帧偏移 + 已定位目标（同池记账，不存正文） ----------
// 两个池共用一套字节预算：合计 <= 128 MiB，单会话（两个池相加）<= 20 MiB。
// 帧偏移条目按“基帧 + 密集数组”存（不造稀疏大数组），字节按保守公式估算；
// 定位条目只含偏移与校验字段。任一超限都从最旧条目开始淘汰，绝不靠 cache 授权读几何。

const CACHE_TOTAL_DEFAULT_BYTES = 128 * MIB;
const CACHE_SESSION_DEFAULT_BYTES = 20 * MIB;
let CACHE_MAX_BYTES = CACHE_TOTAL_DEFAULT_BYTES;
let CACHE_SESSION_BYTES = CACHE_SESSION_DEFAULT_BYTES;

const FRAME_ENTRY_OVERHEAD = 96;

const FRAME_CACHE = new Map();
const LOCATE = new Map();
const SESSION_BYTES = new Map();    // session -> 两个池合计字节（增量维护）
let frameBytesUsed = 0;
let locateBytesUsed = 0;
let cacheClock = 0;

function sessionAdd(sess, delta) {
  const cur = (SESSION_BYTES.get(sess) || 0) + delta;
  if (cur <= 0) SESSION_BYTES.delete(sess);
  else SESSION_BYTES.set(sess, cur);
}

function frameCacheKey(file, identity) {
  if (identity.dev !== '0' || identity.ino !== '0') return 'i:' + identity.dev + ':' + identity.ino;
  return 'p:' + file;
}

function frameEntryBytes(entry) {
  return FRAME_ENTRY_OVERHEAD + String(entry.key).length + 8 * entry.offsets.length;
}

function frameOffsetAt(entry, fi) {
  if (!entry || !entry.alive) return undefined;
  const i = fi - entry.base;
  if (!Number.isInteger(i) || i < 0 || i >= entry.offsets.length) return undefined;
  return entry.offsets[i];
}

function dropFrameEntry(key) {
  const e = FRAME_CACHE.get(key);
  if (!e) return false;
  FRAME_CACHE.delete(key);
  e.alive = false;
  frameBytesUsed -= e.bytes;
  if (frameBytesUsed < 0) frameBytesUsed = 0;
  sessionAdd(e.session, -e.bytes);
  return true;
}

function dropLocateEntry(key) {
  const e = LOCATE.get(key);
  if (!e) return false;
  LOCATE.delete(key);
  locateBytesUsed -= e.bytes;
  if (locateBytesUsed < 0) locateBytesUsed = 0;
  sessionAdd(e.session, -e.bytes);
  return true;
}

function oldestCacheEntry(filter) {
  let best = null;
  let bestTouch = Infinity;
  for (const [key, e] of FRAME_CACHE) {
    if (filter && !filter(e)) continue;
    if (e.touch < bestTouch) { bestTouch = e.touch; best = { pool: 'frame', key }; }
  }
  for (const [key, e] of LOCATE) {
    if (filter && !filter(e)) continue;
    if (e.touch < bestTouch) { bestTouch = e.touch; best = { pool: 'locate', key }; }
  }
  return best;
}

function firstOverSession() {
  for (const [sess, n] of SESSION_BYTES) if (n > CACHE_SESSION_BYTES) return sess;
  return null;
}

function cacheTrim() {
  let guard = FRAME_CACHE.size + LOCATE.size + 4;
  while (guard > 0) {
    guard -= 1;
    const total = frameBytesUsed + locateBytesUsed;
    const over = total > CACHE_MAX_BYTES ? null : firstOverSession();
    if (total <= CACHE_MAX_BYTES && !over) break;
    const victim = over ? oldestCacheEntry((e) => e.session === over) : oldestCacheEntry(null);
    if (!victim) break;
    if (victim.pool === 'frame') dropFrameEntry(victim.key);
    else dropLocateEntry(victim.key);
  }
}

function frameCacheGet(file, identity) {
  const key = frameCacheKey(file, identity);
  const entry = FRAME_CACHE.get(key);
  if (!entry) return null;
  if (!entry.alive || !identityEqual(entry.identity, identity)) {
    dropFrameEntry(key);
    return null;
  }
  entry.touch = ++cacheClock;
  return entry;
}

function frameCacheTake(file, identity, session) {
  const hit = frameCacheGet(file, identity);
  if (hit) return hit;
  const key = frameCacheKey(file, identity);
  const sess = session || 'nosession';
  const entry = {
    key,
    identity: Object.assign({}, identity),
    session: sess,
    base: null,
    offsets: [],
    complete: false,
    totalFrames: null,
    bytes: FRAME_ENTRY_OVERHEAD + key.length,
    alive: true,
    touch: ++cacheClock,
  };
  FRAME_CACHE.set(key, entry);
  frameBytesUsed += entry.bytes;
  sessionAdd(sess, entry.bytes);
  while (FRAME_CACHE.size > FRAME_CACHE_MAX) {
    let victimKey = null;
    let victimTouch = Infinity;
    for (const [k, e] of FRAME_CACHE) if (e.touch < victimTouch) { victimTouch = e.touch; victimKey = k; }
    if (!victimKey) break;
    dropFrameEntry(victimKey);
  }
  cacheTrim();
  return entry;
}

// 扫描到某帧时登记偏移；条目被预算淘汰后返回 false，调用方仍可继续读（只是不再用 cache 授权）
function frameCacheNoteOffset(entry, fi, frameStart) {
  if (!entry || !entry.alive) return false;
  const before = entry.bytes;
  if (entry.base === null) {
    entry.base = fi;
    entry.offsets = [frameStart];
  } else {
    const i = fi - entry.base;
    if (i === entry.offsets.length) entry.offsets.push(frameStart);
    else if (i > entry.offsets.length) { entry.base = fi; entry.offsets = [frameStart]; }
    else if (i >= 0) entry.offsets[i] = frameStart;
    else return false;
  }
  entry.bytes = frameEntryBytes(entry);
  frameBytesUsed += entry.bytes - before;
  sessionAdd(entry.session, entry.bytes - before);
  entry.touch = ++cacheClock;
  if (entry.offsets.length > FRAME_CACHE_MAX_OFFSETS) {
    dropFrameEntry(entry.key);
    return false;
  }
  cacheTrim();
  return entry.alive;
}

function frameCacheComplete(entry, totalFrames) {
  if (!entry || !entry.alive) return;
  entry.complete = true;
  entry.totalFrames = totalFrames;
  entry.touch = ++cacheClock;
  cacheTrim();
}

function cachedFrameLength(entry, fi, size) {
  const cur = frameOffsetAt(entry, fi);
  if (cur === undefined) return null;
  const nxt = frameOffsetAt(entry, fi + 1);
  if (nxt !== undefined) return nxt > cur ? nxt - cur : null;
  if (entry.complete && entry.totalFrames === fi + 1) {
    const len = size - cur;
    return len > 0 ? len : null;
  }
  return null;
}

export function __clearFrameCache() {
  for (const e of FRAME_CACHE.values()) {
    frameBytesUsed -= e.bytes;
    sessionAdd(e.session, -e.bytes);
  }
  FRAME_CACHE.clear();
  if (frameBytesUsed < 0) frameBytesUsed = 0;
}

// ---------- 已定位目标帧索引（仅 window=0；只存偏移与校验字段，不存正文） ----------
// window=0 的已定位目标按 (文件身份+版本, session, seq) 记住“目标在哪个帧”；
// 命中后仍真实读取并解压该帧、逐行校验 seq/角色/事件类型/指纹；任何不符即丢弃索引冷重扫。
// 与帧偏移表共用 128 MiB / 20 MiB 预算（见上）。

function locateKey(file, identity, session, seq) {
  return frameCacheKey(file, identity) + '|' + (session || 'nosession') + '|' + seq;
}

function locateGet(file, identity, session, seq) {
  const key = locateKey(file, identity, session, seq);
  const e = LOCATE.get(key);
  if (!e) return null;
  const sess = session || 'nosession';
  if (e.seq !== seq || e.session !== sess || !identityEqual(e.identity, identity)) {
    dropLocateEntry(key); // 文件修订变了（重写/删档重建/被替换）：索引立即失效
    return null;
  }
  e.touch = ++cacheClock;
  return Object.assign({ key }, e);
}

function locatePut(file, identity, session, seq, data) {
  const key = locateKey(file, identity, session, seq);
  dropLocateEntry(key);
  const sess = session || 'nosession';
  const meta = {
    identity: Object.assign({}, identity),
    session: sess,
    seq,
    frame: data.frame,
    offset: data.offset,
    length: data.length,
    role: data.role,
    eventType: data.eventType,
    fingerprint: data.fingerprint,
  };
  const bytes = key.length + JSON.stringify(meta).length + 64;
  const entry = Object.assign({ key, bytes }, meta, { touch: ++cacheClock });
  LOCATE.set(key, entry);
  locateBytesUsed += bytes;
  sessionAdd(sess, bytes);
  cacheTrim();
  return entry;
}

function locatorMatches(hit, proj) {
  return !!hit && !!proj
    && hit.role === proj.role
    && hit.eventType === proj.eventType
    && hit.fingerprint === proj.fingerprint;
}

export function __clearLocateCache() {
  for (const e of LOCATE.values()) {
    locateBytesUsed -= e.bytes;
    sessionAdd(e.session, -e.bytes);
  }
  LOCATE.clear();
  if (locateBytesUsed < 0) locateBytesUsed = 0;
}

export function __clearCache() {
  __clearFrameCache();
  __clearLocateCache();
}

export function __frameCache() {
  const entries = [];
  for (const e of FRAME_CACHE.values()) {
    entries.push({
      identity: Object.assign({}, e.identity),
      session: e.session,
      frames: e.offsets.length,
      base: e.base,
      bytes: e.bytes,
      complete: !!e.complete,
      totalFrames: e.totalFrames,
      hasText: false,
    });
  }
  return {
    size: FRAME_CACHE.size,
    bytes: frameBytesUsed,
    maxBytes: CACHE_MAX_BYTES,
    sessionMax: CACHE_SESSION_BYTES,
    entries,
  };
}

export function __locateCache() {
  const sessions = {};
  for (const e of LOCATE.values()) sessions[e.session] = (sessions[e.session] || 0) + e.bytes;
  const items = [];
  for (const e of LOCATE.values()) {
    items.push({
      seq: e.seq,
      session: e.session,
      frame: e.frame,
      offset: e.offset,
      length: e.length,
      role: e.role,
      eventType: e.eventType,
      bytes: e.bytes,
      hasText: false,
    });
  }
  return {
    size: LOCATE.size,
    bytes: locateBytesUsed,
    totalBytes: frameBytesUsed + locateBytesUsed,
    maxBytes: CACHE_MAX_BYTES,
    sessionMax: CACHE_SESSION_BYTES,
    sessions,
    items,
  };
}

export function __cacheBytes() {
  const sessions = {};
  for (const [sess, n] of SESSION_BYTES) {
    let framePart = 0;
    for (const e of FRAME_CACHE.values()) if (e.session === sess) framePart += e.bytes;
    sessions[sess] = { frameBytes: framePart, locateBytes: Math.max(0, n - framePart), totalBytes: n };
  }
  return {
    frameBytes: frameBytesUsed,
    locateBytes: locateBytesUsed,
    totalBytes: frameBytesUsed + locateBytesUsed,
    maxBytes: CACHE_MAX_BYTES,
    sessionMax: CACHE_SESSION_BYTES,
    size: FRAME_CACHE.size + LOCATE.size,
    sessions,
  };
}

export function __setCacheLimits(totalBytes, sessionBytes) {
  if (totalBytes !== undefined && totalBytes !== null) CACHE_MAX_BYTES = Math.max(256, Number(totalBytes) || 0);
  if (sessionBytes !== undefined && sessionBytes !== null) CACHE_SESSION_BYTES = Math.max(128, Number(sessionBytes) || 0);
  cacheTrim();
  return __cacheBytes();
}

// 兼容旧自测/调用方：定位索引与帧偏移表已共用同一预算，旧名字直接转发
export const __setLocateLimits = __setCacheLimits;

// ---------- 内部错误 ----------

class LimitStop extends Error {
  constructor(key) {
    super('limit:' + key);
    this.name = 'LimitStop';
    this.isLimitStop = true;
    this.limitKey = key;
  }
}

class FrameStop extends Error {
  constructor(tag, detail) {
    super(tag + ': ' + detail);
    this.name = 'FrameStop';
    this.isFrameStop = true;
    this.frameTag = tag;
    this.frameDetail = detail;
  }
}

// ---------- 流式读取器（每次真实 pread 立即记账） ----------

class FrameReader {
  constructor(fd, size, usage, meter, budget, timeUp) {
    this.fd = fd;
    this.size = size;
    this.usage = usage;
    this.meter = meter;
    this.budget = budget;
    this.timeUp = timeUp;
    this.buf = Buffer.alloc(0);
    this.bufStart = 0;
    this.pos = 0;
    this.stopped = null;
  }

  seek(pos) {
    this.pos = pos;
    const end = this.bufStart + this.buf.length;
    if (pos < this.bufStart || pos > end) {
      this.buf = Buffer.alloc(0);
      this.bufStart = pos;
    }
    this.stopped = null;
  }

  available() {
    return this.bufStart + this.buf.length - this.pos;
  }

  readRoom() {
    return this.budget.maxInputBytes - this.usage.readBytes;
  }

  fillNeed(n) {
    while (this.available() < n) {
      if (this.timeUp()) { this.stopped = 'time'; return false; }
      const room = this.readRoom();
      if (room <= 0) { this.stopped = 'bytes'; return false; }
      const bufEnd = this.bufStart + this.buf.length;
      const fileRoom = this.size - bufEnd;
      if (fileRoom <= 0) { this.stopped = 'eof'; return false; }
      const need = n - this.available();
      const want = Math.min(Math.max(FILL_CHUNK, need), READ_CHUNK, room, fileRoom);
      const chunk = Buffer.allocUnsafe(want);
      let got = 0;
      while (got < want) {
        let r = 0;
        try {
          r = fs.readSync(this.fd, chunk, got, want - got, bufEnd + got);
        } catch (e) {
          this.stopped = 'io';
          throw e;
        }
        if (r <= 0) break;
        got += r;
      }
      if (got <= 0) { this.stopped = 'eof'; return false; }
      this.usage.readBytes += got;
      this.meter.bytesRead += got;
      const piece = chunk.subarray(0, got);
      this.buf = this.buf.length ? Buffer.concat([this.buf, piece]) : Buffer.from(piece);
    }
    return true;
  }

  take(n) {
    if (n === 0) return Buffer.alloc(0);
    if (!isNonNegInt(n)) throw new FrameStop('bad-length', String(n));
    if (!this.fillNeed(n)) {
      if (this.stopped === 'bytes') throw new LimitStop('perCall.maxCompressedBytes');
      if (this.stopped === 'time') throw new LimitStop('perCall.timeoutMs');
      throw new FrameStop('frame-truncated', 'need ' + n + ' at ' + this.pos + ' of ' + this.size);
    }
    const from = this.pos - this.bufStart;
    const view = this.buf.subarray(from, from + n);
    this.pos += n;
    return view;
  }

  compact() {
    const used = this.pos - this.bufStart;
    if (used <= 0) return;
    if (used >= this.buf.length) {
      this.bufStart = this.pos;
      this.buf = Buffer.alloc(0);
    } else if (used >= FILL_CHUNK) {
      this.buf = this.buf.subarray(used);
      this.bufStart = this.pos;
    }
  }
}

// ---------- zstd 帧解析（按规范长度，不猜 magic） ----------

function readFrameHeader(r) {
  const start = r.pos;
  const magicBuf = r.take(4);
  const magic = magicBuf.readUInt32LE(0);
  if ((magic & SKIPPABLE_MASK) === SKIPPABLE_BASE) {
    const size = r.take(4).readUInt32LE(0);
    return { kind: 'skippable', start, size };
  }
  if (magic !== ZSTD_MAGIC) {
    throw new FrameStop(start === 0 ? 'no-zstd-frame' : 'frame-magic-mismatch', 'magic at ' + start);
  }
  const parts = [magicBuf];
  const descBuf = r.take(1);
  parts.push(descBuf);
  const desc = descBuf[0];
  if (desc & 0x08) throw new FrameStop('reserved-bit', 'descriptor 0x' + desc.toString(16));
  const fcsFlag = (desc >> 6) & 3;
  const singleSegment = (desc >> 5) & 1;
  const hasChecksum = ((desc >> 2) & 1) === 1;
  const dictFlag = desc & 3;
  if (!singleSegment) parts.push(r.take(1));
  const dictLen = dictFlag === 0 ? 0 : dictFlag === 1 ? 1 : dictFlag === 2 ? 2 : 4;
  if (dictLen) {
    parts.push(r.take(dictLen));
    throw new FrameStop('dictionary-unsupported', 'dictFlag ' + dictFlag);
  }
  let declaredSize = null;
  const fcsLen = fcsFlag === 0 ? (singleSegment ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8;
  if (fcsLen) {
    const fb = r.take(fcsLen);
    parts.push(fb);
    if (fcsLen === 1) declaredSize = fb[0];
    else if (fcsLen === 2) declaredSize = fb.readUInt16LE(0) + 256;
    else if (fcsLen === 4) declaredSize = fb.readUInt32LE(0);
    else {
      const big = fb.readBigUInt64LE(0);
      declaredSize = big > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(big);
    }
  }
  const head = parts.length === 1 ? parts[0] : Buffer.concat(parts);
  return { kind: 'zstd', start, head, declaredSize, hasChecksum };
}

function readFrameBody(r, h, decompRoom) {
  const parts = [h.head];
  let last = false;
  while (!last) {
    const bh = r.take(3);
    const v = bh[0] | (bh[1] << 8) | (bh[2] << 16);
    last = (v & 1) === 1;
    const blockType = (v >> 1) & 3;
    const blockSize = v >>> 3;
    parts.push(bh);
    if (blockType === 3) throw new FrameStop('reserved-block-type', 'size ' + blockSize);
    if (blockType === 1) {
      if (blockSize > decompRoom) throw new LimitStop('perCall.maxDecompressedBytes');
      parts.push(r.take(1));
    } else if (blockSize > 0) {
      if (blockType === 0 && blockSize > decompRoom) throw new LimitStop('perCall.maxDecompressedBytes');
      parts.push(r.take(blockSize));
    }
  }
  if (h.hasChecksum) parts.push(r.take(4));
  return parts.length === 1 ? parts[0] : Buffer.concat(parts);
}

function decompressFrame(buf, room) {
  let res;
  try {
    res = zlib.zstdDecompressSync(buf, { maxOutputLength: Math.max(1, room), info: true });
  } catch (e) {
    const code = e && e.code;
    if (code === 'ERR_BUFFER_TOO_LARGE') throw new LimitStop('perCall.maxDecompressedBytes');
    throw new FrameStop('decompress', String((e && e.message) || e).slice(0, 200));
  }
  const raw = res && res.buffer ? res.buffer : Buffer.alloc(0);
  const engine = res && res.engine;
  if (engine && engine.bytesWritten !== undefined && engine.bytesWritten !== null) {
    const consumed = Number(engine.bytesWritten);
    if (Number.isFinite(consumed) && consumed !== buf.length) {
      throw new FrameStop('frame-length-mismatch', 'consumed ' + consumed + ' parsed ' + buf.length);
    }
  }
  return raw;
}

// ---------- 事件投影（窗口只认 user/assistant 消息单位） ----------

function roleOf(event) {
  const t = event && event.type;
  if (t === 'user/message') {
    const src = event.data && event.data.source;
    const kind = src && typeof src === 'object' ? src.kind : undefined;
    if (typeof kind !== 'string' || kind === '' || kind === 'user') return 'user';
    return 'user:' + kind;
  }
  if (t === 'assistant/message') return 'assistant';
  if (t === 'system/message') return 'system';
  if (typeof t === 'string' && t.slice(0, 5) === 'tool/') return 'tool';
  return 'other';
}

function isMessageUnit(event) {
  const role = roleOf(event);
  return role === 'user' || role === 'assistant';
}

function contentParts(event) {
  const t = event && event.type;
  const data = event && event.data;
  if (!data || typeof data !== 'object') return null;
  if (t === 'user/message') {
    const src = data.source;
    const kind = src && typeof src === 'object' ? src.kind : undefined;
    const k = typeof kind === 'string' ? kind : '';
    if (k !== '' && k !== 'user') return null;
    return Array.isArray(data.content) ? data.content : null;
  }
  if (t === 'assistant/message') {
    const msg = data.message;
    if (!msg || typeof msg !== 'object' || !Array.isArray(msg.content)) return null;
    return msg.content;
  }
  return null;
}

function rawTextOf(parts) {
  if (!Array.isArray(parts)) return '';
  const out = [];
  for (const p of parts) {
    if (p && p.type === 'text' && typeof p.text === 'string') out.push(p.text);
  }
  return out.join('\n');
}

function makeProjection(f) {
  const text = f.text;
  const eventKey = f.session ? 'dsh|' + f.session + '|' + f.seq + '|' + f.eventType : 'dsh||' + f.seq + '|' + f.eventType;
  return {
    seq: f.seq,
    role: f.role,
    time: f.time,
    timeIso: timeIso(f.time),
    eventType: f.eventType,
    deliverable: text.length > 0,
    text,
    textUtf16: text.length,
    textUtf8: Buffer.byteLength(text, 'utf8'),
    fingerprint: text.length > 0 ? sha256Hex(text.normalize('NFKC')) : null,
    fingerprintAlgo: FINGERPRINT_ALGO,
    normalizedFingerprint: text.length > 0 ? sha256Hex(collapse(text).normalize('NFKC')) : null,
    eventKey,
    eventKeyFingerprint: sha256Hex(eventKey.normalize('NFKC')),
    eventKeyAlgo: EVENT_KEY_ALGO,
    surfaceOp: f.surfaceOp === undefined ? null : f.surfaceOp,
    frame: f.frame === undefined ? null : f.frame,
  };
}

function projectEvent(event, frame, session) {
  const eventType = typeof event.type === 'string' ? event.type : 'unknown';
  const time = typeof event.time === 'number' && Number.isFinite(event.time) ? event.time : null;
  return makeProjection({
    seq: isInt(event.seq) ? event.seq : null,
    role: roleOf(event),
    time,
    eventType,
    text: rawTextOf(contentParts(event)),
    surfaceOp: event.surfaceOp === undefined ? null : event.surfaceOp,
    frame,
    session,
  });
}

function sanitizeRing(raw, reqBefore, session) {
  if (!Array.isArray(raw) || reqBefore <= 0) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    if (item.role !== 'user' && item.role !== 'assistant') continue;
    if (item.eventType !== 'user/message' && item.eventType !== 'assistant/message') continue;
    if (typeof item.text !== 'string') continue;
    out.push(makeProjection({
      seq: isInt(item.seq) ? item.seq : null,
      role: item.role,
      time: typeof item.time === 'number' && Number.isFinite(item.time) ? item.time : null,
      eventType: item.eventType,
      text: item.text,
      surfaceOp: item.surfaceOp === undefined ? null : item.surfaceOp,
      frame: isInt(item.frame) ? item.frame : null,
      session,
    }));
  }
  while (out.length > reqBefore) out.shift();
  return out;
}

// ---------- session ----------

const UUID_RE = /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/;

function resolveSession(file, explicit) {
  if (typeof explicit === 'string' && explicit) return explicit;
  const base = path.basename(file);
  const m = UUID_RE.exec(base);
  if (m) return 'session-' + m[1];
  const parent = path.basename(path.dirname(file));
  const pm = UUID_RE.exec(parent);
  if (pm) return 'session-' + pm[1];
  return null;
}

// ---------- 主入口 ----------

export function readArchiveWindow(opts) {
  const diagnostics = [];
  const t0 = nowMs();
  const o = opts && typeof opts === 'object' ? opts : null;

  function early(status, reason, extra) {
    return Object.assign({
      status,
      reason: reason || null,
      events: [],
      target: null,
      limit: null,
      window: { before: 0, after: 0, requested: 0, returned: 0, truncated: false, returnedBefore: 0, returnedAfter: 0 },
      frames: { total: null, startFrame: 0, decoded: 0, scannedTo: 0, skipped: 0, cached: 0 },
      file: o && typeof o.file === 'string' ? o.file : null,
      fileVersion: null,
      bytes: null,
      session: null,
      watermark: o && isInt(o.watermark) ? o.watermark : null,
      watermarkDetail: { maxCommittedSeq: o && isInt(o.watermark) ? o.watermark : null },
      seq: o && isInt(o.seq) ? o.seq : null,
      lastSeqSeen: null,
      usage: null,
      meterSnapshot: null,
      continuation: null,
      badLines: 0,
      diagnostics,
    }, extra || {});
  }

  if (!o) return early(STATUS.INVALID, 'file-missing');
  if (typeof o.file !== 'string' || o.file.length === 0) return early(STATUS.INVALID, 'file-missing');
  if (!path.isAbsolute(o.file)) return early(STATUS.INVALID, 'file-not-absolute');
  if (!isNonNegInt(o.seq)) return early(STATUS.INVALID, 'seq-not-integer');
  if (o.before !== undefined && !isNonNegInt(o.before)) return early(STATUS.INVALID, 'before-not-integer');
  if (o.after !== undefined && !isNonNegInt(o.after)) return early(STATUS.INVALID, 'after-not-integer');
  if (o.meter !== undefined && (o.meter === null || typeof o.meter !== 'object')) return early(STATUS.INVALID, 'meter-invalid');

  const meter = ensureMeter(o.meter, diagnostics);
  const limits = meter.limits;
  const before = o.before === undefined ? 0 : o.before;
  const after = o.after === undefined ? 0 : o.after;
  const reqBefore = Math.min(before, limits.maxWindow);
  const reqAfter = Math.min(after, limits.maxWindow);
  if (before > limits.maxWindow || after > limits.maxWindow) diagnostics.push('window-clipped');
  if (o.maxChars !== undefined) diagnostics.push('maxChars-ignored');

  const session = resolveSession(o.file, o.session);
  const watermark = isInt(o.watermark) ? o.watermark : null;

  let timeLimit = Math.min(limits.perCall.timeoutMs, limits.perQuestion.timeoutMs - meter.elapsedMs);
  if (isInt(o.deadline)) timeLimit = Math.min(timeLimit, o.deadline - t0);
  if (timeLimit <= 0) {
    return early(STATUS.PARTIAL, null, { limit: 'perCall.timeoutMs', session });
  }
  if (watermark !== null && o.seq > watermark) {
    return early(STATUS.STALE, 'seq-above-watermark', { session, limit: null });
  }
  if (meter.active >= limits.maxConcurrent) {
    return early(STATUS.BUSY, 'meter-busy', { session });
  }
  if (meter.calls >= limits.perQuestion.maxCalls) {
    return early(STATUS.PARTIAL, null, { session, limit: 'perQuestion.maxCalls' });
  }

  const budget = callBudget(meter);
  if (budget.maxFrames <= 0) return early(STATUS.PARTIAL, null, { session, limit: 'perCall.maxFrames' });
  if (budget.maxInputBytes <= 0) return early(STATUS.PARTIAL, null, { session, limit: 'perCall.maxCompressedBytes' });
  if (budget.maxDecompressedBytes <= 0) return early(STATUS.PARTIAL, null, { session, limit: 'perCall.maxDecompressedBytes' });

  let st = null;
  try {
    st = fs.statSync(o.file, { bigint: true });
  } catch (e) {
    const code = e && e.code;
    return early(STATUS.MISSING, code === 'ENOENT' ? 'file-not-found' : 'file-unreadable', { session });
  }
  if (!st.isFile()) return early(STATUS.INVALID, 'not-a-regular-file', { session });
  if (st.size <= 0n) return early(STATUS.CORRUPT, 'empty-file', { session });

  const identity = identityOf(st);
  const fileVersion = versionOf(identity);
  const fileSize = Number(st.size);

  const usage = {
    framesDecoded: 0,
    compressedBytes: 0,
    readBytes: 0,
    decompressedBytes: 0,
    badLines: 0,
    totalLines: 0,
    skippedFrames: 0,
    cachedFrames: 0,
    ms: 0,
  };
  const decodedOffsets = [];

  let fd = null;
  let activeHeld = false;
  try {
    // 打不开（删档/撤权限/被占用）：按缺失或不可读收场，绝不从索引里拿旧结果
    try {
      fd = fs.openSync(o.file, 'r');
    } catch (e) {
      const code = e && e.code;
      return early(STATUS.MISSING, code === 'ENOENT' ? 'file-not-found' : 'file-unreadable', { session });
    }
    activeHeld = true;
    meter.active += 1;
    if (meter.active > meter.peakActive) meter.peakActive = meter.active;
    meter.calls += 1;

    const reader = new FrameReader(fd, fileSize, usage, meter, budget, () => (nowMs() - t0) >= timeLimit);

    let startFrame = 0;
    let startOffset = 0;
    let ring = [];
    let continuationUsed = false;

    const cont = o.continuation && typeof o.continuation === 'object' ? o.continuation : null;
    if (cont) {
      const versionOk = cont.fileVersion === fileVersion && identityEqual(cont.fileIdentity, identity);
      const shapeOk = cont.version === CONTINUATION_VERSION
        && cont.seq === o.seq
        && isNonNegInt(cont.nextFrame)
        && isNonNegInt(cont.nextOffset)
        && cont.nextOffset < fileSize;
      if (!versionOk || !shapeOk) {
        diagnostics.push('continuation-stale-restart');
      } else {
        const known = frameCacheGet(o.file, identity);
        const trustedByCache = !!(known && frameOffsetAt(known, cont.nextFrame) === cont.nextOffset);
        let trusted = trustedByCache;
        if (!trusted) {
          reader.seek(cont.nextOffset);
          try {
            const probe = reader.take(4);
            const pm = probe.readUInt32LE(0);
            trusted = pm === ZSTD_MAGIC || (pm & SKIPPABLE_MASK) === SKIPPABLE_BASE;
          } catch (e) {
            if (e && e.isLimitStop) throw e;
            trusted = false;
          }
        }
        if (trusted) {
          startFrame = cont.nextFrame;
          startOffset = cont.nextOffset;
          ring = sanitizeRing(cont.ring, reqBefore, session);
          continuationUsed = true;
          diagnostics.push('continuation-resumed:' + startFrame);
        } else {
          diagnostics.push('continuation-offset-untrusted');
        }
      }
    }

    // window=0 时优先用“已定位目标帧索引”：命中后仍真实读取/解压该帧并逐行校验
    const windowZero = reqBefore === 0 && reqAfter === 0;
    const cache = frameCacheTake(o.file, identity, session);
    let fi = startFrame;
    let endPos = startOffset;
    let found = false;
    let targetProj = null;
    let targetIsUnit = false;
    let events = [];
    let beforeUnits = [];
    let afterCount = 0;
    let limit = null;
    let reachedEnd = endPos >= fileSize;
    let lastSeqSeen = null;
    let stop = false;
    let frameFailure = null;
    let contNextFrame = fi;
    let contNextOffset = endPos;
    const seen = new Set();
    for (const item of ring) {
      if (isInt(item.seq)) seen.add(item.seq);
    }

    let targetSpan = null;
    let locUsed = null;
    let locRestart = false;
    // 定位索引只对 window=0 且非续窗的调用生效（非零邻窗仍走原方案）
    if (windowZero && !continuationUsed) {
      const hit = locateGet(o.file, identity, session, o.seq);
      if (hit && isNonNegInt(hit.frame) && isNonNegInt(hit.offset) && hit.length > 0 && hit.offset + hit.length <= fileSize) {
        startFrame = hit.frame;
        startOffset = hit.offset;
        fi = hit.frame;
        endPos = hit.offset;
        reachedEnd = endPos >= fileSize;
        contNextFrame = fi;
        contNextOffset = endPos;
        locUsed = hit;
        diagnostics.push('locator-hit');
      } else if (hit) {
        locateDrop(hit.key);
        diagnostics.push('locator-dropped:unusable');
      }
    }

    // 定位与实测不符时丢弃索引并冷重扫（同一调用内，不额外计调用次数）
    const resetForColdScan = () => {
      startFrame = 0;
      startOffset = 0;
      fi = 0;
      endPos = 0;
      ring = [];
      beforeUnits = [];
      events = [];
      afterCount = 0;
      found = false;
      targetProj = null;
      targetIsUnit = false;
      targetSpan = null;
      limit = null;
      reachedEnd = false;
      stop = false;
      frameFailure = null;
      lastSeqSeen = null;
      contNextFrame = 0;
      contNextOffset = 0;
      seen.clear();
      locUsed = null;
      locRestart = false;
    };

    while (!stop && endPos < fileSize) {
      if (usage.framesDecoded + usage.skippedFrames >= budget.maxFrames) {
        limit = 'perCall.maxFrames';
        contNextFrame = fi;
        contNextOffset = endPos;
        break;
      }
      if ((nowMs() - t0) >= timeLimit) {
        limit = 'perCall.timeoutMs';
        contNextFrame = fi;
        contNextOffset = endPos;
        break;
      }
      const frameStart = endPos;
      contNextFrame = fi;
      contNextOffset = frameStart;
      let frame = null;
      try {
        reader.seek(frameStart);
        const cachedLen = cachedFrameLength(cache, fi, fileSize);
        if (cachedLen !== null) {
          if (cachedLen > (budget.maxInputBytes - usage.readBytes)) throw new LimitStop('perCall.maxCompressedBytes');
          const buf = reader.take(cachedLen);
          frame = { skippable: false, start: frameStart, end: reader.pos, buffer: buf, declaredSize: null, cached: true };
        } else {
          const h = readFrameHeader(reader);
          if (h.kind === 'skippable') {
            let left = h.size;
            while (left > 0) left -= reader.take(Math.min(READ_CHUNK, left)).length;
            frame = { skippable: true, start: frameStart, end: reader.pos, buffer: null, declaredSize: null, cached: false };
          } else {
            const decompRoom = budget.maxDecompressedBytes - usage.decompressedBytes;
            if (h.declaredSize !== null && h.declaredSize > decompRoom) throw new LimitStop('perCall.maxDecompressedBytes');
            const buf = readFrameBody(reader, h, decompRoom);
            frame = { skippable: false, start: frameStart, end: reader.pos, buffer: buf, declaredSize: h.declaredSize, cached: false };
          }
        }
      } catch (e) {
        if (e && e.isLimitStop) {
          limit = e.limitKey;
          contNextFrame = fi;
          contNextOffset = frameStart;
          break;
        }
        if (e && e.isFrameStop) {
          frameFailure = e;
          break;
        }
        throw e;
      }

      frameCacheNoteOffset(cache, fi, frameStart);

      if (frame.skippable) {
        usage.skippedFrames += 1;
        fi += 1;
        endPos = frame.end;
        contNextFrame = fi;
        contNextOffset = endPos;
        if (endPos >= fileSize) reachedEnd = true;
        reader.compact();
        continue;
      }

      const decompRoom = budget.maxDecompressedBytes - usage.decompressedBytes;
      let raw = null;
      try {
        raw = decompressFrame(frame.buffer, decompRoom);
      } catch (e) {
        if (e && e.isLimitStop) {
          limit = e.limitKey;
          contNextFrame = fi;
          contNextOffset = frameStart;
          break;
        }
        if (e && e.isFrameStop) {
          frameFailure = e;
          break;
        }
        throw e;
      }
      if (frame.declaredSize !== null && raw.length !== frame.declaredSize) {
        frameFailure = new FrameStop('frame-size-mismatch', 'declared ' + frame.declaredSize + ' actual ' + raw.length);
        break;
      }

      usage.decompressedBytes += raw.length;
      meter.decompressedBytes += raw.length;
      usage.compressedBytes += frame.end - frame.start;
      meter.compressedBytes += frame.end - frame.start;
      usage.framesDecoded += 1;
      meter.framesDecoded += 1;
      if (frame.cached) usage.cachedFrames += 1;
      decodedOffsets.push(frameStart);
      fi += 1;
      endPos = frame.end;
      contNextFrame = fi;
      contNextOffset = endPos;
      if (endPos >= fileSize) reachedEnd = true;

      const text = raw.toString('utf8');
      const lines = text.split(/\r?\n/);
      const ringSnapshot = ring.slice();
      const beforeSnapshot = beforeUnits.slice();
      const foundSnapshot = found;
      const targetSnapshot = targetProj;
      const targetUnitSnapshot = targetIsUnit;
      const afterSnapshot = afterCount;
      const lastSeqSnapshot = lastSeqSeen;
      let timedOut = false;
      let windowClosed = false;

      for (let li = 0; li < lines.length; li += 1) {
        if ((li & 0xff) === 0 && (nowMs() - t0) >= timeLimit) { timedOut = true; break; }
        const line = lines[li];
        if (line === '') continue;
        usage.totalLines += 1;
        let event = null;
        try {
          event = JSON.parse(line);
        } catch (e) {
          usage.badLines += 1;
          continue;
        }
        if (!event || typeof event !== 'object' || Array.isArray(event)) {
          usage.badLines += 1;
          continue;
        }
        const seq = isInt(event.seq) ? event.seq : null;
        if (seq !== null) {
          lastSeqSeen = seq;
          if (seen.has(seq)) {
            frameFailure = new FrameStop('duplicate-seq', 'seq ' + seq + ' in frame ' + fi);
            break;
          }
          seen.add(seq);
        }
        if (frameFailure) break;
        // 窗口已满仍把本帧剩余行扫完：同一 seq 在本帧内被重写必须 fail-closed
        if (windowClosed) continue;
        const unit = isMessageUnit(event);
        if (!found) {
          if (seq !== null && seq === o.seq) {
            found = true;
            targetProj = projectEvent(event, fi, session);
            targetIsUnit = unit;
            beforeUnits = ring.slice();
            events = beforeUnits.concat([targetProj]);
            afterCount = 0;
            targetSpan = { frame: fi - 1, start: frameStart, end: frame.end };
            // 定位命中必须逐行校验：seq 已由循环命中，这里再核角色/事件类型/指纹
            if (locUsed && !locatorMatches(locUsed, targetProj)) {
              locRestart = true;
              windowClosed = true;
              break;
            }
            if (!targetIsUnit || reqAfter === 0) { stop = true; windowClosed = true; }
          } else if (unit && reqBefore > 0) {
            ring.push(projectEvent(event, fi, session));
            while (ring.length > reqBefore) ring.shift();
          }
        } else if (unit && targetIsUnit && afterCount < reqAfter) {
          events.push(projectEvent(event, fi, session));
          afterCount += 1;
          if (afterCount >= reqAfter) { stop = true; windowClosed = true; }
        }
      }

      if (locRestart) {
        diagnostics.push('locator-invalidated');
        if (locUsed && locUsed.key) locateDrop(locUsed.key);
        resetForColdScan();
        reader.compact();
        continue;
      }

      if (frameFailure) break;

      // 定位帧里根本没有该 seq：索引失效，同一调用内冷重扫
      if (locUsed && !found) {
        diagnostics.push('locator-invalidated');
        locateDrop(locUsed.key);
        resetForColdScan();
        reader.compact();
        continue;
      }

      if (timedOut) {
        if (!found) {
          ring = ringSnapshot;
          beforeUnits = beforeSnapshot;
          found = foundSnapshot;
          targetProj = targetSnapshot;
          targetIsUnit = targetUnitSnapshot;
          afterCount = afterSnapshot;
          lastSeqSeen = lastSeqSnapshot;
          events = events.slice(0, 0);
          limit = 'perCall.timeoutMs';
          contNextFrame = fi - 1;
          contNextOffset = frameStart;
          break;
        }
        stop = true;
      }

      reader.compact();
      if (stop) break;
    }

    if (cache && reachedEnd) frameCacheComplete(cache, fi);

    const snapshot = () => ({
      calls: meter.calls,
      framesDecoded: meter.framesDecoded,
      bytesRead: meter.bytesRead,
      compressedBytes: meter.compressedBytes,
      decompressedBytes: meter.decompressedBytes,
      elapsedMs: meter.elapsedMs + (nowMs() - t0),
      active: meter.active,
      peakActive: meter.peakActive,
      limits: cloneLimits(meter.limits),
    });

    const framesInfo = (extraFrames) => Object.assign({
      total: reachedEnd ? fi : (cache && cache.alive && cache.complete ? cache.totalFrames : null),
      startFrame,
      decoded: usage.framesDecoded,
      scannedTo: startFrame + usage.framesDecoded + usage.skippedFrames,
      skipped: usage.skippedFrames,
      cached: usage.cachedFrames,
      ...(o.debugOffsets === true ? { offsets: decodedOffsets.slice() } : {}),
    }, extraFrames || {});

    const usageInfo = () => ({
      framesDecoded: usage.framesDecoded,
      compressedBytes: usage.compressedBytes,
      readBytes: usage.readBytes,
      decompressedBytes: usage.decompressedBytes,
      ms: nowMs() - t0,
      badLines: usage.badLines,
      totalLines: usage.totalLines,
      skippedFrames: usage.skippedFrames,
      cachedFrames: usage.cachedFrames,
    });

    const result = (status, reason, extra) => Object.assign({
      status,
      reason: reason || null,
      events,
      target: targetProj,
      limit,
      window: {
        before: reqBefore,
        after: reqAfter,
        requested: before + after,
        returned: events.length,
        truncated: found && targetIsUnit ? (beforeUnits.length < reqBefore || afterCount < reqAfter) : false,
        returnedBefore: beforeUnits.length,
        returnedAfter: afterCount,
      },
      frames: framesInfo(),
      file: o.file,
      fileVersion,
      bytes: { read: usage.readBytes, framePayload: usage.compressedBytes, decompressed: usage.decompressedBytes },
      session,
      watermark,
      watermarkDetail: { maxCommittedSeq: watermark },
      seq: o.seq,
      lastSeqSeen,
      usage: usageInfo(),
      meterSnapshot: snapshot(),
      continuation: null,
      badLines: usage.badLines,
      diagnostics: diagnostics.slice(),
      sessionResumed: continuationUsed,
    }, extra || {});

    // 读后二次 stat：缩小/同尺寸换身份 = 读到一半被改，fail-closed；变大只记诊断（append-only 归档）
    let endSt = null;
    try {
      endSt = fs.statSync(o.file, { bigint: true });
    } catch (e) {
      return result(STATUS.CORRUPT, 'file-disappeared-during-read', { events: [], target: null, frames: framesInfo({ total: null, failedAt: null }), continuation: null, limit: null });
    }
    const endIdentity = identityOf(endSt);
    if (endIdentity.size < identity.size || (endIdentity.size === identity.size && !identityEqual(endIdentity, identity))) {
      return result(STATUS.CORRUPT, 'file-changed-during-read', { events: [], target: null, frames: framesInfo({ total: null, failedAt: null }), continuation: null, limit: null });
    }
    if (endIdentity.size > identity.size) diagnostics.push('file-grew-during-read');

    if (usage.totalLines > 0 && usage.badLines / usage.totalLines > MAX_BAD_LINE_RATIO) {
      return result(STATUS.CORRUPT, 'too-many-bad-lines', { events: [], target: null, frames: framesInfo({ total: null, failedAt: null }), continuation: null, limit: null });
    }

    if (frameFailure) {
      const tag = frameFailure.frameTag;
      let reason = 'frame-decompress-failed';
      if (tag === 'no-zstd-frame') reason = 'no-zstd-frame';
      else if (tag === 'frame-magic-mismatch') reason = 'frame-magic-mismatch';
      else if (tag === 'duplicate-seq') reason = 'duplicate-seq';
      diagnostics.push('frame-failure:' + tag);
      return result(STATUS.CORRUPT, reason, {
        events: [],
        target: null,
        frames: framesInfo({ total: null, failedAt: contNextFrame }),
        continuation: null,
        limit: null,
      });
    }

    // 只有干净的 window=0 命中才写定位索引：重复 seq/失败/超限/读取期间被改一律不写
    if (found && windowZero && !frameFailure && !limit && !locUsed && targetSpan && targetProj && targetIsUnit
        && targetProj.text.length > 0 && identityEqual(endIdentity, identity)) {
      locatePut(o.file, identity, session, o.seq, {
        frame: targetSpan.frame,
        offset: targetSpan.start,
        length: targetSpan.end - targetSpan.start,
        role: targetProj.role,
        eventType: targetProj.eventType,
        fingerprint: targetProj.fingerprint,
      });
      diagnostics.push('locator-stored');
    }

    if (found) {
      const status = targetIsUnit && targetProj && targetProj.text.length > 0 ? STATUS.OK : STATUS.NO_TEXT;
      let reason = null;
      if (status === STATUS.NO_TEXT) reason = targetIsUnit ? 'target-has-no-text-part' : 'target-not-message-unit';
      return result(status, reason, { continuation: null, limit });
    }

    if (limit) {
      const cont = {
        version: CONTINUATION_VERSION,
        nextFrame: contNextFrame,
        nextOffset: contNextOffset,
        fileVersion,
        fileIdentity: identity,
        seq: o.seq,
        totalFrames: reachedEnd ? fi : (cache && cache.alive && cache.complete ? cache.totalFrames : null),
        ring: reqBefore > 0 ? ring : [],
      };
      return result(STATUS.PARTIAL, null, { continuation: cont, limit });
    }

    if (reachedEnd) {
      return result(STATUS.MISSING, null, { continuation: null, limit: null });
    }

    const contOut = {
      version: CONTINUATION_VERSION,
      nextFrame: contNextFrame,
      nextOffset: contNextOffset,
      fileVersion,
      fileIdentity: identity,
      seq: o.seq,
      totalFrames: reachedEnd ? fi : (cache && cache.alive && cache.complete ? cache.totalFrames : null),
      ring: reqBefore > 0 ? ring : [],
    };
    return result(STATUS.PARTIAL, null, { continuation: contOut, limit: 'perCall.maxFrames' });
  } catch (e) {
    if (e && e.isLimitStop) {
      return {
        status: STATUS.PARTIAL,
        reason: null,
        events: [],
        target: null,
        limit: e.limitKey,
        window: { before: reqBefore, after: reqAfter, requested: before + after, returned: 0, truncated: false, returnedBefore: 0, returnedAfter: 0 },
        frames: { total: null, startFrame: 0, decoded: usage.framesDecoded, scannedTo: usage.framesDecoded, skipped: usage.skippedFrames, cached: usage.cachedFrames },
        file: o.file,
        fileVersion,
        bytes: { read: usage.readBytes, framePayload: usage.compressedBytes, decompressed: usage.decompressedBytes },
        session,
        watermark,
        watermarkDetail: { maxCommittedSeq: watermark },
        seq: o.seq,
        lastSeqSeen: null,
        usage: {
          framesDecoded: usage.framesDecoded,
          compressedBytes: usage.compressedBytes,
          readBytes: usage.readBytes,
          decompressedBytes: usage.decompressedBytes,
          ms: nowMs() - t0,
          badLines: usage.badLines,
          totalLines: usage.totalLines,
          skippedFrames: usage.skippedFrames,
          cachedFrames: usage.cachedFrames,
        },
        meterSnapshot: null,
        continuation: null,
        badLines: usage.badLines,
        diagnostics,
      };
    }
    if (e && e.isFrameStop) {
      return {
        status: STATUS.CORRUPT,
        reason: e.frameTag === 'no-zstd-frame' ? 'no-zstd-frame' : 'frame-decompress-failed',
        events: [],
        target: null,
        limit: null,
        window: { before: reqBefore, after: reqAfter, requested: before + after, returned: 0, truncated: false, returnedBefore: 0, returnedAfter: 0 },
        frames: { total: null, startFrame: 0, decoded: usage.framesDecoded, scannedTo: usage.framesDecoded, failedAt: 0, skipped: usage.skippedFrames, cached: usage.cachedFrames },
        file: o.file,
        fileVersion,
        bytes: { read: usage.readBytes, framePayload: usage.compressedBytes, decompressed: usage.decompressedBytes },
        session,
        watermark,
        watermarkDetail: { maxCommittedSeq: watermark },
        seq: o.seq,
        lastSeqSeen: null,
        usage: null,
        meterSnapshot: null,
        continuation: null,
        badLines: usage.badLines,
        diagnostics: diagnostics.concat(['frame-failure:' + e.frameTag]),
      };
    }
    return {
      status: STATUS.CORRUPT,
      reason: 'unexpected-error',
      events: [],
      target: null,
      limit: null,
      window: { before: reqBefore, after: reqAfter, requested: before + after, returned: 0, truncated: false, returnedBefore: 0, returnedAfter: 0 },
      frames: { total: null, startFrame: 0, decoded: usage.framesDecoded, scannedTo: null, skipped: usage.skippedFrames, cached: usage.cachedFrames },
      file: o.file,
      fileVersion,
      bytes: null,
      session,
      watermark,
      watermarkDetail: { maxCommittedSeq: watermark },
      seq: o.seq,
      lastSeqSeen: null,
      usage: null,
      meterSnapshot: null,
      continuation: null,
      badLines: usage.badLines,
      diagnostics: diagnostics.concat(['unexpected:' + String((e && e.message) || e).slice(0, 120)]),
    };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (e) { /* 关不掉不影响结论 */ }
    }
    if (activeHeld) meter.active -= 1;
    usage.ms = nowMs() - t0;
    meter.elapsedMs += usage.ms;
  }
}

export { STATUS, DEFAULT_LIMITS, FINGERPRINT_ALGO, EVENT_KEY_ALGO };

export default readArchiveWindow;
