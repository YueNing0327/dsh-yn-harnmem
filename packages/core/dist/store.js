/**
 * Filesystem store: the single source of truth. One directory per scope shard,
 * one markdown file per memory, JSON for state/index. No database.
 *
 * Layout (docs/design/02-data-model.md):
 *   memories/user/<id>.md
 *   memories/projects/<projectId>/<id>.md
 *   state/seq, state/audit.jsonl, state/cursors.json
 *   index/manifest.json, index/<shard>.json
 *   digests/<shard>/*.md
 *   sessions/<date>/<harness>_<id>.jsonl
 *   trash/<ts>-<id>.md
 */
import { promises as fs } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseFrontmatter, parseStoredRecord, recordFileName, serializeRecord, indexLine } from "./frontmatter.js";
import { atomicWriteFile, ensureDir, pathExists, readJson, readTextIfExists, writeJson } from "./util.js";
import { committedView } from './committed-view.js';
import { parseEnumeratedRecord, recordErrorId, recordReadError, resolveInventory } from './record-diagnostics.js';
import { cacheFiles, objectFile, readObject, readSnapshot } from './migration-store.js';
import { exclusive } from './home-lock.js';
import {redactFields} from './record-policy.js';
import { sha256Hex } from './util.js';
import { appendAuditLine, holdsAuditTransaction, queueAudit } from './generation.js';

async function auditSeparator(file) {
    let handle;
    try { handle = await fs.open(file, 'r'); }
    catch (error) {
        if (error.code === 'ENOENT') return '';
        throw error;
    }
    try {
        const { size } = await handle.stat();
        if (!size) return '\n'; // Preserve the old prefix for an existing empty file.
        const last = Buffer.alloc(1);
        await handle.read(last, 0, 1, size - 1);
        return last[0] === 10 ? '' : '\n';
    } finally { await handle.close(); }
}

