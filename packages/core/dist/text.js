/**
 * Text processing: CJK bigram tokenizer + weighted BM25F scoring primitives.
 * Pure JS, zero dependencies. See docs/design/03-retrieval.md.
 */
import { normalizeNewlines } from "./util.js";
const CJK_RE = /[\u4e00-\u9fff]+|[A-Za-z0-9_]+/g;
const CJK_CHAR_RE = /[\u4e00-\u9fff]/;
const STOPWORDS = new Set([
    "的",
    "了",
    "是",
    "在",
    "和",
    "中",
    "我",
    "你",
    "他",
    "她",
    "好",
    "the",
    "a",
    "an",
    "of",
    "to",
    "is",
    "are",
    "and",
    "or",
    "in",
    "on",
    "for",
    "with",
    "this",
    "that",
]);
/**
 * Tokenize text into index terms. CJK runs become character bigrams plus the
 * boundary unigrams (so single-character queries still match).
 *
 * `query: true` drops those boundary unigrams from multi-character runs: they
 * are artifacts of the bigram window (e.g. the trailing character of a longer
 * query phrase), and as query terms they matched unrelated documents through
 * one shared character (S6 abstain false positives). A genuinely
 * single-character query is kept.
 */
export function tokenize(text, opts = {}) {
    if (!text)
        return [];
    const out = [];
    const input = normalizeNewlines(text).normalize("NFKC");
    CJK_RE.lastIndex = 0;
    let m;
    while ((m = CJK_RE.exec(input))) {
        const t = m[0];
        if (CJK_CHAR_RE.test(t)) {
            if (t.length === 1) {
                if (!opts.stopwords || !STOPWORDS.has(t))
                    out.push(t);
                continue;
            }
            for (let i = 0; i < t.length - 1; i++)
                out.push(t.slice(i, i + 2));
            if (!opts.query)
                out.push(t[0], t[t.length - 1]);
        }
        else {
            const lower = t.toLowerCase();
            if (opts.stopwords && STOPWORDS.has(lower))
                continue;
            if (lower.length >= 2 || /^\d+$/.test(lower))
                out.push(lower);
        }
    }
    return out;
}
/** Token counts for a text field. */
export function termFreq(text) {
    const tf = new Map();
    for (const token of tokenize(text, { stopwords: true })) {
        tf.set(token, (tf.get(token) ?? 0) + 1);
    }
    return tf;
}
export const DEFAULT_FIELDS = {
    title: 3.0,
    description: 2.0,
    aliases: 1.0,
    tags: 2.5,
    entities: 2.0,
    body: 1.0,
};
/** Weighted term frequencies and weighted document length for BM25F. */
export function weightedTerms(fields, weights = DEFAULT_FIELDS) {
    const tf = new Map();
    let len = 0;
    const add = (text, weight) => {
        const counts = termFreq(text);
        let count = 0;
        for (const [term, n] of counts) {
            tf.set(term, (tf.get(term) ?? 0) + n * weight);
            count += n;
        }
        len += count * weight;
    };
    add(fields.title, weights.title);
    add(fields.description, weights.description);
    add((fields.aliases ?? []).join(" "), weights.aliases ?? DEFAULT_FIELDS.aliases);
    add(fields.tags.join(" "), weights.tags);
    add(fields.entities.join(" "), weights.entities);
    add(fields.body.slice(0, 8192), weights.body);
    return { tf, len };
}
export const DEFAULT_BM25 = { k1: 1.2, b: 0.75 };
export function idf(nDocs, df) {
    return Math.log(1 + (nDocs - df + 0.5) / (df + 0.5));
}
/**
 * Score a single doc for a set of unique query terms using precomputed postings.
 * `postings` maps term -> Map<docIdx, weighted tf> (built by the indexer).
 */
