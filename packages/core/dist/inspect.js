/**
 * Read-only projection of a HarnMem home.
 *
 * Presentation layers (the DSH sidebar panel, CLI `harnmem inspector`, future
 * web UI) need to answer "what does the memory system currently hold?". Every
 * other consumer of the store goes through the engine, which needs an index,
 * a retriever and a write pipeline; a viewer must not.
 *
 * Design constraints, deliberately enforced here:
 *
 * - **No engine, no writes.** `HarnMem.open()` registers the project and
 *   deploys prompt assets, i.e. it mutates `projects.json`. A viewer that is
 *   opened just to look around must not touch disk, and a second engine over
 *   the same home would race the adapter's engine.
 * - **No index dependency.** Records are read from their markdown files
 *   (`frontmatter` is the source of truth). `index/<shard>.json` is only
 *   *reported* (file size, staleness), never required; its `docTerms` /
 *   `postings` payload is far too large to ship to a browser.
 * - **No async store bootstrap.** `Store.init()` is not called: missing
 *   directories and files degrade to empty results instead of being created.
 *
 * Byte-sized reads are cached for a very short TTL so a single HTTP request
 * that needs the same shard twice (overview + list) reads the directory once.
 */
import { anchorClass, anchorCounts } from './metadata.js';
import { excessShards, timingSnapshot } from './timing.js';
import { freshness } from './freshness.js';
import { promises as fs } from "node:fs";
import { basename, join, relative } from "node:path";
import { DEFAULT_BUDGET, DEFAULT_CONFIG, budgetOf, loadConfig } from "./config.js";
import { parseIndexCache, committedView, stableRead } from './committed-view.js';
import { sharedRecords, sharedIndex } from "./shared-layer.js";
import { indexLine, parseFrontmatter, recordFileName, recordFromFrontmatter } from "./frontmatter.js";
import { renderHotContextSync } from "./hot-context.js";
import { loadProjects } from "./project.js";
import { Store, shardKey } from "./store.js";
import { estimateTokens, readJson, readTextIfExists, resolveHome, truncateText } from "./util.js";
/** Default shard cache TTL: long enough to dedupe one request, short enough to stay live. */
const DEFAULT_CACHE_TTL_MS = 250;
/** Registry cache TTL (`projects.json` changes rarely). */
const REGISTRY_CACHE_TTL_MS = 1000;
/** Characters of body shipped as a list preview. */
const PREVIEW_CHARS = 240;
function messageOf(error) {
    return error instanceof Error ? error.message : String(error);
}
function posix(path) {
    return path.replace(/\\/g, "/");
}
function sortRows(a, b) {
    if (a.pinned !== b.pinned)
        return a.pinned ? -1 : 1;
    if (a.importance !== b.importance)
        return b.importance - a.importance;
    if (a.updated !== b.updated)
        return b.updated - a.updated;
    if (a.created !== b.created)
        return b.created - a.created;
    return a.id.localeCompare(b.id);
}
function bump(map, key) {
    map[key] = (map[key] ?? 0) + 1;
}
/** `harnmem` project ids look like `<slug>-<10 chars>`; keep the slug part for display. */
function fallbackProjectName(id) {
    const match = /^(.*)-[0-9a-z]{6,}$/u.exec(id);
    return match?.[1] ? match[1] : id;
}
function registryEntries(file) {
    const byId = new Map();
    for (const entry of Object.values(file.projects ?? {})) {
        if (!entry || typeof entry.id !== "string")
            continue;
        if (!byId.has(entry.id))
            byId.set(entry.id, entry);
    }
    return [...byId.values()];
}
function projectNameMap(file) {
    const map = new Map();
    for (const entry of registryEntries(file))
        map.set(entry.id, entry.name || fallbackProjectName(entry.id));
    return map;
}
/**
 * Read-only view over one HarnMem home.
 *
 * @example
 * ```ts
 * const inspector = await MemoryInspector.open({ home });
 * const overview = await inspector.overview({ cwd });
 * const list = await inspector.list({ shard: "all" });
 * await inspector.close();
 * ```
 */
