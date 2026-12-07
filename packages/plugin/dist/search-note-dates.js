// H2: match the frozen Python detector, including Unicode decimal digits and word edges.
const terms = '哪天 哪一天 哪一日 几号 几日 什么时候 何时 多久 多长时间 哪年 哪月 哪个月 几月 几周 几天 几点 周几 星期 礼拜 上周 本周 这周 下周 上个月 这个月 下个月 去年 今年 明年 昨天 今天 明天 前天 后天 最近 之前 之后 以前 以后 当天 次日 月底 月初 月份 日期 时间 截止 截至'.split(' ');
const expression = /\p{Nd}{4}[-/.年]\p{Nd}{1,2}|\p{Nd}{1,2}[\p{White_Space}\x1c-\x1f]*(?:月|日|号)|周[一二三四五六日天]|(?<![\p{L}\p{N}_])(?:when|yesterday|today|tomorrow|before|after|since|until|deadline|date|how long|last week|next week)(?![\p{L}\p{N}_])/iu;
export const timeQuestion = question => terms.some(term => question.includes(term)) || expression.test(question.replaceAll('İ', 'i'));
// Keep a source's written calendar day, including timestamps with an explicit offset.
// Legacy numeric events carry no offset: use the desktop's local calendar.
export function sourceDay(time) {
    if (typeof time === 'number' && Number.isFinite(time) && Math.abs(time) < 8.64e15) {
        const date = new Date(time);
        const y = String(date.getFullYear()).padStart(4, '0');
        const m = String(date.getMonth() + 1).padStart(2, '0');
        const d = String(date.getDate()).padStart(2, '0');
        time = y + '-' + m + '-' + d;
    }
    if (typeof time !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:$|[T ])/u.test(time)) return null;
    const day = time.slice(0, 10), ms = Date.parse(day + 'T00:00:00Z');
    return day.slice(0, 4) !== '0000' && Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === day ? day : null;
}
export function noteDateLabel(sources) {
    const days = [...new Set(sources.map(source => sourceDay(source.time)).filter(Boolean))].sort();
    return '[' + (days.join(',') || '时间未知') + '] ';
}
// Consume complete expressions, including forms we deliberately leave unresolved.
const relative = /[上下本这昨今明前后]+(?:个)?(?:周|星期|礼拜)[一二三四五六日天]|(?:(?:[零〇一二三四五六七八九十\p{Nd}]+年\s*)?[零〇一二三四五六七八九十\p{Nd}]+\s*|(?:[上下本这昨今明前后]+个?)?)月(?:底|末|初)|[大]*(?:前天|后天)|昨[天日]|今[天日]|明[天日]/gu;
const tokens = text => [...(text ?? '').matchAll(relative)].map(m => m[0]);
const daysAway = {大前天:-3, 前天:-2, 昨天:-1, 昨日:-1, 今天:0, 今日:0, 明天:1, 明日:1, 后天:2, 大后天:3};
function resolveDay(literal, source) {
    const day = new Date(source + 'T00:00:00Z');
    if (Object.hasOwn(daysAway, literal)) {
        day.setUTCDate(day.getUTCDate() + daysAway[literal]);
    } else if (/[周期拜][一二三四五六日天]$/u.test(literal)) {
        const prefix = literal.match(/^(上上|下下|上|下|本|这)(?:个)?(?:周|星期|礼拜)/u)?.[1];
        if (!prefix) return null;
        const week = {上上:-2, 上:-1, 本:0, 这:0, 下:1, 下下:2}[prefix];
        const weekday = '一二三四五六日天'.indexOf(literal.at(-1)) % 7;
        day.setUTCDate(day.getUTCDate() + week * 7 - (day.getUTCDay() + 6) % 7 + weekday);
    } else {
        const start = literal.endsWith('月初');
        const stem = literal.slice(0, -2).normalize('NFKC').replace(/\s+/gu, '');
        const numbered = /^(?:(\d{4})年)?(0?[1-9]|1[0-2])$/u.exec(stem);
        let month = day.getUTCMonth();
        day.setUTCDate(1);
        if (numbered) {
            if (numbered[1]) day.setUTCFullYear(Number(numbered[1]));
            month = Number(numbered[2]) - 1;
            // An unqualified numbered month belongs to the source calendar year.
        } else if (/^(?:上上|下下|上|下|本|这)?(?:个)?$/u.test(stem)) {
            const offset = {上上:-2, 上:-1, 下:1, 下下:2};
            month += offset[stem.replace(/个$/u, '')] ?? 0;
        } else return null;
        day.setUTCMonth(month + (start ? 0 : 1), start ? 1 : 0);
    }
    const resolved = day.toISOString().slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/u.test(resolved) && !resolved.startsWith('0000') ? resolved : null;
}
function sourceAnchors(literals, sources) {
    const daysByLiteral = new Map([...new Set(literals)].map(literal => [literal, new Set()]));
    for (const source of sources) {
        const day = sourceDay(source.time);
        for (const literal of tokens(source.text)) daysByLiteral.get(literal)?.add(day);
    }
    return new Map([...daysByLiteral].map(([literal, days]) =>
        [literal, days.size === 1 && !days.has(null) ? resolveDay(literal, [...days][0]) : null]));
}
function renderRelative(text, anchors) {
    return text?.replace(relative, literal => {
        const day = anchors.get(literal);
        return day ? literal + '（按源轮日期：' + day + '）' : literal;
    });
}
export function anchorNoteText(text, sources) {
    return renderRelative(text, sourceAnchors(tokens(text), sources));
}
export async function annotateSearchNotes(result, readSources) {
    const asksTime = timeQuestion(result.query), results = [];
    // The per-search reader owns a shared I/O budget. Visit hits in rank order.
    for (const hit of result.results) {
        const literals = [...tokens(hit.content), ...tokens(hit.snippet)];
        if ((hit.sensitive && !('description' in hit)) || (!asksTime && !literals.length)) {
            results.push(hit);
            continue;
        }
        const proof = hit.evidenceRefs?.length ? await readSources(hit.evidenceRefs) : null;
        const sources = proof?.complete === true ? proof.rows : [];
        const anchors = sourceAnchors(literals, sources);
        const dateLabel = [...anchors.values()].includes(null) ? '[时间未知] ' : noteDateLabel(sources);
        results.push({...hit, dateLabel, content:renderRelative(hit.content, anchors), snippet:renderRelative(hit.snippet, anchors)});
    }
    return results.every((hit, i) => hit === result.results[i]) ? result : {...result, results};
}
const DAY_MS = 86400000;
function localDayBounds(now, startOffset, endOffset = startOffset) {
    const s = new Date(now);
    s.setHours(0, 0, 0, 0);
    s.setDate(s.getDate() + startOffset);
    const e = new Date(now);
    e.setHours(23, 59, 59, 999);
    e.setDate(e.getDate() + endOffset);
    const days = [];
    const cur = new Date(s.getTime());
    while (cur.getTime() <= e.getTime() && days.length < 14) {
        days.push(`${String(cur.getFullYear()).padStart(4, '0')}-${String(cur.getMonth() + 1).padStart(2, '0')}-${String(cur.getDate()).padStart(2, '0')}`);
        cur.setDate(cur.getDate() + 1);
    }
    return { from: s.getTime(), to: e.getTime(), days };
}
/** Resolve relative time expressions in a query against `now` for plugin fusion & raw ranking. */
export function resolveQueryTimeWindow(query, now) {
    if (typeof query !== 'string' || !Number.isFinite(now)) return null;
    const text = query.trim();
    if (!text) return null;
    if (/大前天/.test(text)) return { ...localDayBounds(now, -3), kind: 'past' };
    if (/大后天/.test(text)) return { ...localDayBounds(now, 3), kind: 'future' };
    if (/前天/.test(text)) return { ...localDayBounds(now, -2), kind: 'past' };
    if (/后天/.test(text)) return { ...localDayBounds(now, 2), kind: 'future' };
    if (/昨天|昨日|\byesterday\b/i.test(text)) return { ...localDayBounds(now, -1), kind: 'past' };
    if (/明天|明日|\btomorrow\b/i.test(text)) return { ...localDayBounds(now, 1), kind: 'future' };
    if (/今天|今日|\btoday\b/i.test(text)) return { ...localDayBounds(now, 0), kind: 'present' };
    const wd = /(上上|下下|上|下|本|这)(?:个)?(?:周|星期|礼拜)([一二三四五六日天])/u.exec(text);
    if (wd) {
        const week = { 上上: -2, 上: -1, 本: 0, 这: 0, 下: 1, 下下: 2 }[wd[1]];
        const target = '一二三四五六日天'.indexOf(wd[2]) % 7;
        const dow = (new Date(now).getDay() + 6) % 7;
        const delta = week * 7 - dow + target;
        return { ...localDayBounds(now, delta), kind: delta < 0 ? 'past' : delta > 0 ? 'future' : 'present' };
    }
    const dow = (new Date(now).getDay() + 6) % 7;
    if (/本周|这周|这礼拜|这星期|\bthis week\b/i.test(text)) return { ...localDayBounds(now, -dow, 6 - dow), kind: 'present' };
    if (/上周|上礼拜|上星期|\blast week\b/i.test(text)) return { ...localDayBounds(now, -dow - 7, -dow - 1), kind: 'past' };
    if (/下周|下礼拜|下星期|\bnext week\b/i.test(text)) return { ...localDayBounds(now, 7 - dow, 13 - dow), kind: 'future' };
    if (/快到期|快截止|即将到期|即将截止|\bupcoming\b/i.test(text)) return { ...localDayBounds(now, 0, 14), kind: 'future', soft: true };
    if (/最近|近期|\brecent(?:ly)?\b/i.test(text)) return { ...localDayBounds(now, -7, 7), kind: 'around', soft: true };
    return null;
}
/** Check if text mentions any calendar day in `win.days` (YYYY-MM-DD / YYYY.MM.DD / M月D日). */
export function textMatchesWindowDates(text, win, now) {
    if (typeof text !== 'string' || !text || !win?.days?.length) return false;
    const targetSet = new Set(win.days);
    for (const day of win.days) {
        if (text.includes(day) || text.includes(day.replace(/-/g, '.')) || text.includes(day.replace(/-/g, '/'))) return true;
    }
    const refYear = Number.isFinite(now) ? new Date(now).getFullYear() : null;
    for (const m of text.matchAll(/(?:(\d{4})年)?(\d{1,2})月(\d{1,2})[日号]/gu)) {
        const y = m[1] ? Number(m[1]) : refYear;
        if (!y) continue;
        const iso = `${String(y).padStart(4, '0')}-${String(Number(m[2])).padStart(2, '0')}-${String(Number(m[3])).padStart(2, '0')}`;
        if (targetSet.has(iso)) return true;
    }
    return false;
}
export function noteExpiryAffinity(validTo, latest) {
    if (!Number.isFinite(validTo) || !Number.isFinite(latest) || validTo <= latest) return 0;
    const daysLeft = (validTo - latest) / DAY_MS;
    return daysLeft <= 7 ? 0.004 * (1 - daysLeft / 7) : 0;
}