export class Store {
    home;
    exclusive(fn) { return this.readOnly ? fn() : exclusive(this, fn); }
    constructor(home,readOnly=false) {
        this.readOnly = readOnly;
        this.home = home;
    }
    path(...parts) {
        return join(this.home, ...parts);
    }
    get memoriesDir() {
        return this.path("memories");
    }
    get stateDir() {
        return this.path("state");
    }
    get indexPath() {
        return this.path("index");
    }
    get trashDir() {
        return this.path("trash");
    }
    async init() {
        if(this.readOnly) throw Error('HarnMem is read-only');
        await Promise.all([
            ensureDir(this.path("memories", "user")),
            ensureDir(this.path("memories", "projects")),
            ensureDir(this.stateDir),
            ensureDir(this.indexPath),
            ensureDir(this.trashDir),
            ensureDir(this.path("digests")),
            ensureDir(this.path("sessions")),
            ensureDir(this.path("prompts")),
            ensureDir(this.path("data")),
        ]);
        await this.exclusive(async () => {
            if (!(await pathExists(this.path('VERSION')))) await atomicWriteFile(this.path('VERSION'),'1\n');
        });
    }
    shardRef(scope, projectId) {
        if (scope === "user")
            return { scope, name: "user" };
        if (!projectId)
            throw new Error("project scope requires a projectId");
        return { scope, project: projectId, name: projectId };
    }
    shardDir(shard) {
        return shard.scope === "user"
            ? this.path("memories", "user")
            : this.path("memories", "projects", sanitizeFilePart(shard.project));
    }
    indexFile(shard) {
        return join(this.shardDir(shard), "MEMORY.md");
    }
    digestDir(shard) {
        return this.path("digests", shard.name);
    }
    recordPath(shard, id) {
        return join(this.shardDir(shard), recordFileName(id));
    }
    async listShards(strict = false) {
        const out = [];
        if (await pathExists(this.path("memories", "user"), strict))
            out.push({ scope: "user", name: "user" });
        const projectsDir = this.path("memories", "projects");
        if (await pathExists(projectsDir, strict)) {
            for (const entry of await fs.readdir(projectsDir, { withFileTypes: true })) {
                if (!entry.isDirectory())
                    continue;
                out.push({ scope: "project", project: entry.name, name: entry.name });
            }
        }
        return out;
    }
    /** Read every `.md` file in a shard (excluding MEMORY.md). */
    async readShard(shard, reportReadFailures = false, source) {
        const view = committedView(this);
        const dir = this.shardDir(shard);
        const records = [];
        const errors = [];
        let files = [];
        try {
            files = source ? [...source.bytes.keys()] : view.names(dir);
        }
        catch (err) {
            // An uncreated shard is empty. Other listing failures hide its contents.
            if (reportReadFailures && err.code !== "ENOENT") throw err;
            return { shard, records, errors };
        }
        const entries = [];
        for (const file of files) {
            if (!file.endsWith(".md") || file === "MEMORY.md")
                continue;
            const full = join(dir, file);
            let raw;
            try {
                raw = source ? source.bytes.get(file) : view.bytes(full);
                const {record,body}=parseEnumeratedRecord(raw,basename(file,'.md'));
                Object.defineProperty(record,'bodyHash',{value:sha256Hex(body).slice(0,16)});
                entries.push({ name: file, file: full, record });
            }
            catch (error) {
                const malformed = raw && ['INVALID_HEADER','INVALID_SOURCE'].includes(error.code);
                const text = malformed ? raw.toString('utf8') : undefined;
                errors.push(reportReadFailures
                    ? recordReadError(full, file, error.message, malformed ? recordErrorId(text, parseFrontmatter(text)) : undefined, malformed ? undefined : error.code ?? 'READ_FAILED')
                    : { file: full, message: error.message });
            }
        }
        const inventory = resolveInventory(entries, errors);
        inventory.records.sort((a, b) => a.created - b.created || a.id.localeCompare(b.id));
        return { shard, ...inventory };
    }
    async readRecord(shard, id, strict = false) {
        const file = this.recordPath(shard, id);
        try {
            return parseStoredRecord(committedView(this).bytes(file),id).record;
        }
        catch (err) {
            if (strict && err.code !== "ENOENT") throw err;
            return null;
        }
    }
    /** Find a record by id across all shards (cheap scan; ids are unique). */
    async findRecord(id, strict = false) {
        for (const shard of await this.listShards(strict)) {
            const record = await this.readRecord(shard, id, strict);
            if (record)
                return { record, shard };
        }
        return null;
    }
    async writeRecord(shard, record) {
        if(this.readOnly) throw Error('HarnMem is read-only');
        return this.exclusive(() => this._writeRecord(shard, record));
    }
    async _writeRecord(shard, record) {
        if(this.readOnly) throw Error('HarnMem is read-only');
        const raw = serializeRecord(record);
        await ensureDir(this.shardDir(shard));
        await atomicWriteFile(this.recordPath(shard, record.id), raw);
        await this.bumpSeq(shard.name);
        await this.repairIndexFile(shard);
    }
    /** Bulk write (import/migration): files first, index once, seq once. */
    async writeRecordsBulk(shard, records) {
        if(this.readOnly) throw Error('HarnMem is read-only');
        return this.exclusive(() => this._writeRecordsBulk(shard, records));
    }
    async _writeRecordsBulk(shard, records) {
        if(this.readOnly) throw Error('HarnMem is read-only');
        if (records.length === 0)
            return;
        const encoded = new Map(records.map(record=>[record,serializeRecord(record)]));
        await ensureDir(this.shardDir(shard));
        const CONCURRENCY = 32;
        for (let i = 0; i < records.length; i += CONCURRENCY) {
            const batch = records.slice(i, i + CONCURRENCY);
            await Promise.all(batch.map((record) => atomicWriteFile(this.recordPath(shard, record.id), encoded.get(record))));
        }
        await this.bumpSeq(shard.name);
        await this.repairIndexFile(shard);
    }
    async repairIndexFile(shard) {
        // Projection failures cannot turn a committed mutation into a failed write.
        return this.rebuildIndexFile(shard).catch(() => null);
    }
    /** Move a record file to trash (soft delete for `forget`). */
    async moveToTrash(shard, record, now) {
        if(this.readOnly) throw Error('HarnMem is read-only');
        return this.exclusive(() => this._moveToTrash(shard, record, now));
    }
    async _moveToTrash(shard, record, now) {
        if(this.readOnly) throw Error('HarnMem is read-only');
        const src = this.recordPath(shard, record.id);
        const dest = join(this.trashDir, `${dayStamp(now)}-${record.id}.md`);
        await ensureDir(this.trashDir);
        try {
            await fs.rename(src, dest);
        }
        catch {
            await fs.copyFile(src, dest);
            await fs.unlink(src);
        }
        await this.bumpSeq(shard.name);
        await this.repairIndexFile(shard);
        return dest;
    }
    /** Read recoverable records without adding them to active shard files or search terms. */
    async readTrash() {
        let entries;
        try { entries = await fs.readdir(this.trashDir, { withFileTypes: true }); }
        catch (error) { if (error.code === 'ENOENT') return []; throw error; }
        const rows = [];
        for (const entry of entries) {
            if (!entry.isFile() || !/^\d{8}-.+\.md$/u.test(entry.name)) continue;
            const raw = await fs.readFile(join(this.trashDir,entry.name)).catch(error=>{
                if(error.code==='ENOENT')return null;
                throw error;
            });
            if (raw === null) continue;
            let record;
            try { ({record} = parseStoredRecord(raw,entry.name.slice(9,-3))); }
            catch { continue; }
            record.status = 'dropped';
            rows.push({ record, bytes: raw.length });
        }
        return rows;
    }
    async seqState() {
        let raw;
        try { raw = committedView(this).text(this.path('state','seq.json')); }
        catch (e) { if (e.code === 'ENOENT') return {seq:0,shards:{}}; throw e; }
        const {seq, shards = {}} = JSON.parse(raw);
        const valid = n => Number.isSafeInteger(n) && n >= 0;
        if (!valid(seq) || !shards || typeof shards !== 'object' || Array.isArray(shards) || !Object.values(shards).every(valid)) throw Error('invalid seq state');
        return {seq,shards};
    }
    async getSeq() { return (await this.seqState()).seq; }
    async peekSeq() { return this.getSeq(); }
    async getShardSeq(name) { return (await this.seqState()).shards[name] ?? 0; }
    async bumpSeq(shardName) {
        if(this.readOnly) throw Error('HarnMem is read-only');
        return this.exclusive(() => this._bumpSeq(shardName));
    }
    async _bumpSeq(shardName) {
        if(this.readOnly) throw Error('HarnMem is read-only');
        const state = await this.seqState();
        let max = Math.max(state.seq,0,...Object.values(state.shards));
        let audit;
        try { audit = await fs.readFile(this.path('state','audit.jsonl'),'utf8'); }
        catch (e) { if (e.code !== 'ENOENT') throw e; }
        for (const line of (audit ?? '').split('\n')) if (line.trim()) {
            const n = JSON.parse(line).seq;
            if (Number.isSafeInteger(n)) max = Math.max(max,n);
        }
        if (!Number.isSafeInteger(max+1)) throw Error('seq exhausted');
        state.seq = max+1;
        if (shardName) state.shards[shardName] = (state.shards[shardName] ?? 0)+1;
        await writeJson(this.path('state','seq.json'),state);
        // A lexical manifest describes the last complete derived generation,
        // never the counts/seq of Markdown that has not yet been indexed.
        // The next writable IndexManager.get reconciles it under this same lock.
        return state.seq;
    }
    async audit(entry) {
        if(this.readOnly) throw Error('HarnMem is read-only');
        if (holdsAuditTransaction(this)) return this._audit(entry);
        return this.exclusive(() => this._audit(entry));
    }
    async _audit(entry) {
        if(this.readOnly) throw Error('HarnMem is read-only');
        entry = redactFields(entry);
        const file = this.path('state', 'audit.jsonl');
        return queueAudit(this, async () => {
            await ensureDir(this.stateDir);
            const seq = await this.getSeq();
            const line = JSON.stringify({ ...entry, seq });
            const separator = await auditSeparator(file);
            const data = Buffer.from(`${separator}${line}\n`, 'utf8');
            await appendAuditLine(file, data);
        });
    }
    async getCursor(key) {
        const cursors = await readJson(this.path("state", "cursors.json"), {});
        return cursors[key] ?? null;
    }
    async setCursor(key, value) {
        if(this.readOnly) throw Error('HarnMem is read-only');
        return this.exclusive(() => this._setCursor(key, value));
    }
    async _setCursor(key, value) {
        if(this.readOnly) throw Error('HarnMem is read-only');
        const cursors = await readJson(this.path("state", "cursors.json"), {});
        cursors[key] = value;
        await writeJson(this.path("state", "cursors.json"), cursors);
    }
    usageCache = null;
    /**
     * Usage counters live in `state/usage.json`, not in the memory files: a search
     * touches up to `budget` records, and rewriting N markdown files per query
     * (plus invalidating every shard index) does not scale. Memory files stay the
     * SSOT for content; `doctor --merge-usage` folds these counters back into the
     * frontmatter when it matters.
     */
    async loadUsage() {
        if (this.usageCache)
            return this.usageCache;
        const raw = await readJson(this.path("state", "usage.json"), {});
        this.usageCache = new Map(Object.entries(raw));
        return this.usageCache;
    }
    /** Persist usage counters (lastUsed/usedCount) touched by searches. */
    async saveUsage(updates) {
        if(this.readOnly) throw Error('HarnMem is read-only');
        return this.exclusive(() => this._saveUsage(updates));
    }
    async _saveUsage(updates) {
        if(this.readOnly) throw Error('HarnMem is read-only');
        if (updates.size === 0)
            return;
        const usage = await this.loadUsage();
        for (const [id, update] of updates)
            usage.set(id, update);
        await writeJson(this.path("state", "usage.json"), Object.fromEntries(usage));
    }
    /** Replace the bounded, redactable projection. Its previous bytes are never an input. */
    async appendSession(input) {
        if (this.readOnly) throw Error('HarnMem is read-only');
        return this.exclusive(async () => {
            if (!Array.isArray(input.messages)) throw Error('invalid transcript projection');
            const dir = this.path('sessions');
            const file = join(dir, sha256Hex(JSON.stringify([input.harness, input.sessionId]))+'.jsonl');
            const seen = new Set(), rows = [];
            for (const m of input.messages) {
                if (!['user','assistant','tool','system'].includes(m.role) || typeof m.text !== 'string' || !m.text.trim()) continue;
                const ts = Number.isFinite(m.ts) ? m.ts : undefined;
                const seq = Number.isSafeInteger(m.seq) && m.seq >= 0 ? m.seq : undefined;
                const text = redactFields(m.text).slice(0, 4096);
                const key = journalKey(ts, m.role, text, seq);
                if (seen.has(key)) continue;
                seen.add(key);
                rows.push(JSON.stringify({ts, seq, role:m.role, text}));
            }
            const rendered = rows.length ? rows.slice(-200).join('\n')+'\n' : '';
            if (await readTextIfExists(file).catch(() => null) === rendered) return;
            await ensureDir(dir);
            await atomicWriteFile(file, rendered);
        });
    }
    /** Read through the authorized raw adapter; neither legacy nor current projections are fallbacks. */
    async readSessionTranscript(harness, sessionId, source) {
        if (!source || source.sessionId !== sessionId || typeof source.readRaw !== 'function') return [];
        const raw = await source.readRaw();
        // null alone requests the configured authorized host fallback; [] is final.
        const messages = raw === null ? await source.readDsh?.() ?? [] : raw;
        if (!this.readOnly && Array.isArray(messages) && messages.length) {
            await this.appendSession({harness,sessionId,messages}).catch(() => {});
        }
        return messages;
    }
    async listDigests(shard) {
        const dir = this.digestDir(shard);
        let files = [];
        try {
            files = (await fs.readdir(dir)).filter((f) => f.endsWith(".md"));
        }
        catch {
            return [];
        }
        const out = [];
        for (const file of files) {
            try {
                const raw = await fs.readFile(join(dir, file), "utf8");
                const parsed = parseFrontmatter(raw);
                const firstHeading = parsed.body.split("\n").find((l) => l.trim().startsWith("#"));
                out.push({
                    name: file.replace(/\.md$/, ""),
                    title: firstHeading ? firstHeading.replace(/^#+\s*/, "").trim() : file.replace(/\.md$/, ""),
                    body: parsed.body.trim(),
                    sources: parsed.data.sources,
                    updated: typeof parsed.data["updated"] === "number" ? parsed.data["updated"] : undefined,
                });
            }
            catch {
                // skip unreadable digest
            }
        }
        out.sort((a, b) => a.name.localeCompare(b.name));
        return out;
    }
    /** Read actual .12 cache paths from one sealed, committed manifest. */
    lexicalCacheFiles() { return cacheFiles(this); }
    indexCacheFile(name) {
        const entry = readSnapshot(this)?.shards.find(e => e.name === name);
        // Legacy path is a diagnostic hint only. No writer targets this fallback.
        return entry ? objectFile(this,entry.hash) : this.path('index',sanitizeFilePart(name)+'.json');
    }
    async loadIndex(name, sourceKey) {
        const entry = readSnapshot(this)?.shards.find(e => e.name === name);
        return entry && (sourceKey === undefined || sourceKey === entry.sourceKey) ? readObject(this,entry) : null;
    }
    async readManifest() { return readSnapshot(this); }
    // Legacy direct cache writers cannot commit one shard or merely assert
    // counts. Satisfy repair requests by rebuilding from the real Markdown.
    async saveIndex(name, value, sourceKey) {
        if(this.readOnly) throw Error('HarnMem is read-only');
        if (!this.repairLexicalCache) throw Error('index writes require an attached IndexManager');
        return this.repairLexicalCache(name);
    }
    async writeManifest(seq, shards) {
        if(this.readOnly) throw Error('HarnMem is read-only');
        if (!this.repairLexicalCache) throw Error('index writes require an attached IndexManager');
        return this.repairLexicalCache();
    }
    /** Rebuild human-readable MEMORY.md for a shard from its files. */
    async rebuildIndexFile(shard) {
        if(this.readOnly) throw Error('HarnMem is read-only');
        return this.exclusive(() => this._rebuildIndexFile(shard));
    }
    async _rebuildIndexFile(shard) {
        if(this.readOnly) throw Error('HarnMem is read-only');
        const { records } = await this.readShard(shard, true);
        const rendered = renderMemoryIndex(records);
        // Previous bytes may avoid a write but never determine the projection.
        const file = this.indexFile(shard);
        if (await readTextIfExists(file).catch(() => null) !== rendered.text) await atomicWriteFile(file, rendered.text);
        return rendered.count;
    }
    async stats() {
        let user = 0;
        let archived = 0;
        let superseded = 0;
        const projects = {};
        for (const shard of await this.listShards()) {
            const { records } = await this.readShard(shard);
            const active = records.filter((r) => r.status === "active").length;
            if (shard.scope === "user")
                user = active;
            else
                projects[shard.project] = active;
            archived += records.filter((r) => r.status === "archived").length;
            superseded += records.filter((r) => r.status === "superseded").length;
        }
        let trash = 0;
        try {
            trash = (await fs.readdir(this.trashDir)).filter((f) => f.endsWith(".md")).length;
        }
        catch {
            trash = 0;
        }
        let digests = 0;
        for (const shard of await this.listShards())
            digests += (await this.listDigests(shard)).length;
        return {
            memories: user + Object.values(projects).reduce((a, b) => a + b, 0),
            user,
            projects,
            archived,
            superseded,
            trash,
            digests,
        };
    }
}
export function renderMemoryIndex(records) {
    const active = records.filter(r => r.status === 'active')
        .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updated - a.updated || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return {count:active.length, text:['# Memory Index', '',
        '<!-- derived file, regenerated by HarnMem; do not edit by hand -->', '', ...active.map(indexLine), ''].join('\n')};
}
/** File-safe directory/filename component; pure-dot results ("..") collapse to "x". */
export function sanitizeFilePart(input) {
    const cleaned = input.replace(/[^A-Za-z0-9_.-]+/g, "_").slice(0, 80);
    return !cleaned || /^\.+$/.test(cleaned) ? "x" : cleaned;
}
/** Identity of a journal message: same ts+role+text = same append. */
function journalKey(ts, role, text, seq) {
    if (Number.isSafeInteger(seq) && seq >= 0) return `seq:${seq}`;
    return `${ts ?? 0}\u0000${role}\u0000${text.slice(0, 200)}`;
}
function dayStamp(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}${`${d.getMonth() + 1}`.padStart(2, "0")}${`${d.getDate()}`.padStart(2, "0")}`;
}
export function shardKey(shard) {
    return shard.name;
}
export function shardFromName(name) {
    return name === "user" ? { scope: "user", name: "user" } : { scope: "project", project: name, name };
}
export { dirname };
//# sourceMappingURL=store.js.map