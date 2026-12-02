/** A collection has one declared source contract and one growing, full-pool BM25 index. */
import { LEXICAL_PROFILES } from './config.js';
import { DEFAULT_FIELDS, expandQueryTerms, idf } from './text.js';

export function lexicalProfile(sourceType) {
    if (typeof sourceType !== 'string' || !Object.hasOwn(LEXICAL_PROFILES, sourceType))
        throw new TypeError('Unknown lexical sourceType');
    return LEXICAL_PROFILES[sourceType];
}

// Authored prose keeps punctuation inside ASCII identifiers. A singleton Han
// run is meaningful; longer runs emit adjacent pairs, not boundary unigrams.
function noteTokens(text) {
    const s = text.toLowerCase();
    const out = s.match(/[a-z0-9][a-z0-9._-]*[a-z0-9]|[a-z0-9]{2,}/g) ?? [];
    for (const run of s.match(/[\u3400-\u9fff]+/g) ?? []) {
        if (run.length === 1) out.push(run);
        for (let i = 1; i < run.length; i++) out.push(run.slice(i - 1, i + 1));
    }
    return out;
}
function roundTokens(text) {
    const out = [];
    for (const run of text.toLowerCase().match(/[\u4e00-\u9fff]+|[a-z0-9]+/g) ?? []) {
        if (run.charCodeAt(0) < 128) out.push(run);
        else {
            for (const char of run) out.push(char);
            for (let i = 1; i < run.length; i++) out.push(run.slice(i - 1, i + 1));
        }
    }
    return out;
}
const STOP_EN = new Set('a an the and or but if then of to in on at for with is are was were be been being do does did how what when where who why which i you he she it we they me my your his her its our their this that these those'.split(' '));
const STOP_HAN = new Set('的了吗呢啊是我你他她它们在有和与就都也很吧呀嘛这那个些怎么什为样请问可以能');
function chunkTokens(text) {
    const out = [];
    for (const run of text.toLowerCase().match(/[\u3400-\u4dbf\u4e00-\u9fff]+|[a-z0-9]+/g) ?? []) {
        if (run.charCodeAt(0) < 128) {
            if (run.length > 1 && !STOP_EN.has(run)) out.push(run);
        } else if (run.length === 1) {
            if (!STOP_HAN.has(run)) out.push(run);
        } else for (let i = 1; i < run.length; i++) {
            if (!STOP_HAN.has(run[i - 1]) || !STOP_HAN.has(run[i])) out.push(run.slice(i - 1, i + 1));
        }
    }
    return out;
}
const TOKENIZERS = { authored_note: noteTokens, raw_dialogue_round: roundTokens, transcript_chunk: chunkTokens };
const NOTE_FIELDS = { title: 1, description: 1, aliases: 1, body: 1 };
const LIST_FIELDS = new Set(['aliases', 'tags', 'entities']);

/** Optional fields represent author text, never collector labels. No other metadata is indexed. */
export function sourceTermBag(sourceType, fields) {
    lexicalProfile(sourceType);
    if (fields == null || typeof fields !== 'object' || Array.isArray(fields) || typeof fields.body !== 'string')
        throw new TypeError('Lexical document requires a string body');
    if ('sourceType' in fields && fields.sourceType !== sourceType)
        throw new TypeError('Mixed lexical sourceType');
    const tokenize = TOKENIZERS[sourceType];
    const weights = sourceType === 'authored_note' ? NOTE_FIELDS : DEFAULT_FIELDS;
    let len = 0;
    const tf = new Map();
    for (const [field, weight] of Object.entries(weights)) {
        let value = fields[field];
        if (value === undefined) continue;
        if (LIST_FIELDS.has(field)) {
            if (!Array.isArray(value) || !value.every(t => typeof t === 'string'))
                throw new TypeError('Invalid lexical text list: ' + field);
            value = value.join(' ');
        } else if (typeof value !== 'string') throw new TypeError('Invalid lexical text field: ' + field);
        if (!value) continue;
        for (const term of tokenize(value)) {
            tf.set(term, (tf.get(term) ?? 0) + weight);
            len += weight;
        }
    }
    return { tf, len };
}

/** Shared lexical unit used by the eligible-pool engine and the in-memory collection. */
export function bm25TermScore(profile, tf, df, N, len, avgLen) {
    if (!(tf > 0) || !(df > 0) || !(N >= df)) return 0;
    const { k1, b } = profile;
    return idf(N, df) * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * len / (avgLen || 1))));
}

