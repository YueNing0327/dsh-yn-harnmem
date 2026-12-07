import { bm25TermScore, compareLexical, lexicalEvidence, lexicalProfile, sourceTermBag } from './lexical-source.js';
import {historyHead} from './dream-version.js';
import { committedView } from './committed-view.js';
import { sensitiveText } from './record-policy.js';
import { poolOf } from './pool.js';
import {appendShadowRows} from './shadow-log.js';
import { join } from "node:path";
import { ABSTAIN_LEX_DEFAULT, budgetOf, retrievalOf } from "./config.js";
import { extractSnippet, parseTimeExpression, extractNoteDates, hasDeadlineIntent } from "./text.js";
import { isStale } from "./lifecycle.js";
import { clamp, estimateTokens } from "./util.js";
import { hotBudgetCaps, layoutAuditRows } from "./hot-coverage.js";
import { admitIndexHealth, indexHealthIssues } from "./index-health.js";
import { readSharedInventory, sharedRecords, sharedIndex } from './shared-layer.js';
const HOUR = 3600000;
const DAY = 86400000;
const ISO_DATE_TOKEN_RE = /^(\d{4})[-.](\d{2})[-.](\d{2})$/;
function docMentionedDates(doc, index, docIdx, refYear) {
    const out = new Map();
    const put = (d) => { if (d && !out.has(d.day)) out.set(d.day, d); };
    for (const d of extractNoteDates(`${doc.title ?? ''} ${doc.description ?? ''} ${doc.content ?? ''}`, refYear)) put(d);
    const terms = index?.docTerms?.[docIdx];
    if (Array.isArray(terms)) {
        for (const term of terms) {
            const m = ISO_DATE_TOKEN_RE.exec(term);
            if (!m) continue;
            for (const d of extractNoteDates(`${m[1]}-${m[2]}-${m[3]}`)) put(d);
        }
    }
    return [...out.values()];
}
function hasTargetDayPosting(index, docIdx, targetDays) {
    if (!index?.postings || !targetDays?.length) return false;
    for (const day of targetDays) {
        if (index.postings.get(day)?.has(docIdx) || index.postings.get(day.replace(/-/g, '.'))?.has(docIdx))
            return true;
    }
    return false;
}
function docInTimeWindow(doc, index, docIdx, win, referenceAt) {
    if (!win) return true;
    if (doc.validTo != null && doc.validTo >= win.from && doc.validTo <= win.to) return true;
    if (hasTargetDayPosting(index, docIdx, win.days)) return true;
    const refYear = Number.isFinite(referenceAt) ? new Date(referenceAt).getFullYear() : undefined;
    const dates = docMentionedDates(doc, index, docIdx, refYear);
    if (dates.some(d => d.startMs <= win.to && d.endMs >= win.from)) return true;
    if (win.kind !== 'future') {
        const anchor = doc.updated || doc.created || doc.lastUsed;
        if (Number.isFinite(anchor) && anchor >= win.from && anchor <= win.to) return true;
    }
    return false;
}
function computeTemporalAdjustment(doc, index, docIdx, timeContext, config) {
    const at = timeContext?.at;
    if (!Number.isFinite(at)) return { mult: 1, exactDayMatch: false, inWindow: false };
    const win = timeContext.window ?? null;
    const targetDays = Array.isArray(timeContext.targetDays) ? timeContext.targetDays : [];
    const deadlineIntent = Boolean(timeContext.deadlineIntent);
    const refYear = new Date(at).getFullYear();
    const dates = (win || deadlineIntent) ? docMentionedDates(doc, index, docIdx, refYear) : [];
    const targetSet = targetDays.length > 0 && targetDays.length <= 7 ? new Set(targetDays) : null;
    const validToInTarget = Boolean(targetSet && doc.validTo != null && doc.validTo >= win.from && doc.validTo <= win.to);
    const exactDayMatch = Boolean(targetSet && (
        validToInTarget ||
        hasTargetDayPosting(index, docIdx, targetDays) ||
        dates.some(d => targetSet.has(d.day))
    ));
    const dateInWindow = Boolean(win && (
        (doc.validTo != null && doc.validTo >= win.from && doc.validTo <= win.to) ||
        dates.some(d => d.startMs <= win.to && d.endMs >= win.from)
    ));
    const inWindow = Boolean(win && (exactDayMatch || dateInWindow || (win.kind !== 'future' && (() => {
        const anchor = doc.updated || doc.created || doc.lastUsed;
        return Number.isFinite(anchor) && anchor >= win.from && anchor <= win.to;
    })())));
    let mult = 1;
    if (exactDayMatch) {
        mult *= 1.45;
    } else if (dateInWindow) {
        mult *= 1.35;
    } else if (inWindow) {
        mult *= 1.15;
    }
    if (doc.validTo != null && doc.validTo > at) {
        const daysLeft = (doc.validTo - at) / DAY;
        if (daysLeft <= 7) {
            mult *= 1 + (deadlineIntent ? 0.30 : 0.12) * (1 - daysLeft / 7);
        } else if (daysLeft <= 30 && deadlineIntent) {
            mult *= 1 + 0.10 * (1 - daysLeft / 30);
        }
    }
    if ((win || deadlineIntent) && dates.length) {
        let bestDiff = Infinity;
        for (const d of dates) {
            const diff = at >= d.startMs && at <= d.endMs ? 0 : (d.startMs - at) / DAY;
            if (Math.abs(diff) < Math.abs(bestDiff)) bestDiff = diff;
        }
        if (bestDiff >= 0 && bestDiff <= 7) {
            mult *= 1 + 0.25 * (1 - bestDiff / 8);
        } else if (bestDiff < -1 && (deadlineIntent || win?.kind === 'future')) {
            mult *= 0.85;
        }
    }
    if (isStale(fakeRecord(doc), at, config)) {
        mult *= 0.92;
    }
    return { mult, exactDayMatch, inWindow };
}
const AUTHORED = lexicalProfile('authored_note');
const aliasKey = value => value.normalize('NFKC').trim().toLowerCase();
const matchesAlias = (row, key) => row.aliases?.some(alias => aliasKey(alias) === key);
// Index metadata and source bytes must belong to the *selected* physical shard.
// Never derive a filesystem location from a record's self-reported scope/project.
function inShard(row, shard) {
    return row && row.scope === shard.scope && (shard.scope !== 'project' || row.project === shard.project);
}
// Only reconsider a legacy refusal. Overlapping Han bigrams need a wider match
// than space-delimited words. Never pool isolated hits across documents.
const HAN_BIGRAM = /^\p{Script=Han}{2}$/u;
// Avoid treating overlapping pronoun, particle and question-frame pairs as topic evidence.
const HAN_FRAME_CHAR = /[我你他她它的是了在过有个吗呢么怎哪什些多少请为把给与和及到来去从做能该要将会这那]/u;
function hasLocalEvidence(baseTerms, picked, corpus) {
    if (!picked.length) return false;
    const words = baseTerms.filter(term => !/^\d+$/.test(term));
    const han = words.some(term => /\p{Script=Han}/u.test(term));
    for (const {index, docIdx} of picked.slice(0, 5)) {
        let hits = 0, distinctive = 0, recurring = false, topicalPair = false;
        for (const word of words) {
            const posts = index.postings.get(word);
            if (!posts?.has(docIdx)) continue;
            hits++;
            const df = corpus.df.get(word);
            if (han && df * 3 >= corpus.size && HAN_BIGRAM.test(word) && !HAN_FRAME_CHAR.test(word)) topicalPair = true;
            if (df * 2 <= corpus.size) distinctive++;
            if (df * 4 >= 3 * corpus.size) recurring = true;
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
    // Authored notes use the pilot tokenizer on the literal query, with no expansion.
    // Record aliases are indexed as first-class text, not navigation boosts.
    eligibilityReason(doc, opts, index, docIdx) {
        // Historical queries require verifiable bytes at `opts.at`. Pure retirement
        // preserves `contentCommittedAt` so notes valid at T1 are not false-killed.
        if ((opts.snapshot || opts.mode === 'as-of') && !hasVerifiableHistoricalBytes(doc, opts.at))
            return 'INELIGIBLE_HISTORICAL_PROOF';
        if (opts.mode === 'current' && !isCurrentlyValid(doc, opts.at))
            return doc?.status !== 'active' ? 'INELIGIBLE_STATUS' : 'INELIGIBLE_VALIDITY';
        if (doc.status === "dropped")
            return 'INELIGIBLE_STATUS';
        const retiredAfterAsOf = opts.mode === 'as-of' && doc.status === 'archived' && Number.isFinite(doc.retiredAt) && doc.retiredAt > opts.at;
        const allowedStatus = opts.includeArchived
            ? doc.status !== "dropped"
            : opts.mode !== 'current'
                ? doc.status === "active" || doc.status === "superseded" || retiredAfterAsOf
                : doc.status === "active";
        if (!allowedStatus)
            return 'INELIGIBLE_STATUS';
        if (opts.mode === 'as-of' && !inValidityInterval(doc, opts.at))
            return 'INELIGIBLE_VALIDITY';
        if (opts.entity && !doc.entities.some((e) => e.toLowerCase().includes(opts.entity)))
            return 'INELIGIBLE_ENTITY';
        if (opts.timeWindow && !opts.timeWindow.soft) {
            if (!docInTimeWindow(doc, index, docIdx, opts.timeWindow, opts.at))
                return 'INELIGIBLE_TIME_WINDOW';
        }
        return null;
    }
    isEligible(doc, opts, index, docIdx) {
        return this.eligibilityReason(doc, opts, index, docIdx) === null;
    }
    /** Diagnostics (including the old 0..1 refusal signal) never sort candidates. */
    scoreParts(doc, evidence, maxEvidence, now, temporalMult = 1) {
        const config = this.deps.config;
        const retrieval = retrievalOf(config);
        const anchor = doc.lastUsed || doc.updated || doc.created;
        const hours = Math.max(0, (now - anchor) / HOUR);
        const lex = (evidence / maxEvidence) * (evidence / (evidence + 2));
        return {
            lex,
            imp: clamp(doc.importance / 10, 0, 1),
            conf: clamp(doc.confidence, 0, 1),
            rec: Math.pow(retrieval.decayPerHour, hours),
            use: clamp(Math.log1p(doc.usedCount) / Math.log1p(20), 0, 1),
            pin: doc.pinned ? 1 : 0,
            link: 0,
            stale: isStale(fakeRecord(doc), now, config) ? 1 : 0,
            temporal: Number(temporalMult.toFixed(4)),
            total: evidence,
        };
    }
    /** Build the query's legal whole corpus, then score only its matching postings.
     * DF, N and avgdl all use exactly this deduplicated scope/snapshot. No shard-local
     * scores are combined, and the query path never tokenizes private record bodies. */
    rankAuthored(layers, terms, eligible, timeContext) {
        const entries = new Map(), df = new Map();
        let length = 0;
        const byShard = layers.map(({index, shard}) => {
            if (index.lexicalProfile?.signature !== AUTHORED.signature || index.lexicalProfile.version !== AUTHORED.version)
                throw Error('incompatible authored lexical index');
            const rows = new Array(index.docs.length);
            for (const [docIdx, doc] of index.docs.entries()) {
                if (!inShard(doc, shard) || !this.isEligible(doc, eligible, index, docIdx) || entries.has(doc.id)) continue;
                const candidate = {id:doc.id, doc, score:0, ordinal:entries.size, updated:doc.updated,
                    created:doc.created, shard, index, docIdx, exactDateMatch:false, temporalMult:1};
                entries.set(doc.id, candidate);
                rows[docIdx] = candidate;
                length += index.docLens[docIdx];
            }
            return rows;
        });
        const size = entries.size, avg = size ? length / size : 0;
        for (const term of terms) {
            const matches = [];
            for (const [i, {index}] of layers.entries()) {
                const postings = index.postings.get(term);
                if (!postings) continue;
                for (const [docIdx, tf] of postings) {
                    const c = byShard[i][docIdx];
                    if (c) matches.push([c, tf]);
                }
            }
            df.set(term, matches.length);
            for (const [c, tf] of matches)
                c.score += bm25TermScore(AUTHORED, tf, matches.length, size, c.index.docLens[c.docIdx], avg);
        }
        const candidates = [];
        for (const c of entries.values()) {
            const lexBase = lexicalEvidence(c.score, c.score);
            const adj = timeContext ? computeTemporalAdjustment(c.doc, c.index, c.docIdx, timeContext, this.deps.config) : { mult: 1, exactDayMatch: false, inWindow: false };
            c.temporalMult = adj.mult;
            c.exactDateMatch = adj.exactDayMatch;
            if (lexBase > 0) {
                c.score = lexBase * adj.mult;
            } else if (adj.exactDayMatch && timeContext?.window && !timeContext.window.soft) {
                c.score = 2.5 * adj.mult;
            } else {
                c.score = 0;
            }
            if (c.score > 0) candidates.push(c);
        }
        candidates.sort(compareLexical);
        return {entries, size, df, candidates};
    }
    /** Exact legacy aliases are navigation only. Resolve in the same actual shard,
     * verifying committed source, intermediate and target rows; a hidden/missing
     * link never grants visibility. List distinct legal endpoints rather than pick one. */
    async aliasNavigation(layers, corpus, query, eligible, opts, now) {
        if (!query || eligible.mode !== 'current') return null;
        const key = aliasKey(query), ids = new Set();
        const history = {...eligible, mode:'history'};
        for (const {index, shard, records} of layers) {
            const visible = doc => inShard(doc, shard) && this.isEligible(doc, history) &&
                (this.deps.allowSensitive === true || !doc.sensitive) && doc.validFrom <= now;
            for (const old of index.docs) {
                if (old.status !== 'superseded' || !old.supersededBy || !matchesAlias(old, key) || !visible(old)) continue;
                let doc = old;
                const seen = new Set();
                while (doc && !seen.has(doc.id) && visible(doc)) {
                    seen.add(doc.id);
                    const r = records ? records.get(doc.id) : await this.deps.store.readRecord(shard, doc.id);
                    if (!visible(r) || r.id !== doc.id || r.status !== doc.status ||
                        r.validFrom !== doc.validFrom || r.validTo !== doc.validTo || r.supersededBy !== doc.supersededBy ||
                        (doc === old && !matchesAlias(r, key))) break;
                    if (doc.status === 'active') {
                        if (!doc.supersededBy && (doc.validTo == null || doc.validTo > now) &&
                            corpus.entries.get(doc.id)?.doc === doc) ids.add(doc.id);
                        break;
                    }
                    if (doc.status !== 'superseded' || !doc.supersededBy) break;
                    doc = index.docs[index.byId.get(doc.supersededBy)];
                }
            }
        }
        return ids.size ? {kind:'exact-alias', ids:[...ids].sort()} : null;
    }
    async search(opts) {
        const started = Date.now();
        const config = this.deps.config;
        const retrieval = retrievalOf(config);
        const explicitNow = opts.now === undefined
            ? undefined
            : typeof opts.now === "number"
                ? opts.now
                : parseAsOfSafe(opts.now, NaN);
        const snapshot = Number.isFinite(opts._searchClock);
        const now = snapshot ? opts._searchClock : (Number.isFinite(explicitNow) ? explicitNow : this.now());
        const query = (opts.query ?? "").trim();
        const limit = clamp(opts.limit ?? 8, 1, 50);
        const asOf = opts.asOf === undefined
            ? undefined
            : typeof opts.asOf === "number"
                ? opts.asOf
                : parseAsOfSafe(opts.asOf, NaN);
        const mode = asOf !== undefined ? 'as-of' : opts.includeHistory || opts.includeArchived ? 'history' : 'current';
        const referenceAt = mode === 'as-of' ? asOf : now;
        // Quoted text is evidence to match, not a date constraint.
        const strippedQuery = /[“「『‘"']/.test(query)
            ? query.replace(/“[^”]*”|「[^」]*」|『[^』]*』|‘[^’]*’|"[^"\n]*"|(?<![A-Za-z0-9])'(?:[^'\n]|(?<=[A-Za-z])'(?=[A-Za-z]))*'(?![A-Za-z0-9])/gu, ' ')
            : query;
        const literalWindow = parseTimeExpression(query, referenceAt);
        const timeWindow = literalWindow && strippedQuery !== query
            ? parseTimeExpression(strippedQuery, referenceAt)
            : literalWindow;
        const deadlineIntent = hasDeadlineIntent(strippedQuery);
        const timeContext = { at: referenceAt, window: timeWindow, targetDays: timeWindow?.days ?? [], deadlineIntent };
        const terms = [...sourceTermBag('authored_note', {body:query}).tf.keys()];
        const shards = this.shards(opts);
        const layers = [];
        for (const shard of shards) layers.push({shard, index:await this.deps.index.get(shard,{publicationAt:asOf??Infinity})});
        // Keep the source inventory beside its ranking projection. Diagnostic
        // consumers can reuse it without reopening the shared directory.
        const sharedInventory = readSharedInventory(config.sharedDir);
        const overlay = sharedInventory.records;
        if (overlay.length) layers.push({shard:{scope:'shared', name:'shared'}, index:sharedIndex(overlay, config),
            records:new Map(overlay.map(r => [r.id, r]))});
        const eligible = {mode, at:referenceAt,
            includeArchived:Boolean(opts.includeArchived), timeWindow, snapshot, entity:opts.entity?.toLowerCase()};
        let corpus = this.rankAuthored(layers, terms, eligible, timeContext);
        // Relax only the implicit hard window: scope, status, entity, asOf, and temporal ranking still apply.
        if (timeWindow && !timeWindow.soft && corpus.candidates.length === 0) {
            eligible.timeWindow = null;
            corpus = this.rankAuthored(layers, terms, eligible, timeContext);
        }
        const candidates = corpus.candidates;
        const navigation = await this.aliasNavigation(layers, corpus, query, eligible, opts, referenceAt);
        const topK = candidates.slice(0, limit);
        const rankedIds = topK.map(({id, score}) => ({id, score, zeroEvidence:false}));
        for (const c of candidates.slice(0, Math.max(topK.length, config.shadow === true ? 10 : 0)))
            c.parts = this.scoreParts(c.doc, c.score, candidates[0].score, referenceAt, c.temporalMult ?? 1);
        const budget = budgetOf(config).searchTokens;
        const picked = [];
        let tokens = 0;
        for (const candidate of topK) {
            const cost = this.renderHitCost(candidate);
            if (!opts._wireCandidates && picked.length > 0 && tokens + cost > budget)
                break;
            picked.push(candidate);
            tokens += cost;
        }
        const abstained = this.shouldAbstain(terms, picked, query, retrieval.abstainLex) &&
            !picked[0]?.exactDateMatch &&
            (retrieval.abstainLex !== ABSTAIN_LEX_DEFAULT || !hasLocalEvidence(terms, picked, corpus));
        // Keep the legacy rendered material and confidence decision separate from
        // the unrounded, pre-budget IDs. Navigation alone is not answer evidence.
        const results = [];
        for (const candidate of picked) {
            const shard = candidate.shard;
            const record = shard.scope === 'shared' ? layers.at(-1).records.get(candidate.id) :
                await this.deps.store.readRecord(shard, candidate.id, true).catch(() => null);
            if (!inShard(record, shard) || record.id !== candidate.id || record.status !== candidate.doc.status ||
                ((snapshot || mode === 'as-of') && (!this.isEligible(record, eligible, candidate.index, candidate.docIdx) || record.updated !== candidate.doc.updated || record.contentCommittedAt !== candidate.doc.contentCommittedAt))) continue;
            const sensitive = candidate.doc.sensitive === true || record?.sensitive === true;
            if (sensitive && this.deps.allowSensitive !== true) {
                results.push({id: candidate.doc.id, title: "[敏感标题]", sensitive: true});
                continue;
            }
            const snippet = extractSnippet(record.content, 400);
            results.push({
                id: (mode === 'as-of' && historyHead(record)) || candidate.doc.id,
                type: candidate.doc.type,
                category: candidate.doc.category,
                scope: candidate.doc.scope,
                project: candidate.doc.project,
                title: candidate.doc.title,
                description: candidate.doc.description,
                snippet,
                ...(opts.includeContent === true && record ? { content: record.content } : {}),
                ...(opts.includeEvidenceRefs === true ? { evidenceRefs: record.evidenceRefs ?? [] } : {}),
                ...(sensitive ? {sensitive: true} : {}),
                score: Number(candidate.score.toFixed(4)),
                status: candidate.doc.status,
                pool: poolOf(record ?? candidate.doc),
                pinned: candidate.doc.pinned,
                historical: candidate.doc.status !== "active",
                updated: candidate.doc.updated,
                ...(candidate.doc.validTo != null ? { validTo: candidate.doc.validTo } : {}),
                parts: opts.debug ? candidate.parts : undefined,
            });
            if (!abstained && !config.readOnly && shard.scope !== 'shared') this.noteUsage(candidate.doc.id, candidate.doc.usedCount, now);
        }
        const observeCandidates = typeof opts._onRetrievalCandidates === 'function';
        if (observeCandidates || config.shadow === true) {
            const top = new Set(topK.map(x => x.id)), pack = new Set(picked.map(x => x.id));
            const landed = new Set(results.map(x => x.id));
            const failedLandingIds = picked.filter(x => !landed.has(x.id)).map(x => x.id);
            const traceRows = await this.#buildCandidateTraceRows({
                opts, now, layers, sharedInventory, eligible, corpus, candidates, topK, picked, results, failedLandingIds,
            }).catch(() => []);
            if (observeCandidates) try {
                const reasons = new Map(traceRows.map(({id,reason}) => [id,reason]));
                for (const {id} of candidates.slice(0,128)) if (!reasons.has(id)) reasons.set(id,
                    !top.has(id) ? 'RANK_CUTOFF' : !pack.has(id) ? 'CORE_BUDGET_DROPPED' : !landed.has(id) ? 'LANDING_REJECTED' : 'CANDIDATE_LANDED');
                opts._onRetrievalCandidates([...reasons].slice(0,128).map(([id,reason]) => ({id,reason})));
            } catch { /* Observations never change search. */ }
            if (config.shadow === true) {
                const wouldAbstain = this.shouldAbstain(terms, picked, query, ABSTAIN_LEX_DEFAULT);
                await this.#writeShadow(query, candidates.slice(0,10), abstained, wouldAbstain, now, opts, traceRows);
            }
        }
        const result = {
            query,
            total: candidates.length,
            retrieval: rankedIds,
            zeroEvidence: [],
            navigation,
            results,
            abstained,
            lowConfidence: abstained && results.length > 0,
            debug: opts.debug
                ? { candidateCount: candidates.length, truncated: [], elapsedMs: Date.now() - started, shards: shards.map((s) => s.name) }
                : undefined,
        };
        // Preserve the .8 JSON shape without serializing possibly sensitive bodies twice.
        return Object.defineProperties(result, {hits:{value:results}, currentAt:{value:mode === 'current' ? now : undefined}});
    }
    async #buildCandidateTraceRows({ opts, now, layers, sharedInventory, eligible, corpus, candidates, topK, picked, results, failedLandingIds }) {
        const rawExpected = Array.isArray(opts._traceExpectedNoteIds) ? opts._traceExpectedNoteIds : [];
        const expectedIds = [...new Set([...rawExpected, ...failedLandingIds].filter(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(id)))].slice(0,128);
        if (!expectedIds.length) return [];
        const ts = new Date(now).toISOString();
        const session = this.deps.config.sessionId ?? null;
        const seq = opts.shadowSeq ?? null;
        const observation = opts.shadowObservation ?? null;
        const viewById = new Map();
        for (const layer of layers) {
            for (const [docIdx, doc] of layer.index.docs.entries()) {
                if (!viewById.has(doc.id)) viewById.set(doc.id, { doc, shard: layer.shard, index: layer.index, docIdx });
            }
        }
        const candidateIds = new Set(candidates.map(c => c.id));
        const topKIds = new Set(topK.map(c => c.id));
        const pickedIds = new Set(picked.map(c => c.id));
        const deliveredById = new Map(results.map(r => [r.id, r]));
        const makeRow = (id, stage, reason, detail) => ({
            kind: 'candidate_trace',
            ts,
            session,
            seq,
            observation,
            id,
            stage,
            reason,
            detail,
        });
        // Index real records and errors once. A readable mismatched filename
        // never creates a second identity. Failed scans cannot prove absence.
        const readableIds = new Set(), unreadableIds = new Set();
        let incomplete = false;
        const addInventory = ({ records, errors }, shard) => {
            const damagedIds = new Set();
            for (const error of errors) {
                if (error.kind === 'IDENTITY_CONFLICT' && error.authority) continue;
                if (error.id) {
                    damagedIds.add(error.id);
                    unreadableIds.add(error.id);
                }
                if (!error.id || error.code) incomplete = true;
            }
            for (const record of records) {
                if (inShard(record, shard) && !damagedIds.has(record.id)) readableIds.add(record.id);
            }
        };
        for (const { shard, index } of layers) {
            if (shard.scope === 'shared') continue;
            try { addInventory(index.sourceInventory ?? await this.deps.store.readShard(shard, true), shard); }
            catch { incomplete = true; }
        }
        addInventory(sharedInventory, { scope: 'shared', name: 'shared' });
        const rows = [];
        for (const id of expectedIds) {
            if (!readableIds.has(id)) {
                if (unreadableIds.has(id) || incomplete) {
                    rows.push(makeRow(id, 'inventory', 'UNREADABLE_STORE_NOTE',
                        unreadableIds.has(id) ? 'file_parse_or_read_error' : 'unverified_file_set'));
                } else {
                    rows.push(makeRow(id, 'inventory', 'ABSENT_STORE_NOTE', 'verified_file_set'));
                }
                continue;
            }
            const viewEntry = viewById.get(id);
            if (!viewEntry) {
                rows.push(makeRow(id, 'inventory', 'VIEW_ROW_MISSING', 'present_in_file_absent_in_view'));
                continue;
            }
            if (!corpus.entries.has(id)) {
                const reason = !inShard(viewEntry.doc, viewEntry.shard)
                    ? 'INELIGIBLE_SHARD_MISMATCH'
                    : (this.eligibilityReason(viewEntry.doc, eligible, viewEntry.index, viewEntry.docIdx) ?? 'FILTERED_INELIGIBLE');
                rows.push(makeRow(id, 'eligibility', reason, 'excluded_before_ranking'));
                continue;
            }
            if (!candidateIds.has(id)) {
                rows.push(makeRow(id, 'recall', 'RECALL_MISS', 'zero_lexical_score'));
                continue;
            }
            if (!topKIds.has(id)) {
                rows.push(makeRow(id, 'recall', 'RANK_CUTOFF', 'outside_top_k'));
                continue;
            }
            if (!pickedIds.has(id)) {
                rows.push(makeRow(id, 'pack', 'BUDGET_DROPPED', 'exceeded_search_token_budget'));
                continue;
            }
            const delivered = deliveredById.get(id);
            if (!delivered) {
                rows.push(makeRow(id, 'delivery', 'LANDING_REJECTED', 'source_verification_failed'));
                continue;
            }
            if (delivered.sensitive === true && this.deps.allowSensitive !== true) {
                rows.push(makeRow(id, 'delivery', 'DELIVERED_SENSITIVE_MASKED', 'sensitive_stub'));
                continue;
            }
            rows.push(makeRow(id, 'delivery', 'DELIVERED', 'delivered'));
        }
        return rows;
    }
    async #writeShadow(query, ranked, abstained, wouldAbstain, now, opts, traceRows = []) {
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
            await appendShadowRows(join(state,'router-shadow.jsonl'),[row, ...traceRows]);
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
        return top.parts.lex < threshold;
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
        const asOf = typeof opts.asOf === 'number' ? opts.asOf :
            opts.asOf === undefined ? undefined : parseAsOfSafe(opts.asOf, NaN);
        const shard = await this.findShardFor(id);
        if (!shard) {
            const records = sharedRecords(this.deps.config.sharedDir);
            const record = records.find(r=>r.id === id);
            if (!record) return null;
            if (asOf !== undefined && (record.status === 'dropped' ||
                !hasVerifiableHistoricalBytes(record, asOf) || !inValidityInterval(record, asOf))) {
                return historicalProofMissing([]);
            }
            return record.sensitive ? {record:{id,sensitive:true},backlinks:[]} : {record, backlinks:sharedIndex(records,this.deps.config).backlinks(id)};
        }
        const record = await this.deps.store.readRecord(shard, id, true).catch(() => null);
        if (!record)
            return null;
        if (record.sensitive) {
            if (asOf !== undefined && (record.status === 'dropped' ||
                !hasVerifiableHistoricalBytes(record, asOf) || !inValidityInterval(record, asOf))) {
                return historicalProofMissing([]);
            }
            return {record:{id,sensitive:true},backlinks:[]};
        }
        const index = await this.deps.index.get(shard);
        const result = { record, backlinks: index.backlinks(id) };
        if (opts.includeHistory) {
            const chain = [];
            let cursor = record;
            const seen = new Set();
            while (cursor && !seen.has(cursor.id)) {
                seen.add(cursor.id);
                if (!cursor.sensitive && (asOf === undefined ||
                    (cursor.status !== 'dropped' && hasVerifiableHistoricalBytes(cursor, asOf)))) chain.push(cursor);
                if (!cursor.supersededBy)
                    break;
                const next = await this.deps.store.findRecord(cursor.supersededBy, true).catch(() => null);
                cursor = next ? next.record : null;
            }
            // A P2 correction keeps the caller's ID on the current version.
            // Its supersedes edge links to an immutable predecessor in this same shard.
            const head=record.id;
            let previous=record.supersedes?.[0];
            const predecessors=[];
            while(previous?.startsWith('mem_p2v_') && !seen.has(previous)){
                const prior=await this.deps.store.readRecord(shard,previous);
                if(!prior || prior.sensitive || historyHead(prior)!==head)break;
                if (asOf === undefined || (prior.status !== 'dropped' && hasVerifiableHistoricalBytes(prior, asOf))) predecessors.push(prior);
                seen.add(previous);previous=prior.supersedes?.[0];
            }
            result.history = predecessors.reverse().concat(chain);
        }
        if (asOf !== undefined) {
            const allRecords = [];
            for (const scanShard of await this.deps.store.listShards()) {
                const { records } = await this.deps.store.readShard(scanShard, true);
                allRecords.push(...records);
            }
            const relatedIds = new Set([id]);
            let grew = true;
            while (grew) {
                grew = false;
                for (const r of allRecords) {
                    const touches = relatedIds.has(r.id)
                        || (r.supersededBy && relatedIds.has(r.supersededBy))
                        || (Array.isArray(r.supersedes) && r.supersedes.some(s => relatedIds.has(s)));
                    if (!touches) continue;
                    if (!relatedIds.has(r.id)) { relatedIds.add(r.id); grew = true; }
                    if (r.supersededBy && !relatedIds.has(r.supersededBy)) { relatedIds.add(r.supersededBy); grew = true; }
                    for (const s of r.supersedes ?? []) {
                        if (!relatedIds.has(s)) { relatedIds.add(s); grew = true; }
                    }
                }
            }
            let bestVersion = null;
            for (const candidate of allRecords) {
                if (!relatedIds.has(candidate.id))
                    continue;
                if (candidate.status === "dropped")
                    continue;
                if (!hasVerifiableHistoricalBytes(candidate, asOf))
                    continue;
                if (!inValidityInterval(candidate, asOf))
                    continue;
                if (!bestVersion || candidate.validFrom > bestVersion.validFrom)
                    bestVersion = candidate;
            }
            if (bestVersion?.sensitive) return {record:{id:bestVersion.id,sensitive:true},backlinks:[]};
            if (bestVersion) {
                result.record = bestVersion;
            }
            else {
                return historicalProofMissing(result.backlinks);
            }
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
        // Index health (S4). Cheap tier each render; the deep scan and the
        // id-existence probes are throttled per home, and the rows are only
        // appended when the finding changes (see index-health.js).
        let health = [];
        try {
            const raw = await indexHealthIssues({
                home: this.deps.store.home, store: this.deps.store, shards, indexes, docs, now,
                isKnownOutside: id => this.findShardFor(id).then(Boolean),
            });
            health = admitIndexHealth(raw, { home: this.deps.store.home, now });
        } catch { health = []; }
        // Structured dream-scheduler symptoms + one coverage row per render
        // (first row = the historical sensitive_block line). Read-only and
        // viewer sessions still record sensitive_block ids: those ids never
        // become readable memory in this session, and the scheduler needs the
        // symptom; every row carries ids/counts only, never a body.
        // store.audit refuses to write in read-only mode, so gate first.
        const writable = !this.deps.config.readOnly && !committedView(this.deps.store).active;
        for (const row of layoutAuditRows(layout, {ts: now, reason, extraIssues: health})) {
            if (!writable) break;
            try { await this.deps.store.audit(row); } catch { /* audit is best effort */ }
        }
        const diagnostics = layout.issues.length ? {issues: layout.issues} : {};
        if (!layout.hasContent) {
            return { text: "", ruleBytes:0, ruleCandidates:layout.ruleCandidates, warnings: layout.warnings, earliestValidTo: layout.earliestValidTo, nextValidFrom: layout.nextValidFrom, reason, snapshotAt: now, ids: [], tokensEstimate: 0, ...diagnostics };
        }
        const text = renderContextText(layout.sections, contextFooter(config.toolPrefix));
        return { text, ruleBytes:layout.ruleBytes, ruleCandidates:layout.ruleCandidates, warnings: layout.warnings, earliestValidTo: layout.earliestValidTo, nextValidFrom: layout.nextValidFrom, reason, snapshotAt: now, ids: layout.ids, tokensEstimate: layout.tokensEstimate, ...diagnostics };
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
function historicalProofMissing(backlinks) {
    return { record: null, backlinks, historicalUnavailable: true, reason: 'HISTORICAL_PROOF_MISSING' };
}
function inValidityInterval(doc, at) {
    return !(doc.validFrom > at || (doc.validTo != null && doc.validTo <= at));
}
export function hasVerifiableHistoricalBytes(doc, at) {
    if (!doc || !Number.isFinite(at)) return false;
    if (!Number.isFinite(doc.created) || doc.created > at) return false;
    if (Number.isFinite(doc.validFrom) && doc.validFrom > at) return false;
    if (Number.isFinite(doc.contentCommittedAt)) return doc.contentCommittedAt <= at;
    if (!Number.isFinite(doc.updated)) return false;
    return doc.updated <= at;
}
export function isCurrentlyValid(doc, at) {
    return doc?.status === 'active' && inValidityInterval(doc, at);
}
export function layoutHotContext(docs, digests, options) {
    const {now, budgetTokens, hotEntries, decayPerHour} = options;
    const legacy = options.legacyPinnedCap ?? (options.maxPinnedRule == null && options.maxPinnedProfile == null ? options.maxPinned : undefined);
    const caps = [Math.max(3, options.maxPinnedRule ?? 10), Math.max(3, options.maxPinnedProfile ?? 8)];
    const names = ['规矩','画像'];
    const budgetCaps = hotBudgetCaps(budgetTokens);
    // Structured layout issues, flushed to audit rows after allocation. Public
    // `warnings` strings stay as they were; these carry (code, id, scope).
    const issues = [];
    const note = (code, id, extra) => issues.push({code, id, ...extra});
    const known = new Set(docs.map(d => d.id));
    const sensitive = new Set(docs.filter(d => d.sensitive === true || sensitiveText(d)).map(d => d.id));
    const blocked = new Set(), privacyWarnings = new Set(), seen = new Set();
    // Structured counterparts of the privacy warnings (see hot-coverage.ts): ids
    // only, no titles/bodies, so the audit row can never carry sensitive text.
    const expiredDocs = [], missingSensitiveDocs = [];
    let nextValidFrom = null;
    // Exclude by id before counting either pool (including duplicate index entries).
    const active = docs.filter(doc => {
        if (doc.status !== 'active') return false;
        if (sensitive.has(doc.id)) { blocked.add(doc.id); return false; }
        if (doc.validTo != null && doc.validTo <= now) {
            privacyWarnings.add('validTo_expired:' + doc.id);
            expiredDocs.push({ id: doc.id, scope: doc.scope, validTo: doc.validTo });
            return false;
        }
        if (!isCurrentlyValid(doc, now)) {
            if (doc.validTo == null || doc.validFrom < doc.validTo)
                nextValidFrom = Math.min(nextValidFrom ?? Infinity, doc.validFrom);
            return false;
        }
        if (doc.sensitive === undefined) { privacyWarnings.add('sensitive_missing: ' + doc.id); missingSensitiveDocs.push({ id: doc.id, scope: doc.scope }); }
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
        // Pinned overflow is a pool-level symptom: one target per pool, so the
        // scheduler's 24h key debounce cannot be flooded by 40 pinned ids.
        const poolKey = i===0 ? 'rule' : 'profile';
        if (pinTotal > caps[0]+caps[1]) note('pinned_overflow', 'pinned', {pinned:pinTotal, cap:caps[0]+caps[1]});
        if (overflow) note('pinned_overflow', poolKey, {pool:poolKey, pinned:pinTotal, overflow, cap:caps[i]});
        for (const d of dropped) note('oversize', d.id, {pool:poolKey, cap:caps[i]});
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
        const sources = d.sources, digestName = d.name ?? '(unnamed)';
        if (!Array.isArray(sources) || !sources.length || sources.some(id => typeof id !== 'string' || !known.has(id) || sensitive.has(id))) {
            privacyWarnings.add('digest_block: ' + digestName);
            note('digest_block', digestName, {sources:Array.isArray(sources) ? sources.length : 0});
            if (Array.isArray(sources)) for (const id of sources) if (sensitive.has(id)) blocked.add(id);
            continue;
        }
        if (sources.some(id => !eligible.has(id))) {
            privacyWarnings.add('digest_stale: ' + digestName);
            note('digest_stale', digestName, {sources:sources.length});
            continue;
        }
        addLine(2,'- '+d.title+': '+extractSnippet(d.body,160));
    }
    const blockedIds = [...blocked].sort();
    for (const id of blockedIds) { privacyWarnings.add('sensitive_block: ' + id); note('sensitive', id); }
    for (const doc of expiredDocs) note('validTo_expired', doc.id, {scope:doc.scope, validTo:doc.validTo});
    for (const doc of missingSensitiveDocs) note('sensitive_missing', doc.id, {scope:doc.scope});
    warnings.push(...[...privacyWarnings].sort());
    const hasContent = lines.some(group=>group.length);
    const out = hasContent ? sections() : [];
    const resident = new Set(selected.flat());
    const ruleCandidates = rankedRules.filter(d=>!resident.has(d.id) && d.triggers?.length)
        .map(d=>({id:d.id,triggers:d.triggers,line:row(d)}));
    const segmentById=Object.fromEntries(selected.flatMap((group,i)=>group.map(id=>[id,names[i]??'其余'])));
    const tokensEstimate = hasContent ? estimateTokens(renderContextText(out,footer)) : 0;
    // Budget overrun only: sitting at/near the cap is normal fill, never a symptom.
    if (bytes > budgetCaps.byteBudget || tokens > budgetCaps.tokenBudget) note('hot_budget', 'hot', {bytes, byteBudget:budgetCaps.byteBudget, tokens, tokenBudget:budgetCaps.tokenBudget});
    return {segmentById,ruleBytes:hasContent ? ruleBytes : 0, ruleCandidates, earliestValidTo, nextValidFrom, sections:out, ids:selected.flat(), warnings, blockedIds, hasContent, tokensEstimate,
        issues, pinnedEligibleIds:active.filter(d=>d.pinned).map(d=>d.id), eligibleIds:[...eligible], budget:{tokenBudget:budgetCaps.tokenBudget, byteBudget:budgetCaps.byteBudget}};
}
/** Render the exact injected block around a hot-index layout. */
export function renderContextText(sections, footer = CONTEXT_FOOTER) {
    return `${CONTEXT_HEADER}\n\n${sections.join("\n")}\n\n${footer}`;
}
export function parseAsOfSafe(value, fallback) {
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