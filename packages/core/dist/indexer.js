import { committedView, stableRead } from './committed-view.js';
import { compatibleProfile, objectFile, publishSnapshot, readObject, readSnapshot, stageObject } from './migration-store.js';
import { lexicalProfile, sourceTermBag, bm25TermScore } from './lexical-source.js';
import { captureShard, indexFileStamp } from './index-verification.js';
import { clearEntries, dropEntry, retainEntry, touchEntry } from './index-residency.js';
import { noteAdmission, noteTiming } from './timing.js';
import { idf } from './text.js';
import { sha256Hex } from "./util.js";
import {projectIndexRecord} from './index-projection.js';
export class ShardIndex {
    lexicalProfile = lexicalProfile('authored_note');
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
        const docs = [];
        const docLens = [];
        const docTerms = [];
        const postings = new Map();
        const ttl = config.retrieval?.ttlDays ?? {};
        records.forEach((sourceRecord, idx) => {
            const {record,metadata} = projectIndexRecord(sourceRecord);
            const { tf, len } = sourceTermBag('authored_note', {
                title: record.title,
                description: record.description,
                aliases: record.aliases ?? [],
                tags: record.tags,
                entities: record.entities,
                body: record.content,
            });
            docs.push({
                ...metadata,
                shard: name,
                sourceTrust: trustOf(record.source.harness),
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
        if (!compatibleProfile(json.lexicalProfile)) throw Error('incompatible lexical index');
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
        const postings = Object.create(null);
        for (const [term, map] of this.postings) {
            const list = [];
            for (const [idx, w] of map)
                list.push([idx, w]);
            postings[term] = list;
        }
        return {
            version: 3,
            lexicalProfile: this.lexicalProfile,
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
    score(queryTerms, docIdx, params = this.lexicalProfile) {
        let score = 0;
        const docLen = this.docLens[docIdx] ?? this.avgLen;
        for (const term of queryTerms) {
            const wTf = this.postings.get(term)?.get(docIdx);
            if (!wTf)
                continue;
            score += bm25TermScore(params, wTf, this.df(term), this.docs.length, docLen, this.avgLen);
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
        if (!store.readOnly) store.repairLexicalCache = async name => {
            if (name === undefined) { await this.rebuildAll(); return; }
            const shard = (await store.listShards(true)).find(s => s.name === name);
            if (!shard) throw Error('unknown shard: '+name);
            await this.rebuild(shard);
        };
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
        const read = async () => {
            try { return await this._get(shard, applyUsage); }
            catch (error) {
                if (error.code !== 'UNREADABLE_NOTE_MARKDOWN') throw error;
                // Keep a partial view in memory. The published generation must
                // still represent a completely readable source.
                const inventory = error.shard === shard.name ? error.inventory : await this.store.readShard(shard, true);
                if (inventory.errors.some(entry => entry.code)) throw error;
                const index = ShardIndex.build(shard.name, inventory.records, await this.store.getShardSeq(shard.name), this.config, shard);
                const view = applyUsage ? this.applyUsage(index) : index;
                Object.defineProperty(view, 'sourceInventory', { value: inventory });
                return view;
            }
        };
        if (this.config.readOnly || this.store.readOnly)
            return stableRead(this.store, undefined, read);
        if (committedView(this.store,undefined,options.publicationAt).active) return read();
        return this.store.exclusive(read);
    }
    async readIndex(shard, applyUsage) {
        const records = await this.readRecords(shard);
        const index = ShardIndex.build(shard.name, records, await this.store.getShardSeq(shard.name), this.config, shard);
        return applyUsage ? this.applyUsage(index) : index;
    }
    async readRecords(shard, source) {
        const inventory = await this.store.readShard(shard, true, source);
        if (inventory.errors.length) {
            const error = Error('unreadable records: ' + inventory.errors.map(e => e.file + ': ' + e.message).join(', '));
            if (inventory.errors.every(entry => !entry.code)) {
                Object.assign(error, { code: 'UNREADABLE_NOTE_MARKDOWN', shard: shard.name, inventory });
            }
            throw error;
        }
        return inventory.records;
    }
    sourceKey(shard, seq, source, config) {
        const ordered = object => Object.entries(object).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
        return sha256Hex(JSON.stringify([
            shard.name, shard.scope, shard.project, seq, source.digest,
            lexicalProfile('authored_note'), ordered(config.retrieval?.ttlDays ?? {}),
        ]));
    }
    async _get(shard, applyUsage) {
        if (committedView(this.store).active) return this.readIndex(shard, applyUsage);
        const started = performance.now(), config = this.config;
        const readOnly = config.readOnly || this.store.readOnly;
        const seq = await this.store.getShardSeq(shard.name);
        const dir = this.store.shardDir(shard), cached = this.cache.get(dir);
        const snapshot = readSnapshot(this.store), entry = snapshot?.shards.find(e => e.name === shard.name && e.scope === shard.scope);
        const source = captureShard(dir, !cached);
        const key = this.sourceKey(shard, seq, source, config);
        // A stamp is just an admission shortcut for an already verified object.
        const valid = entry?.sourceKey === key && entry.seq === seq;
        const stamp = valid && indexFileStamp(objectFile(this.store,entry.hash));
        const current = readOnly || (snapshot && snapshot.seq === await this.store.getSeq());
        if (current && cached?.sourceKey === key && (valid && stamp && cached.hash === entry.hash && stamp === cached.stamp || readOnly && !valid && !cached.hash)) {
            touchEntry(cached);
            return applyUsage ? this.applyUsage(cached.index) : cached.index;
        }
        const raw = current && valid && readObject(this.store,entry);
        let index;
        if (raw) {
            index = ShardIndex.fromJson(raw);
            this.retain(shard,dir,{sourceKey:key,hash:entry.hash,stamp,index},'load',started);
        } else if (readOnly || !source.bytes?.size && !entry && !(await this.store.listShards(true)).some(s => s.name === shard.name && s.scope === shard.scope)) {
            // A not-yet-created project shard has no object to persist. A true
            // read-only miss (including a damaged pointer) never writes or locks.
            const full = source.bytes ? source : captureShard(dir);
            index = ShardIndex.build(shard.name, await this.readRecords(shard,full), seq, config, shard);
            this.retain(shard,dir,{sourceKey:this.sourceKey(shard,seq,full,config),hash:null,stamp:null,index},'rebuild',started);
        } else {
            // Reconcile ALL shards first, not just the first shard opened on boot.
            const built = await this.buildGeneration(shard);
            index = built[0] ?? await this.readIndex(shard,false);
        }
        noteTiming(this.store.home,'cold',performance.now()-started);
        return applyUsage ? this.applyUsage(index) : index;
    }
    async rebuild(shard) {
        if (this.config.readOnly || this.store.readOnly) throw Error('HarnMem is read-only');
        return this.store.exclusive(async () => (await this.buildGeneration(shard,true))[0] ?? this.readIndex(shard,false));
    }
    async rebuildAll() {
        if (this.config.readOnly || this.store.readOnly) throw Error('HarnMem is read-only');
        return this.store.exclusive(() => this.buildGeneration(undefined,true));
    }
    // Called with the per-home writer lock. No write targets a .8 cache file.
    // Existing verified objects are shared by generations, untouched and immutable.
    async buildGeneration(requested, force = false) {
        const store = this.store, config = this.config, started = performance.now();
        const seq = await store.getSeq(), shards = await store.listShards(true);
        const old = readSnapshot(store), entries = [], out = [], retain = [];
        let trash;
        for (const shard of shards) {
            const want = !requested || requested.name === shard.name && requested.scope === shard.scope;
            const dir = store.shardDir(shard), seq = await store.getShardSeq(shard.name);
            const source = captureShard(dir), key = this.sourceKey(shard,seq,source,config);
            let entry = old?.shards.find(e => e.name === shard.name && e.scope === shard.scope && e.seq === seq && e.sourceKey === key);
            const raw = !(force && want) && readObject(store,entry);
            let index;
            if (raw) {
                if (want) index = ShardIndex.fromJson(raw);
            } else {
                const records = await this.readRecords(shard,source);
                index = ShardIndex.build(shard.name, records, seq, config, shard);
                // Derive object builtAt deterministically from source records so
                // rebuilding an identical shard produces identical content-addressed bytes.
                const builtAt = records.reduce((max, r) => Math.max(
                    max,
                    Number.isFinite(r.updated) ? r.updated : 0,
                    Number.isFinite(r.created) ? r.created : 0,
                ), 0);
                const json = index.toJson(builtAt);
                const ids = new Set(records.map(r => r.id)), dropped = [];
                if (ids.size !== records.length) throw Error('duplicate record ids in shard: ' + shard.name);
                for (const {record} of trash ??= await store.readTrash()) {
                    if (record.scope !== shard.scope || shard.scope === 'project' && record.project !== shard.project || ids.has(record.id)) continue;
                    dropped.push({id:record.id,status:'dropped'}); ids.add(record.id);
                }
                if (dropped.length) {
                    dropped.sort((a, b) => a.id.localeCompare(b.id));
                    json.dropped = dropped;
                }
                entry = await stageObject(store,shard,json,key);
            }
            entries.push(entry);
            if (want) { out.push(index); retain.push({shard,dir,entry,index}); }
        }
        const verifySources = async () => {
            const now = await store.listShards(true);
            const ids = ss => ss.map(s => JSON.stringify([s.scope,s.name])).sort().join(';');
            if (await store.getSeq() !== seq || ids(now) !== ids(shards)) throw Error('source changed during lexical migration');
            for (const [i,s] of shards.entries()) {
                const key = this.sourceKey(s, await store.getShardSeq(s.name), captureShard(store.shardDir(s),false), config);
                if (key !== entries[i].sourceKey) throw Error('source changed during lexical migration: '+s.name);
            }
        };
        await publishSnapshot(store, seq, entries, {beforePublish:this.beforePublish, verifySources});
        for (const {shard,dir,entry,index} of retain)
            this.retain(shard,dir,{sourceKey:entry.sourceKey,hash:entry.hash,stamp:indexFileStamp(objectFile(store,entry.hash)),index},'load',started);
        noteTiming(store.home,'rebuild',performance.now()-started);
        return out;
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