export function bm25fScore(queryTerms, docIdx, postings, docLens, avgLen, params = DEFAULT_BM25) {
    const nDocs = docLens.length;
    let score = 0;
    const { k1, b } = params;
    const docLen = docLens[docIdx] ?? avgLen;
    for (const term of queryTerms) {
        const posting = postings.get(term);
        if (!posting)
            continue;
        const wTf = posting.get(docIdx);
        if (!wTf)
            continue;
        const df = posting.size;
        const norm = k1 * (1 - b + (b * docLen) / (avgLen || 1));
        score += idf(nDocs, df) * ((wTf * (k1 + 1)) / (wTf + norm));
    }
    return score;
}
/** First meaningful paragraph of a markdown body, trimmed for a snippet. */
export function extractSnippet(body, maxChars = 400) {
    const lines = normalizeNewlines(body).split("\n");
    const parts = [];
    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
            if (parts.length > 0)
                break;
            continue;
        }
        if (trimmed.startsWith("#"))
            continue;
        if (trimmed.startsWith("---"))
            continue;
        parts.push(trimmed);
        if (parts.join(" ").length >= maxChars)
            break;
    }
    const text = parts.join(" ").replace(/\s+/g, " ").trim();
    if (text.length <= maxChars)
        return text;
    return `${text.slice(0, maxChars - 1)}…`;
}
const CJK_RUN = /^[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+$/;
/**
 * Query token expansion via the built-in synonym table (zero LLM).
 *
 * Two guards keep expansion from *hurting* precision:
 *  - single-character CJK query tokens are boundary artifacts of the bigram
 *    tokenizer (for example one character of a longer word), not real
 *    concepts; they are not expanded.
 *  - a synonym phrase is re-tokenized, but single-character CJK tokens of that
 *    phrase are dropped. Without this, expanding a two-character query term
 *    injected stray characters that matched every album/note record (S6
 *    abstain false positives).
 */
export function expandQueryTerms(terms, synonyms) {
    const out = new Set(terms);
    for (const term of terms) {
        if (CJK_RUN.test(term) && term.length === 1)
            continue;
        const syns = synonyms.get(term);
        if (!syns)
            continue;
        for (const syn of syns) {
            for (const t of tokenize(syn)) {
                if (CJK_RUN.test(t) && t.length === 1)
                    continue;
                out.add(t);
            }
        }
    }
    return [...out];
}
const DAY_MS = 86400000;
const DEADLINE_INTENT_RE = /(?:到期|截止|截至|过期|期限|快到期|即将|日程|安排|计划|提醒|生日|\b(?:deadline|due|expir(?:e|es|ed|ing|y)|schedule|upcoming|birthday)\b)/iu;
export function hasDeadlineIntent(query) {
    return typeof query === "string" && DEADLINE_INTENT_RE.test(query);
}
function localStartOfDay(ts, offsetDays = 0) {
    const d = new Date(ts);
    d.setHours(0, 0, 0, 0);
    if (offsetDays)
        d.setDate(d.getDate() + offsetDays);
    return d.getTime();
}
function localEndOfDay(ts, offsetDays = 0) {
    const d = new Date(ts);
    d.setHours(23, 59, 59, 999);
    if (offsetDays)
        d.setDate(d.getDate() + offsetDays);
    return d.getTime();
}
function formatLocalDay(ts) {
    const d = new Date(ts);
    return `${String(d.getFullYear()).padStart(4, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function expandWindowDays(from, to, maxDays = 14) {
    const out = [];
    if (!Number.isFinite(from) || !Number.isFinite(to) || to < from)
        return out;
    const cursor = new Date(from);
    cursor.setHours(0, 0, 0, 0);
    while (cursor.getTime() <= to && out.length < maxDays) {
        out.push(formatLocalDay(cursor.getTime()));
        cursor.setDate(cursor.getDate() + 1);
    }
    return out;
}
function makeWindow(from, to, kind, extra = {}) {
    const spanDays = Math.ceil((to - from + 1) / DAY_MS);
    const days = spanDays <= 14 ? expandWindowDays(from, to, 14) : [];
    return { from, to, kind, soft: Boolean(extra.soft), deadline: Boolean(extra.deadline), days };
}
function validCalendarDate(year, month, day) {
    if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31)
        return null;
    const start = new Date(year, month - 1, day, 0, 0, 0, 0);
    if (start.getFullYear() !== year || start.getMonth() !== month - 1 || start.getDate() !== day)
        return null;
    const end = new Date(year, month - 1, day, 23, 59, 59, 999);
    const iso = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    return { day: iso, startMs: start.getTime(), endMs: end.getTime() };
}
/** Extract explicit calendar dates (YYYY-MM-DD / YYYY.MM.DD / YYYY年M月D日 / M月D日) from text. */
export function extractNoteDates(text, refYear) {
    if (typeof text !== "string" || !text)
        return [];
    const seen = new Map();
    const put = (entry) => {
        if (entry && !seen.has(entry.day))
            seen.set(entry.day, entry);
    };
    const fullRe = /\b(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})(?:[日号]|(?![\d]))/gu;
    for (const m of text.matchAll(fullRe)) {
        put(validCalendarDate(Number(m[1]), Number(m[2]), Number(m[3])));
    }
    if (Number.isInteger(refYear)) {
        const mdRe = /(?<!\d{4}[-/.年])(?<!\d)(\d{1,2})月(\d{1,2})[日号]/gu;
        for (const m of text.matchAll(mdRe)) {
            put(validCalendarDate(refYear, Number(m[1]), Number(m[2])));
        }
    }
    return [...seen.values()];
}
/**
 * Parse Chinese/English relative time expressions into a [from, to] window
 * anchored at `now`, including past, present, future, weekday, and deadline forms.
 * Rules only; unknown expressions return null (caller falls back to text search).
 */
export function parseTimeExpression(query, now) {
    if (typeof query !== "string" || !Number.isFinite(now))
        return null;
    const text = query.trim();
    if (!text)
        return null;
    const todayStart = localStartOfDay(now, 0);
    const todayEnd = localEndOfDay(now, 0);
    // Specific multi-char day offsets first so substrings do not shadow them.
    if (/大前天/.test(text))
        return makeWindow(localStartOfDay(now, -3), localEndOfDay(now, -3), "past");
    if (/大后天/.test(text))
        return makeWindow(localStartOfDay(now, 3), localEndOfDay(now, 3), "future");
    if (/前天/.test(text))
        return makeWindow(localStartOfDay(now, -2), localEndOfDay(now, -2), "past");
    if (/后天/.test(text))
        return makeWindow(localStartOfDay(now, 2), localEndOfDay(now, 2), "future");
    if (/昨天|昨日|\byesterday\b/i.test(text))
        return makeWindow(localStartOfDay(now, -1), localEndOfDay(now, -1), "past");
    if (/明天|明日|\btomorrow\b/i.test(text))
        return makeWindow(localStartOfDay(now, 1), localEndOfDay(now, 1), "future");
    if (/今天|今日|\btoday\b/i.test(text))
        return makeWindow(todayStart, todayEnd, "present");
    // Explicit relative weekday: 上周三 / 本周五 / 下周一
    const weekdayMatch = /(上上|下下|上|下|本|这)(?:个)?(?:周|星期|礼拜)([一二三四五六日天])/u.exec(text);
    if (weekdayMatch) {
        const weekOffset = { 上上: -2, 上: -1, 本: 0, 这: 0, 下: 1, 下下: 2 }[weekdayMatch[1]];
        const targetDow = "一二三四五六日天".indexOf(weekdayMatch[2]) % 7;
        const nowDow = (new Date(todayStart).getDay() + 6) % 7;
        const delta = weekOffset * 7 - nowDow + targetDow;
        const from = localStartOfDay(now, delta);
        const to = localEndOfDay(now, delta);
        const kind = to < todayStart ? "past" : from > todayEnd ? "future" : "present";
        return makeWindow(from, to, kind);
    }
    // Numeric past/future spans before bare week/month/recent phrases.
    const pastN = /(?:(?:最近|过去)\s*(\d+)\s*(天|日|周|个月)|(\d+)\s*(天|日|周|个月)前|\b(?:last|past)\s+(\d+)\s+(days?|weeks?|months?)\b|\b(\d+)\s+(days?|weeks?|months?)\s+ago\b)/iu.exec(text);
    if (pastN) {
        const n = Number(pastN[1] ?? pastN[3] ?? pastN[5] ?? pastN[7]);
        const unit = (pastN[2] ?? pastN[4] ?? pastN[6] ?? pastN[8] ?? "").toLowerCase();
        if (Number.isFinite(n) && n > 0 && n <= 3650) {
            const days = unit.startsWith("周") || unit.startsWith("week") ? n * 7 : unit.includes("月") || unit.startsWith("month") ? n * 30 : n;
            return makeWindow(localStartOfDay(now, -days), now, "past");
        }
    }
    const futureN = /(?:(?:未来|接下来|今后)\s*(\d+)\s*(天|日|周|个月)|(\d+)\s*(天|日|周|个月)后|\b(?:next|in)\s+(\d+)\s+(days?|weeks?|months?)\b)/iu.exec(text);
    if (futureN) {
        const n = Number(futureN[1] ?? futureN[3] ?? futureN[5]);
        const unit = (futureN[2] ?? futureN[4] ?? futureN[6] ?? "").toLowerCase();
        if (Number.isFinite(n) && n > 0 && n <= 3650) {
            const days = unit.startsWith("周") || unit.startsWith("week") ? n * 7 : unit.includes("月") || unit.startsWith("month") ? n * 30 : n;
            return makeWindow(todayStart, localEndOfDay(now, days), "future");
        }
    }
    const nowDow = (new Date(todayStart).getDay() + 6) % 7;
    if (/本周|这周|这礼拜|这星期|\bthis week\b/i.test(text))
        return makeWindow(localStartOfDay(now, -nowDow), localEndOfDay(now, 6 - nowDow), "present");
    if (/上周|上礼拜|上星期|\blast week\b/i.test(text))
        return makeWindow(localStartOfDay(now, -nowDow - 7), localEndOfDay(now, -nowDow - 1), "past");
    if (/下周|下礼拜|下星期|\bnext week\b/i.test(text))
        return makeWindow(localStartOfDay(now, 7 - nowDow), localEndOfDay(now, 13 - nowDow), "future");
    const dNow = new Date(now);
    const y = dNow.getFullYear(), m = dNow.getMonth();
    if (/本月|这个月|\bthis month\b/i.test(text))
        return makeWindow(new Date(y, m, 1, 0, 0, 0, 0).getTime(), new Date(y, m + 1, 0, 23, 59, 59, 999).getTime(), "present");
    if (/上个月|上月|\blast month\b/i.test(text))
        return makeWindow(new Date(y, m - 1, 1, 0, 0, 0, 0).getTime(), new Date(y, m, 0, 23, 59, 59, 999).getTime(), "past");
    if (/下个月|下月|\bnext month\b/i.test(text))
        return makeWindow(new Date(y, m + 1, 1, 0, 0, 0, 0).getTime(), new Date(y, m + 2, 0, 23, 59, 59, 999).getTime(), "future");
    if (/今年|\bthis year\b/i.test(text))
        return makeWindow(new Date(y, 0, 1, 0, 0, 0, 0).getTime(), new Date(y, 11, 31, 23, 59, 59, 999).getTime(), "present");
    if (/去年|\blast year\b/i.test(text))
        return makeWindow(new Date(y - 1, 0, 1, 0, 0, 0, 0).getTime(), new Date(y - 1, 11, 31, 23, 59, 59, 999).getTime(), "past");
    if (/明年|\bnext year\b/i.test(text))
        return makeWindow(new Date(y + 1, 0, 1, 0, 0, 0, 0).getTime(), new Date(y + 1, 11, 31, 23, 59, 59, 999).getTime(), "future");
    if (/快到期|快截止|即将到期|即将截止|近期到期|\bupcoming\b/i.test(text))
        return makeWindow(todayStart, localEndOfDay(now, 14), "future", { soft: true, deadline: true });
    if (/最近|近期|\brecent(?:ly)?\b/i.test(text))
        return makeWindow(localStartOfDay(now, -7), localEndOfDay(now, 7), "around", { soft: true });
    return null;
}
//# sourceMappingURL=text.js.map