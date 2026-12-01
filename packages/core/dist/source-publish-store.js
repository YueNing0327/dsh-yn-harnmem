/**
 * source-publish-store — R3 immutable generation publish store.
 *
 * Design (see reports/笔记原文链路-最优构建方案-20261129.md L100):
 *  - every published state is an immutable generation directory:
 *      generations/<20-digit-gen>/{manifest.json,records.json}
 *  - CURRENT is the only mutable pointer and is replaced atomically (tmp+rename).
 *  - journal/commit.json is written and fsynced BEFORE the target generation is
 *    finalized, then CURRENT is switched, then the journal is cleared. Crash
 *    recovery either rolls the publish forward (target generation complete) or
 *    discards the incomplete staging and keeps the old head.
 *  - revocations.jsonl is append-only; reads ALWAYS consult the live ledger, so a
 *    rollback or an old pinned generation can never resurrect revoked data.
 *  - rollback publishes a NEW generation (compensation), never rewinds CURRENT.
 *    Later writes are preserved by default and reported; nothing is silently lost.
 *  - pins keep an old generation alive for in-flight readers across GC.
 *
 * Zero runtime dependencies. ESM. Node >= 22.
 */
import { createHash, randomUUID } from 'node:crypto';
import { sourceSubject, primeUndo } from './source-dream-approval.js';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export const STORE_VERSION = 1;
export const GENESIS_GEN = 0;
/** Stable sentinel digest for the genesis (empty) generation. */
export const GENESIS_DIGEST = sha256Text('harnmem-publish-genesis-v1');
export const GENESIS_CREATED_AT = '1970-01-01T00:00:00.000Z';

export const ERROR_CODES = Object.freeze({
    E_INVALID_ARG: 'E_INVALID_ARG',
    E_STORE_CORRUPT: 'E_STORE_CORRUPT',
    E_GEN_MISSING: 'E_GEN_MISSING',
    E_REVISION_CONFLICT: 'E_REVISION_CONFLICT',
    E_REVOCATION_CONFLICT: 'E_REVOCATION_CONFLICT',
    E_GUARD_REJECTED: 'E_GUARD_REJECTED',
    E_REVOKED: 'E_REVOKED',
    E_ROLLBACK_DIRTY: 'E_ROLLBACK_DIRTY',
    E_KEY_DELETED: 'E_KEY_DELETED',
    E_RESURRECT_FORBIDDEN: 'E_RESURRECT_FORBIDDEN',
    E_NAMESPACE_MISMATCH: 'E_NAMESPACE_MISMATCH',
    E_PIN_NOT_FOUND: 'E_PIN_NOT_FOUND',
    E_PIN_EXPIRED: 'E_PIN_EXPIRED',
    E_LOCK_TIMEOUT: 'E_LOCK_TIMEOUT',
    E_CLOSED: 'E_CLOSED',
    // --- trusted anchor (independent durability/integrity watermark) ---
    E_ANCHOR_REQUIRED: 'E_ANCHOR_REQUIRED',
    E_ANCHOR_ROOT_MISSING: 'E_ANCHOR_ROOT_MISSING',
    E_ANCHOR_MISSING: 'E_ANCHOR_MISSING',
    E_ANCHOR_CORRUPT: 'E_ANCHOR_CORRUPT',
    E_ANCHOR_MISMATCH: 'E_ANCHOR_MISMATCH',
    E_ANCHOR_ROLLBACK: 'E_ANCHOR_ROLLBACK',
    E_ANCHOR_UNCONFIRMED: 'E_ANCHOR_UNCONFIRMED',
    E_ANCHOR_INTENT_CONFLICT: 'E_ANCHOR_INTENT_CONFLICT',
    E_ANCHOR_INSIDE_STORE: 'E_ANCHOR_INSIDE_STORE',
    E_ANCHOR_LINK_MISMATCH: 'E_ANCHOR_LINK_MISMATCH',
    E_ANCHOR_SEAL_FAILED: 'E_ANCHOR_SEAL_FAILED',
    E_ADOPT_CONFIRM_REQUIRED: 'E_ADOPT_CONFIRM_REQUIRED',
    E_ADOPT_EVIDENCE_REQUIRED: 'E_ADOPT_EVIDENCE_REQUIRED',
    E_ADOPT_EVIDENCE_MISMATCH: 'E_ADOPT_EVIDENCE_MISMATCH',
});

export class PublishError extends Error {
    constructor(code, message, details) {
        super(message);
        this.name = 'PublishError';
        this.code = code;
        this.details = details === undefined ? null : details;
    }
}

export function isPublishError(err, code) {
    return err instanceof PublishError && (code === undefined || err.code === code);
}

function fail(code, message, details) {
    throw new PublishError(code, message, details);
}

function sha256Text(text) {
    return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

/** Deterministic JSON: object keys sorted, no whitespace. */
function canon(value) {
    if (value === null) return 'null';
    const type = typeof value;
    if (type === 'string' || type === 'boolean') return JSON.stringify(value);
    if (type === 'number') {
        if (!Number.isFinite(value)) fail('E_INVALID_ARG', 'non-finite number is not JSON-serializable');
        return JSON.stringify(value);
    }
    if (type !== 'object') fail('E_INVALID_ARG', 'unsupported JSON value type: ' + type);
    if (Array.isArray(value)) return '[' + value.map(canon).join(',') + ']';
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canon(value[k])).join(',') + '}';
}

function padGen(gen) {
    return String(gen).padStart(20, '0');
}

function isoNow() {
    return new Date().toISOString();
}

function normalizeKey(key, where) {
    if (typeof key !== 'string' || key.length === 0 || key.length > 512) fail('E_INVALID_ARG', where + '.key must be a non-empty string <= 512 chars');
    return key;
}

function normalizeSubjects(subjects, where) {
    if (subjects === undefined || subjects === null) return [];
    if (!Array.isArray(subjects)) fail('E_INVALID_ARG', where + '.subjects must be an array of strings');
    const out = [];
    const seen = new Set();
    for (const s of subjects) {
        if (typeof s !== 'string' || s.length === 0 || s.length > 512) fail('E_INVALID_ARG', where + '.subjects entries must be non-empty strings');
        if (!seen.has(s)) { seen.add(s); out.push(s); }
    }
    out.sort();
    return out;
}

function sameArray(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
    return true;
}

async function readTextIfExists(file) {
    try {
        return await fs.readFile(file, 'utf8');
    } catch (err) {
        if (err && err.code === 'ENOENT') return null;
        throw err;
    }
}

async function readJsonIfExists(file) {
    const text = await readTextIfExists(file);
    if (text === null) return null;
    try {
        return JSON.parse(text);
    } catch (err) {
        fail('E_STORE_CORRUPT', 'unreadable JSON file: ' + file, { cause: String(err && err.message ? err.message : err) });
    }
}

// Security ledgers (revocations, deletions) fail closed. A silently skipped line would drop a
// revocation or a delete event and could resurface previously revoked/deleted plaintext, so any
// structural problem -- torn tail line, invalid JSON, wrong field type, non-contiguous seq -- must
// abort the operation rather than be tolerated.
function parseLedgerLines(file, text, validateEntry) {
    const out = [];
    if (text === null || text === '') return out;
    const label = path.basename(file);
    if (!text.endsWith('\n')) {
        fail('E_STORE_CORRUPT', 'security ledger has an incomplete trailing line (fail closed): ' + label, { ledger: label });
    }
    const lines = text.slice(0, -1).split('\n');
    let expectedSeq = 1;
    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        const lineNo = index + 1;
        if (line.trim() === '') {
            fail('E_STORE_CORRUPT', 'security ledger has an empty line ' + lineNo + ' (fail closed): ' + label, { ledger: label, line: lineNo });
        }
        let entry;
        try {
            entry = JSON.parse(line);
        } catch {
            fail('E_STORE_CORRUPT', 'security ledger line ' + lineNo + ' is not valid JSON (fail closed): ' + label, { ledger: label, line: lineNo });
        }
        validateEntry(entry, lineNo, label);
        if (!Number.isInteger(entry.seq) || entry.seq !== expectedSeq) {
            fail('E_STORE_CORRUPT', 'security ledger seq must be contiguous starting at 1 (fail closed): ' + label, {
                ledger: label, line: lineNo, expected: expectedSeq, actual: entry.seq,
            });
        }
        expectedSeq += 1;
        out.push(entry);
    }
    return out;
}

function validateRevocationEntry(entry, lineNo, label) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail('E_STORE_CORRUPT', 'revocation ledger line ' + lineNo + ' is not an object (fail closed): ' + label, { ledger: label, line: lineNo });
    if (typeof entry.subject !== 'string' || entry.subject.length === 0 || entry.subject.length > 512) {
        fail('E_STORE_CORRUPT', 'revocation ledger line ' + lineNo + ' has an invalid subject (fail closed): ' + label, { ledger: label, line: lineNo });
    }
    if (entry.reason !== undefined && entry.reason !== null && typeof entry.reason !== 'string') {
        fail('E_STORE_CORRUPT', 'revocation ledger line ' + lineNo + ' has an invalid reason (fail closed): ' + label, { ledger: label, line: lineNo });
    }
    for (const field of ['revokedAt', 'by', 'commitId']) {
        if (entry[field] !== undefined && entry[field] !== null && typeof entry[field] !== 'string') {
            fail('E_STORE_CORRUPT', 'revocation ledger line ' + lineNo + ' has an invalid ' + field + ' (fail closed): ' + label, { ledger: label, line: lineNo });
        }
    }
}

// A journal is part of the security boundary too: it carries the ledger keys a publish still owes.
// A malformed field must fail closed rather than default to "nothing owed", which would let a
// delete event disappear and permit same-key resurrection.
function journalLedgerKeys(journal, field) {
    const value = journal[field];
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || value.some((key) => typeof key !== 'string' || key.length === 0)) {
        fail('E_STORE_CORRUPT', 'publish journal field ' + field + ' is not a string array (fail closed)');
    }
    return value;
}

function validateDeletionEntry(entry, lineNo, label) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail('E_STORE_CORRUPT', 'deletion ledger line ' + lineNo + ' is not an object (fail closed): ' + label, { ledger: label, line: lineNo });
    if (typeof entry.key !== 'string' || entry.key.length === 0 || entry.key.length > 512) {
        fail('E_STORE_CORRUPT', 'deletion ledger line ' + lineNo + ' has an invalid key (fail closed): ' + label, { ledger: label, line: lineNo });
    }
    if (entry.action !== 'delete' && entry.action !== 'restore') {
        fail('E_STORE_CORRUPT', 'deletion ledger line ' + lineNo + ' has an invalid action (fail closed): ' + label, { ledger: label, line: lineNo });
    }
    for (const field of ['at', 'by', 'commitId']) {
        if (entry[field] !== undefined && entry[field] !== null && typeof entry[field] !== 'string') {
            fail('E_STORE_CORRUPT', 'deletion ledger line ' + lineNo + ' has an invalid ' + field + ' (fail closed): ' + label, { ledger: label, line: lineNo });
        }
    }
}

async function writeDurable(file, text) {
    const fh = await fs.open(file, 'w');
    try {
        await fh.writeFile(text, 'utf8');
        await fh.sync();
    } finally {
        await fh.close();
    }
}

async function fsyncDir(dir) {
    let fh = null;
    try {
        fh = await fs.open(dir, 'r');
        await fh.sync();
    } catch {
        // Windows cannot open a directory for fsync; the generation digest check and
        // the journal still define durable ordering. Recorded in test evidence.
    } finally {
        if (fh) await fh.close().catch(() => {});
    }
}

async function writeFileAtomic(file, text) {
    const dir = path.dirname(file);
    const tmp = path.join(dir, '.tmp-' + process.pid + '-' + randomUUID());
    await writeDurable(tmp, text);
    try {
        await fs.rename(tmp, file);
    } catch (err) {
        await fs.rm(tmp, { force: true }).catch(() => {});
        throw err;
    }
    await fsyncDir(dir);
}

async function appendDurable(file, line) {
    const fh = await fs.open(file, 'a');
    try {
        await fh.write(line, null, 'utf8');
        await fh.sync();
    } finally {
        await fh.close();
    }
}

async function removeQuiet(target) {
    await fs.rm(target, { recursive: true, force: true }).catch(() => {});
}

async function withStoreLock(root, timeoutMs, fn) {
    const real = await fs.realpath(root);
    const key = createHash('sha256').update(process.platform === 'win32' ? real.toLowerCase() : real).digest('hex').slice(0, 32);
    const address = process.platform === 'win32' ? '\\\\.\\pipe\\harnmem-pub-' + key : '/tmp/harnmem-pub-' + key + '.sock';
    const name = process.platform === 'linux' ? '\0harnmem-pub-' + key : address;
    const server = net.createServer((socket) => socket.end());
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        try {
            await new Promise((resolve, reject) => {
                server.once('error', reject);
                server.listen(name, () => { server.off('error', reject); resolve(); });
            });
            break;
        } catch (err) {
            server.removeAllListeners('listening');
            if (!err || err.code !== 'EADDRINUSE') throw err;
            if (Date.now() >= deadline) fail('E_LOCK_TIMEOUT', 'timed out waiting for store lock: ' + real);
            await new Promise((r) => setTimeout(r, 25));
        }
    }
    try {
        return await fn();
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

function publicHead(pointer, manifest) {
    return {
        gen: pointer.gen,
        digest: pointer.digest,
        recordsDigest: manifest ? manifest.recordsDigest : pointer.recordsDigest,
        revisionSeq: manifest ? manifest.revisionSeq : pointer.revisionSeq,
        recordCount: manifest ? manifest.recordCount : pointer.recordCount,
        parentGen: manifest ? manifest.parentGen : null,
        createdAt: manifest ? manifest.createdAt : null,
        namespace: manifest ? manifest.namespace : null,
        watermark: manifest ? manifest.watermark : null,
    };
}

function manifestCore(manifest) {
    return {
        version: manifest.version,
        namespace: manifest.namespace,
        gen: manifest.gen,
        parentGen: manifest.parentGen,
        parentDigest: manifest.parentDigest,
        revisionSeq: manifest.revisionSeq,
        createdAt: manifest.createdAt,
        writer: manifest.writer,
        recordCount: manifest.recordCount,
        recordsDigest: manifest.recordsDigest,
        watermark: manifest.watermark,
        meta: manifest.meta,
        rollback: manifest.rollback,
    };
}

function validateManifestShape(manifest, file) {
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) fail('E_STORE_CORRUPT', 'manifest is not an object: ' + file);
    if (!Number.isInteger(manifest.gen) || manifest.gen < 0) fail('E_STORE_CORRUPT', 'manifest.gen invalid: ' + file);
    if (manifest.version !== STORE_VERSION) fail('E_STORE_CORRUPT', 'unsupported store version ' + manifest.version + ' in ' + file);
    if (typeof manifest.digest !== 'string' || typeof manifest.recordsDigest !== 'string') fail('E_STORE_CORRUPT', 'manifest digest missing: ' + file);
    if (!Number.isInteger(manifest.revisionSeq) || manifest.revisionSeq < 0) fail('E_STORE_CORRUPT', 'manifest.revisionSeq invalid: ' + file);
    if (!Array.isArray(manifest.pendingStaging)) { /* tolerate absent */ }
}

// =================================================================== anchor ==
// A trusted anchor lives in a DIFFERENT protected root than the store. It records the confirmed
// watermark (generation + ledger line counts + rolling ledger digests) and is only advanced after
// the store's own durable publish protocol has completed. Losing, truncating or reverting store
// files therefore cannot resurrect deleted/revoked values: the reader compares the store against
// the anchor first and fails closed instead of serving an older state.