export class MemoryInspector {
    /** Resolved HarnMem home (absolute). */
    home;
    /** Underlying store handle; only its read methods are used. */
    #store;
    fixedNow;
    cacheTtlMs;
    toolPrefix;
    contextConfig;
    snapshots = new Map();
    registryCache = null;
    constructor(options) {
        this.sharedDir = options.sharedDir;
        this.home = options.home;
        this.#store = new Store(options.home,true);
        this.fixedNow = options.now ?? null;
        this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
        this.toolPrefix = options.toolPrefix;
        this.contextConfig = options.contextConfig;
    }
    /**
     * Open an inspector over `home` (resolved like the engine: explicit option,
     * then `HARNMEM_HOME`, then `~/.harnmem`). Never writes to disk. The
     * rendered hot-context preview picks up `toolPrefix` from the explicit
     * option first, then `<home>/config.json`, mirroring how the engine
     * resolves it.
     */
    static async open(options = {}) {
        const home = resolveHome(options.home);
        const config = await loadConfig(home, options.cwd, { ...(options.toolPrefix !== undefined ? {toolPrefix:options.toolPrefix} : {}), ...(options.budget ? {budget:options.budget} : {}) });
        return new MemoryInspector({
            home, sharedDir:options.sharedDir,
            now: options.now,
            cacheTtlMs: options.cacheTtlMs,
            toolPrefix: config.toolPrefix, contextConfig: config,
        });
    }
    /** Drop cached shards and registry state. */
    async close() {
        this.snapshots.clear();
        this.registryCache = null;
    }
    clock() {
        return this.fixedNow ?? Date.now();
    }
    async registry() {
        const now = this.clock();
        const ttl = Math.max(this.cacheTtlMs, REGISTRY_CACHE_TTL_MS);
        if (this.registryCache && now - this.registryCache.at < ttl)
            return this.registryCache.file;
        const file = await loadProjects(this.home);
        this.registryCache = { at: now, file };
        return file;
    }
    async snapshot(shard) {
        const key = shardKey(shard);
        const now = this.clock();
        const view=committedView(this.#store);
        const seq=await this.#store.getShardSeq(shard.name);
        const cached = this.snapshots.get(key);
        if (!view.active && cached && cached.seq === seq && this.cacheTtlMs > 0 && now - cached.loadedAt < this.cacheTtlMs)
            return cached;
        const dir = this.#store.shardDir(shard);
        let files = [];
        try {
            files = view.names(dir).filter((file) => file.endsWith(".md") && file !== "MEMORY.md").sort();
        }
        catch {
            files = [];
        }
        const errors = [];
        const loaded = await Promise.all(files.map(async (file) => {
            try {
                return { file, raw: view.text(join(dir,file)) };
            }
            catch (error) {
                errors.push({ file, message: messageOf(error) });
                return null;
            }
        }));
        const records = [];
        const sizes = new Map();
        for (const item of loaded) {
            if (!item)
                continue;
            const parsed = parseFrontmatter(item.raw);
            let record;
            try {
                record = recordFromFrontmatter(parsed.data, parsed.body, basename(item.file, ".md"), 0);
            }
            catch (error) {
                errors.push({ file: item.file, message: messageOf(error) });
                continue;
            }
            if (!record.id)
                record.id = basename(item.file, ".md");
            for (const message of parsed.errors)
                errors.push({ file: item.file, message });
            records.push(record);
            sizes.set(record.id, Buffer.byteLength(item.raw, "utf8"));
        }
        records.sort((a, b) => a.created - b.created || a.id.localeCompare(b.id));
        const indexText = view.optional(this.#store.indexFile(shard));
        const snapshot = {
            shard,
            records,
            sizes,
            errors,
            indexText,
            // Physical Markdown usage, independent of parse errors or duplicate IDs.
            fileCount: files.length + Number(indexText !== null),
            fileBytes: loaded.reduce((sum, item) => sum + (item ? Buffer.byteLength(item.raw, "utf8") : 0), 0) + (indexText ? Buffer.byteLength(indexText, "utf8") : 0),
            indexBytes: indexText ? Buffer.byteLength(indexText, "utf8") : 0,
            seq, loadedAt: now,
        };
        if (!view.active) this.snapshots.set(key, snapshot);
        return snapshot;
    }
    async sharedSnapshot() {
        const records = sharedRecords(this.sharedDir);
        const sizes = new Map(await Promise.all(records.map(async ({ id }) => {
            const file = await fs.lstat(join(this.sharedDir, recordFileName(id))).catch(error => {
                if (error.code !== "ENOENT") throw error;
                return null;
            });
            return [id, file?.isFile() ? file.size : 0];
        })));
        return { shard: { name: "shared", scope: "shared" }, records, sizes };
    }
    async shardsFor(name) {
        const shards = await this.#store.listShards();
        if (!name || name === "all")
            return shards;
        return shards.filter((shard) => shard.name === name);
    }
    labelOf(shard, names) {
        if (shard.scope === "user" || shard.scope === "shared")
            return shard.scope;
        const id = shard.project ?? shard.name;
        return names.get(id) ?? fallbackProjectName(id);
    }
    row(record, shard, names, bytes) {
        const project = record.project ?? (shard.scope === "project" ? shard.project ?? null : null);
        const projectName = record.projectName ?? (project ? names.get(project) ?? fallbackProjectName(project) : null);
        return {
            id: record.id,
            type: record.type,
            category: record.category ?? null,
            scope: record.scope,
            project,
            projectName,
            title: record.title,
            description: record.description,
            preview: truncateText(record.content.replace(/\s+/gu, " ").trim(), PREVIEW_CHARS),
            tags: record.tags,
            entities: record.entities,
            importance: record.importance,
            confidence: record.confidence,
            pinned: record.pinned,
            status: record.status,
            created: record.created,
            updated: record.updated,
            lastUsed: record.lastUsed ?? null,
            usedCount: record.usedCount,
            validFrom: record.validFrom,
            validTo: record.validTo,
            supersededBy: record.supersededBy,
            links: record.links,
            supersedes: record.supersedes,
            evidence: record.evidence,
            evidenceRefs: record.evidenceRefs ?? [],
            anchorException: record.anchorException,
            bytes,
            tokens: estimateTokens(record.content),
            harness: record.source?.harness ?? "unknown",
        };
    }
    renderContext(options, names) {
        const configured = budgetOf(this.contextConfig);
        const budgetTokens = options.budgetTokens ?? configured.injectTokens;
        const hotEntries = options.hotEntries ?? configured.hotEntries;
        const budget = { ...this.contextConfig.budget, injectTokens: budgetTokens, hotEntries };
        const result = renderHotContextSync({
            home: this.home, sharedDir:this.sharedDir,
            cwd: options.cwd,
            now: this.clock(),
            config: { ...this.contextConfig, budget, toolPrefix: this.toolPrefix },
        });
        const projectName = result.projectId ? names.get(result.projectId) ?? fallbackProjectName(result.projectId) : null;
        return {
            cwd: options.cwd ?? null,
            projectId: result.projectId,
            projectName,
            shards: result.shards,
            text: result.text, warnings: result.warnings,
            ids: result.ids,
            tokensEstimate: result.tokensEstimate,
            bytes: Buffer.byteLength(result.text, "utf8"),
            budgetTokens,
            hotEntries,
            atBudget: result.tokensEstimate >= budgetTokens,
        };
    }
    /** All project registry rows, merged with on-disk shard totals. */
    async projects() {
        return stableRead(this.#store,this.sharedDir,()=>this.#projects());
    }
    async #projects() {
        const registry = await this.registry();
        const shards = await this.#store.listShards();
        const snapshots = await Promise.all(shards.map((shard) => this.snapshot(shard)));
        const merged = new Map();
        for (const entry of registryEntries(registry)) {
            merged.set(entry.id, {
                id: entry.id,
                slug: entry.slug ?? entry.id,
                name: entry.name || fallbackProjectName(entry.id),
                paths: Array.isArray(entry.paths) ? entry.paths : [],
                harnesses: Array.isArray(entry.harnesses) ? entry.harnesses : [],
                registered: true,
                shards: [],
                total: 0,
                pinned: 0,
                lastUpdated: null,
            });
        }
        for (const snapshot of snapshots) {
            if (snapshot.shard.scope !== "project" || !snapshot.shard.project)
                continue;
            const id = snapshot.shard.project;
            const row = merged.get(id) ?? {
                id,
                slug: id,
                name: fallbackProjectName(id),
                paths: [],
                harnesses: [],
                registered: false,
                shards: [],
                total: 0,
                pinned: 0,
                lastUpdated: null,
            };
            row.shards.push(snapshot.shard.name);
            row.total += snapshot.records.length;
            row.pinned += snapshot.records.filter((record) => record.pinned && record.status === "active").length;
            for (const record of snapshot.records) {
                if (row.lastUpdated === null || record.updated > row.lastUpdated)
                    row.lastUpdated = record.updated;
            }
            merged.set(id, row);
        }
        return [...merged.values()].sort((a, b) => (b.lastUpdated ?? 0) - (a.lastUpdated ?? 0) || a.name.localeCompare(b.name));
    }
    /** Whole-home snapshot used by the overview screen. */
    async overview(options = {}) {
        return stableRead(this.#store,this.sharedDir,()=>this.#overview(options));
    }
    async #overview(options = {}) {
        const registry = await this.registry();
        const names = projectNameMap(registry);
        const shards = await this.#store.listShards();
        const snapshots = await Promise.all(shards.map((shard) => this.snapshot(shard)));
        const byType = {};
        const anchors = anchorCounts();
        const byStatus = {};
        const byHarness = {};
        const totals = {
            records: 0,
            active: 0,
            superseded: 0,
            archived: 0,
            pinned: 0,
            bytes: 0,
            tokens: 0,
            shards: snapshots.length,
            projects: 0,
            trash: 0,
            digests: 0,
        };
        const fileErrors = [];
        const shardRows = [];
        for (const snapshot of snapshots) {
            const shardTotal = {
                name: snapshot.shard.name,
                scope: snapshot.shard.scope,
                project: snapshot.shard.project ?? null,
                projectName: snapshot.shard.scope === "project" && snapshot.shard.project
                    ? names.get(snapshot.shard.project) ?? fallbackProjectName(snapshot.shard.project)
                    : null,
                label: this.labelOf(snapshot.shard, names),
                total: snapshot.records.length,
                active: 0,
                superseded: 0,
                archived: 0,
                pinned: 0,
                bytes: 0,
                tokens: 0,
                indexBytes: snapshot.indexBytes,
                lastUpdated: null,
            };
            for (const record of snapshot.records) {
                const bytes = snapshot.sizes.get(record.id) ?? 0;
                const tokens = estimateTokens(record.content);
                shardTotal.bytes += bytes;
                shardTotal.tokens += tokens;
                if (record.status === "active")
                    shardTotal.active += 1;
                else if (record.status === "superseded")
                    shardTotal.superseded += 1;
                else if (record.status === "archived")
                    shardTotal.archived += 1;
                if (record.pinned && record.status === "active")
                    shardTotal.pinned += 1;
                if (shardTotal.lastUpdated === null || record.updated > shardTotal.lastUpdated)
                    shardTotal.lastUpdated = record.updated;
                if (record.status === "active") anchors[anchorClass(record)]++;
                bump(byType, record.type);
                bump(byStatus, record.status);
                bump(byHarness, record.source?.harness ?? "unknown");
                totals.records += 1;
                totals.bytes += bytes;
                totals.tokens += tokens;
                if (record.status === "active")
                    totals.active += 1;
                else if (record.status === "superseded")
                    totals.superseded += 1;
                else if (record.status === "archived")
                    totals.archived += 1;
                if (record.pinned && record.status === "active")
                    totals.pinned += 1;
            }
            shardRows.push(shardTotal);
            fileErrors.push(...snapshot.errors.map((error) => ({ ...error, file: `${snapshot.shard.name}/${error.file}` })));
        }
        shardRows.sort((a, b) => (a.scope === b.scope ? a.name.localeCompare(b.name) : a.scope === "user" ? -1 : 1));
        const projects = await this.projects();
        totals.projects = projects.length;
        const index = await this.indexStatus(snapshots);
        const context = this.renderContext({ cwd: options.cwd }, names);
        const issues = [];
        for (const over of excessShards(this.home)) {
            if (!shards.some(shard => shard.name === over.shard)) continue;
            const action = over.mode === 'rebuild' ? '只读且无有效索引，每次查询均需重建' : '每次查询均需读取并反序列化有效索引';
            issues.push({ level: 'warn', code: 'index_over_budget', message: over.shard + ' 超出驻留上限（估算 ' + (over.bytes / 1048576).toFixed(1) + ' MiB，上限 ' + over.limit / 1048576 + ' MiB）。' + action + '。最近一次分片冷处理 ' + over.ms + ' ms。' });
        }
        if (anchors.missing) issues.push({level:'warn',code:'anchor_missing',message:anchors.missing+' active record(s) missing an anchor or exception'});
        if (shards.length === 0)
            issues.push({ level: "warn", code: "empty_home", message: `no shards under ${this.home}` });
        if (index.stale) {
            issues.push({
                level: "warn",
                code: "index_stale",
                message: `index stale: manifest=${index.manifestStale} shards=${index.shardStale} content=${index.contentStale}`,
            });
        }
        for (const file of index.files) {
            if (file.records > 0 && !file.exists) {
                issues.push({ level: "warn", code: "index_missing", message: `shard ${file.shard} has records but no index file` });
            }
        }
        const disk = new Map(snapshots.map(snapshot => [shardKey(snapshot.shard), snapshot]));
        const orphans = new Map();
        // A scope-only manifest entry makes no claim about the number of records.
        for (const { name, docs } of index.manifest?.shards ?? []) {
            const records = disk.get(name)?.records.length ?? 0;
            if (docs > records)
                orphans.set(name, `manifest declares ${docs} record(s) for ${name}; found ${records} on disk`);
        }
        for (const file of index.files) {
            if (!file.exists || orphans.has(file.shard))
                continue;
            const snapshot = disk.get(file.shard);
            if (file.shard !== "user" && !snapshot && !names.has(file.shard)) {
                orphans.set(file.shard, `${file.path} has no matching shard on disk or in projects.json`);
                continue;
            }
            const raw = parseIndexCache(committedView(this.#store).optional(join(this.home,file.path)));
            if (typeof raw?.name === "string" && raw.name !== file.shard) {
                orphans.set(file.shard, `${file.path} names a different shard: ${raw.name}`);
                continue;
            }
            const dangling = Array.isArray(raw?.docs) && raw.docs.find(doc =>
                (typeof doc?.shard === "string" && doc.shard !== file.shard) ||
                (typeof doc?.id === "string" && !snapshot?.sizes.has(doc.id)));
            if (dangling)
                orphans.set(file.shard, `${file.path} references a document outside its on-disk shard: ${dangling.id}`);
        }
        for (const message of orphans.values())
            issues.push({ level: "warn", code: "index_orphan", message });
        for (const project of projects) {
            if (!project.registered) {
                issues.push({ level: "warn", code: "project_unregistered", message: `shard ${project.id} is not registered in projects.json` });
            }
        }
        const temporal = snapshots.flatMap((snapshot) => snapshot.records.filter((record) => record.status === "active" && record.validTo !== null && record.validTo <= this.clock()));
        if (temporal.length > 0) {
            issues.push({
                level: "warn",
                code: "temporal_conflict",
                message: `${temporal.length} active record(s) carry a validTo timestamp in the past`,
            });
        }
        if (context.atBudget) {
            issues.push({
                level: "warn",
                code: "injection_at_budget",
                message: `injected block reaches the ${context.budgetTokens}-token budget; entries were dropped`,
            });
        }
        for (const error of fileErrors) {
            issues.push({ level: "error", code: "file_unreadable", message: `${error.file}: ${error.message}` });
        }
        return {
            version: 1,
            home: this.home,
            generatedAt: this.clock(),
            project: context.projectId,
            projectName: context.projectName,
            timings: timingSnapshot(this.home),
            totals: {
                ...totals,
                trash: await this.countFiles(join(this.home, "trash")),
                digests: await this.countDigests(),
            },
            workspaceFiles: snapshots.reduce((total, shard) => ({
                count: total.count + shard.fileCount, bytes: total.bytes + shard.fileBytes,
            }), {count: 0, bytes: 0}),
            anchors,
            byType,
            byStatus,
            byHarness,
            budget: budgetOf(this.contextConfig),
            context,
            shards: shardRows,
            projects,
            index,
            issues,
            fileErrors,
        };
    }
    async indexStatus(snapshots) {
        const dir = join(this.home, "index");
        const selection = this.#store.lexicalCacheFiles();
        const manifestPath = selection?.pointerFile ?? join(dir, "manifest.json");
        const view=committedView(this.#store);
        const rawManifest = selection ? selection.manifest : parseIndexCache(view.optional(manifestPath));
        let manifestBytes = 0;
        try {
            manifestBytes = Buffer.byteLength(view.text(manifestPath));
        }
        catch {
            manifestBytes = 0;
        }
        const manifestDocs = new Map();
        for (const entry of rawManifest?.shards ?? []) {
            if (typeof entry?.name === "string" && typeof entry.docs === "number")
                manifestDocs.set(entry.name, entry.docs);
        }
        const recordCounts = new Map();
        for (const snapshot of snapshots)
            recordCounts.set(shardKey(snapshot.shard), snapshot.records.length);
        let indexFiles = [];
        try {
            indexFiles = selection ? selection.files : view.names(dir)
                .filter(name => !name.startsWith('.') && name.endsWith('.json') && name !== 'manifest.json')
                .sort().map(name => ({name: basename(name, '.json'), file: join(dir,name)}));
        }
        catch {
            indexFiles = [];
        }
        const files = [];
        for (const file of indexFiles) {
            const path = file.file;
            const shard = file.name;
            let bytes = 0;
            try {
                bytes = Buffer.byteLength(view.text(path));
            }
            catch {
                bytes = 0;
            }
            files.push({
                shard,
                path: posix(relative(this.home, path)),
                bytes,
                exists: true,
                docs: manifestDocs.get(shard) ?? null,
                records: recordCounts.get(shard) ?? 0,
            });
        }
        // Shards with records but no index file are only visible from the store side.
        for (const [shard, records] of recordCounts) {
            if (records === 0 || files.some((file) => file.shard === shard))
                continue;
            files.push({ shard, path: posix(relative(this.home, join(dir, `${shard}.json`))), bytes: 0, exists: false, docs: manifestDocs.get(shard) ?? null, records });
        }
        files.sort((a, b) => a.shard.localeCompare(b.shard));
        const seq = await this.#store.getSeq();
        const manifestSeq = typeof rawManifest?.seq === "number" ? rawManifest.seq : null;
        const manifest = rawManifest && manifestSeq !== null
            ? {
                seq: manifestSeq,
                builtAt: typeof rawManifest.builtAt === "number" ? rawManifest.builtAt : 0,
                bytes: manifestBytes,
                shards: [...manifestDocs.entries()].map(([name, docs]) => ({ name, docs })),
            }
            : null;
        return { manifest, seq, ...await freshness(this.#store), files };
    }
    async countFiles(dir) {
        try {
            return (await fs.readdir(dir)).filter((file) => file.endsWith(".md")).length;
        }
        catch {
            return 0;
        }
    }
    async countDigests() {
        try {
            const dirs = await fs.readdir(join(this.home, "digests"), { withFileTypes: true });
            let total = 0;
            for (const dir of dirs) {
                if (!dir.isDirectory())
                    continue;
                total += await this.countFiles(join(this.home, "digests", dir.name));
            }
            return total;
        }
        catch {
            return 0;
        }
    }
    async viewSnapshots(name) {
        if (name === "shared") return [await this.sharedSnapshot()];
        const shards = await this.shardsFor(name);
        return Promise.all(shards.map(shard => this.snapshot(shard)));
    }
    /** Memories in one shard (or all private shards), in panel order. */
    async list(options = {}) {
        return stableRead(this.#store,this.sharedDir,()=>this.#list(options));
    }
    async #list(options = {}) {
        const registry = await this.registry();
        const names = projectNameMap(registry);
        const requested = options.shard ?? "all";
        const snapshots = await this.viewSnapshots(requested);
        const rows = [];
        for (const snapshot of snapshots) {
            for (const record of snapshot.records) {
                if (!record.sensitive) rows.push(this.row(record, snapshot.shard, names, snapshot.sizes.get(record.id) ?? 0));
            }
        }
        if (options.includeInactive !== false && requested !== 'shared') {
            const seen = new Set(rows.map(row => row.id));
            for (const {record, bytes} of await this.#store.readTrash()) {
                const shard = this.#store.shardRef(record.scope, record.project);
                if ((requested !== 'all' && requested !== shard.name) || seen.has(record.id)) continue;
                if (!record.sensitive) rows.push(this.row(record, shard, names, bytes));
                seen.add(record.id);
            }
        }
        rows.sort(sortRows);
        const filtered = options.includeInactive === false ? rows.filter((row) => row.status === "active") : rows;
        const label = requested !== "all" && snapshots.length === 1 ? this.labelOf(snapshots[0].shard, names) : "all";
        return { shard: requested, label, total: filtered.length, rows: filtered, generatedAt: this.clock() };
    }
    /** One memory with body, frontmatter, raw text, backlinks and optional history. */
    async read(options) {
        return stableRead(this.#store,this.sharedDir,()=>this.#read(options));
    }
    async #read(options) {
        const registry = await this.registry();
        const names = projectNameMap(registry);
        const snapshots = options.shard === "shared" ? [] : await this.viewSnapshots("all");
        let found = null;
        for (const snapshot of snapshots) {
            const record = snapshot.records.find((candidate) => candidate.id === options.id);
            if (record) {
                found = { snapshot, record };
                break;
            }
        }
        if (!found && this.sharedDir) {
            const snapshot = await this.sharedSnapshot();
            const record = snapshot.records.find(candidate => candidate.id === options.id);
            if (record) {
                found = { snapshot, record };
                snapshots.push(snapshot);
            }
        }
        if (!found)
            return null;
        const { snapshot, record } = found;
        if (record.sensitive) return null;
        const shared = snapshot.shard.scope === "shared";
        const filePath = shared ? join(this.sharedDir, recordFileName(record.id)) : this.#store.recordPath(snapshot.shard, record.id);
        const raw = shared && !snapshot.sizes.get(record.id) ? null : committedView(this.#store,shared ? this.sharedDir : undefined).optional(filePath);
        const parsed = raw === null ? null : parseFrontmatter(raw);
        const bytes = raw === null ? snapshot.sizes.get(record.id) ?? 0 : Buffer.byteLength(raw, "utf8");
        const rows = this.row(record, snapshot.shard, names, bytes);
        const memory = {
            ...rows,
            content: record.content,
            frontmatter: (parsed?.data ?? {}),
            raw: raw ?? "",
            filePath: posix(relative(this.home, filePath)),
            backlinks: [
                ...new Set(snapshots.flatMap((candidate) => candidate.records.filter((other) => other.id !== record.id && other.links.includes(record.id)).map((other) => other.id))),
            ].sort(),
        };
        if (options.history) {
            const all = snapshots.flatMap((candidate) => candidate.records.map((item) => ({ record: item, size: candidate.sizes.get(item.id) ?? 0, shard: candidate.shard })));
            const byId = new Map(all.map((item) => [item.record.id, item]));
            const chain = [];
            const seen = new Set([record.id]);
            let cursor = record;
            while (cursor?.supersededBy) {
                const next = byId.get(cursor.supersededBy);
                if (!next || seen.has(next.record.id))
                    break;
                seen.add(next.record.id);
                if (!next.record.sensitive) chain.push(this.row(next.record, next.shard, names, next.size));
                cursor = next.record;
            }
            memory.history = chain;
        }
        return memory;
    }
    /** Replay the injected hot-index block for a working directory. */
    async context(options = {}) {
        return stableRead(this.#store,this.sharedDir,()=>this.#context(options));
    }
    async #context(options = {}) {
        const registry = await this.registry();
        return this.renderContext(options, projectNameMap(registry));
    }
    /** Safe index projection from records, not historical MEMORY.md bytes. */
    async indexText(options = {}) {
        return stableRead(this.#store,this.sharedDir,()=>this.#indexText(options));
    }
    async #indexText(options = {}) {
        const registry = await this.registry();
        const names = projectNameMap(registry);
        const requested = options.shard ?? "all";
        const snapshots = await this.viewSnapshots(requested);
        const parts = snapshots.map((snapshot) => {
            if (snapshot.shard.scope === "shared") {
                const { docs } = sharedIndex(snapshot.records, DEFAULT_CONFIG);
                const lines = docs.filter(doc => doc.status === "active").sort(sortRows).map(indexLine);
                const text = lines.length ? lines.join("\n") + "\n" : "";
                return { shard: "shared", label: "shared", path: "shared (in memory)", text, bytes: Buffer.byteLength(text, "utf8") };
            }
            const lines = snapshot.records.filter(r => r.status === "active").map(indexLine);
            const text = snapshot.indexText == null ? "" : ["# Memory Index", "", ...lines, ""].join("\n");
            return {
                shard: snapshot.shard.name,
                label: this.labelOf(snapshot.shard, names),
                path: posix(relative(this.home, this.#store.indexFile(snapshot.shard))),
                text,
                bytes: Buffer.byteLength(text, "utf8"),
            };
        });
        const text = parts.length === 0
            ? ""
            : parts.length === 1
                ? parts[0]?.text ?? ""
                : parts.map((part) => `<!-- harnmem shard: ${part.shard} -->\n\n${part.text}`).join("\n\n");
        return { text, bytes: Buffer.byteLength(text, "utf8"), parts, generatedAt: this.clock() };
    }
}
/** Convenience wrapper around {@link MemoryInspector.open}. */
export async function openInspector(options = {}) {
    return MemoryInspector.open(options);
}
//# sourceMappingURL=inspect.js.map