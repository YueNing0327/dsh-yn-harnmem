import { committedView } from './committed-view.js';
import { poolOf } from './pool.js';
import { captureShard, indexFileStamp } from './index-verification.js';
import { clearEntries, dropEntry, retainEntry, touchEntry } from './index-residency.js';
import { noteAdmission, noteTiming } from './timing.js';
import { fieldsOf } from "./config.js";
import { DEFAULT_BM25, idf, weightedTerms } from "./text.js";
import { sha256Hex } from "./util.js";
export class ShardIndex {
    name;
    seq;
    docs;
    docLens;
    avgLen;
    docTerms;
    postings;
    constructor(name, seq, docs, docLens, avgLen, docTerms, postings) {
        this.name = name;
        this.seq = seq;
        this.docs = docs;
        this.docLens = docLens;
        this.avgLen = avgLen;
        this.docTerms = docTerms;
        this.postings = postings;
    }
    get byId() {
        return (this._byId ??= new Map(this.docs.map((d, i) => [d.id, i])));
    }
    _byId = null;
    /**
     * Adjacency maps built once per index: outgoing links (`id -> targets`) and
     * incoming links (`target -> sources`). Link diffusion on dense corpora used
     * to scan every doc per lookup (O(N^2) per query); these maps make each
     * neighbor lookup O(degree). Built lazily because most queries never touch
     * links; invalidated naturally by constructing a new ShardIndex.
     */
    adjacency() {
        if (this._adjacency)
            return this._adjacency;
        const out = new Map();
        const incoming = new Map();
        for (const doc of this.docs) {
            const targets = [...new Set(doc.links)];
            out.set(doc.id, targets);
            for (const target of targets) {
                const sources = incoming.get(target);
                if (sources)
                    sources.push(doc.id);
                else
                    incoming.set(target, [doc.id]);
            }
        }
        this._adjacency = { out, incoming };
        return this._adjacency;
    }
    _adjacency = null;
    /** Outgoing links from `id` (deduped, link order). */
    outLinks(id) {
        return this.adjacency().out.get(id) ?? [];
    }
    /** Incoming links to `id` (docs that link to it, doc order). */
    inLinks(id) {
        return this.adjacency().incoming.get(id) ?? [];
    }
    static build(name, records, seq, config, shard) {
        const fields = fieldsOf(config);
        const docs = [];
        const docLens = [];
        const docTerms = [];
        const postings = new Map();
        const ttl = config.retrieval?.ttlDays ?? {};
        records.forEach((record, idx) => {
            const { tf, len } = weightedTerms({
                title: record.title,
                description: record.description,
                aliases: record.aliases ?? [],
                tags: record.tags,
                entities: record.entities,
                body: record.content,
            }, fields);
            docs.push({
                id: record.id,
                shard: name,
                scope: record.scope,
                project: record.project,
                title: record.title,
                description: record.description,
                aliases: record.aliases ?? [],
                triggers: record.triggers ?? [],
                type: record.type,
                tags: record.tags,
                entities: record.entities,
                status: record.status,
                supersededBy: record.supersededBy,
                importance: record.importance,
                confidence: record.confidence,
                pool: poolOf(record),
                pinned: record.pinned,
                sensitive: record.sensitive,
                created: record.created,
                updated: record.updated,
                lastUsed: record.lastUsed ?? 0,
                usedCount: record.usedCount,
                validFrom: record.validFrom,
                validTo: record.validTo,
                links: record.links,
                sourceTrust: trustOf(record.source.harness),
                contentHash: record.bodyHash ?? sha256Hex(record.content).slice(0, 16),
                ttlDays: ttl[record.type] ?? 180,
            });
            docLens.push(len);
            docTerms.push([...tf.keys()]);
            for (const [term, value] of tf) {
                let posting = postings.get(term);
                if (!posting) {
                    posting = new Map();
                    postings.set(term, posting);
                }
                posting.set(idx, value);
            }
        });
        const avgLen = docs.length === 0 ? 0 : docLens.reduce((a, b) => a + b, 0) / docLens.length;
        return new ShardIndex(name, seq, docs, docLens, avgLen, docTerms, postings);
    }
    static fromJson(json) {
        const postings = new Map();
        for (const [term, list] of Object.entries(json.postings ?? {})) {
            const map = new Map();
            for (const [idx, w] of list)
                map.set(idx, w);
            postings.set(term, map);
        }
        return new ShardIndex(json.name, json.seq, json.docs, json.docLens, json.avgLen, json.docTerms ?? [], postings);
    }
    toJson(builtAt) {
        const postings = {};
        for (const [term, map] of this.postings) {
            const list = [];
            for (const [idx, w] of map)
                list.push([idx, w]);
            postings[term] = list;
        }
        return {
            version: 2,
            name: this.name,
            seq: this.seq,
            builtAt,
            docs: this.docs,
            docLens: this.docLens,
            avgLen: this.avgLen,
            docTerms: this.docTerms,
            postings,
        };
    }
    /** Number of documents containing a term. */
    df(term) {
        return this.postings.get(term)?.size ?? 0;
    }
    idfOf(term) {
        return idf(this.docs.length, this.df(term));
    }
    /** Raw BM25F score for one doc. */
    score(queryTerms, docIdx, params = DEFAULT_BM25) {
        let score = 0;
        const docLen = this.docLens[docIdx] ?? this.avgLen;
        const norm = params.k1 * (1 - params.b + (params.b * docLen) / (this.avgLen || 1));
        for (const term of queryTerms) {
            const wTf = this.postings.get(term)?.get(docIdx);
            if (!wTf)
                continue;
            score += this.idfOf(term) * ((wTf * (params.k1 + 1)) / (wTf + norm));
        }
        return score;
    }
    /** Ids linked from or to `id` (1-hop, both directions), O(degree). */
    linkNeighbors(id) {
        const out = this.outLinks(id);
        const incoming = this.inLinks(id);
        if (incoming.length === 0)
            return out;
        if (out.length === 0)
            return incoming;
        return [...new Set([...out, ...incoming])];
    }
    /** Docs that link to `id` (sorted for deterministic output). */
    backlinks(id) {
        return [...new Set(this.inLinks(id))].sort();
    }
}
/** Source trust by harness: user speech 1.0, tools 0.8, model inference 0.5. */
export function trustOf(harness) {
    switch (harness) {
        case "user":
            return 1.0;
        case "pi":
        case "dsh":
        case "claude-code":
            return 0.5;
        case "import":
            return 0.7;
        case "tool":
            return 0.8;
        default:
            return 0.5;
    }
}
export class IndexManager {
    store;
    config;
    cache = new Map();
    usage = null;
    closed = false;
    close() {
        this.closed = true;
        this.invalidate();
    }
    retain(shard, dir, entry, mode, started) {
        if (this.closed) return;
        const excess = retainEntry(this.cache, dir, entry);
        noteAdmission(this.store.home, shard.name, excess, mode, performance.now() - started);
    }
    constructor(store, config) {
        this.store = store;
        this.config = config;
    }
    setConfig(config) {
        this.config = config;
        clearEntries(this.cache);
    }
    invalidate(shard) {
        if (shard) dropEntry(this.cache, this.store.shardDir(shard));
        else clearEntries(this.cache);
    }
    /** Usage counters are merged into doc metadata before ranking (no index rebuild). */
    setUsage(usage) {
        this.usage = usage;
    }
    applyUsage(index) {
        if (!this.usage?.size) return index;
        let docs;
        for (let i = 0; i < index.docs.length; i++) {
            const doc = index.docs[i], usage = this.usage.get(doc.id);
            if (!usage) continue;
            const lastUsed = usage.lastUsed > doc.lastUsed ? usage.lastUsed : doc.lastUsed;
            const usedCount = usage.usedCount > doc.usedCount ? usage.usedCount : doc.usedCount;
            if (lastUsed === doc.lastUsed && usedCount === doc.usedCount) continue;
            docs ??= index.docs.slice();
            docs[i] = { ...doc, lastUsed, usedCount };
        }
        // Share the immutable-by-convention lexical structures, not changed metadata.
        if (!docs) return index;
        const view = new ShardIndex(index.name, index.seq, docs, index.docLens, index.avgLen, index.docTerms, index.postings);
        // The indexes have identical ids and links; build these lazy maps once on the base.
        Object.defineProperty(view, 'byId', { get: () => index.byId });
        view.adjacency = () => index.adjacency();
        return view;
    }
    /** Reuse a validated base only in a plain view of the shard. */
    async get(shard, options = {}) {
        const applyUsage = options.applyUsage !== false;
        if (committedView(this.store).active) return this.readIndex(shard,applyUsage);
        return this.store.exclusive(() => this._get(shard, applyUsage));
    }
    async readIndex(shard, applyUsage) {
        const records = await this.readRecords(shard);
        const index = ShardIndex.build(shard.name, records, await this.store.getShardSeq(shard.name), this.config, shard);
        return applyUsage ? this.applyUsage(index) : index;
    }
    async readRecords(shard, source) {
        const {records, errors} = await this.store.readShard(shard, true, source);
        if (errors.length) throw Error('unreadable records: ' + errors.map(e => e.file + ': ' + e.message).join(', '));
        return records;
    }
    sourceKey(shard, seq, source, config) {
        const ordered = object => Object.entries(object).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
        return sha256Hex(JSON.stringify([
            shard.name, shard.scope, shard.project, seq, source.digest,
            ordered(fieldsOf(config)), ordered(config.retrieval?.ttlDays ?? {}),
        ]));
    }
    async _get(shard, applyUsage) {
        if (committedView(this.store).active) return this.readIndex(shard,applyUsage);
        const started = performance.now();
        const config = this.config;
        const seq = await this.store.getShardSeq(shard.name);
        // A journal may have appeared while awaiting the sequence in a read-only store.
        if (committedView(this.store).active) return this.readIndex(shard, applyUsage);
        const dir = this.store.shardDir(shard);
        const file = this.store.indexCacheFile(shard.name);
        const cached = this.cache.get(dir);
        let source = captureShard(dir, !cached);
        let sourceKey = this.sourceKey(shard, seq, source, config);
        const stamp = indexFileStamp(file);
        if (cached?.sourceKey === sourceKey && cached.stamp === stamp) {
            touchEntry(cached);
            if (!config.readOnly) await this.refreshManifest();
            return applyUsage ? this.applyUsage(cached.index) : cached.index;
        }
        let index;
        const raw = await this.store.loadIndex(shard.name, sourceKey);
        if (raw?.version === 3 && raw.name === shard.name && raw.seq === seq) {
            index = ShardIndex.fromJson(raw);
            if (!config.readOnly) await this.refreshManifest();
        } else {
            const rebuildStarted = performance.now();
            // A warm miss needs one captured snapshot for both parsing and the persisted key.
            if (!source.bytes) {
                source = captureShard(dir);
                sourceKey = this.sourceKey(shard, seq, source, config);
            }
            const records = await this.readRecords(shard, source);
            index = ShardIndex.build(shard.name, records, seq, config, shard);
            if (!config.readOnly) await this.persist(shard, records, index, sourceKey);
            noteTiming(this.store.home, 'rebuild', performance.now() - rebuildStarted);
        }
        // Store the stamp seen before loading, unless we replaced the derived file.
        // A subsequent read must not confuse an externally replaced file with this load.
        const persisted = !config.readOnly && !(raw?.version === 3 && raw.name === shard.name && raw.seq === seq);
        this.retain(shard, dir, { sourceKey, stamp: persisted ? indexFileStamp(file) : stamp, index }, raw?.version === 3 && raw.name === shard.name && raw.seq === seq || persisted ? 'load' : 'rebuild', started);
        noteTiming(this.store.home, 'cold', performance.now() - started);
        return applyUsage ? this.applyUsage(index) : index;
    }
    async refreshManifest() {
        if ((await this.store.readManifest())?.seq !== await this.store.getSeq()) await this.saveManifest();
    }
    /** Force rebuild of a shard (writes new index + manifest entry). */
    async rebuild(shard) {
        return this.store.exclusive(() => this._rebuild(shard));
    }
    async _rebuild(shard, trash = undefined) {
        const started = performance.now();
        const dir = this.store.shardDir(shard);
        const config = this.config;
        const seq = await this.store.getShardSeq(shard.name);
        const source = captureShard(dir);
        const records = await this.readRecords(shard, source);
        const index = ShardIndex.build(shard.name, records, seq, config, shard);
        const key = this.sourceKey(shard, seq, source, config);
        await this.persist(shard, records, index, key, trash);
        this.retain(shard, dir, { sourceKey: key, stamp: indexFileStamp(this.store.indexCacheFile(shard.name)), index }, 'load', started);
        noteTiming(this.store.home, 'rebuild', performance.now() - started);
        return index;
    }
    async persist(shard, records, index, sourceKey, trash) {
        const json = index.toJson(Date.now());
        const ids = new Set(records.map(record => record.id));
        const dropped = [];
        for (const {record} of trash ?? await this.store.readTrash()) {
            if (record.scope !== shard.scope || (record.scope === 'project' && record.project !== shard.project) || ids.has(record.id)) continue;
            dropped.push({id: record.id, status: 'dropped'});
            ids.add(record.id);
        }
        if (dropped.length) json.dropped = dropped;
        await this.store.saveIndex(shardKeyOf(shard), json, sourceKey);
        await this._saveManifest(shard.name, index.docs.length);
    }
    async rebuildAll() {
        return this.store.exclusive(() => this._rebuildAll());
    }
    async _rebuildAll() {
        const shards = await this.store.listShards();
        const out = [];
        const trash = await this.store.readTrash();
        for (const shard of shards)
            out.push(await this._rebuild(shard, trash));
        await this.store.writeManifest(await this.store.getSeq(), out.map((index, pos) => ({ name: index.name, scope: shards[pos].scope, docs: index.docs.length })));
        return out;
    }
    async saveManifest() {
        return this.store.exclusive(() => this._saveManifest());
    }
    async _saveManifest(name, docs) {
        // A missing or corrupt whole manifest has no trustworthy baseline. Preserve
        // the recovery contract: validate source files before replacing it.
        if (await this.store.readManifest() === null) {
            for (const shard of await this.store.listShards()) {
                const {errors} = await this.store.readShard(shard, true);
                if (errors.length) throw Error('unreadable records: ' + errors.map(e => e.file + ': ' + e.message).join(', '));
            }
        }
        const entries = await this.store.manifestEntries(name, docs);
        await this.store.writeManifest(await this.store.getSeq(), entries);
    }
    get size() {
        let n = 0;
        for (const {index} of this.cache.values())
            n += index.docs.length;
        return n;
    }
}
export function shardKeyOf(shard) {
    return shard.name;
}
//# sourceMappingURL=indexer.js.map