export const ANCHOR_VERSION = 1;
export const ANCHOR_MAGIC = 'harnmem-anchor';
export const ANCHOR_INTENT_MAGIC = 'harnmem-anchor-intent';
export const ANCHOR_ROOT_MAGIC = 'harnmem-anchor-root';
export const ANCHOR_ADOPT_CONFIRM = 'ADOPT-EXISTING-STORE';
const ANCHOR_SEED_REVOCATIONS = sha256Text('harnmem-anchor:revocations:v1');
const ANCHOR_SEED_DELETIONS = sha256Text('harnmem-anchor:deletions:v1');
export const ANCHOR_LEDGER_SEEDS = Object.freeze({
    revocations: ANCHOR_SEED_REVOCATIONS,
    deletions: ANCHOR_SEED_DELETIONS,
});

function anchorLedgerSeed(name) {
    return name === 'revocations' ? ANCHOR_SEED_REVOCATIONS : ANCHOR_SEED_DELETIONS;
}

/**
 * Rolling digest of raw ledger lines: H_0 = sha256(seed), H_i = sha256(H_{i-1} + "\n" + line).
 * Raw lines are used on purpose: any byte-level rewrite changes the digest.
 */
export function anchorLedgerDigest(seed, lines) {
    if (typeof seed !== 'string' || !Array.isArray(lines)) fail('E_INVALID_ARG', 'anchorLedgerDigest(seed, lines) requires a seed string and an array of lines');
    let h = seed;
    for (const line of lines) {
        if (typeof line !== 'string') fail('E_INVALID_ARG', 'anchorLedgerDigest: lines must be strings');
        h = sha256Text(h + '\n' + line);
    }
    return h;
}

function anchorChecksum(value) {
    const core = Object.assign({}, value);
    delete core.checksum;
    return sha256Text(canon(core));
}

