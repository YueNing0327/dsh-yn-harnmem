import { committedView } from './committed-view.js';
import { sensitiveText } from './record-policy.js';
import { poolOf } from './pool.js';
import {appendShadowRows} from './shadow-log.js';
import { join } from "node:path";
import { ABSTAIN_LEX_DEFAULT, budgetOf, retrievalOf } from "./config.js";
import { expandQueryTerms, extractSnippet, parseTimeExpression, tokenize } from "./text.js";
import { isStale } from "./lifecycle.js";
import { clamp, estimateTokens, jaccard, sortedUnique } from "./util.js";
import { sharedRecords, sharedIndex } from './shared-layer.js';
const HOUR = 3600000;
/**
 * Synonym-expanded query terms are weaker evidence than the user's own words.
 * They still count for candidate discovery and for an expansion-only match
 * (otherwise a "go live" -> "deploy" query would abstain), but at 35% so an exact
 * rare-token hit (S9 longtail) is never outranked by a synonym strong distractor.
 */
const EXPANSION_EVIDENCE_WEIGHT = 0.35;
// Only reconsider a legacy refusal. Overlapping Han bigrams need a wider match
// than space-delimited words. Never pool isolated hits across documents.
const HAN_BIGRAM = /^\p{Script=Han}{2}$/u;
// Avoid treating overlapping pronoun, particle and question-frame pairs as topic evidence.
const HAN_FRAME_CHAR = /[我你他她它的是了在过有个吗呢么怎哪什些多少请为把给与和及到来去从做能该要将会这那]/u;
function hasLocalEvidence(baseTerms, picked) {
    if (!picked.length) return false;
    const words = baseTerms.filter(term => !/^\d+$/.test(term));
    const han = words.some(term => /\p{Script=Han}/u.test(term));
    for (const {index, docIdx} of picked.slice(0, 5)) {
        let hits = 0, distinctive = 0, recurring = false, topicalPair = false;
        for (const word of words) {
            const posts = index.postings.get(word);
            if (!posts?.has(docIdx)) continue;
            hits++;
            if (han && posts.size * 3 >= index.docs.length && HAN_BIGRAM.test(word) && !HAN_FRAME_CHAR.test(word)) topicalPair = true;
            if (posts.size * 2 <= index.docs.length) distinctive++;
            if (posts.size * 4 >= 3 * index.docs.length) recurring = true;
        }
        // Repeated query vocabulary supports a topic even when conversational framing
        // pads a Chinese question with unmatched bigrams. Require local co-occurrence.
        if (hits >= 3 && topicalPair) return true;
        if (han ? hits >= 3 && hits * 3 >= words.length && (hits >= 4 || recurring)
                : hits >= 2 && hits * 4 >= words.length && (distinctive >= 2 || (hits >= 4 && hits * 2 >= words.length))) return true;
    }
    return false;
}
export class Retriever {
    deps;
    pendingUsage = new Map();
    constructor(deps) {
        this.deps = deps;
    }
    setConfig(config) {
        this.deps.config = config;
    }
    now() {
        return (this.deps.config.now ?? Date.now)();
    }
    pendingUsageUpdates() {
        return this.pendingUsage;
    }
    resetUsage() {
        this.pendingUsage = new Map();
    }
    shards(opts = {}) {
        const scope = opts.scope ?? "all";
        const project = this.deps.config.sharedDir ? this.deps.getProjectId() : opts.project ?? this.deps.getProjectId();
        const out = [];
        if (scope === "all" || scope === "user")
            out.push({ scope: "user", name: "user" });
        if ((scope === "all" || scope === "project") && project)
            out.push({ scope: "project", project, name: project });
        return out;
    }
    queryTerms(query) {
        const config = retrievalOf(this.deps.config);
        const base = sortedUnique(tokenize(query, { stopwords: true, query: true }));
        if (!config.synonyms)
            return base;
        let synonyms = new Map();
        try {
            synonyms = this.deps.loadSynonyms();
        }
        catch {
            synonyms = new Map();
        }
        return sortedUnique(expandQueryTerms(base, synonyms));
    }
    /** Original (non-synonym-expanded) query terms; used for ranking strength. */
    baseQueryTerms(query) {
        return sortedUnique(tokenize(query, { stopwords: true, query: true }));
    }
    /**
     * Eligibility filter shared by lexical scoring and link diffusion. Kept out
     * of the per-shard scorer so link-boosted docs get the same status/as-of/
     * entity/time-window treatment as lexically matched ones.
     */
    isEligible(doc, opts) {
        if (doc.status === "dropped")
            return false;
        const allowedStatus = opts.includeArchived
            ? doc.status !== "dropped"
            : opts.includeSuperseded || opts.asOf !== undefined
                ? doc.status === "active" || doc.status === "superseded"
                : doc.status === "active";
        if (!allowedStatus)
            return false;
        if (opts.asOf !== undefined) {
            if (doc.validFrom > opts.asOf)
                return false;
            // "Valid at instant T" = validFrom <= T and not yet ended: a record is
            // EXCLUDED only when its validity had already ended by asOf. Excluding
            // on validTo > asOf (the old form) dropped exactly the records that
            // were still valid at asOf and kept expired ones.
            if (doc.validTo !== null && doc.validTo <= opts.asOf)
                return false;
        }
        if (opts.entity && !doc.entities.some((e) => e.toLowerCase().includes(opts.entity)))
            return false;
        if (opts.timeWindow) {
            const anchor = doc.lastUsed || doc.updated || doc.created;
            if (anchor < opts.timeWindow.from || anchor > opts.timeWindow.to)
                return false;
        }
        return true;
    }
    /**
     * Final score for one candidate. `lex` combines relative BM25 strength with
     * BM25 saturation: raw/(raw+2) alone loses the exact-rare-token advantage
     * (S9: gold raw 37.9 -> .950 vs distractor .919); minmax/maxRaw separates the
     * best match (gold ~.95 vs distractor ~.31) while absolute weak matches stay
     * low. ScoreParts.lex remains 0..1.
     */
    buildCandidate(index, docIdx, raw, maxRaw, link, weights) {
        const config = this.deps.config;
        const retrieval = retrievalOf(config);
        const now = this.now();
        const doc = index.docs[docIdx];
        const anchor = doc.lastUsed || doc.updated || doc.created;
        const hours = Math.max(0, (now - anchor) / HOUR);
        const lex = raw > 0 && maxRaw > 0 ? (raw / maxRaw) * (raw / (raw + 2)) : 0;
        // `raw` here is *effective* lexical evidence: base-term BM25 plus a discounted
        // share of synonym-expanded matches (see EXPANSION_EVIDENCE_WEIGHT). This keeps
        // the exact-rare-token ranking of S9 while leaving expansion-only hits above the
        // abstain threshold.
        const parts = {
            lex,
            imp: clamp(doc.importance / 10, 0, 1),
            conf: clamp(doc.confidence, 0, 1),
            rec: Math.pow(retrieval.decayPerHour, hours),
            use: clamp(Math.log1p(doc.usedCount) / Math.log1p(20), 0, 1),
            pin: doc.pinned ? 1 : 0,
            link: clamp(link, 0, 1),
            stale: isStale(fakeRecord(doc), now, config) ? 1 : 0,
            total: 0,
        };
        const score = weights.lex * parts.lex +
            weights.imp * parts.imp +
            weights.conf * parts.conf +
            weights.rec * parts.rec +
            weights.use * parts.use +
            weights.pin * parts.pin +
            weights.link * parts.link -
            weights.stale * parts.stale;
        parts.total = Number(score.toFixed(6));
        return { doc, score, parts, index, docIdx };
    }
    async search(opts) {
        const started = Date.now();
        const config = this.deps.config;
        const retrieval = retrievalOf(config);
        const now = this.now();
        const query = (opts.query ?? "").trim();
        const limit = clamp(opts.limit ?? 8, 1, 50);
        const asOf = opts.asOf === undefined
            ? undefined
            : typeof opts.asOf === "number"
                ? opts.asOf
                : parseAsOfSafe(opts.asOf, now);
        // Quoted text is evidence to match, not a date constraint.
        const literalWindow = parseTimeExpression(query, now);
        const timeWindow = literalWindow && /[“「『‘"']/.test(query)
            ? parseTimeExpression(query.replace(/“[^”]*”|「[^」]*」|『[^』]*』|‘[^’]*’|"[^"\n]*"|(?<![A-Za-z0-9])'(?:[^'\n]|(?<=[A-Za-z])'(?=[A-Za-z]))*'(?![A-Za-z0-9])/gu, ' '), now)
            : literalWindow;
        const terms = this.queryTerms(query);
        const baseTerms = this.baseQueryTerms(query);
        const weights = { ...retrieval.weights, ...(opts.weights ?? {}) };
        const shards = opts.includeArchived && !config.sharedDir ? await this.deps.store.listShards() : this.shards(opts);
        const indexes = [];
        for (const shard of shards)
            indexes.push(await this.deps.index.get(shard));
        const overlay = sharedRecords(config.sharedDir);
        if (overlay.length) indexes.push(sharedIndex(overlay,config));
        const eligible = {
            asOf,
            includeSuperseded: Boolean(opts.includeHistory || opts.asOf),
            includeArchived: Boolean(opts.includeArchived),
            timeWindow,
            entity: opts.entity,
        };
        const bm25 = { k1: retrieval.k1, b: retrieval.b };
        // Pass 1: lexical scan across every loaded shard. Candidate discovery uses
        // all query terms (including synonym expansions), but every candidate also
        // carries a base-term score: synonym-only matches should not outrank an
        // exact rare-token hit. Build the cross-shard id -> location map once so
        // link hops can jump from a project doc to a user doc in O(1).
        const where = new Map();
        const lexical = new Map();
        let maxRaw = 0;
        const scan = () => {
            for (const index of indexes) {
                index.docs.forEach((doc, docIdx) => {
                    if (!this.isEligible(doc, eligible))
                        return;
                    if (!where.has(doc.id))
                        where.set(doc.id, { index, docIdx });
                    if (terms.length === 0)
                        return;
                    const raw = index.score(terms, docIdx, bm25);
                    if (raw <= 0)
                        return;
                    const rawBase = baseTerms.length === terms.length ? raw : index.score(baseTerms, docIdx, bm25);
                    const evidence = rawBase + EXPANSION_EVIDENCE_WEIGHT * Math.max(0, raw - rawBase);
                    lexical.set(doc.id, { index, docIdx, doc, raw, evidence });
                    if (evidence > maxRaw)
                        maxRaw = evidence;
                });
            }
        };
        scan();
        // Relax only the implicit date window. Scope, history, entity and asOf stay in force.
        if (timeWindow && lexical.size === 0) {
            eligible.timeWindow = null;
            where.clear();
            scan();
        }
        // Pass 2: two-hop link diffusion from the strongest raw hits (top-5 across
        // all shards). A direct neighbor gets full hop-1 evidence and a 2-hop target
        // gets half; targets may live in any loaded shard. Adjacency maps keep each
        // hop O(degree). Full hop-1 weight is what lets a user-scope reference
        // record (linked from a project decision) enter the top-10 next to its
        // anchor in S5-style "the two belong together" questions.
        const linkBoost = new Map();
        if (terms.length > 0 && retrieval.linkDiffusion && lexical.size > 0) {
            const seeds = [...lexical.values()]
                .sort((a, b) => b.evidence - a.evidence || a.doc.id.localeCompare(b.doc.id))
                .slice(0, 5);
            const seedIds = new Set(seeds.map((seed) => seed.doc.id));
            const hop1 = new Map();
            const hop2 = new Map();
            for (const seed of seeds) {
                for (const neighbor of seed.index.linkNeighbors(seed.doc.id)) {
                    if (seedIds.has(neighbor))
                        continue;
                    if (!hop1.has(neighbor))
                        hop1.set(neighbor, 1.0);
                    const location = where.get(neighbor);
                    if (!location)
                        continue;
                    for (const second of location.index.linkNeighbors(neighbor)) {
                        if (seedIds.has(second) || hop1.has(second))
                            continue;
                        if (!hop2.has(second))
                            hop2.set(second, 0.5);
                    }
                }
            }
            for (const [id, boost] of hop1)
                linkBoost.set(id, Math.max(linkBoost.get(id) ?? 0, boost));
            for (const [id, boost] of hop2)
                linkBoost.set(id, Math.max(linkBoost.get(id) ?? 0, boost));
        }
        // Pass 3: score lexical candidates plus link-only candidates.
        const candidates = [];
        const added = new Set();
        for (const entry of lexical.values()) {
            candidates.push(this.buildCandidate(entry.index, entry.docIdx, entry.evidence, maxRaw, linkBoost.get(entry.doc.id) ?? 0, weights));
            added.add(entry.doc.id);
        }
        for (const [id, boost] of linkBoost) {
            if (added.has(id))
                continue;
            const location = where.get(id);
            if (!location)
                continue;
            candidates.push(this.buildCandidate(location.index, location.docIdx, 0, maxRaw, boost, weights));
            added.add(id);
        }
        // Exact legacy aliases resolve to the current active successor, even when its
        // eight displayed aliases are full. Historical queries keep their own ranking.
        if (asOf === undefined && !opts.includeHistory && !opts.includeArchived && query) {
            const key = query.normalize('NFKC').toLowerCase();
            const targets = new Set();
            for (const index of indexes) {
                const byId = new Map(index.docs.map(doc => [doc.id, doc]));
                for (const old of index.docs) {
                    if (!old.supersededBy || !old.aliases?.some(a => a.normalize('NFKC').toLowerCase() === key)) continue;
                    let next = old;
                    const seen = new Set();
                    while (next?.supersededBy && !seen.has(next.id)) {
                        seen.add(next.id);
                        next = byId.get(next.supersededBy);
                    }
                    if (next?.status === 'active' && where.has(next.id)) targets.add(next.id);
                }
            }
            for (const id of targets) {
                let candidate = candidates.find(c => c.doc.id === id);
                if (!candidate) {
                    const { index, docIdx } = where.get(id);
                    candidate = this.buildCandidate(index, docIdx, 0, maxRaw, 0, weights);
                    candidates.push(candidate);
                }
                candidate.parts.lex = 1;
                candidate.score += 2;
                candidate.parts.total = candidate.score;
            }
        }
        candidates.sort((a, b) => b.score - a.score || a.doc.id.localeCompare(b.doc.id));
        // Cap the MMR pool: diversification is O(pool * picked * jaccard), and S9
        // produced ~2500 candidates (~170ms/query). Keep the strongest
        // max(limit*10, 80); the sort above makes the cut deterministic.
        const poolCap = Math.max(limit * 10, 80);
        const pool = candidates.slice(0, poolCap);
        const diversified = retrieval.mmr ? this.mmr(pool, limit, retrieval.mmrLambda) : pool.slice(0, limit);
        const budget = budgetOf(config).searchTokens;
        const picked = [];
        let tokens = 0;
        for (const candidate of diversified) {
            const cost = this.renderHitCost(candidate);
            if (picked.length > 0 && tokens + cost > budget)
                break;
            picked.push(candidate);
            tokens += cost;
        }
        const abstained = this.shouldAbstain(terms, picked, query, retrieval.abstainLex) &&
            (retrieval.abstainLex !== ABSTAIN_LEX_DEFAULT || !hasLocalEvidence(baseTerms, picked));
        if (config.shadow === true) {
            // Keep the reference threshold fixed when the live threshold is tuned.
            const wouldAbstain = this.shouldAbstain(terms, picked, query, ABSTAIN_LEX_DEFAULT);
            const ranked = [...picked, ...candidates.filter(c => !picked.includes(c))].slice(0,10);
            await this.#writeShadow(query, ranked, abstained, wouldAbstain, now, opts);
        }
        // An abstention with selected candidates is surfaced as low confidence;
        // callers retain the refusal decision while still seeing ranked evidence.
        if (abstained && picked.length === 0) {
            return {
                query,
                total: 0,
                results: [],
                abstained: true,
                lowConfidence: false,
                debug: opts.debug
                    ? { candidateCount: candidates.length, truncated: [], elapsedMs: Date.now() - started, shards: shards.map((s) => s.name) }
                    : undefined,
            };
        }
        const results = [];
        for (const candidate of picked) {
            const shard = {
                scope: candidate.doc.scope,
                project: candidate.doc.project,
                name: candidate.doc.shard,
            };
            const record = shard.scope === 'shared' ? overlay.find(r=>r.id === candidate.doc.id) : await this.deps.store.readRecord(shard, candidate.doc.id);
            const sensitive = candidate.doc.sensitive === true || record?.sensitive === true;
            if (sensitive && opts.includeSensitive !== true) {
                results.push({id: candidate.doc.id, title: sensitiveText(candidate.doc.title) ? "[敏感标题]" : candidate.doc.title, sensitive: true});
                continue;
            }
            const snippet = record ? extractSnippet(record.content, 400) : candidate.doc.description;
            results.push({
                id: candidate.doc.id,
                type: candidate.doc.type,
                category: candidate.doc.category,
                scope: candidate.doc.scope,
                project: candidate.doc.project,
                title: candidate.doc.title,
                description: candidate.doc.description,
                snippet,
                ...(opts.includeContent === true && record ? { content: record.content } : {}),
                ...(sensitive ? {sensitive: true} : {}),
                score: Number(candidate.score.toFixed(4)),
                status: candidate.doc.status,
                pool: poolOf(record ?? candidate.doc),
                pinned: candidate.doc.pinned,
                historical: candidate.doc.status !== "active",
                updated: candidate.doc.updated,
                parts: opts.debug ? candidate.parts : undefined,
            });
            if (!abstained && shard.scope !== 'shared') this.noteUsage(candidate.doc.id, candidate.doc.usedCount, now);
        }
        return {
            query,
            total: candidates.length,
            results,
            abstained,
            lowConfidence: abstained && results.length > 0,
            debug: opts.debug
                ? { candidateCount: candidates.length, truncated: [], elapsedMs: Date.now() - started, shards: shards.map((s) => s.name) }
                : undefined,
        };
    }
    async #writeShadow(query, ranked, abstained, wouldAbstain, now, opts) {
        const top = ranked[0];
        if(this.deps.config.readOnly) return;
        const { baseHome } = this.deps.config;
        const project = this.deps.getProjectId();
        if (!baseHome || !project || !/^[a-z0-9_-][a-z0-9._-]*$/i.test(project) || project.endsWith('.')) return;
        const state = join(baseHome, 'ws', project, 'state');
        try {
            const literal = query.normalize('NFKC').toLowerCase();
            const top10 = ranked.map(c=>({id:c.doc.id,score:c.score}));
            const row = {kind:'search', session:this.deps.config.sessionId??null, seq:opts.shadowSeq??null,
                observation:opts.shadowObservation??null, top1:top10[0]??null, top10, status:'unknown',
                queryTruncated:Array.from(query).length>200, literalAlias:(top?.doc.aliases??[]).some(a=>a.trim() && literal.includes(a.normalize('NFKC').trim().toLowerCase())), ts: new Date(now).toISOString(), query: Array.from(query).slice(0, 200).join(''),
                topId: top?.doc.id ?? null, lex: top?.parts.lex ?? null, pin: top?.parts.pin ?? null,
                link: top?.parts.link ?? null, abstained, wouldAbstain };
            await appendShadowRows(join(state,'router-shadow.jsonl'),[row]);
            opts.onShadow?.(row);
        } catch {
            // Telemetry is best effort; filesystem errors must not change search results.
        }
    }
    shouldAbstain(terms, picked, query, threshold) {
        if (!query)
            return false;
        if (terms.length === 0)
            return true;
        const top = picked[0];
        if (!top)
            return true;
        return top.parts.lex < threshold && top.parts.link === 0;
    }
    mmr(candidates, limit, lambda) {
        const chosen = [];
        const pool = [...candidates];
        // docTerms are long arrays (dozens of CJK n-grams); jaccard() would allocate
        // two Sets per comparison — O(pool * picked) allocations per query. Materialize
        // each candidate's set once and reuse it for every comparison.
        const termSets = new Map();
        const setOf = (candidate) => {
            let set = termSets.get(candidate);
            if (!set) {
                set = new Set(candidate.index.docTerms[candidate.docIdx] ?? []);
                termSets.set(candidate, set);
            }
            return set;
        };
        while (pool.length > 0 && chosen.length < limit) {
            let bestIdx = 0;
            let bestValue = Number.NEGATIVE_INFINITY;
            for (let i = 0; i < pool.length; i++) {
                const candidate = pool[i];
                let maxSim = 0;
                for (const picked of chosen) {
                    const sim = jaccard(setOf(candidate), setOf(picked));
                    if (sim > maxSim)
                        maxSim = sim;
                }
                const value = lambda * candidate.score - (1 - lambda) * maxSim;
                if (value > bestValue) {
                    bestValue = value;
                    bestIdx = i;
                }
            }
            chosen.push(pool.splice(bestIdx, 1)[0]);
        }
        return chosen;
    }
    renderHitCost(candidate) {
        const line = `- [${candidate.doc.type}] ${candidate.doc.title} — ${candidate.doc.description}`;
        return estimateTokens(line) + 20;
    }
    noteUsage(id, usedCount, now) {
        this.pendingUsage.set(id, { lastUsed: now, usedCount: usedCount + 1 });
    }
    /** Read one memory (optionally as-of a historical time). */
    async read(id, opts = {}) {
        const shard = await this.findShardFor(id);
        if (!shard) {
            const records = sharedRecords(this.deps.config.sharedDir);
            const record = records.find(r=>r.id === id);
            if (record) return {record, backlinks:sharedIndex(records,this.deps.config).backlinks(id)};
            return null;
        }
        let record = await this.deps.store.readRecord(shard, id);
        if (!record)
            return null;
        const index = await this.deps.index.get(shard);
        const result = { record, backlinks: index.backlinks(id) };
        if (opts.includeHistory) {
            const chain = [];
            let cursor = record;
            const seen = new Set();
            while (cursor && !seen.has(cursor.id)) {
                seen.add(cursor.id);
                chain.push(cursor);
                if (!cursor.supersededBy)
                    break;
                const next = await this.deps.store.findRecord(cursor.supersededBy);
                cursor = next ? next.record : null;
            }
            result.history = chain;
        }
        if (opts.asOf !== undefined) {
            const asOf = typeof opts.asOf === "number" ? opts.asOf : parseAsOfSafe(opts.asOf, this.now());
            let bestVersion = null;
            for (const scanShard of await this.deps.store.listShards()) {
                const { records } = await this.deps.store.readShard(scanShard);
                for (const candidate of records) {
                    const related = candidate.id === id || candidate.supersededBy === id || record.supersedes.includes(candidate.id);
                    if (!related)
                        continue;
                    if (candidate.validFrom > asOf)
                        continue;
                    if (candidate.validTo !== null && candidate.validTo <= asOf)
                        continue;
                    if (!bestVersion || candidate.validFrom > bestVersion.validFrom)
                        bestVersion = candidate;
                }
            }
            if (bestVersion)
                result.record = bestVersion;
            else
                result.record = { ...record, status: "archived" };
        }
        return result;
    }
    async findShardFor(id) {
        const project = this.deps.getProjectId();
        const ordered = project
            ? [{ scope: "project", project, name: project }, { scope: "user", name: "user" }]
            : [{ scope: "user", name: "user" }];
        for (const shard of ordered) {
            if (await this.deps.store.readRecord(shard, id))
                return shard;
        }
        for (const shard of await this.deps.store.listShards()) {
            if (await this.deps.store.readRecord(shard, id))
                return shard;
        }
        return null;
    }
    /**
     * Build the injected markdown block. Deterministic given (store, config,
     * project, now-second): the adapter caches it to keep the prompt prefix
     * byte-stable between turns.
     */
    async buildContext(reason = "session_start") {
        const config = this.deps.config;
        const now = this.now();
        const budgetConfig = budgetOf(config);
        const shards = this.shards();
        const indexes = [];
        for (const shard of shards)
            indexes.push(await this.deps.index.get(shard, { applyUsage: false }));
        const docs = indexes.flatMap((index) => index.docs).concat(sharedRecords(config.sharedDir));
        const digests = [];
        for (const shard of shards) {
            for (const digest of await this.deps.store.listDigests(shard)) {
                digests.push(digest);
            }
        }
        const layout = layoutHotContext(docs, digests, {
            now,
            budgetTokens: budgetConfig.injectTokens,
            ...budgetConfig, toolPrefix: config.toolPrefix,
            hotEntries: budgetConfig.hotEntries,
            decayPerHour: retrievalOf(config).decayPerHour,
        });
        if (layout.blockedIds.length)
            if(!this.deps.config.readOnly && !committedView(this.deps.store).active) await this.deps.store.audit({ts: now, kind: 'sensitive_block', ids: layout.blockedIds});
        if (!layout.hasContent) {
            return { text: "", ruleBytes:0, ruleCandidates:layout.ruleCandidates, warnings: layout.warnings, earliestValidTo: layout.earliestValidTo, reason, snapshotAt: now, ids: [], tokensEstimate: 0 };
        }
        const text = renderContextText(layout.sections, contextFooter(config.toolPrefix));
        return { text, ruleBytes:layout.ruleBytes, ruleCandidates:layout.ruleCandidates, warnings: layout.warnings, earliestValidTo: layout.earliestValidTo, reason, snapshotAt: now, ids: layout.ids, tokensEstimate: layout.tokensEstimate };
    }
}
export const CONTEXT_HEADER = "## HarnMem memory (cross-harness; stable snapshot)";
/**
 * Build the injected SSOT footer for a tool-name prefix. Adapters register
 * tools under different prefixes (pi/omp/dsh default to "harnmem_", the MCP
 * servers to "harnmem_", third-party integrations to anything); the footer
 * must name the search tool exactly as the model sees it. The empty string is
 * a valid prefix (tools registered without one, e.g. plain `search`); invalid
 * values fall back to the historical "memory_" default so output stays
 * deterministic.
 */
export function contextFooter(toolPrefix) {
    const prefix = toolPrefix === "" || (typeof toolPrefix === "string" && /^[A-Za-z][A-Za-z0-9_]*$/.test(toolPrefix))
        ? toolPrefix
        : "memory_";
    return `<!-- SSOT: ~/.harnmem. Use ${prefix}search for details; never invent memory ids. Snapshot refreshes on session start, after memory writes and at day rollover. -->`;
}
/** Footer for the default "memory_" tool names (kept for backward compatibility). */
export const CONTEXT_FOOTER = contextFooter();
/**
 * Deterministic hot-index layout shared by the async engine path and the
 * synchronous cold-start fallback (see `hot-context.ts`). Pure function: given
 * the same docs/digests/options it renders identical bytes, which keeps the
 * injected block byte-stable across harness restarts.
 */
export function layoutHotContext(docs, digests, options) {
    const {now, budgetTokens, hotEntries, decayPerHour} = options;
    const legacy = options.legacyPinnedCap ?? (options.maxPinnedRule == null && options.maxPinnedProfile == null ? options.maxPinned : undefined);
    const caps = [Math.max(3, options.maxPinnedRule ?? 10), Math.max(3, options.maxPinnedProfile ?? 8)];
    const names = ['规矩','画像'];
    const known = new Set(docs.map(d => d.id));
    const sensitive = new Set(docs.filter(d => d.sensitive === true || sensitiveText(d)).map(d => d.id));
    const blocked = new Set(), privacyWarnings = new Set(), seen = new Set();
    // Exclude by id before counting either pool (including duplicate index entries).
    const active = docs.filter(doc => {
        if (doc.status !== 'active') return false;
        if (sensitive.has(doc.id)) { blocked.add(doc.id); return false; }
        if (doc.validTo != null && doc.validTo <= now) {
            privacyWarnings.add('validTo_expired:' + doc.id);
            return false;
        }
        if (doc.sensitive === undefined) privacyWarnings.add('sensitive_missing: ' + doc.id);
        // Keep the first eligible shard copy (local indexes precede shared).
        if (seen.has(doc.id)) return false;
        seen.add(doc.id);
        return true;
    });
    const eligible = new Set(active.map(doc => doc.id));
    const earliestValidTo = active.reduce((first,doc) => doc.validTo != null && (first == null || doc.validTo < first) ? doc.validTo : first, null);
    const tie = (a,b) => b.updated - a.updated || a.id.localeCompare(b.id);
    const pinOrder = (a,b) => b.importance - a.importance || tie(a,b);
    const pools = ['rule','profile'].map(key => active.filter(d => d.pinned && poolOf(d) === key).sort(pinOrder));
    const quotas = caps.map((cap,i) => cap + Math.max(0, Math.min(2,pools[i].length-cap,caps[1-i]-pools[1-i].length)));
    const selected = [[],[],[]], lines = [[],[],[]], warnings = [];
    const headings = ['### 规矩','### 画像','### 其余'];
    const footer = contextFooter(options.toolPrefix);
    const sections = () => headings.flatMap((h,i) => [h,...lines[i]]);
    const empty = renderContextText(headings,footer);
    let bytes = Buffer.byteLength(empty), tokens = estimateTokens(empty), count = 0;
    const row = d => '- ' + (d.pinned ? '📌 ' : '') + (d.scope === 'shared' ? '[shared] ' : '') + '['+d.type+'] '+d.title+' — '+d.description;
    // Charge framing once. Digest and ordinary profile lines share the profile allowance.
    let ruleBytes = Buffer.byteLength(headings[0]+'\n');
    let profileBytes = bytes-ruleBytes;
    const rankedRules = active.filter(d=>poolOf(d)==='rule').sort(pinOrder);
    function addLine(i,line) {
        const b = Buffer.byteLength(line)+1, t = estimateTokens('\n'+line);
        if (i===0 ? ruleBytes+b>4096 : profileBytes+b>6144) return false;
        if (bytes+b > Math.min(10240, Math.floor(budgetTokens*5.2)) || tokens+t > budgetTokens) return false;
        if(i===0)ruleBytes+=b;else profileBytes+=b;
        bytes += b; tokens += t; lines[i].push(line); return true;
    }
    function add(i,d) {
        if (!addLine(i,row(d))) return false;
        selected[i].push(d.id); count++; return true;
    }
    const positions = [0,0], pinnedLimit = Math.min(legacy ?? Infinity,hotEntries);
    function next(i,limit) {
        if (selected[i].length >= limit || count >= pinnedLimit) return false;
        while (positions[i] < pools[i].length) if (add(i,pools[i][positions[i]++])) return true;
        return false;
    }
    // Allocate the first three in rounds so one pool cannot consume the other's floor.
    for (let n=1;n<=3;n++) for (let i=0;i<2;i++) next(i,n);
    // Meet own allocations before any borrowing. No rejected pin enters the ordinary queue.
    for (const limits of [caps,quotas]) {
        while (count < pinnedLimit) {
            const available = [0,1].filter(i => selected[i].length < limits[i] && positions[i] < pools[i].length);
            if (!available.length) break;
            available.sort((i,j) => pinOrder(pools[i][positions[i]],pools[j][positions[j]]));
            next(available[0],limits[available[0]]);
        }
    }
    const pinTotal = pools[0].length+pools[1].length;
    if (pinTotal > caps[0]+caps[1]) warnings.push('置顶总数 '+pinTotal+' 超过两池上限之和 '+(caps[0]+caps[1]));
    for (const [i,group] of pools.entries()) {
        const admitted = new Set(selected[i]), dropped = group.filter(d=>!admitted.has(d.id));
        const overflow = Math.max(0,group.length-caps[i]), borrowed = Math.max(0,admitted.size-caps[i]);
        if (overflow || dropped.length) warnings.push(names[i]+'池超额 '+overflow+'，借入 '+borrowed+'，仍有 '+dropped.length+' 条未进块'+(dropped.length?'（配额、总条数或字节/token预算）：'+dropped.map(d=>d.id).join('、'):''));
    }
    const score = d => 0.62*(d.importance/10) + 0.23*d.confidence + 0.15*Math.pow(decayPerHour,Math.max(0,(now-(d.updated || d.created))/HOUR));
    const ordinary = active.filter(d=>!d.pinned).sort((a,b)=>score(b)-score(a) || tie(a,b));
    // Keep the existing ordinary seat mix, using importance/recency inside the rule queue.
    const ordinaryRules=rankedRules.filter(d=>!d.pinned);
    let rulePos=0;
    for (const d of ordinary) {
        if (count >= hotEntries) break;
        if(poolOf(d)==='rule') add(0,ordinaryRules[rulePos++]); else add(2,d); // Skip oversized lines; a shorter, lower-ranked candidate may still fit.
    }
    for (const d of digests) {
        const sources = d.sources;
        if (!Array.isArray(sources) || !sources.length || sources.some(id => typeof id !== 'string' || !known.has(id) || sensitive.has(id))) {
            privacyWarnings.add('digest_block: ' + (d.name ?? '(unnamed)'));
            if (Array.isArray(sources)) for (const id of sources) if (sensitive.has(id)) blocked.add(id);
            continue;
        }
        if (sources.some(id => !eligible.has(id))) {
            privacyWarnings.add('digest_stale: ' + (d.name ?? '(unnamed)'));
            continue;
        }
        addLine(2,'- '+d.title+': '+extractSnippet(d.body,160));
    }
    const blockedIds = [...blocked].sort();
    for (const id of blockedIds) privacyWarnings.add('sensitive_block: ' + id);
    warnings.push(...[...privacyWarnings].sort());
    const hasContent = lines.some(group=>group.length);
    const out = hasContent ? sections() : [];
    const resident = new Set(selected.flat());
    const ruleCandidates = rankedRules.filter(d=>!resident.has(d.id) && d.triggers?.length)
        .map(d=>({id:d.id,triggers:d.triggers,line:row(d)}));
    const segmentById=Object.fromEntries(selected.flatMap((group,i)=>group.map(id=>[id,names[i]??'其余'])));
    return {segmentById,ruleBytes:hasContent ? ruleBytes : 0, ruleCandidates, earliestValidTo, sections:out, ids:selected.flat(), warnings, blockedIds, hasContent, tokensEstimate:hasContent ? estimateTokens(renderContextText(out,footer)) : 0};
}
/** Render the exact injected block around a hot-index layout. */
export function renderContextText(sections, footer = CONTEXT_FOOTER) {
    return `${CONTEXT_HEADER}\n\n${sections.join("\n")}\n\n${footer}`;
}
function parseAsOfSafe(value, fallback) {
    if (typeof value === "number" && Number.isFinite(value))
        return value;
    if (typeof value === "string") {
        const trimmed = value.trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
            const ts = Date.parse(`${trimmed}T23:59:59.999Z`);
            if (Number.isFinite(ts))
                return ts;
        }
        const ts = Date.parse(trimmed);
        if (Number.isFinite(ts))
            return ts;
    }
    return fallback;
}
function fakeRecord(doc) {
    return {
        schema: 1,
        id: doc.id,
        type: doc.type,
        scope: doc.scope,
        project: doc.project,
        title: doc.title,
        description: doc.description,
        content: "",
        tags: doc.tags,
        entities: doc.entities,
        importance: doc.importance,
        confidence: doc.confidence,
        pool: poolOf(doc),
        pinned: doc.pinned,
        status: doc.status,
        created: doc.created,
        updated: doc.updated,
        lastUsed: doc.lastUsed || undefined,
        usedCount: doc.usedCount,
        validFrom: doc.validFrom,
        validTo: doc.validTo,
        observedAt: doc.created,
        evidence: 1,
        source: { harness: "unknown", ts: doc.created },
        provenance: [],
        links: doc.links,
        supersedes: [],
        supersededBy: null,
    };
}
//# sourceMappingURL=retrieval.js.map