/** Combine two BM25 scores from the same pool; expansion never subtracts evidence. */
export function lexicalEvidence(base, expanded) {
    return base + 0.35 * Math.max(0, expanded - base);
}
function docTime(x) {
    return Number.isFinite(x.updated) && x.updated !== 0 ? x.updated : Number.isFinite(x.created) ? x.created : -Infinity;
}
function order(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
export function compareLexical(a, b) {
    if (a.score !== b.score) return order(b.score, a.score);
    if (a.score > 0) {
        const byTime = order(docTime(b), docTime(a));
        if (byTime) return byTime;
    }
    return order(a.ordinal ?? Infinity, b.ordinal ?? Infinity)
        || (typeof a.id === typeof b.id ? order(a.id, b.id) : typeof a.id === 'number' ? -1 : 1);
}

export function createLexicalCollection({ sourceType, synonyms = new Map() } = {}) {
    const profile = lexicalProfile(sourceType);
    if (!(synonyms instanceof Map)) throw new TypeError('Lexical synonyms must be a Map');
    const dictionary = new Map();
    for (const [term, list] of synonyms) {
        if (typeof term !== 'string' || !Array.isArray(list) || !list.every(t => typeof t === 'string'))
            throw new TypeError('Invalid lexical synonym group');
        dictionary.set(term, [...list]);
    }
    const docs = [], lengths = [], termsByDoc = [], ids = new Set(), postings = new Map();
    let totalLength = 0;
    return {
        add(doc) {
            const id = doc?.id;
            if (!(typeof id === 'string' && id.trim()) && !Number.isSafeInteger(id)) throw new TypeError('Invalid lexical document id');
            if (ids.has(id)) throw new Error('Duplicate lexical document id: ' + id);
            const { tf, len } = sourceTermBag(sourceType, doc);
            const ordinal = docs.length;
            docs.push({ id, ordinal, updated: doc.updated, created: doc.created });
            ids.add(id);
            lengths.push(len);
            termsByDoc.push([...tf.keys()]);
            totalLength += len;
            for (const [term, weight] of tf) {
                let posting = postings.get(term);
                if (!posting) postings.set(term, posting = new Map());
                posting.set(ordinal, weight);
            }
        },
        truncate(length) {
            if (!Number.isSafeInteger(length) || length < 0 || length > docs.length) throw new RangeError('Invalid lexical checkpoint');
            for (let ordinal = docs.length - 1; ordinal >= length; ordinal--) {
                for (const term of termsByDoc[ordinal]) {
                    const posting = postings.get(term);
                    posting.delete(ordinal);
                    if (posting.size === 0) postings.delete(term);
                }
                totalLength -= lengths[ordinal];
                ids.delete(docs[ordinal].id);
            }
            docs.length = length;
            lengths.length = length;
            termsByDoc.length = length;
        },
        search(query, { limit = docs.length, complete = false } = {}) {
            if (typeof query !== 'string') throw new TypeError('Lexical query must be a string');
            if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid lexical limit');
            if (typeof complete !== 'boolean') throw new TypeError('Invalid lexical complete flag');
            const retrieval = [], zeroEvidence = [];
            if (!docs.length || !limit || !query.trim()) return { retrieval, zeroEvidence };
            const terms = [...new Set(TOKENIZERS[sourceType](query))];
            const expanded = sourceType !== 'authored_note' && dictionary.size ? expandQueryTerms(terms, dictionary) : terms;
            const avg = totalLength / docs.length;
            // Posting-at-a-time scoring visits only matches; DF, N and average length
            // always describe the entire currently admitted prefix, not this shortlist.
            function accumulate(queryTerms, scores) {
                for (const term of queryTerms) {
                    const posting = postings.get(term);
                    if (!posting) continue;
                    for (const [ordinal, tf] of posting) {
                        const value = bm25TermScore(profile, tf, posting.size, docs.length, lengths[ordinal], avg);
                        scores.set(ordinal, (scores.get(ordinal) ?? 0) + value);
                    }
                }
                return scores;
            }
            const base = accumulate(terms, new Map());
            const scores = expanded.length === terms.length ? base : accumulate(expanded.slice(terms.length), new Map(base));
            const positives = [];
            for (const [ordinal, value] of scores) {
                const score = scores === base ? value : lexicalEvidence(base.get(ordinal) ?? 0, value);
                if (score > 0) positives.push({ ...docs[ordinal], score });
            }
            positives.sort(compareLexical);
            for (let i = 0; i < Math.min(limit, positives.length); i++) {
                const { id, score } = positives[i];
                retrieval.push({ id, score, zeroEvidence: false });
            }
            if (complete && sourceType === 'transcript_chunk' && retrieval.length < limit) {
                for (const { id, ordinal } of docs) {
                    if (scores.has(ordinal)) continue;
                    retrieval.push({ id, score: 0, zeroEvidence: true });
                    zeroEvidence.push(id);
                    if (retrieval.length === limit) break;
                }
            }
            return { retrieval, zeroEvidence };
        },
    };
}