function isSha256Hex(value) {
    return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function pathKey(p) {
    const resolved = path.resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function pathIsInside(child, parent) {
    const rel = path.relative(pathKey(parent), pathKey(child));
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function pathsOverlap(a, b) {
    return pathKey(a) === pathKey(b) || pathIsInside(a, b) || pathIsInside(b, a);
}

function validateAnchorLedgerRef(ref, file, field) {
    if (!ref || typeof ref !== 'object' || Array.isArray(ref)) fail('E_ANCHOR_CORRUPT', field + ' is not an object in ' + file);
    if (!Number.isInteger(ref.seq) || ref.seq < 0) fail('E_ANCHOR_CORRUPT', field + '.seq invalid in ' + file);
    if (!isSha256Hex(ref.digest)) fail('E_ANCHOR_CORRUPT', field + '.digest invalid in ' + file);
}

function validateAnchorShape(anchor, file, expectedAnchorId) {
    if (!anchor || typeof anchor !== 'object' || Array.isArray(anchor)) fail('E_ANCHOR_CORRUPT', 'anchor is not an object: ' + file);
    if (anchor.magic !== ANCHOR_MAGIC) fail('E_ANCHOR_CORRUPT', 'anchor magic mismatch: ' + file);
    if (anchor.version !== ANCHOR_VERSION) fail('E_ANCHOR_CORRUPT', 'unsupported anchor version in ' + file);
    if (typeof anchor.anchorId !== 'string' || !/^anc_[0-9a-f]{32}$/.test(anchor.anchorId)) fail('E_ANCHOR_CORRUPT', 'anchorId invalid in ' + file);
    if (expectedAnchorId && anchor.anchorId !== expectedAnchorId) fail('E_ANCHOR_CORRUPT', 'anchorId does not match .anchor-root.json: ' + file);
    if (typeof anchor.namespace !== 'string' || anchor.namespace === '') fail('E_ANCHOR_CORRUPT', 'anchor namespace invalid in ' + file);
    if (!isSha256Hex(anchor.storePathHash)) fail('E_ANCHOR_CORRUPT', 'anchor storePathHash invalid in ' + file);
    if (anchor.phase !== 'sealed' && anchor.phase !== 'initializing') fail('E_ANCHOR_CORRUPT', 'anchor phase invalid in ' + file);
    validateAnchorLedgerRef(anchor.revocations, file, 'revocations');
    validateAnchorLedgerRef(anchor.deletions, file, 'deletions');
    if (anchor.phase === 'sealed') {
        if (!Number.isInteger(anchor.gen) || anchor.gen < 0) fail('E_ANCHOR_CORRUPT', 'anchor gen invalid in ' + file);
        if (!isSha256Hex(anchor.digest) || !isSha256Hex(anchor.recordsDigest)) fail('E_ANCHOR_CORRUPT', 'anchor digest invalid in ' + file);
        if (!Number.isInteger(anchor.revisionSeq) || anchor.revisionSeq < 0) fail('E_ANCHOR_CORRUPT', 'anchor revisionSeq invalid in ' + file);
        if (!Number.isInteger(anchor.recordCount) || anchor.recordCount < 0) fail('E_ANCHOR_CORRUPT', 'anchor recordCount invalid in ' + file);
    } else if (anchor.gen !== null || anchor.digest !== null || anchor.recordsDigest !== null || anchor.revisionSeq !== null || anchor.recordCount !== null) {
        fail('E_ANCHOR_CORRUPT', 'initializing anchor carries a watermark in ' + file);
    }
    if (typeof anchor.createdAt !== 'string' || typeof anchor.updatedAt !== 'string') fail('E_ANCHOR_CORRUPT', 'anchor timestamps invalid in ' + file);
    if (anchor.adoptedFrom !== null && anchor.adoptedFrom !== undefined && typeof anchor.adoptedFrom !== 'string') fail('E_ANCHOR_CORRUPT', 'anchor adoptedFrom invalid in ' + file);
    if (typeof anchor.checksum !== 'string' || anchor.checksum !== anchorChecksum(anchor)) fail('E_ANCHOR_CORRUPT', 'anchor checksum mismatch: ' + file);
}

function validateAnchorMarkerShape(marker, file) {
    if (!marker || typeof marker !== 'object' || Array.isArray(marker)) fail('E_ANCHOR_CORRUPT', 'anchor root marker is not an object: ' + file);
    if (marker.magic !== ANCHOR_ROOT_MAGIC) fail('E_ANCHOR_CORRUPT', 'anchor root marker magic mismatch: ' + file);
    if (marker.version !== ANCHOR_VERSION) fail('E_ANCHOR_CORRUPT', 'unsupported anchor root marker version in ' + file);
    if (typeof marker.anchorId !== 'string' || !/^anc_[0-9a-f]{32}$/.test(marker.anchorId)) fail('E_ANCHOR_CORRUPT', 'anchor root marker anchorId invalid in ' + file);
    if (typeof marker.createdAt !== 'string') fail('E_ANCHOR_CORRUPT', 'anchor root marker createdAt invalid in ' + file);
    if (typeof marker.checksum !== 'string' || marker.checksum !== anchorChecksum(marker)) fail('E_ANCHOR_CORRUPT', 'anchor root marker checksum mismatch: ' + file);
}

function validateAnchorIntentShape(intent, file) {
    if (!intent || typeof intent !== 'object' || Array.isArray(intent)) fail('E_ANCHOR_CORRUPT', 'anchor intent is not an object: ' + file);
    if (intent.magic !== ANCHOR_INTENT_MAGIC) fail('E_ANCHOR_CORRUPT', 'anchor intent magic mismatch: ' + file);
    if (intent.version !== ANCHOR_VERSION) fail('E_ANCHOR_CORRUPT', 'unsupported anchor intent version in ' + file);
    if (typeof intent.txid !== 'string' || intent.txid === '') fail('E_ANCHOR_CORRUPT', 'anchor intent txid invalid: ' + file);
    if (intent.kind !== 'commit' && intent.kind !== 'rollback' && intent.kind !== 'revoke') fail('E_ANCHOR_CORRUPT', 'anchor intent kind invalid: ' + file);
    if (!isSha256Hex(intent.commitId)) fail('E_ANCHOR_CORRUPT', 'anchor intent commitId invalid: ' + file);
    if (typeof intent.startedAt !== 'string' || typeof intent.writer !== 'string') fail('E_ANCHOR_CORRUPT', 'anchor intent metadata invalid: ' + file);
    const parent = intent.parent;
    if (!parent || typeof parent !== 'object' || Array.isArray(parent)) fail('E_ANCHOR_CORRUPT', 'anchor intent parent invalid: ' + file);
    if (!Number.isInteger(parent.gen) || parent.gen < 0) fail('E_ANCHOR_CORRUPT', 'anchor intent parent.gen invalid: ' + file);
    if (!isSha256Hex(parent.digest) || !isSha256Hex(parent.recordsDigest)) fail('E_ANCHOR_CORRUPT', 'anchor intent parent digest invalid: ' + file);
    if (!Number.isInteger(parent.revisionSeq) || parent.revisionSeq < 0) fail('E_ANCHOR_CORRUPT', 'anchor intent parent.revisionSeq invalid: ' + file);
    if (!Number.isInteger(parent.recordCount) || parent.recordCount < 0) fail('E_ANCHOR_CORRUPT', 'anchor intent parent.recordCount invalid: ' + file);
    validateAnchorLedgerRef(parent.revocations, file, 'parent.revocations');
    validateAnchorLedgerRef(parent.deletions, file, 'parent.deletions');
    const target = intent.target;
    if (!target || typeof target !== 'object' || Array.isArray(target)) fail('E_ANCHOR_CORRUPT', 'anchor intent target invalid: ' + file);
    if (!Number.isInteger(target.gen) || target.gen < 0) fail('E_ANCHOR_CORRUPT', 'anchor intent target.gen invalid: ' + file);
    if (!isSha256Hex(target.digest) || !isSha256Hex(target.recordsDigest)) fail('E_ANCHOR_CORRUPT', 'anchor intent target digest invalid: ' + file);
    if (!Number.isInteger(target.revisionSeq) || target.revisionSeq < 0) fail('E_ANCHOR_CORRUPT', 'anchor intent target.revisionSeq invalid: ' + file);
    if (!Number.isInteger(target.recordCount) || target.recordCount < 0) fail('E_ANCHOR_CORRUPT', 'anchor intent target.recordCount invalid: ' + file);
    if (typeof target.ledgerOnly !== 'boolean') fail('E_ANCHOR_CORRUPT', 'anchor intent target.ledgerOnly invalid: ' + file);
    if (typeof intent.checksum !== 'string' || intent.checksum !== anchorChecksum(intent)) fail('E_ANCHOR_CORRUPT', 'anchor intent checksum mismatch: ' + file);
}

function sealedWatermarkOf(anchor) {
    return {
        gen: anchor.gen,
        digest: anchor.digest,
        recordsDigest: anchor.recordsDigest,
        revisionSeq: anchor.revisionSeq,
        recordCount: anchor.recordCount,
        revocations: { seq: anchor.revocations.seq, digest: anchor.revocations.digest },
        deletions: { seq: anchor.deletions.seq, digest: anchor.deletions.digest },
    };
}

function anchorMatchesIntentParent(anchor, parent) {
    if (typeof parent.revocations === 'undefined') return false;
    return anchor.gen === parent.gen
        && anchor.digest === parent.digest
        && anchor.recordsDigest === parent.recordsDigest
        && anchor.revisionSeq === parent.revisionSeq
        && anchor.recordCount === parent.recordCount
        && anchor.revocations.seq === parent.revocations.seq
        && anchor.revocations.digest === parent.revocations.digest
        && anchor.deletions.seq === parent.deletions.seq
        && anchor.deletions.digest === parent.deletions.digest;
}

function pointerMatchesTarget(pointer, target) {
    return pointer.gen === target.gen && pointer.digest === target.digest;
}

function normalizeAnchorFloor(floor) {
    if (floor === undefined || floor === null) return null;
    if (!floor || typeof floor !== 'object' || Array.isArray(floor)) fail('E_INVALID_ARG', 'anchorRequireFloor must be { gen, digest?, revocations?, deletions? }');
    if (!Number.isInteger(floor.gen) || floor.gen < 0) fail('E_INVALID_ARG', 'anchorRequireFloor.gen must be a non-negative integer');
    if (floor.digest !== undefined && floor.digest !== null && !isSha256Hex(floor.digest)) fail('E_INVALID_ARG', 'anchorRequireFloor.digest must be a sha256 hex string');
    const ledgerRef = (name) => {
        const ref = floor[name];
        if (ref === undefined || ref === null) return null;
        if (!ref || typeof ref !== 'object' || Array.isArray(ref)) fail('E_INVALID_ARG', 'anchorRequireFloor.' + name + ' must be { seq, digest }');
        if (!Number.isInteger(ref.seq) || ref.seq < 0) fail('E_INVALID_ARG', 'anchorRequireFloor.' + name + '.seq must be a non-negative integer');
        if (!isSha256Hex(ref.digest)) fail('E_INVALID_ARG', 'anchorRequireFloor.' + name + '.digest must be a sha256 hex string');
        return { seq: ref.seq, digest: ref.digest };
    };
    return {
        gen: floor.gen,
        digest: floor.digest === undefined ? null : floor.digest,
        revocations: ledgerRef('revocations'),
        deletions: ledgerRef('deletions'),
    };
}

/**
 * Out-of-band expected state for adopting a legacy (pre-anchor) store. The confirmation string alone
 * is not evidence: a damaged store could be re-sealed from whatever it currently shows.
 */
function normalizeAdoptExpectation(value) {
    if (value === undefined || value === null) return null;
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('E_INVALID_ARG', 'anchorAdoptExpectation must be { gen, digest, revocations: { seq, digest }, deletions: { seq, digest } }');
    if (!Number.isInteger(value.gen) || value.gen < 0) fail('E_INVALID_ARG', 'anchorAdoptExpectation.gen must be a non-negative integer');
    if (!isSha256Hex(value.digest)) fail('E_INVALID_ARG', 'anchorAdoptExpectation.digest must be a sha256 hex string');
    const ledgerRef = (name) => {
        const ref = value[name];
        if (!ref || typeof ref !== 'object' || Array.isArray(ref)) fail('E_INVALID_ARG', 'anchorAdoptExpectation.' + name + ' must be { seq, digest }');
        if (!Number.isInteger(ref.seq) || ref.seq < 0) fail('E_INVALID_ARG', 'anchorAdoptExpectation.' + name + '.seq must be a non-negative integer');
        if (!isSha256Hex(ref.digest)) fail('E_INVALID_ARG', 'anchorAdoptExpectation.' + name + '.digest must be a sha256 hex string');
        return { seq: ref.seq, digest: ref.digest };
    };
    return { gen: value.gen, digest: value.digest, revocations: ledgerRef('revocations'), deletions: ledgerRef('deletions') };
}

async function readDirNamesIfExists(dir) {
    try { return await fs.readdir(dir); } catch (err) { if (err && err.code === 'ENOENT') return []; throw err; }
}

/**
 * Zero-write inspection of an anchor root (no store access, no lock, no mkdir).
 */
export async function inspectAnchor(options) {
    if (!options || typeof options.anchorRoot !== 'string' || options.anchorRoot.trim() === '') fail('E_INVALID_ARG', 'inspectAnchor requires options.anchorRoot');
    if (!path.isAbsolute(options.anchorRoot)) fail('E_ANCHOR_ROOT_MISSING', 'anchorRoot must be an absolute path', { anchorRoot: options.anchorRoot });
    const root = path.resolve(options.anchorRoot);
    let stat = null;
    try { stat = await fs.stat(root); } catch { stat = null; }
    if (!stat || !stat.isDirectory()) fail('E_ANCHOR_ROOT_MISSING', 'anchor root does not exist or is not a directory', { anchorRoot: root });
    const markerFile = path.join(root, '.anchor-root.json');
    const anchorFile = path.join(root, 'anchor.json');
    let marker = null;
    let anchor = null;
    try { marker = await readJsonIfExists(markerFile); } catch (err) { throw new PublishError('E_ANCHOR_CORRUPT', 'anchor root marker is unreadable: ' + markerFile, { cause: err && err.message }); }
    try { anchor = await readJsonIfExists(anchorFile); } catch (err) { throw new PublishError('E_ANCHOR_CORRUPT', 'anchor.json is unreadable: ' + anchorFile, { cause: err && err.message }); }
    if (marker) validateAnchorMarkerShape(marker, markerFile);
    if (!marker && !anchor) fail('E_ANCHOR_MISSING', 'anchor root is empty', { anchorRoot: root, reason: 'init-required' });
    if (!marker) fail('E_ANCHOR_MISSING', 'anchor root marker is missing', { anchorRoot: root, reason: 'anchor-root-marker-missing' });
    if (!anchor) fail('E_ANCHOR_MISSING', 'anchor.json is missing', { anchorRoot: root, reason: 'anchor-file-missing' });
    validateAnchorShape(anchor, anchorFile, marker.anchorId);
    return {
        anchorId: anchor.anchorId,
        phase: anchor.phase,
        gen: anchor.gen,
        digest: anchor.digest,
        recordsDigest: anchor.recordsDigest,
        revisionSeq: anchor.revisionSeq,
        recordCount: anchor.recordCount,
        revocations: { seq: anchor.revocations.seq, digest: anchor.revocations.digest },
        deletions: { seq: anchor.deletions.seq, digest: anchor.deletions.digest },
        namespace: anchor.namespace,
        storePathHash: anchor.storePathHash,
        adoptedFrom: anchor.adoptedFrom === undefined ? null : anchor.adoptedFrom,
        createdAt: anchor.createdAt,
        updatedAt: anchor.updatedAt,
    };
}


export async function openPublishStore(options) {
    if (!options || typeof options.root !== 'string' || options.root.trim() === '') {
        fail('E_INVALID_ARG', 'openPublishStore requires options.root');
    }
    const store = new PublishStore(options);
    if (store.anchorMode === 'anchored') await store._assertAnchorRootExists();
    await fs.mkdir(store.root, { recursive: true });
    await fs.mkdir(store.generationsDir, { recursive: true });
    await fs.mkdir(store.journalDir, { recursive: true });
    await fs.mkdir(store.pinsDir, { recursive: true });
    if (store.anchorMode === 'anchored') await store._assertAnchorDisjointReal();
    store.lastRecovery = await store._withLock(() => (store.anchorMode === 'anchored' ? store._openAnchoredLocked() : store._recoverLocked()));
    return store;
}

export default openPublishStore;

export class PublishStore {
    constructor(options) {
        this.root = path.resolve(options.root);
        this.namespace = typeof options.namespace === 'string' && options.namespace ? options.namespace : 'default';
        this.defaultWriter = typeof options.writer === 'string' && options.writer ? options.writer : 'local';
        this.lockTimeoutMs = Number.isFinite(options.lockTimeoutMs) ? options.lockTimeoutMs : 15000;
        this.keepGenerations = Number.isInteger(options.keepGenerations) && options.keepGenerations > 1 ? options.keepGenerations : 8;
        this.pinDefaultTtlMs = Number.isFinite(options.pinDefaultTtlMs) ? options.pinDefaultTtlMs : 300000;
        this.closed = false;
        this.lastRecovery = null;
        this.failpoint = typeof options.__failpoint === 'function' ? options.__failpoint : null;
        this.generationsDir = path.join(this.root, 'generations');
        this.journalDir = path.join(this.root, 'journal');
        this.pinsDir = path.join(this.root, 'pins');
        this.currentFile = path.join(this.root, 'CURRENT');
        this.journalFile = path.join(this.journalDir, 'commit.json');
        this.commitsFile = path.join(this.journalDir, 'commits.jsonl');
        this.revocationsFile = path.join(this.root, 'revocations.jsonl');
        this.deletionsFile = path.join(this.root, 'deletions.jsonl');

        // ---- trusted anchor configuration (fail-closed unless explicitly isolated) ----
        this.anchorMode = 'isolated-test';
        this.anchorRoot = null;
        this.anchorFile = null;
        this.anchorIntentFile = null;
        this.anchorRootMarkerFile = null;
        this.anchorInit = false;
        this.anchorAdoptExisting = false;
        this.anchorAdoptConfirm = null;
        this.anchorRequireFloor = null;
        this.anchorAdoptExpectation = null;
        if (options.testOnlyUnanchored === true && options.anchorRoot !== undefined && options.anchorRoot !== null) {
            fail('E_INVALID_ARG', 'testOnlyUnanchored cannot be combined with anchorRoot');
        }
        if (options.anchorRoot === undefined || options.anchorRoot === null) {
            if (options.testOnlyUnanchored !== true) {
                fail('E_ANCHOR_REQUIRED', 'openPublishStore requires an independent integrity root (options.anchorRoot: an existing directory outside the store root); testOnlyUnanchored is reserved for isolated tests', {
                    hint: 'create a dedicated anchor directory and pass anchorRoot; the store refuses to silently run unanchored',
                });
            }
            if (options.anchorInit === true || options.anchorAdoptExisting === true || options.anchorAdoptExpectation !== undefined) fail('E_INVALID_ARG', 'anchorInit/anchorAdoptExisting/anchorAdoptExpectation only apply to anchored mode');
            if (options.anchorRequireFloor !== undefined) fail('E_INVALID_ARG', 'anchorRequireFloor only applies to anchored mode');
            return;
        }
        if (typeof options.anchorRoot !== 'string' || options.anchorRoot.trim() === '') fail('E_ANCHOR_ROOT_MISSING', 'anchorRoot must be a non-empty string');
        if (!path.isAbsolute(options.anchorRoot)) fail('E_ANCHOR_ROOT_MISSING', 'anchorRoot must be an absolute path', { anchorRoot: options.anchorRoot });
        const anchorRoot = path.resolve(options.anchorRoot);
        if (pathsOverlap(anchorRoot, this.root)) {
            fail('E_ANCHOR_INSIDE_STORE', 'anchorRoot must not equal, contain or live inside the store root', { anchorRoot, storeRoot: this.root });
        }
        this.anchorMode = 'anchored';
        this.anchorRoot = anchorRoot;
        this.anchorFile = path.join(anchorRoot, 'anchor.json');
        this.anchorIntentFile = path.join(anchorRoot, 'anchor.intent.json');
        this.anchorRootMarkerFile = path.join(anchorRoot, '.anchor-root.json');
        this.anchorInit = options.anchorInit === true;
        this.anchorAdoptExisting = options.anchorAdoptExisting === true;
        this.anchorAdoptConfirm = typeof options.anchorAdoptConfirm === 'string' ? options.anchorAdoptConfirm : null;
        this.anchorRequireFloor = normalizeAnchorFloor(options.anchorRequireFloor);
        this.anchorAdoptExpectation = normalizeAdoptExpectation(options.anchorAdoptExpectation);
        if (this.anchorAdoptExisting && this.anchorAdoptConfirm !== ANCHOR_ADOPT_CONFIRM) {
            fail('E_ADOPT_CONFIRM_REQUIRED', 'anchorAdoptExisting requires anchorAdoptConfirm: "' + ANCHOR_ADOPT_CONFIRM + '"', { expected: ANCHOR_ADOPT_CONFIRM });
        }
        if (this.anchorAdoptExisting && !this.anchorAdoptExpectation) {
            fail('E_ADOPT_EVIDENCE_REQUIRED', 'anchorAdoptExisting requires anchorAdoptExpectation with the out-of-band gen/digest and both ledger seq/digest; the confirmation string alone cannot prove the store state', {
                expected: '{ gen, digest, revocations: { seq, digest }, deletions: { seq, digest } }',
            });
        }
        if (!this.anchorAdoptExisting && this.anchorAdoptExpectation) {
            fail('E_INVALID_ARG', 'anchorAdoptExpectation requires anchorAdoptExisting: true');
        }
    }

    _genDir(gen) { return path.join(this.generationsDir, padGen(gen)); }
    _pinFile(pinId) { return path.join(this.pinsDir, pinId + '.json'); }

    _withLock(fn) {
        if (this.closed) fail('E_CLOSED', 'publish store is closed');
        return withStoreLock(this.root, this.lockTimeoutMs, fn);
    }

    async _tick(name, extra) {
        if (!this.failpoint) return;
        await this.failpoint(name, extra);
    }

    // ---------------------------------------------------------------- recovery

    async _readPointerRaw() {
        const pointer = await readJsonIfExists(this.currentFile);
        if (pointer === null) return null;
        if (!pointer || !Number.isInteger(pointer.gen) || pointer.gen < 0 || typeof pointer.digest !== 'string') {
            fail('E_STORE_CORRUPT', 'CURRENT pointer is malformed', { pointer });
        }
        return pointer;
    }

    async _requirePointerLocked() {
        const pointer = await this._readPointerRaw();
        if (!pointer) fail('E_STORE_CORRUPT', 'CURRENT pointer is missing');
        return pointer;
    }

    async _readJournal() {
        const journal = await readJsonIfExists(this.journalFile);
        if (journal === null) return null;
        if (!journal || typeof journal !== 'object' || Array.isArray(journal)) {
            fail('E_STORE_CORRUPT', 'publish journal is malformed (not an object)', { journal: journal === null ? null : typeof journal });
        }
        const target = journal.target;
        if (!target || typeof target !== 'object' || !Number.isInteger(target.gen) || typeof target.digest !== 'string'
            || !/^[0-9a-f]{64}$/.test(target.digest)) {
            fail('E_STORE_CORRUPT', 'publish journal is malformed (bad target)', { journal: { target: journal.target } });
        }
        if (typeof journal.commitId !== 'string' || journal.commitId.length === 0) {
            fail('E_STORE_CORRUPT', 'publish journal is malformed (bad commitId)', { journal: { txid: journal.txid } });
        }
        if (journal.state !== undefined && journal.state !== null && journal.state !== 'prepared' && journal.state !== 'aborting') {
            fail('E_STORE_CORRUPT', 'publish journal is malformed (bad state)', { state: journal.state });
        }
        if (journal.kind !== undefined && journal.kind !== null && journal.kind !== 'commit' && journal.kind !== 'rollback') {
            fail('E_STORE_CORRUPT', 'publish journal is malformed (bad kind)', { kind: journal.kind });
        }
        if (journal.parent !== undefined && journal.parent !== null) {
            if (typeof journal.parent !== 'object' || !Number.isInteger(journal.parent.gen) || typeof journal.parent.digest !== 'string') {
                fail('E_STORE_CORRUPT', 'publish journal is malformed (bad parent)', { journal: { parent: journal.parent } });
            }
        }
        journalLedgerKeys(journal, 'ledgerDeletions');
        journalLedgerKeys(journal, 'ledgerRestores');
        return journal;
    }

    // Any lock holder (reader, writer, GC) resolves an interrupted publish before touching state.
    // The journal is written before the deletion ledger and removed last, so its presence is exactly
    // the window in which the ledger and CURRENT could disagree.
    async _recoverIfPendingLocked() {
        const journal = await this._readJournal();
        if (journal) await this._recoverLocked();
    }

    async _listGenerationNumbers() {
        let names;
        try {
            names = await fs.readdir(this.generationsDir);
        } catch (err) {
            if (err && err.code === 'ENOENT') return [];
            throw err;
        }
        const out = [];
        for (const name of names) {
            if (/^\d{20}$/.test(name)) out.push(Number(name));
        }
        out.sort((a, b) => a - b);
        return out;
    }

    async _residualStateLocked() {
        // Evidence that this root already held a store even though CURRENT and every generation are
        // gone. Any of it makes re-initialization unsafe: a fresh genesis would silently replace a
        // damaged history and drop revocations/deletions that still govern old snapshots.
        const residual = [];
        for (const file of [this.revocationsFile, this.deletionsFile, this.commitsFile]) {
            const text = await readTextIfExists(file);
            if (text && text.trim() !== '') residual.push(path.basename(file));
        }
        for (const dir of [this.generationsDir, this.pinsDir]) {
            let entries = [];
            try { entries = await fs.readdir(dir); } catch (err) {
                if (err && err.code === 'ENOENT') continue;
                throw err;
            }
            for (const name of entries) residual.push(path.basename(dir) + '/' + name);
        }
        return residual;
    }

    async _validateGeneration(gen, expectedDigest) {
        if (!Number.isInteger(gen) || gen < 0) fail('E_INVALID_ARG', 'generation must be a non-negative integer');
        const dir = this._genDir(gen);
        let manifestText;
        let recordsText;
        try {
            manifestText = await fs.readFile(path.join(dir, 'manifest.json'), 'utf8');
            recordsText = await fs.readFile(path.join(dir, 'records.json'), 'utf8');
        } catch (err) {
            if (err && err.code === 'ENOENT') fail('E_GEN_MISSING', 'generation ' + gen + ' is missing or incomplete', { gen });
            throw err;
        }
        let manifest;
        let records;
        try {
            manifest = JSON.parse(manifestText);
            records = JSON.parse(recordsText);
        } catch (err) {
            fail('E_STORE_CORRUPT', 'generation ' + gen + ' contains unreadable JSON', { gen });
        }
        validateManifestShape(manifest, dir);
        if (manifest.gen !== gen) fail('E_STORE_CORRUPT', 'generation directory/manifest mismatch at ' + dir);
        if (!Array.isArray(records)) fail('E_STORE_CORRUPT', 'records.json is not an array at ' + dir);
        // A store is bound to the namespace it was created with. Rejecting foreign generations keeps
        // domain B from silently adopting (and then publishing into) an existing domain A library.
        if (manifest.namespace !== this.namespace) {
            fail('E_NAMESPACE_MISMATCH', 'generation ' + gen + ' belongs to namespace "' + manifest.namespace + '", store expects "' + this.namespace + '"', {
                gen,
                store: this.namespace,
                generation: manifest.namespace,
            });
        }
        if (gen === GENESIS_GEN) {
            // gen0 has a constant digest, so its invariant content must be checked explicitly.
            if (records.length !== 0 || manifest.recordCount !== 0 || manifest.parentGen !== null || manifest.parentDigest !== null
                || manifest.revisionSeq !== 0 || manifest.rollback !== null || manifest.createdAt !== GENESIS_CREATED_AT
                || manifest.writer !== 'genesis' || manifest.digest !== GENESIS_DIGEST) {
                fail('E_STORE_CORRUPT', 'genesis generation violates its invariants', {
                    gen,
                    recordCount: manifest.recordCount,
                    recordsLength: records.length,
                    parentGen: manifest.parentGen,
                    parentDigest: manifest.parentDigest,
                    revisionSeq: manifest.revisionSeq,
                    rollback: manifest.rollback,
                    createdAt: manifest.createdAt,
                    writer: manifest.writer,
                });
            }
        } else {
            if (manifest.recordCount !== records.length) {
                fail('E_STORE_CORRUPT', 'recordCount does not match records.json in generation ' + gen, { gen, recordCount: manifest.recordCount, actual: records.length });
            }
            if (manifest.parentGen !== gen - 1) {
                fail('E_STORE_CORRUPT', 'generation ' + gen + ' does not point at the immediately preceding generation', { gen, parentGen: manifest.parentGen });
            }
        }
        const seen = new Set();
        for (const record of records) {
            if (!record || typeof record.key !== 'string' || !Number.isInteger(record.rev) || typeof record.deleted !== 'boolean') {
                fail('E_STORE_CORRUPT', 'malformed record in generation ' + gen);
            }
            if (seen.has(record.key)) fail('E_STORE_CORRUPT', 'duplicate record key in generation ' + gen + ': ' + record.key);
            seen.add(record.key);
            if (!record.deleted) {
                const text = canon(record.value);
                if (sha256Text(text) !== record.valueDigest) fail('E_STORE_CORRUPT', 'record value digest mismatch: ' + record.key);
            }
        }
        const recordsDigest = sha256Text(canon(records));
        if (manifest.recordsDigest !== recordsDigest) fail('E_STORE_CORRUPT', 'records digest mismatch in generation ' + gen);
        const computed = gen === GENESIS_GEN ? GENESIS_DIGEST : sha256Text(canon(manifestCore(manifest)) + '\n' + recordsDigest);
        if (manifest.digest !== computed) fail('E_STORE_CORRUPT', 'manifest digest mismatch in generation ' + gen);
        if (expectedDigest !== undefined && expectedDigest !== null && manifest.digest !== expectedDigest) {
            fail('E_STORE_CORRUPT', 'generation digest does not match CURRENT pointer', { gen, expected: expectedDigest, actual: manifest.digest });
        }
        return { manifest, records, recordsDigest };
    }

    async _loadGeneration(gen, expectedDigest) {
        return this._validateGeneration(gen, expectedDigest);
    }

    async _writePointerForGenLocked(gen) {
        const { manifest } = await this._validateGeneration(gen);
        const pointer = {
            version: STORE_VERSION,
            gen,
            digest: manifest.digest,
            recordsDigest: manifest.recordsDigest,
            revisionSeq: manifest.revisionSeq,
            recordCount: manifest.recordCount,
            updatedAt: isoNow(),
            writer: manifest.writer,
        };
        await writeFileAtomic(this.currentFile, JSON.stringify(pointer, null, 2) + '\n');
        return pointer;
    }

    async _createGenesisLocked() {
        const gen = GENESIS_GEN;
        const records = [];
        const recordsDigest = sha256Text(canon(records));
        const manifest = {
            version: STORE_VERSION,
            namespace: this.namespace,
            gen,
            parentGen: null,
            parentDigest: null,
            revisionSeq: 0,
            createdAt: GENESIS_CREATED_AT,
            writer: 'genesis',
            recordCount: 0,
            recordsDigest,
            watermark: null,
            meta: null,
            rollback: null,
            digest: GENESIS_DIGEST,
        };
        const dir = this._genDir(gen);
        await fs.mkdir(dir, { recursive: true });
        await writeDurable(path.join(dir, 'records.json'), JSON.stringify(records) + '\n');
        await writeDurable(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
        await fsyncDir(dir);
        await fsyncDir(this.generationsDir);
        await this._tick('genesis-created', { gen: GENESIS_GEN });
        await writeFileAtomic(this.currentFile, JSON.stringify({
            version: STORE_VERSION,
            gen,
            digest: GENESIS_DIGEST,
            recordsDigest,
            revisionSeq: 0,
            recordCount: 0,
            updatedAt: isoNow(),
            writer: 'genesis',
        }, null, 2) + '\n');
    }

    async _cleanupOrphansLocked(pointer) {
        let names = [];
        try { names = await fs.readdir(this.generationsDir); } catch { names = []; }
        for (const name of names) {
            if (name.startsWith('.tmp-')) await removeQuiet(path.join(this.generationsDir, name));
        }
        if (pointer) {
            for (const gen of await this._listGenerationNumbers()) {
                if (gen > pointer.gen) await removeQuiet(this._genDir(gen));
            }
        }
        for (const dir of [this.root, this.journalDir, this.pinsDir, this.generationsDir]) {
            let entries = [];
            try { entries = await fs.readdir(dir); } catch { entries = []; }
            for (const name of entries) {
                if (name.startsWith('.tmp-')) await removeQuiet(path.join(dir, name));
            }
        }
    }

    async _recoverLocked() {
        const pointer = await this._readPointerRaw();
        const journal = await this._readJournal();
        const gens = await this._listGenerationNumbers();
        if (!pointer) {
            if (journal) {
                // A publish journal always has a durable parent pointer; a missing CURRENT next to a
                // journal means the pointer was lost or removed. Never guess, never re-initialize.
                fail('E_STORE_CORRUPT', 'CURRENT is missing but a publish journal exists; refusing to re-initialize or guess (fail closed)', { gens, journal: journal.txid });
            }
            if (gens.length === 0) {
                const residual = await this._residualStateLocked();
                if (residual.length > 0) {
                    // The generation tree and pointer are gone but security ledgers, commit history or
                    // pins remain: this is a damaged store, not a new one. Re-initializing here would
                    // silently mint a fresh empty history and drop revocations/deletions.
                    fail('E_STORE_CORRUPT', 'CURRENT and generations are missing but store artifacts remain; refusing to re-initialize a damaged store as new (fail closed)', { residual });
                }
                await this._createGenesisLocked();
                await this._cleanupOrphansLocked(null);
                return { action: 'init', gen: GENESIS_GEN };
            }
            if (gens.length === 1 && gens[0] === GENESIS_GEN) {
                // Init crashed after the complete genesis generation was durable but before CURRENT was
                // written. The genesis manifest is fully determined (fixed digest, empty records), so
                // re-writing the pointer is idempotent and loses nothing. A partial or tampered genesis
                // fails validation below and stays untouched (fail closed, no reset).
                await this._validateGeneration(GENESIS_GEN);
                const recovered = await this._writePointerForGenLocked(GENESIS_GEN);
                await this._cleanupOrphansLocked(recovered);
                return { action: 'finalize-init', gen: GENESIS_GEN };
            }
            fail('E_STORE_CORRUPT', 'CURRENT is missing but generations exist; refusing to guess (fail closed)', { gens });
        }
        await this._validateGeneration(pointer.gen, pointer.digest);
        if (journal) {
            if (journal.state === 'aborting') {
                const abortedTarget = journal.target || {};
                if (Number.isInteger(abortedTarget.gen) && abortedTarget.gen > pointer.gen) {
                    await removeQuiet(this._genDir(abortedTarget.gen));
                    await fsyncDir(this.generationsDir);
                }
                await this._restoreDeletionLedgerLocked(journal);
                await fs.rm(this.journalFile, { force: true });
                await fsyncDir(this.journalDir);
                await this._cleanupOrphansLocked(pointer);
                return { action: 'discard-aborted', gen: pointer.gen };
            }
            const target = journal.target;
            if (pointer.gen === target.gen && pointer.digest === target.digest) {
                await this._ensureJournalLedgerEventsLocked(journal);
                await this._finalizeJournalLocked(journal);
                await this._cleanupOrphansLocked(pointer);
                return { action: 'finalize-published', gen: pointer.gen };
            }
            const parent = journal.parent || {};
            if (pointer.gen === parent.gen && pointer.digest === parent.digest) {
                // CURRENT never switched. A crash before finalGuard and a crash after it but before the
                // pointer swap are indistinguishable, so a complete staged generation must NOT be
                // published automatically: discard it and report its deletion events as never applied.
                await removeQuiet(this._genDir(target.gen));
                await fsyncDir(this.generationsDir);
                await this._restoreDeletionLedgerLocked(journal);
                await fs.rm(this.journalFile, { force: true });
                await fsyncDir(this.journalDir);
                await this._cleanupOrphansLocked(pointer);
                return { action: 'discard-uncommitted', gen: pointer.gen };
            }
            fail('E_STORE_CORRUPT', 'journal does not match CURRENT; refusing to guess (fail closed)', {
                journal: { parent: journal.parent, target: journal.target },
                current: { gen: pointer.gen, digest: pointer.digest },
            });
        }
        await this._cleanupOrphansLocked(pointer);
        return { action: 'none', gen: pointer.gen };
    }

    async _finalizeJournalLocked(journal) {
        const line = JSON.stringify({
            commitId: journal.commitId,
            kind: journal.kind || 'commit',
            gen: journal.target.gen,
            parentGen: journal.parent ? journal.parent.gen : null,
            digest: journal.target.digest,
            parentDigest: journal.parent ? journal.parent.digest : null,
            writer: journal.writer || null,
            startedAt: journal.startedAt || null,
            finalizedAt: isoNow(),
        }) + '\n';
        const existing = await readTextIfExists(this.commitsFile);
        if (!existing || !existing.includes('"' + journal.commitId + '"')) {
            await appendDurable(this.commitsFile, line);
        }
        await fs.rm(this.journalFile, { force: true });
        await fsyncDir(this.journalDir);
    }

    async _finalGuardLocked(input) {
        const fn = input.finalGuard;
        const abortWith = async (code, message, extra) => {
            await this._abortPublishLocked(input);
            if (this.anchorMode === 'anchored' && !input.ledgerDeletions?.length) {
                await removeQuiet(this.anchorIntentFile);
                await fsyncDir(this.anchorRoot);
            }
            fail(code, message, Object.assign({ phase: 'final-guard' }, extra || {}));
        };
        if (typeof fn !== 'function') {
            await abortWith('E_INVALID_ARG', 'finalGuard must be a function');
            return false;
        }
        const rev = await this._readRevocations();
        const ctx = {
            gen: input.gen,
            parentGen: input.parentGen,
            digest: input.digest,
            commitId: input.commitId,
            kind: input.kind,
            writer: input.writer,
            recordCount: input.recordCount,
            revocationSeq: rev.seq,
            isRevoked: (subject) => rev.subjects.has(String(subject)),
        };
        let verdict;
        try {
            if (input.finalAwaitGuard != null) {
                if (typeof input.finalAwaitGuard !== 'function') throw Error('finalAwaitGuard must be a function');
                const allowed = await input.finalAwaitGuard(ctx);
                if (allowed === false || allowed?.ok === false) throw Error('finalAwaitGuard rejected');
            }
            verdict = fn(ctx);
        } catch (err) {
            const reason = err && err.message ? String(err.message) : String(err);
            await abortWith('E_GUARD_REJECTED', 'final authority guard rejected publish before pointer switch', { reason });
            return false;
        }
        if (verdict && typeof verdict.then === 'function') {
            Promise.resolve(verdict).catch(() => {});
            await abortWith('E_INVALID_ARG', 'finalGuard must be synchronous and must not return a Promise');
            return false;
        }
        const rejected = verdict === false || (verdict !== null && typeof verdict === 'object' && verdict.ok === false);
        if (rejected) {
            const reason = verdict !== null && typeof verdict === 'object' && verdict.message ? String(verdict.message) : 'finalGuard returned false';
            await abortWith('E_GUARD_REJECTED', 'final authority guard rejected publish before pointer switch', { reason });
            return false;
        }
        return true;
    }

    async _abortPublishLocked(input) {
        const { journal, gen, writer, commitId } = input;
        const deletions = journalLedgerKeys(input, 'ledgerDeletions');
        const aborted = Object.assign({}, journal, { state: 'aborting', abortedAt: isoNow(), abortReason: 'final-guard' });
        await writeFileAtomic(this.journalFile, JSON.stringify(aborted, null, 2) + '\n');
        await removeQuiet(this._genDir(gen));
        await fsyncDir(this.generationsDir);
        await this._restoreDeletionLedgerLocked(journal);
        await this._tick('during-abort', { gen });
        await fs.rm(this.journalFile, { force: true });
        await fsyncDir(this.journalDir);
    }

    async _ensureJournalLedgerEventsLocked(journal) {
        const deletions = journalLedgerKeys(journal, 'ledgerDeletions');
        const restores = journalLedgerKeys(journal, 'ledgerRestores');
        if (!deletions.length && !restores.length) return [];
        const ledger = await this._readDeletionLedger();
        const needDelete = deletions.filter((key) => {
            const last = ledger.state.get(key);
            return !last || last.action !== 'delete' || last.commitId !== journal.commitId;
        });
        const needRestore = restores.filter((key) => {
            const last = ledger.state.get(key);
            return !last || last.action !== 'restore' || last.commitId !== journal.commitId;
        });
        const applied = [];
        if (needDelete.length) applied.push(...(await this._appendDeletionEventsLocked(needDelete, 'delete', journal.writer || this.defaultWriter, journal.commitId)));
        if (needRestore.length) applied.push(...(await this._appendDeletionEventsLocked(needRestore, 'restore', journal.writer || this.defaultWriter, journal.commitId)));
        return applied;
    }

    async _restoreDeletionLedgerLocked(journal) {
        const keys = journalLedgerKeys(journal, 'ledgerDeletions');
        if (!keys.length) return [];
        const ledger = await this._readDeletionLedger();
        // Only undo THIS commit's delete events; an earlier legitimate delete of the same key
        // (or any later one) must keep hiding the key from every reader and every pin.
        const pending = keys.filter((key) => {
            const last = ledger.state.get(key);
            return !!(last && last.action === 'delete' && last.commitId === journal.commitId);
        });
        if (!pending.length) return [];
        return this._appendDeletionEventsLocked(pending, 'restore', journal.writer || this.defaultWriter, journal.commitId);
    }

    // ------------------------------------------------------------------ reads

    async _readRevocations() {
        const text = await readTextIfExists(this.revocationsFile);
        const entries = parseLedgerLines(this.revocationsFile, text, validateRevocationEntry);
        const subjects = new Set();
        for (const entry of entries) subjects.add(entry.subject);
        return { seq: entries.length ? entries[entries.length - 1].seq : 0, entries, subjects };
    }

    async _readDeletionLedger() {
        const text = await readTextIfExists(this.deletionsFile);
        const entries = parseLedgerLines(this.deletionsFile, text, validateDeletionEntry);
        const state = new Map();
        for (const entry of entries) state.set(entry.key, entry);
        return { seq: entries.length ? entries[entries.length - 1].seq : 0, entries, state };
    }

    async _appendDeletionEventsLocked(keys, action, writer, commitId) {
        if (!keys.length) return [];
        const ledger = await this._readDeletionLedger();
        let seq = ledger.seq;
        const out = [];
        for (const key of keys) {
            seq += 1;
            const entry = { seq, key, action, at: isoNow(), by: writer, commitId };
            await appendDurable(this.deletionsFile, JSON.stringify(entry) + '\n');
            out.push(entry);
        }
        return out;
    }

    async head() {
        if (this.closed) fail('E_CLOSED', 'publish store is closed');
        const gate = await this._anchorReadGate();
        if (gate) {
            return Object.assign(publicHead(gate.pointer, gate.loaded.manifest), {
                revocationSeq: gate.rev.seq,
                deletionSeq: gate.del.seq,
                anchor: this._anchorStatusOf(gate.anchor),
            });
        }
        const pointer = await this._readPointerRaw();
        if (!pointer) fail('E_STORE_CORRUPT', 'CURRENT pointer is missing');
        const { manifest } = await this._loadGeneration(pointer.gen, pointer.digest);
        const rev = await this._readRevocations();
        return Object.assign(publicHead(pointer, manifest), { revocationSeq: rev.seq });
    }

    // Reads are strictly zero-write: no cross-process lock, no recovery, no ledger append. They are
    // also lock-free, because every published generation is immutable and digest-checked on load.
    // Deletion visibility is derived ONLY from committed tombstones in the current generation. A
    // committed delete writes a tombstone into the new generation and every later commit copies
    // tombstones forward, so the current generation's tombstones are the permanent deletion mask for
    // all generations. A transaction that is mid-publish (ledger event written, CURRENT not switched)
    // therefore cannot be observed as a half-generation: its tombstone does not exist in the current
    // generation yet. The deletion ledger stays a write-side anti-resurrection log.
    async read(options) {
        if (this.closed) fail('E_CLOSED', 'publish store is closed');
        return this._readZeroWrite(options || {});
    }

    async _readZeroWrite(opts) {
        const gate = await this._anchorReadGate();
        let pointer;
        let current;
        let revocationLedger = null;
        let deletionLedger = null;
        if (gate) {
            pointer = gate.pointer;
            current = gate.loaded;
            revocationLedger = gate.rev;
            deletionLedger = gate.del;
        } else {
            pointer = await this._readPointerRaw();
            if (!pointer) fail('E_STORE_CORRUPT', 'CURRENT pointer is missing');
            current = await this._loadGeneration(pointer.gen, pointer.digest);
        }
        const deletionMask = new Map();
        for (const record of current.records) {
            if (record.deleted) deletionMask.set(record.key, record);
        }
        let gen;
        let digest;
        let loaded;
        if (opts.pin !== undefined && opts.pin !== null) {
            const pin = await this._readPin(opts.pin);
            gen = pin.gen;
            digest = pin.digest;
            loaded = (gen === pointer.gen && digest === pointer.digest) ? current : await this._loadGeneration(gen, digest);
        } else {
            gen = pointer.gen;
            digest = pointer.digest;
            loaded = current;
        }
        const rev = revocationLedger || await this._readRevocations();
        const undoMarkers = current.records.filter(r => !r.deleted && r.key.startsWith(primeUndo));
        const undoEffects = undoMarkers.map(r => r.key.slice(primeUndo.length));
        const compensatedNotes = new Set(undoMarkers.flatMap(r => typeof r.value?.noteId === 'string' ? ['note:' + r.value.noteId] : []));
        // Write-side sequence only (informational). Visibility never depends on it.
        const del = deletionLedger || await this._readDeletionLedger();
        let records = loaded.records.map((record) => {
            if (record.deleted) return record;
            const tomb = deletionMask.get(record.key);
            if (!tomb) return record;
            return Object.assign({}, record, { deleted: true, value: null, valueDigest: null, deletedBy: tomb.updatedBy || null, deletedAt: tomb.updatedAt || null, ledgerDeleted: true });
        });
        if (!opts.includeDeleted) records = records.filter((r) => !r.deleted);
        if (opts.keys) {
            const wanted = new Set(opts.keys);
            records = records.filter((r) => wanted.has(r.key));
        }
        let redactedCount = 0;
        records = records.map((record) => {
            if (record.deleted) return Object.assign({}, record, { revoked: false });
            const hidden = subject => rev.subjects.has(subject) || compensatedNotes.has(subject);
            const hit = hidden(record.key) || (record.subjects || []).some(hidden) ||
                (Array.isArray(record.value?.record?.evidenceRefs) && record.value.record.evidenceRefs.some(ref => typeof ref?.session === 'string' && Number.isSafeInteger(ref.seq) && rev.subjects.has(sourceSubject(ref.session, ref.seq))));
            if (!hit) return Object.assign({}, record, { revoked: false });
            redactedCount += 1;
            return Object.assign({}, record, { revoked: true, value: null, valueDigest: null });
        });
        return {
            gen,
            digest: loaded.manifest.digest,
            recordsDigest: loaded.recordsDigest,
            revisionSeq: loaded.manifest.revisionSeq,
            revocationSeq: rev.seq,
            deletionSeq: del.seq,
            createdAt: loaded.manifest.createdAt,
            namespace: loaded.manifest.namespace,
            watermark: loaded.manifest.watermark,
            records,
            undoEffects,
            revokedSubjects: [...rev.subjects],
            redactedCount,
        };
    }

    // ------------------------------------------------------------------ anchor
    // Anchor methods. All of them run INSIDE the store lock on the writer path; the read gate is
    // lock-free and strictly zero-write (readFile/readdir only).

    async _assertAnchorRootExists() {
        let stat = null;
        try { stat = await fs.stat(this.anchorRoot); } catch { stat = null; }
        if (!stat || !stat.isDirectory()) {
            fail('E_ANCHOR_ROOT_MISSING', 'anchorRoot does not exist or is not a directory (the writer never creates it)', { anchorRoot: this.anchorRoot });
        }
    }

    async _assertAnchorDisjointReal() {
        let anchorReal = null;
        let storeReal = null;
        try { anchorReal = await fs.realpath(this.anchorRoot); } catch { anchorReal = null; }
        try { storeReal = await fs.realpath(this.root); } catch { storeReal = null; }
        if (anchorReal && storeReal && pathsOverlap(anchorReal, storeReal)) {
            fail('E_ANCHOR_INSIDE_STORE', 'anchorRoot resolves inside the store root (or vice versa)', { anchorRoot: anchorReal, storeRoot: storeReal });
        }
    }

    async _anchorStorePathHash() {
        let resolved = this.root;
        try { resolved = await fs.realpath(this.root); } catch { resolved = this.root; }
        if (process.platform === 'win32') resolved = resolved.toLowerCase();
        return sha256Text('harnmem-anchor-store:' + resolved);
    }

    async _readMarkerRaw() {
        const text = await readTextIfExists(this.anchorRootMarkerFile);
        if (text === null) return null;
        let data;
        try { data = JSON.parse(text); } catch { fail('E_ANCHOR_CORRUPT', '.anchor-root.json is not valid JSON', { file: this.anchorRootMarkerFile }); }
        validateAnchorMarkerShape(data, this.anchorRootMarkerFile);
        return data;
    }

    async _readAnchorRaw() {
        const text = await readTextIfExists(this.anchorFile);
        if (text === null) return null;
        let data;
        try { data = JSON.parse(text); } catch { fail('E_ANCHOR_CORRUPT', 'anchor.json is not valid JSON', { file: this.anchorFile }); }
        validateAnchorShape(data, this.anchorFile, null);
        return data;
    }

    async _readIntentRaw() {
        const text = await readTextIfExists(this.anchorIntentFile);
        if (text === null) return null;
        let data;
        try { data = JSON.parse(text); } catch { fail('E_ANCHOR_CORRUPT', 'anchor.intent.json is not valid JSON', { file: this.anchorIntentFile }); }
        validateAnchorIntentShape(data, this.anchorIntentFile);
        return data;
    }

    async _assertAnchorBinding(anchor) {
        if (anchor.namespace !== this.namespace) {
            fail('E_ANCHOR_LINK_MISMATCH', 'anchor belongs to a different namespace', { expected: this.namespace, actual: anchor.namespace });
        }
        const expected = await this._anchorStorePathHash();
        if (anchor.storePathHash !== expected) {
            fail('E_ANCHOR_LINK_MISMATCH', 'anchor is bound to a different store path', { storeRoot: this.root, storePathHash: expected });
        }
    }

    async _checkAnchorFloor(anchor) {
        const floor = this.anchorRequireFloor;
        if (!floor) return;
        const below = anchor.gen < floor.gen || (anchor.gen === floor.gen && floor.digest !== null && anchor.digest !== floor.digest);
        if (below) {
            fail('E_ANCHOR_ROLLBACK', 'anchor is below the externally required floor', { floor, anchor: { gen: anchor.gen, digest: anchor.digest } });
        }
        for (const name of ['revocations', 'deletions']) {
            const ref = floor[name];
            if (!ref) continue;
            const file = name === 'revocations' ? this.revocationsFile : this.deletionsFile;
            const state = await this._readAnchorLedgerFile(file, name);
            const anchorSeq = anchor[name].seq;
            if (anchorSeq < ref.seq || state.seq < ref.seq) {
                fail('E_ANCHOR_ROLLBACK', name + ' ledger is below the externally required floor', {
                    ledger: name,
                    floor: { seq: ref.seq, digest: ref.digest },
                    anchorSeq,
                    actualSeq: state.seq,
                });
            }
            const prefix = anchorLedgerDigest(state.seed, state.lines.slice(0, ref.seq));
            if (prefix !== ref.digest) {
                fail('E_ANCHOR_ROLLBACK', name + ' ledger prefix does not match the externally required floor', {
                    ledger: name,
                    floor: { seq: ref.seq, digest: ref.digest },
                    anchorSeq,
                    actualSeq: state.seq,
                    reason: 'floor-prefix-mismatch',
                });
            }
        }
    }

    async _readAnchorLedgerFile(file, name) {
        const seed = anchorLedgerSeed(name);
        const validate = name === 'revocations' ? validateRevocationEntry : validateDeletionEntry;
        const text = await readTextIfExists(file);
        if (text === null || text === '') return { name, seed, seq: 0, digest: seed, lines: [], entries: [] };
        const entries = parseLedgerLines(file, text, validate);
        const lines = text.split('\n');
        if (lines.length && lines[lines.length - 1] === '') lines.pop();
        return { name, seed, seq: entries.length, digest: anchorLedgerDigest(seed, lines), lines, entries };
    }

    async _anchorLedgerStateLocked() {
        const revocations = await this._readAnchorLedgerFile(this.revocationsFile, 'revocations');
        const deletions = await this._readAnchorLedgerFile(this.deletionsFile, 'deletions');
        return { revocations, deletions };
    }

    _checkAnchorLedgerPrefix(anchor, led, opts) {
        const options = opts || {};
        for (const name of ['revocations', 'deletions']) {
            const ref = anchor[name];
            const state = led[name];
            if (state.seq < ref.seq) {
                fail('E_ANCHOR_MISMATCH', name + ' ledger is shorter than the anchor watermark', { ledger: name, expectedSeq: ref.seq, actualSeq: state.seq });
            }
            const prefix = anchorLedgerDigest(state.seed, state.lines.slice(0, ref.seq));
            if (prefix !== ref.digest) {
                fail('E_ANCHOR_MISMATCH', name + ' ledger prefix does not match the anchor watermark', { ledger: name, expectedSeq: ref.seq, actualSeq: state.seq, reason: 'prefix-digest-mismatch' });
            }
            const tail = state.seq - ref.seq;
            if (tail > 0) {
                if (name === 'deletions' && options.allowDeletionTail !== true) {
                    fail('E_ANCHOR_UNCONFIRMED', 'deletion ledger has unconfirmed trailing rows', { ledger: name, confirmedSeq: ref.seq, actualSeq: state.seq });
                }
                if (name === 'revocations' && options.allowRevocationTail !== true) {
                    fail('E_ANCHOR_UNCONFIRMED', 'revocation ledger has unconfirmed trailing rows', { ledger: name, confirmedSeq: ref.seq, actualSeq: state.seq });
                }
            }
        }
    }

    _anchorTargetFromPointer(pointer) {
        return {
            gen: pointer.gen,
            digest: pointer.digest,
            recordsDigest: pointer.recordsDigest,
            revisionSeq: pointer.revisionSeq,
            recordCount: pointer.recordCount,
        };
    }

    _anchorStatusOf(anchor) {
        if (!anchor) return null;
        return {
            anchorId: anchor.anchorId,
            gen: anchor.gen,
            digest: anchor.digest,
            revocations: { seq: anchor.revocations.seq, digest: anchor.revocations.digest },
            deletions: { seq: anchor.deletions.seq, digest: anchor.deletions.digest },
            updatedAt: anchor.updatedAt,
        };
    }

    async _sealAnchorLocked(target, led, meta) {
        const previous = await this._readAnchorRaw();
        const extra = meta || {};
        const anchorId = extra.anchorId || (previous ? previous.anchorId : null);
        if (!anchorId) fail('E_ANCHOR_CORRUPT', 'cannot seal an anchor without an anchorId');
        const createdAt = extra.createdAt || (previous ? previous.createdAt : isoNow());
        const adoptedFrom = extra.adoptedFrom !== undefined ? extra.adoptedFrom : (previous && previous.adoptedFrom !== undefined ? previous.adoptedFrom : null);
        const anchor = {
            magic: ANCHOR_MAGIC,
            version: ANCHOR_VERSION,
            phase: 'sealed',
            anchorId,
            namespace: this.namespace,
            storeRoot: this.root,
            storePathHash: await this._anchorStorePathHash(),
            gen: target.gen,
            digest: target.digest,
            recordsDigest: target.recordsDigest,
            revisionSeq: target.revisionSeq,
            recordCount: target.recordCount,
            revocations: { seq: led.revocations.seq, digest: led.revocations.digest },
            deletions: { seq: led.deletions.seq, digest: led.deletions.digest },
            createdAt,
            updatedAt: isoNow(),
            writer: this.defaultWriter,
            adoptedFrom: adoptedFrom === undefined ? null : adoptedFrom,
        };
        anchor.checksum = anchorChecksum(anchor);
        await writeFileAtomic(this.anchorFile, JSON.stringify(anchor, null, 2) + '\n');
        return anchor;
    }

    async _writeAnchorIntentLocked(input) {
        const intent = {
            magic: ANCHOR_INTENT_MAGIC,
            version: ANCHOR_VERSION,
            txid: input.txid,
            kind: input.kind,
            commitId: input.commitId,
            parent: sealedWatermarkOf(input.anchor),
            target: input.target,
            startedAt: isoNow(),
            writer: this.defaultWriter,
        };
        intent.checksum = anchorChecksum(intent);
        await writeFileAtomic(this.anchorIntentFile, JSON.stringify(intent, null, 2) + '\n');
        return intent;
    }

    async _openAnchoredLocked() {
        return this._requireAnchoredLocked();
    }

    async _bootstrapAnchoredLocked(marker) {
        if (marker) {
            fail('E_ANCHOR_MISSING', 'anchor.json is missing although .anchor-root.json says this root was initialized; refusing to silently re-adopt', { anchorRoot: this.anchorRoot, reason: 'anchor-file-missing' });
        }
        if (this.anchorAdoptExisting) {
            if (this.anchorAdoptConfirm !== ANCHOR_ADOPT_CONFIRM) {
                fail('E_ADOPT_CONFIRM_REQUIRED', 'anchorAdoptExisting requires the exact confirmation string', { expected: ANCHOR_ADOPT_CONFIRM });
            }
            if (!this.anchorAdoptExpectation) {
                fail('E_ADOPT_EVIDENCE_REQUIRED', 'adopting an existing store requires out-of-band evidence (gen/digest and both ledger seq/digest); the confirmation string alone cannot prove the store state', { reason: 'adopt-evidence-missing' });
            }
            return this._adoptExistingLocked();
        }
        if (!this.anchorInit) {
            const residual = await this._residualStateLocked();
            const pointer = await this._readPointerRaw();
            fail('E_ANCHOR_MISSING', 'no anchor exists; a brand-new store requires the explicit anchorInit: true marker (an existing store requires anchorAdoptExisting)', {
                anchorRoot: this.anchorRoot,
                reason: pointer || residual.length ? 'store-not-empty' : 'init-required',
                residual,
            });
        }
        const residual = await this._residualStateLocked();
        const pointer = await this._readPointerRaw();
        if (pointer || residual.length) {
            fail('E_ANCHOR_MISSING', 'anchorInit was requested but the store root is not pristine; a deleted anchor cannot be re-initialized', { anchorRoot: this.anchorRoot, reason: 'store-not-empty', residual });
        }
        return this._initAnchoredLocked();
    }

    async _initAnchoredLocked() {
        const now = isoNow();
        const anchorId = 'anc_' + randomUUID().replace(/-/g, '');
        const marker = { magic: ANCHOR_ROOT_MAGIC, version: ANCHOR_VERSION, anchorId, createdAt: now };
        marker.checksum = anchorChecksum(marker);
        await writeFileAtomic(this.anchorRootMarkerFile, JSON.stringify(marker, null, 2) + '\n');
        const anchor = {
            magic: ANCHOR_MAGIC,
            version: ANCHOR_VERSION,
            phase: 'initializing',
            anchorId,
            namespace: this.namespace,
            storeRoot: this.root,
            storePathHash: await this._anchorStorePathHash(),
            gen: null,
            digest: null,
            recordsDigest: null,
            revisionSeq: null,
            recordCount: null,
            revocations: { seq: 0, digest: ANCHOR_SEED_REVOCATIONS },
            deletions: { seq: 0, digest: ANCHOR_SEED_DELETIONS },
            createdAt: now,
            updatedAt: now,
            writer: this.defaultWriter,
            adoptedFrom: null,
        };
        anchor.checksum = anchorChecksum(anchor);
        await writeFileAtomic(this.anchorFile, JSON.stringify(anchor, null, 2) + '\n');
        await this._recoverLocked();
        const pointer = await this._readPointerRaw();
        if (!pointer || pointer.gen !== GENESIS_GEN || pointer.digest !== GENESIS_DIGEST) {
            fail('E_ANCHOR_CORRUPT', 'fresh anchored store did not settle on genesis', { gen: pointer ? pointer.gen : null });
        }
        const led = await this._anchorLedgerStateLocked();
        if (led.revocations.seq !== 0 || led.deletions.seq !== 0) fail('E_ANCHOR_CORRUPT', 'fresh store already carries ledger rows');
        const sealed = await this._sealAnchorLocked(this._anchorTargetFromPointer(pointer), led, { anchorId, createdAt: now, adoptedFrom: null });
        return { action: 'init', gen: 0, anchor: sealed };
    }

    async _finishAnchorInitLocked(anchor) {
        let pointer = await this._readPointerRaw();
        if (!pointer) {
            await this._recoverLocked();
            pointer = await this._readPointerRaw();
        }
        if (!pointer) fail('E_ANCHOR_CORRUPT', 'anchor is initializing but the store has no CURRENT pointer');
        if (pointer.gen !== GENESIS_GEN || pointer.digest !== GENESIS_DIGEST) {
            fail('E_ANCHOR_CORRUPT', 'anchor is initializing but the store is already past genesis', { gen: pointer.gen });
        }
        await this._validateGeneration(GENESIS_GEN, GENESIS_DIGEST);
        const led = await this._anchorLedgerStateLocked();
        if (led.revocations.seq !== 0 || led.deletions.seq !== 0) fail('E_ANCHOR_CORRUPT', 'initializing store already carries ledger rows');
        const sealed = await this._sealAnchorLocked(this._anchorTargetFromPointer(pointer), led, {
            anchorId: anchor.anchorId,
            createdAt: anchor.createdAt,
            adoptedFrom: anchor.adoptedFrom === undefined ? null : anchor.adoptedFrom,
        });
        return { action: 'init-finalized', gen: 0, anchor: sealed };
    }

    async _adoptExistingLocked() {
        const marker = await this._readMarkerRaw();
        if (marker) {
            fail('E_ANCHOR_MISSING', 'this anchor root was already initialized; refusing to re-adopt over it', { anchorRoot: this.anchorRoot, reason: 'anchor-root-initialized' });
        }
        const intent = await this._readIntentRaw();
        if (intent) fail('E_ANCHOR_MISSING', 'found a publish intent but no anchor; refusing to guess an adoption target', { reason: 'intent-without-anchor' });
        const expected = this.anchorAdoptExpectation;
        if (!expected) fail('E_ADOPT_EVIDENCE_REQUIRED', 'adoption requires out-of-band evidence', { reason: 'adopt-evidence-missing' });
        await this._recoverLocked();
        const pointer = await this._readPointerRaw();
        if (!pointer) fail('E_ANCHOR_MISSING', 'the store has no CURRENT pointer; there is nothing to adopt', { reason: 'no-current-to-adopt' });
        if (pointer.gen !== expected.gen || pointer.digest !== expected.digest) {
            fail('E_ADOPT_EVIDENCE_MISMATCH', 'the store head does not match the out-of-band adoption evidence', {
                expected: { gen: expected.gen, digest: expected.digest },
                actual: { gen: pointer.gen, digest: pointer.digest },
            });
        }
        let gen = pointer.gen;
        let digest = pointer.digest;
        let guard = 0;
        for (;;) {
            const loaded = await this._validateGeneration(gen, digest);
            if (gen === 0) break;
            gen = loaded.manifest.parentGen;
            digest = loaded.manifest.parentDigest;
            if (!Number.isInteger(gen) || gen < 0) fail('E_ANCHOR_CORRUPT', 'store lineage is broken during adoption', { atGen: gen });
            guard += 1;
            if (guard > 1000000) fail('E_ANCHOR_CORRUPT', 'store lineage is too deep');
        }
        const led = await this._anchorLedgerStateLocked();
        for (const name of ['revocations', 'deletions']) {
            const ref = expected[name];
            const state = led[name];
            if (state.seq !== ref.seq || state.digest !== ref.digest) {
                fail('E_ADOPT_EVIDENCE_MISMATCH', name + ' ledger does not match the out-of-band adoption evidence', {
                    ledger: name,
                    expected: { seq: ref.seq, digest: ref.digest },
                    actual: { seq: state.seq, digest: state.digest },
                });
            }
        }
        const now = isoNow();
        const anchorId = 'anc_' + randomUUID().replace(/-/g, '');
        const fresh = { magic: ANCHOR_ROOT_MAGIC, version: ANCHOR_VERSION, anchorId, createdAt: now };
        fresh.checksum = anchorChecksum(fresh);
        await writeFileAtomic(this.anchorRootMarkerFile, JSON.stringify(fresh, null, 2) + '\n');
        let sealed;
        try {
            sealed = await this._sealAnchorLocked(this._anchorTargetFromPointer(pointer), led, { anchorId, createdAt: now, adoptedFrom: 'existing-store' });
        } catch (err) {
            await removeQuiet(this.anchorRootMarkerFile);
            throw err;
        }
        return { action: 'adopted', gen: pointer.gen, anchor: sealed };
    }

    async _requireAnchoredLocked() {
        if (this.anchorMode !== 'anchored') return null;
        const marker = await this._readMarkerRaw();
        const anchor = await this._readAnchorRaw();
        const intent = await this._readIntentRaw();
        if (!anchor) {
            if (intent) fail('E_ANCHOR_MISSING', 'found a publish intent but no anchor', { reason: 'intent-without-anchor' });
            return this._bootstrapAnchoredLocked(marker);
        }
        if (!marker) fail('E_ANCHOR_CORRUPT', 'anchor.json exists but .anchor-root.json is missing', { file: this.anchorRootMarkerFile });
        if (marker.anchorId !== anchor.anchorId) fail('E_ANCHOR_CORRUPT', 'anchorId does not match .anchor-root.json', { marker: marker.anchorId, anchor: anchor.anchorId });
        await this._assertAnchorBinding(anchor);
        await this._checkAnchorFloor(anchor);
        if (anchor.phase === 'initializing') {
            if (intent) fail('E_ANCHOR_INTENT_CONFLICT', 'an initializing anchor cannot carry a publish intent');
            return this._finishAnchorInitLocked(anchor);
        }
        if (intent) return this._resolveAnchorIntentLocked(anchor, intent);
        return this._verifyAnchorConsistencyLocked(anchor);
    }

    async _verifyAnchorConsistencyLocked(anchor) {
        const led = await this._anchorLedgerStateLocked();
        this._checkAnchorLedgerPrefix(anchor, led, { allowRevocationTail: true, allowDeletionTail: false });
        const pointer = await this._readPointerRaw();
        if (!pointer) fail('E_ANCHOR_ROLLBACK', 'CURRENT is missing but the anchor is sealed', { anchor: { gen: anchor.gen, digest: anchor.digest } });
        if (pointer.gen < anchor.gen) {
            fail('E_ANCHOR_ROLLBACK', 'store head is behind the anchor watermark', { anchor: { gen: anchor.gen, digest: anchor.digest }, current: { gen: pointer.gen, digest: pointer.digest } });
        }
        if (pointer.gen === anchor.gen && pointer.digest !== anchor.digest) {
            fail('E_ANCHOR_ROLLBACK', 'store head has the anchor generation number but a different digest', { anchor: { gen: anchor.gen, digest: anchor.digest }, current: { gen: pointer.gen, digest: pointer.digest } });
        }
        if (pointer.gen > anchor.gen) {
            fail('E_ANCHOR_UNCONFIRMED', 'store head is ahead of the anchor watermark, but no publish intent explains it', { anchorGen: anchor.gen, currentGen: pointer.gen });
        }
        const journal = await this._readJournal();
        if (journal) fail('E_ANCHOR_UNCONFIRMED', 'a store commit journal exists without an anchor intent', { reason: 'journal-without-intent', commitId: journal.commitId });
        await this._validateGeneration(pointer.gen, pointer.digest);
        let current = anchor;
        if (led.revocations.seq > anchor.revocations.seq) {
            current = await this._sealAnchorLocked(this._anchorTargetFromPointer(pointer), led, {
                anchorId: anchor.anchorId,
                createdAt: anchor.createdAt,
                adoptedFrom: anchor.adoptedFrom === undefined ? null : anchor.adoptedFrom,
            });
            await this._tick('anchor-after-seal', { kind: 'normalize-revocations', gen: pointer.gen });
        }
        await this._cleanupOrphansLocked(pointer);
        return { action: 'anchored', gen: pointer.gen, anchor: current };
    }

    async _resolveAnchorIntentLocked(anchor, intent) {
        const targetSealed = {
            gen: intent.target.gen,
            digest: intent.target.digest,
            recordsDigest: intent.target.recordsDigest,
            revisionSeq: intent.target.revisionSeq,
            recordCount: intent.target.recordCount,
        };
        if (!anchorMatchesIntentParent(anchor, intent.parent)) {
            const alreadySealed = anchor.gen === targetSealed.gen
                && anchor.digest === targetSealed.digest
                && anchor.recordsDigest === targetSealed.recordsDigest
                && anchor.revisionSeq === targetSealed.revisionSeq
                && anchor.recordCount === targetSealed.recordCount;
            if (!alreadySealed) {
                fail('E_ANCHOR_INTENT_CONFLICT', 'anchor matches neither the intent parent nor its target', {
                    intentParent: { gen: intent.parent.gen, digest: intent.parent.digest },
                    intentTarget: { gen: intent.target.gen, digest: intent.target.digest },
                    anchor: { gen: anchor.gen, digest: anchor.digest },
                });
            }
            const journal = await this._readJournal();
            if (journal) fail('E_ANCHOR_UNCONFIRMED', 'anchor is sealed but the store still has a commit journal', { commitId: journal.commitId });
            const pointer = await this._readPointerRaw();
            if (!pointer || !pointerMatchesTarget(pointer, intent.target)) {
                fail('E_ANCHOR_INTENT_CONFLICT', 'anchor is sealed at the intent target but CURRENT does not match', { current: pointer ? { gen: pointer.gen, digest: pointer.digest } : null });
            }
            await this._validateGeneration(pointer.gen, pointer.digest);
            const led = await this._anchorLedgerStateLocked();
            this._checkAnchorLedgerPrefix(anchor, led, { allowRevocationTail: false, allowDeletionTail: false });
            await removeQuiet(this.anchorIntentFile);
            await fsyncDir(this.anchorRoot);
            return { action: 'anchored', gen: pointer.gen, anchor };
        }

        // Anchor == intent parent: the store publish may or may not have happened.
        await this._recoverLocked();
        const journal = await this._readJournal();
        if (journal) fail('E_ANCHOR_UNCONFIRMED', 'store commit journal survived recovery', { commitId: journal.commitId });
        const pointer = await this._readPointerRaw();
        if (!pointer) fail('E_ANCHOR_ROLLBACK', 'CURRENT disappeared while resolving a publish intent');
        await this._validateGeneration(pointer.gen, pointer.digest);
        const toTarget = pointerMatchesTarget(pointer, intent.target);
        const toParent = pointer.gen === anchor.gen && pointer.digest === anchor.digest;
        if (!toTarget && !toParent) {
            fail('E_ANCHOR_INTENT_CONFLICT', 'store head matches neither the intent parent nor its target', {
                current: { gen: pointer.gen, digest: pointer.digest },
                intentParent: { gen: intent.parent.gen, digest: intent.parent.digest },
                intentTarget: { gen: intent.target.gen, digest: intent.target.digest },
            });
        }
        const led = await this._anchorLedgerStateLocked();
        this._checkAnchorLedgerPrefix(anchor, led, { allowRevocationTail: true, allowDeletionTail: toTarget });
        if (toParent && intent.kind !== 'revoke' && led.deletions.seq !== anchor.deletions.seq) {
            fail('E_ANCHOR_UNCONFIRMED', 'deletion ledger advanced although the generation was not published', { confirmedSeq: anchor.deletions.seq, actualSeq: led.deletions.seq });
        }
        if (intent.kind === 'revoke') {
            if (!toParent) fail('E_ANCHOR_INTENT_CONFLICT', 'a revocation intent cannot move the store head');
            if (led.revocations.seq !== anchor.revocations.seq + 1) {
                fail('E_ANCHOR_UNCONFIRMED', 'revocation intent is not reflected exactly once in the ledger', { confirmedSeq: anchor.revocations.seq, actualSeq: led.revocations.seq });
            }
            if (led.deletions.seq !== anchor.deletions.seq) fail('E_ANCHOR_INTENT_CONFLICT', 'revocation intent changed the deletion ledger');
        }
        await this._tick('anchor-before-seal', { kind: intent.kind, gen: pointer.gen });
        const sealed = await this._sealAnchorLocked(this._anchorTargetFromPointer(pointer), led, {
            anchorId: anchor.anchorId,
            createdAt: anchor.createdAt,
            adoptedFrom: anchor.adoptedFrom === undefined ? null : anchor.adoptedFrom,
        });
        await this._tick('anchor-after-seal', { kind: intent.kind, gen: pointer.gen });
        await removeQuiet(this.anchorIntentFile);
        await fsyncDir(this.anchorRoot);
        return { action: toTarget ? 'anchored-forward' : 'anchored-rollback', gen: pointer.gen, anchor: sealed };
    }

    async _anchorReadGate() {
        if (this.anchorMode !== 'anchored') return null;
        const marker = await this._readMarkerRaw();
        const anchor = await this._readAnchorRaw();
        if (!anchor) fail('E_ANCHOR_MISSING', 'anchor.json is missing while the store is configured with an anchor', { anchorRoot: this.anchorRoot, reason: 'anchor-file-missing' });
        if (!marker) fail('E_ANCHOR_CORRUPT', 'anchor.json exists but .anchor-root.json is missing', { file: this.anchorRootMarkerFile });
        if (marker.anchorId !== anchor.anchorId) fail('E_ANCHOR_CORRUPT', 'anchorId does not match .anchor-root.json');
        await this._assertAnchorBinding(anchor);
        await this._checkAnchorFloor(anchor);
        if (anchor.phase !== 'sealed') fail('E_ANCHOR_UNCONFIRMED', 'anchor has not finished initialization', { reason: 'anchor-initializing' });
        const intent = await this._readIntentRaw();
        if (intent) fail('E_ANCHOR_UNCONFIRMED', 'a publish is in flight; the confirmed watermark cannot be served', { reason: 'publish-intent-present', kind: intent.kind });
        const journal = await this._readJournal();
        if (journal) fail('E_ANCHOR_UNCONFIRMED', 'a store publish is in flight', { reason: 'publish-journal-present', commitId: journal.commitId });
        const pointer = await this._readPointerRaw();
        if (!pointer) fail('E_ANCHOR_ROLLBACK', 'CURRENT is missing', { anchor: { gen: anchor.gen, digest: anchor.digest } });
        if (pointer.gen < anchor.gen) fail('E_ANCHOR_ROLLBACK', 'store head is behind the anchor watermark', { anchor: { gen: anchor.gen, digest: anchor.digest }, current: { gen: pointer.gen, digest: pointer.digest } });
        if (pointer.gen === anchor.gen && pointer.digest !== anchor.digest) {
            fail('E_ANCHOR_ROLLBACK', 'store head has the anchor generation number but a different digest', { anchor: { gen: anchor.gen, digest: anchor.digest }, current: { gen: pointer.gen, digest: pointer.digest } });
        }
        if (pointer.gen > anchor.gen) fail('E_ANCHOR_UNCONFIRMED', 'store head is ahead of the confirmed anchor watermark', { anchorGen: anchor.gen, currentGen: pointer.gen });
        const loaded = await this._validateGeneration(pointer.gen, pointer.digest);
        const led = await this._anchorLedgerStateLocked();
        this._checkAnchorLedgerPrefix(anchor, led, { allowRevocationTail: true, allowDeletionTail: false });
        const delState = new Map();
        for (const entry of led.deletions.entries) delState.set(entry.key, entry);
        const rev = { seq: led.revocations.seq, entries: led.revocations.entries, subjects: new Set(led.revocations.entries.map((e) => e.subject)) };
        const del = { seq: led.deletions.seq, entries: led.deletions.entries, state: delState };
        // Re-check after reading: a writer may have started publishing while we were reading.
        const lateIntent = await this._readIntentRaw();
        const lateJournal = await this._readJournal();
        if (lateIntent || lateJournal) fail('E_ANCHOR_UNCONFIRMED', 'a publish started while reading; retry', { reason: 'publish-started-during-read' });
        return { anchor, pointer, loaded, rev, del };
    }

    // ------------------------------------------------------------------- pins

    async _readPin(pinId) {
        if (typeof pinId !== 'string' || !/^pin_[0-9a-f]{32}$/.test(pinId)) fail('E_INVALID_ARG', 'invalid pin id: ' + String(pinId));
        const pin = await readJsonIfExists(this._pinFile(pinId));
        if (!pin) fail('E_PIN_NOT_FOUND', 'pin not found: ' + pinId, { pinId });
        const expires = Date.parse(pin.expiresAt);
        if (!Number.isFinite(expires) || expires <= Date.now()) fail('E_PIN_EXPIRED', 'pin expired: ' + pinId, { pinId, expiresAt: pin.expiresAt });
        return pin;
    }

    async _listPinsRaw() {
        let names = [];
        try { names = await fs.readdir(this.pinsDir); } catch { names = []; }
        const pins = [];
        for (const name of names) {
            if (!name.endsWith('.json') || name.startsWith('.tmp-')) continue;
            const pin = await readJsonIfExists(path.join(this.pinsDir, name));
            if (pin && typeof pin.pinId === 'string' && Number.isInteger(pin.gen)) pins.push(pin);
        }
        pins.sort((a, b) => a.pinId < b.pinId ? -1 : a.pinId > b.pinId ? 1 : 0);
        return pins;
    }

    async pin(options) {
        const opts = options || {};
        const ttl = Number.isFinite(opts.ttlMs) ? opts.ttlMs : this.pinDefaultTtlMs;
        if (!(ttl > 0)) fail('E_INVALID_ARG', 'pin ttlMs must be > 0');
        return this._withLock(async () => {
            await this._requireAnchoredLocked();
            const pointer = await this._requirePointerLocked();
            const { manifest } = await this._validateGeneration(pointer.gen, pointer.digest);
            const now = Date.now();
            const pin = {
                pinId: 'pin_' + randomUUID().replace(/-/g, ''),
                gen: pointer.gen,
                digest: pointer.digest,
                revisionSeq: manifest.revisionSeq,
                owner: typeof opts.owner === 'string' ? opts.owner : null,
                createdAt: new Date(now).toISOString(),
                expiresAt: new Date(now + ttl).toISOString(),
            };
            await writeFileAtomic(this._pinFile(pin.pinId), JSON.stringify(pin) + '\n');
            return pin;
        });
    }

    async releasePin(pinId) {
        return this._withLock(async () => {
            await this._requireAnchoredLocked();
            if (typeof pinId !== 'string' || !/^pin_[0-9a-f]{32}$/.test(pinId)) fail('E_INVALID_ARG', 'invalid pin id');
            try {
                await fs.rm(this._pinFile(pinId), { force: false });
                await fsyncDir(this.pinsDir);
                return { released: true, pinId };
            } catch (err) {
                if (err && err.code === 'ENOENT') return { released: false, pinId };
                throw err;
            }
        });
    }

    async listPins() {
        const pins = await this._listPinsRaw();
        const now = Date.now();
        return pins.map((p) => Object.assign({}, p, { expired: !(Date.parse(p.expiresAt) > now) }));
    }

    // ---------------------------------------------------------------- commits

    async commit(options) {
        const opts = options || {};
        if (!Array.isArray(opts.ops) || opts.ops.length === 0) fail('E_INVALID_ARG', 'commit requires a non-empty ops array');
        const expected = opts.expected;
        if (!expected || !Number.isInteger(expected.gen) || typeof expected.digest !== 'string') {
            fail('E_INVALID_ARG', 'commit requires expected = { gen, digest } (pass the object returned by head())');
        }
        return this._withLock(() => this._commitLocked(opts));
    }

    async _commitLocked(opts) {
        const anchorCtx = await this._requireAnchoredLocked();
        if (this.anchorMode !== 'anchored') await this._recoverIfPendingLocked();
        const pointer = await this._requirePointerLocked();
        if (pointer.gen !== opts.expected.gen || pointer.digest !== opts.expected.digest) {
            throw new PublishError('E_REVISION_CONFLICT', 'head moved before commit: expected gen ' + opts.expected.gen + ', found gen ' + pointer.gen, {
                kind: 'head',
                expected: { gen: opts.expected.gen, digest: opts.expected.digest },
                actual: { gen: pointer.gen, digest: pointer.digest },
            });
        }
        const rev = await this._readRevocations();
        if (opts.expectedRevocationSeq !== undefined && opts.expectedRevocationSeq !== null && rev.seq !== opts.expectedRevocationSeq) {
            throw new PublishError('E_REVOCATION_CONFLICT', 'revocation ledger advanced: expected ' + opts.expectedRevocationSeq + ', found ' + rev.seq, { expected: opts.expectedRevocationSeq, actual: rev.seq });
        }
        const assertList = opts.assertNotRevoked || [];
        if (!Array.isArray(assertList)) fail('E_INVALID_ARG', 'assertNotRevoked must be an array');
        const revokedHit = assertList.filter((s) => rev.subjects.has(s));
        if (revokedHit.length) throw new PublishError('E_REVOKED', 'subject revoked: ' + revokedHit.join(', '), { subjects: revokedHit });
        const del = await this._readDeletionLedger();
        const deletedKeys = new Set();
        const restoredKeys = new Set();

        const loaded = await this._loadGeneration(pointer.gen, pointer.digest);
        const current = new Map(loaded.records.map((r) => [r.key, r]));
        const next = new Map(current);
        const conflicts = [];
        const seen = new Set();
        const now = isoNow();
        const writer = typeof opts.writer === 'string' && opts.writer ? opts.writer : this.defaultWriter;

        for (let i = 0; i < opts.ops.length; i += 1) {
            const raw = opts.ops[i];
            const where = 'ops[' + i + ']';
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('E_INVALID_ARG', where + ' must be an object');
            const key = normalizeKey(raw.key, where);
            if (seen.has(key)) fail('E_INVALID_ARG', 'duplicate key in one commit: ' + key);
            seen.add(key);
            const prev = next.get(key) || null;
            const liveRev = prev && !prev.deleted ? prev.rev : null;
            if (Object.prototype.hasOwnProperty.call(raw, 'ifRevision')) {
                const want = raw.ifRevision;
                if (want !== null && (!Number.isInteger(want) || want < 0)) fail('E_INVALID_ARG', where + '.ifRevision must be null or a non-negative integer');
                if (want !== liveRev) {
                    conflicts.push({ key, kind: 'revision', expected: want, actual: liveRev });
                    continue;
                }
            }
            const delState = del.state.get(key);
            const ledgerDeleted = delState !== undefined && delState.action === 'delete';
            if (raw.delete === true) {
                if (!prev || prev.deleted) continue;
                if (ledgerDeleted) continue;
                deletedKeys.add(key);
                next.set(key, {
                    key,
                    rev: prev.rev + 1,
                    value: null,
                    valueDigest: null,
                    subjects: prev.subjects || [],
                    deleted: true,
                    createdAt: prev.createdAt || now,
                    updatedAt: now,
                    updatedBy: writer,
                });
                continue;
            }
            if (ledgerDeleted) {
                // A ledger delete covers every generation and every reader pin. Re-issuing the same key
                // through a restore event would resurface the old deleted content to old pins, so
                // same-key resurrection is refused outright: publish a new key instead.
                throw new PublishError('E_RESURRECT_FORBIDDEN', 'key was deleted by the independent deletion ledger and cannot be resurrected under the same key; use a new key: ' + key, { key, deletionSeq: delState.seq });
            }
            if (!Object.prototype.hasOwnProperty.call(raw, 'value')) fail('E_INVALID_ARG', where + ' requires value or delete:true');
            let valueText;
            try {
                valueText = canon(raw.value);
            } catch (err) {
                if (err instanceof PublishError) fail('E_INVALID_ARG', where + '.value is not JSON-serializable: ' + err.message);
                throw err;
            }
            const value = JSON.parse(valueText);
            const valueDigest = sha256Text(valueText);
            const subjects = normalizeSubjects(raw.subjects !== undefined ? raw.subjects : prev ? prev.subjects : [], where);
            if (prev && !prev.deleted && prev.valueDigest === valueDigest && sameArray(prev.subjects || [], subjects)) continue;
            next.set(key, {
                key,
                rev: (prev ? prev.rev : 0) + 1,
                value,
                valueDigest,
                subjects,
                deleted: false,
                createdAt: prev ? prev.createdAt : now,
                updatedAt: now,
                updatedBy: writer,
            });
        }

        if (conflicts.length) {
            throw new PublishError('E_REVISION_CONFLICT', 'revision conflict on ' + conflicts.length + ' key(s): ' + conflicts.map((c) => c.key).join(', '), {
                kind: 'records',
                conflicts,
                head: publicHead(pointer, loaded.manifest),
            });
        }

        if (typeof opts.guard === 'function') {
            const ctx = {
                namespace: this.namespace,
                writer,
                head: Object.assign(publicHead(pointer, loaded.manifest), { revocationSeq: rev.seq }),
                revocationSeq: rev.seq,
                isRevoked: (subject) => rev.subjects.has(subject),
                revocations: rev.entries,
                snapshot: {
                    get: (key) => current.get(key) || null,
                    has: (key) => current.has(key),
                    records: Array.from(current.values()),
                },
                ops: opts.ops,
            };
            try {
                await opts.guard(ctx);
            } catch (err) {
                if (err instanceof PublishError) throw err;
                const wrapped = new PublishError('E_GUARD_REJECTED', 'authority guard rejected commit: ' + (err && err.message ? err.message : String(err)), { causeCode: err && err.code ? err.code : null });
                wrapped.cause = err;
                throw wrapped;
            }
        }

        const records = Array.from(next.values()).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        const recordsDigest = sha256Text(canon(records));
        if (recordsDigest === loaded.recordsDigest) {
            return { committed: false, reason: 'no-change', gen: pointer.gen, digest: pointer.digest, revisionSeq: loaded.manifest.revisionSeq, revocationSeq: rev.seq };
        }

        const published = await this._publishLocked({
            kind: 'commit',
            anchor: anchorCtx ? anchorCtx.anchor : null,
            records,
            parent: pointer,
            writer,
            watermark: opts.watermark === undefined ? null : opts.watermark,
            meta: opts.meta === undefined ? null : opts.meta,
            rollback: null,
            finalGuard: opts.finalGuard,
            finalAwaitGuard: opts.finalAwaitGuard,
            ledgerDeletions: Array.from(deletedKeys),
            ledgerRestores: Array.from(restoredKeys),
        });
        return Object.assign({ committed: true, changed: true, revocationSeq: rev.seq }, published);
    }

    // -------------------------------------------------------------- publishing

    async _publishLocked(input) {
        await this._tick('before-anchor-intent', { kind: input.kind || 'commit' });
        const records = input.records;
        const parent = input.parent;
        const gen = parent.gen + 1;
        const writer = input.writer || this.defaultWriter;
        const recordsDigest = sha256Text(canon(records));
        const core = {
            version: STORE_VERSION,
            namespace: this.namespace,
            gen,
            parentGen: parent.gen,
            parentDigest: parent.digest,
            revisionSeq: (Number.isInteger(parent.revisionSeq) ? parent.revisionSeq : 0) + 1,
            createdAt: isoNow(),
            writer,
            recordCount: records.length,
            recordsDigest,
            watermark: input.watermark === undefined ? null : input.watermark,
            meta: input.meta === undefined ? null : input.meta,
            rollback: input.rollback === undefined ? null : input.rollback,
        };
        const digest = sha256Text(canon(core) + '\n' + recordsDigest);
        const manifest = Object.assign({}, core, { digest });
        const txid = randomUUID();
        const commitId = sha256Text(txid + ':' + digest);
        const journal = {
            version: STORE_VERSION,
            txid,
            commitId,
            kind: input.kind || 'commit',
            parent: { gen: parent.gen, digest: parent.digest },
            target: { gen, digest, recordsDigest, revisionSeq: core.revisionSeq },
            startedAt: isoNow(),
            writer,
            state: 'prepared',
            ledgerDeletions: Array.isArray(input.ledgerDeletions) ? input.ledgerDeletions.slice() : [],
            ledgerRestores: Array.isArray(input.ledgerRestores) ? input.ledgerRestores.slice() : [],
        };

        let anchorIntent = null;
        if (this.anchorMode === 'anchored') {
            if (!input.anchor) fail('E_ANCHOR_UNCONFIRMED', 'anchored publish requires a verified anchor context');
            anchorIntent = await this._writeAnchorIntentLocked({
                txid,
                kind: input.kind || 'commit',
                commitId,
                anchor: input.anchor,
                target: { gen, digest, recordsDigest, revisionSeq: core.revisionSeq, recordCount: records.length, ledgerOnly: false },
            });
            await this._tick('anchor-after-intent', { gen, digest });
        }

        const ledgerDeletions = Array.isArray(input.ledgerDeletions) ? input.ledgerDeletions : [];
        const ledgerRestores = Array.isArray(input.ledgerRestores) ? input.ledgerRestores : [];
        await this._tick('before-journal', { gen, digest });
        // Journal first: it names this commit's ledger effects, so any later recovery can decide
        // "publish" vs "discard" and compensate exactly this commit's deletion events.
        await writeFileAtomic(this.journalFile, JSON.stringify(journal, null, 2) + '\n');
        await this._tick('after-journal', { gen, digest });
        if (ledgerDeletions.length) await this._appendDeletionEventsLocked(ledgerDeletions, 'delete', writer, commitId);
        await this._tick('after-ledger-deletions', { gen, digest });

        const tmpDir = path.join(this.generationsDir, '.tmp-' + txid);
        await fs.mkdir(tmpDir, { recursive: true });
        try {
            await writeDurable(path.join(tmpDir, 'records.json'), JSON.stringify(records) + '\n');
            await writeDurable(path.join(tmpDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
            await fsyncDir(tmpDir);
            await this._tick('before-rename', { gen, digest });
            await fs.rename(tmpDir, this._genDir(gen));
            await fsyncDir(this.generationsDir);
            await this._tick('after-rename', { gen, digest });
        } catch (err) {
            await removeQuiet(tmpDir);
            throw err;
        }

        await this._tick('before-final-guard', { gen, digest });
        if (input.finalGuard !== undefined && input.finalGuard !== null) {
            await this._finalGuardLocked({
                finalGuard: input.finalGuard,
                finalAwaitGuard: input.finalAwaitGuard,
                journal,
                gen,
                digest,
                commitId,
                writer,
                ledgerDeletions,
                recordCount: records.length,
                parentGen: parent.gen,
                kind: input.kind || 'commit',
            });
        }
        await this._tick('before-pointer', { gen, digest });
        const nextPointer = {
            version: STORE_VERSION,
            gen,
            digest,
            recordsDigest,
            revisionSeq: core.revisionSeq,
            recordCount: records.length,
            updatedAt: isoNow(),
            writer,
        };
        await writeFileAtomic(this.currentFile, JSON.stringify(nextPointer, null, 2) + '\n');
        await this._tick('after-pointer', { gen, digest });
        if (ledgerRestores.length) await this._appendDeletionEventsLocked(ledgerRestores, 'restore', writer, commitId);
        await this._finalizeJournalLocked(journal);
        let sealedAnchor = null;
        if (anchorIntent) {
            try {
                await this._tick('anchor-before-seal', { gen, digest });
                const anchorLedger = await this._anchorLedgerStateLocked();
                sealedAnchor = await this._sealAnchorLocked(
                    { gen, digest, recordsDigest, revisionSeq: core.revisionSeq, recordCount: records.length },
                    anchorLedger,
                    {
                        anchorId: input.anchor.anchorId,
                        createdAt: input.anchor.createdAt,
                        adoptedFrom: input.anchor.adoptedFrom === undefined ? null : input.anchor.adoptedFrom,
                    },
                );
                await this._tick('anchor-after-seal', { gen, digest });
                await removeQuiet(this.anchorIntentFile);
                await fsyncDir(this.anchorRoot);
            } catch (err) {
                if (err instanceof PublishError && err.code === 'E_ANCHOR_SEAL_FAILED') throw err;
                throw new PublishError('E_ANCHOR_SEAL_FAILED', 'the store publish completed but the anchor seal failed: ' + (err && err.message ? err.message : String(err)), {
                    committed: true,
                    gen,
                    digest,
                    cause: err && err.code ? err.code : null,
                });
            }
        }
        return {
            gen,
            parentGen: parent.gen,
            digest,
            recordsDigest,
            revisionSeq: core.revisionSeq,
            recordCount: records.length,
            commitId,
            createdAt: core.createdAt,
            manifest,
            anchor: this._anchorStatusOf(sealedAnchor),
        };
    }

    // ---------------------------------------------------------------- rollback

    async rollback(options) {
        const opts = options || {};
        if (!Number.isInteger(opts.toGen) || opts.toGen < 0) fail('E_INVALID_ARG', 'rollback requires toGen (non-negative integer)');
        const mode = opts.mode === undefined ? 'preserve' : opts.mode;
        if (mode !== 'preserve' && mode !== 'refuse' && mode !== 'force') fail('E_INVALID_ARG', "rollback mode must be 'preserve', 'refuse' or 'force'");
        return this._withLock(() => this._rollbackLocked(opts, mode));
    }

    async _rollbackLocked(opts, mode) {
        const anchorCtx = await this._requireAnchoredLocked();
        if (this.anchorMode !== 'anchored') await this._recoverIfPendingLocked();
        const pointer = await this._requirePointerLocked();
        if (opts.expected && (opts.expected.gen !== pointer.gen || opts.expected.digest !== pointer.digest)) {
            throw new PublishError('E_REVISION_CONFLICT', 'head moved before rollback', {
                expected: { gen: opts.expected.gen, digest: opts.expected.digest },
                actual: { gen: pointer.gen, digest: pointer.digest },
            });
        }
        if (opts.toGen === pointer.gen) {
            return { committed: false, reason: 'already-at-target', gen: pointer.gen, digest: pointer.digest };
        }
        const undoGen = Number.isInteger(opts.undoGen) ? opts.undoGen : opts.toGen + 1;
        if (undoGen <= opts.toGen) fail('E_INVALID_ARG', 'rollback undoGen must be greater than toGen');
        if (undoGen > pointer.gen) fail('E_INVALID_ARG', 'rollback undoGen exceeds current head generation');
        const lineage = await this._lineageLocked(pointer, opts.toGen, undoGen);
        if (!lineage.ok) {
            throw new PublishError('E_GEN_MISSING', 'rollback range is not on the current lineage', { toGen: opts.toGen, undoGen, headGen: pointer.gen, chain: lineage.chain });
        }
        const base = await this._validateGeneration(opts.toGen);
        const undo = await this._validateGeneration(undoGen);
        const cur = await this._validateGeneration(pointer.gen, pointer.digest);
        const baseMap = new Map(base.records.map((r) => [r.key, r]));
        const undoMap = new Map(undo.records.map((r) => [r.key, r]));
        const curMap = new Map(cur.records.map((r) => [r.key, r]));
        const writer = typeof opts.writer === 'string' && opts.writer ? opts.writer : this.defaultWriter;
        const now = isoNow();
        const next = new Map(curMap);
        const preserved = [];
        const reverted = [];
        const dirty = [];
        const replayOps = [];
        const del = await this._readDeletionLedger();
        const rev = await this._readRevocations();
        const blockedResurrections = [];
        // A replay plan is caller-visible data. Values of revoked subjects (or revoked keys) must never
        // be handed back there, so those ops are reported as blocked-without-value instead.
        const isRedacted = (record) => !!record && !record.deleted
            && (rev.subjects.has(record.key) || (record.subjects || []).some((s) => rev.subjects.has(s)));
        const sameRec = (x, y) => {
            if (!x && !y) return true;
            if (!x || !y) return false;
            return x.rev === y.rev && x.deleted === y.deleted && (x.deleted || x.valueDigest === y.valueDigest);
        };
        const changedKeys = new Set();
        for (const key of new Set([...baseMap.keys(), ...undoMap.keys()])) {
            if (sameRec(baseMap.get(key) || null, undoMap.get(key) || null)) continue;
            // A′ has its own append-only compensation API. Generic rollback cannot rewrite it.
            if (key.startsWith('dream-prime:') || key.startsWith('note:prime_')) continue;
            changedKeys.add(key);
        }
        for (const key of changedKeys) {
            const pre = baseMap.get(key) || null;
            const u = undoMap.get(key) || null;
            const c = curMap.get(key) || null;
            const laterWrite = !sameRec(c, u);
            if (laterWrite && mode === 'refuse') {
                dirty.push({ key, undoRev: u ? u.rev : null, currentRev: c ? c.rev : null });
                continue;
            }
            if (laterWrite && mode === 'preserve') {
                preserved.push({ key, currentRev: c ? c.rev : null, undoRev: u ? u.rev : null, reason: 'written-after-undo-point' });
                continue;
            }
            if (!pre || pre.deleted) {
                if (c && !c.deleted) {
                    const tomb = {
                        key,
                        rev: c.rev + 1,
                        value: null,
                        valueDigest: null,
                        subjects: pre ? (pre.subjects || []) : (c.subjects || []),
                        deleted: true,
                        createdAt: (pre || c).createdAt || now,
                        updatedAt: now,
                        updatedBy: writer,
                        compensated: true,
                    };
                    next.set(key, tomb);
                    reverted.push({ key, action: 'deleted', fromRev: c.rev, toRev: tomb.rev });
                }
            } else {
                const comp = {
                    key,
                    rev: (c ? c.rev : pre.rev) + 1,
                    value: pre.value,
                    valueDigest: pre.valueDigest,
                    subjects: pre.subjects || [],
                    deleted: false,
                    createdAt: pre.createdAt || now,
                    updatedAt: now,
                    updatedBy: writer,
                    compensated: true,
                };
                next.set(key, comp);
                reverted.push({ key, action: 'restored', fromRev: c ? c.rev : null, toRev: comp.rev });
            }
            if (laterWrite && c) {
                if (c.deleted) replayOps.push({ key, delete: true });
                else if (isRedacted(c)) replayOps.push({ key, blocked: 'revoked', rev: c.rev });
                else replayOps.push({ key, value: c.value, subjects: c.subjects || [] });
            }
        }

        for (const entry of del.state.values()) {
            if (entry.action !== 'delete') continue;
            const rec = next.get(entry.key);
            if (!rec || rec.deleted) continue;
            const tomb = {
                key: entry.key,
                rev: rec.rev + 1,
                value: null,
                valueDigest: null,
                subjects: rec.subjects || [],
                deleted: true,
                createdAt: rec.createdAt || now,
                updatedAt: now,
                updatedBy: writer,
                ledgerForced: true,
            };
            next.set(entry.key, tomb);
            blockedResurrections.push({ key: entry.key, rev: tomb.rev, deletionSeq: entry.seq });
        }
        if (blockedResurrections.length) {
            const blockedKeys = new Set(blockedResurrections.map((b) => b.key));
            for (let i = preserved.length - 1; i >= 0; i -= 1) if (blockedKeys.has(preserved[i].key)) preserved.splice(i, 1);
            for (let i = reverted.length - 1; i >= 0; i -= 1) if (blockedKeys.has(reverted[i].key)) reverted.splice(i, 1);
            for (let i = replayOps.length - 1; i >= 0; i -= 1) if (blockedKeys.has(replayOps[i].key)) replayOps.splice(i, 1);
        }

        if (dirty.length) {
            throw new PublishError('E_ROLLBACK_DIRTY', 'rollback point superseded by ' + dirty.length + ' later write(s); nothing was published', { toGen: opts.toGen, dirty });
        }

        const records = Array.from(next.values()).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        const recordsDigest = sha256Text(canon(records));
        if (recordsDigest === cur.recordsDigest) {
            return { committed: false, reason: 'no-change', gen: pointer.gen, digest: pointer.digest, revertedTo: opts.toGen, undoneGen: undoGen, preserved, reverted, blockedResurrections };
        }

        const published = await this._publishLocked({
            kind: 'rollback',
            anchor: anchorCtx ? anchorCtx.anchor : null,
            finalGuard: opts.finalGuard,
            records,
            parent: pointer,
            writer,
            watermark: opts.watermark === undefined ? null : opts.watermark,
            meta: opts.meta === undefined ? null : opts.meta,
            rollback: {
                toGen: opts.toGen,
                toDigest: base.manifest.digest,
                undoGen,
                undoDigest: undo.manifest.digest,
                mode,
                preservedKeys: preserved.map((p) => p.key),
                revertedKeys: reverted.map((r) => r.key),
                at: now,
            },
        });
        return Object.assign({
            committed: true,
            mode,
            revertedTo: opts.toGen,
            undoneGen: undoGen,
            preserved,
            reverted,
            replay: { ops: mode === 'force' ? replayOps : [] },
            blockedResurrections,
        }, published);
    }

    async _lineageLocked(pointer, toGen, undoGen) {
        const chain = [];
        let gen = pointer.gen;
        let digest = pointer.digest;
        while (gen >= toGen) {
            chain.push(gen);
            if (gen === 0) break;
            const loaded = await this._validateGeneration(gen, gen === pointer.gen ? digest : undefined);
            const parent = loaded.manifest.parentGen;
            if (!Number.isInteger(parent) || parent < 0) break;
            gen = parent;
            digest = null;
        }
        return { ok: chain.includes(toGen) && chain.includes(undoGen), chain };
    }

    // ------------------------------------------------------------ revocations

    async revoke(options) {
        const opts = options || {};
        if (typeof opts.subject !== 'string' || opts.subject.length === 0 || opts.subject.length > 512) {
            fail('E_INVALID_ARG', 'revoke requires a non-empty subject string');
        }
        return this._withLock(async () => {
            const anchorCtx = await this._requireAnchoredLocked();
            const anchor = anchorCtx ? anchorCtx.anchor : null;
            const rev = await this._readRevocations();
            if (opts.expectedRevocationSeq !== undefined && opts.expectedRevocationSeq !== null && rev.seq !== opts.expectedRevocationSeq) {
                throw new PublishError('E_REVOCATION_CONFLICT', 'revocation ledger advanced', { expected: opts.expectedRevocationSeq, actual: rev.seq });
            }
            const seq = rev.seq + 1;
            const entry = {
                seq,
                subject: opts.subject,
                reason: opts.reason === undefined ? null : opts.reason,
                revokedAt: isoNow(),
                by: typeof opts.writer === 'string' && opts.writer ? opts.writer : this.defaultWriter,
                commitId: sha256Text('revoke:' + seq + ':' + opts.subject + ':' + randomUUID()),
            };
            if (anchor) {
                await this._writeAnchorIntentLocked({
                    txid: entry.commitId,
                    kind: 'revoke',
                    commitId: entry.commitId,
                    anchor,
                    target: {
                        gen: anchor.gen,
                        digest: anchor.digest,
                        recordsDigest: anchor.recordsDigest,
                        revisionSeq: anchor.revisionSeq,
                        recordCount: anchor.recordCount,
                        ledgerOnly: true,
                    },
                });
                await this._tick('anchor-after-intent', { kind: 'revoke', subject: entry.subject });
            }
            if (opts.guard !== undefined) {
                let verdict;
                try { verdict = opts.guard(); }
                catch (err) {
                    if (anchor) { await removeQuiet(this.anchorIntentFile); await fsyncDir(this.anchorRoot); }
                    throw err;
                }
                if (verdict !== true) {
                    if (anchor) { await removeQuiet(this.anchorIntentFile); await fsyncDir(this.anchorRoot); }
                    fail('E_GUARD_REJECTED', 'revocation guard rejected');
                }
            }
            await appendDurable(this.revocationsFile, JSON.stringify(entry) + '\n');
            let sealedAnchor = null;
            if (anchor) {
                try {
                    await this._tick('anchor-before-seal', { kind: 'revoke', seq });
                    const anchorLedger = await this._anchorLedgerStateLocked();
                    sealedAnchor = await this._sealAnchorLocked(
                        { gen: anchor.gen, digest: anchor.digest, recordsDigest: anchor.recordsDigest, revisionSeq: anchor.revisionSeq, recordCount: anchor.recordCount },
                        anchorLedger,
                        {
                            anchorId: anchor.anchorId,
                            createdAt: anchor.createdAt,
                            adoptedFrom: anchor.adoptedFrom === undefined ? null : anchor.adoptedFrom,
                        },
                    );
                    await this._tick('anchor-after-seal', { kind: 'revoke', seq });
                    await removeQuiet(this.anchorIntentFile);
                    await fsyncDir(this.anchorRoot);
                } catch (err) {
                    if (err instanceof PublishError && err.code === 'E_ANCHOR_SEAL_FAILED') throw err;
                    throw new PublishError('E_ANCHOR_SEAL_FAILED', 'the revocation was appended but the anchor seal failed: ' + (err && err.message ? err.message : String(err)), {
                        committed: true,
                        kind: 'revoke',
                        subject: entry.subject,
                        cause: err && err.code ? err.code : null,
                    });
                }
            }
            return sealedAnchor ? Object.assign({}, entry, { anchor: this._anchorStatusOf(sealedAnchor) }) : entry;
        });
    }

    async isRevoked(subject) {
        if (typeof subject !== 'string' || !subject) fail('E_INVALID_ARG', 'isRevoked requires a subject string');
        const rev = await this._readRevocations();
        return rev.subjects.has(subject);
    }

    async revocations() {
        const rev = await this._readRevocations();
        return { seq: rev.seq, entries: rev.entries, subjects: Array.from(rev.subjects).sort() };
    }

    // -------------------------------------------------------------------- gc

    async collectGarbage() {
        return this._withLock(() => this._collectGarbageLocked());
    }

    async _collectGarbageLocked() {
        await this._requireAnchoredLocked();
        if (this.anchorMode !== 'anchored') await this._recoverIfPendingLocked();
        const pointer = await this._requirePointerLocked();
        const pins = await this._listPinsRaw();
        const now = Date.now();
        const pinnedGens = new Set(pins.filter((p) => Date.parse(p.expiresAt) > now).map((p) => p.gen));
        const gens = await this._listGenerationNumbers();
        const recent = gens.slice().sort((a, b) => b - a);
        const cutoff = recent.length >= this.keepGenerations ? recent[this.keepGenerations - 1] : -Infinity;
        const removed = [];
        for (const gen of gens) {
            if (gen === pointer.gen || pinnedGens.has(gen) || gen >= cutoff) continue;
            await removeQuiet(this._genDir(gen));
            removed.push(gen);
        }
        const removedPins = [];
        for (const pin of pins) {
            if (Date.parse(pin.expiresAt) > now) continue;
            await fs.rm(this._pinFile(pin.pinId), { force: true }).catch(() => {});
            removedPins.push(pin.pinId);
        }
        return {
            current: pointer.gen,
            removedGenerations: removed.sort((a, b) => a - b),
            keptGenerations: gens.filter((g) => !removed.includes(g)),
            pinnedGenerations: Array.from(pinnedGens).sort((a, b) => a - b),
            removedPins,
        };
    }

    async recover() {
        const result = await this._withLock(async () => {
            if (this.anchorMode === 'anchored') return this._requireAnchoredLocked();
            return this._recoverLocked();
        });
        this.lastRecovery = result;
        return result;
    }

    async close() {
        this.closed = true;
    }
}
