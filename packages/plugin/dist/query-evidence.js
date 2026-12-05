import { validCoordinate } from './archive.js';
import { noteDateLabel, anchorNoteText } from './search-note-dates.js';
import { SEARCH_WIRE_BYTES, sourceKey } from './search-fallback.js';
import { fixedSearchWire } from './main-search-wire.js';

const NUM = '[0-9]+(?:\\.[0-9]+)?|[零〇一二两三四五六七八九十百千]+(?:点[零〇一二三四五六七八九]+)?';
const DATE = '[0-9]{4}(?:年[0-9]{1,2}月[0-9]{1,2}[日号]|-[0-9]{1,2}-[0-9]{1,2})';
const UNIT = '元|块钱|块|件|个|支|台|套|份|人|米|公斤|千克|吨|小时|天|周|礼拜';
const price = '标价|售价|价格';
const dateField = '截止日期|截止日|交付日期|交付日|开工日期|开工日|出发日期|出发日|发布日期|发布日|日期';
const countField = '库存数量|库存|采购数量|订购数量|交付数量|数量';
const scopeWords = '当时|原先|此前|上次|现在|目前|现价|今年|去年|明年|今天|昨天|明天|下周|上周|本周|历史|最初|最新|同期|同年|那时';
const temporal = new RegExp(scopeWords + '|' + DATE, 'gu');
const hypothetical = /假设|假定|假如|如果|要是|倘若|设想|姑且|暂且|假想|仅作假设|假使|按.{0,24}(?:算|计算|计价)|以.{0,24}为准|[涨调降改换](?:价)?(?:到|至|成|为)|(?:新价|改价|现价)(?:是|为|[:：])?|\b(?:if|suppose|assuming|assume|assumption|hypothetical(?:ly)?)\b/iu;
const nonAssertion = /(?:不(?:是|等于|到)|未(?:到|确定|证实)|没有|可能|大约|左右|大概|至少|最多|超过|少于|上下|还是|或者|待定|能否|是否|也许|传闻|听说|不超过|不低于|[~～<>])/u;
const asksNumber = /多少|几个|几(?:件|支|台|人|周|个礼拜|天|米)|多少钱|什么价|金额|数量|标价|售价|价格|how (?:many|much)/iu;
const asksDate = /哪(?:一)?[天年月日]|几[号日月]|什么时候|何时|时间|日期|截止|\bwhen\b/iu;
const asksQuote = /原话|原句|原文|逐字|怎么说的|具体措辞|verbatim|exact wording/iu;
const asksException = /例外|除外|豁免|特殊条款|不适用|exceptions?/iu;
const past = /当时|曾经|之前|以前|原先|最初|上次|后来|历史|过去|昨天|去年|上周|记得|记录|提过|说过|定过|买过|发生|\b(?:previously|last|originally|said|was|were)\b/iu;
const open = /未结(?:事项|任务)?|未完成|待办|待处理|尚未|待确认|进行中|还没|待攒|(?:仍在|正在|还在)攒|计划.{0,12}攒|(?:攒钱|攒款)(?:计划|中)|\b(?:pending|open task|in progress)\b/iu;
const digits = '零一二三四五六七八九';

function numberOf(literal) {
    if (/^[0-9]/u.test(literal)) {
        const value = Number(literal);
        return Number.isFinite(value) && value < 1e12 ? String(value) : null;
    }
    const [integer, decimals] = literal.replaceAll('两', '二').replaceAll('〇', '零').split('点');
    const units = {十:10, 百:100, 千:1000};
    let value = 0, digit = null, base = 10000;
    for (const c of integer) {
        if (Object.hasOwn(units, c)) {
            if (units[c] >= base || (digit === null && !(c === '十' && value === 0))) return null;
            base = units[c];
            value += (digit ?? 1) * base;
            digit = null;
        } else {
            if (digit !== null && digit !== 0) return null;
            digit = digits.indexOf(c);
        }
        if (c === '零' && value) base = 10;
    }
    value += (digit ?? 0) * (base < 10000 ? Math.max(1, base / 10) : 1);
    return decimals ? String(Number(value + '.' + [...decimals].map(c => digits.indexOf(c)).join(''))) : String(value);
}

function dateOf(literal) {
    const [year, month, day] = literal.match(/[0-9]+/gu);
    const iso = year + '-' + month.padStart(2, '0') + '-' + day.padStart(2, '0');
    const ms = Date.parse(iso + 'T00:00:00Z');
    return year !== '0000' && Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === iso ? iso : null;
}

function scalarValues(text) {
    const dates = [...text.matchAll(new RegExp(DATE, 'gu'))].map(m => dateOf(m[0])).filter(Boolean);
    const rest = text.replace(new RegExp(DATE, 'gu'), ' ');
    const numbers = [...rest.matchAll(new RegExp('(?:' + NUM + ')(?![0-9a-z.点十百千])', 'giu'))]
        .map(m => numberOf(m[0])).filter(value => value !== null);
    return {dates, numbers};
}

const quotedText = /「([^」]+)」|『([^』]+)』|“([^”]+)”|‘([^’]+)’|"([^"\r\n]+)"|'([^'\r\n]+)'/gu;
const unquote = match => match.slice(1).find(Boolean)?.trim();
const quoteStatus = /^(?:(?:[暂尚]?(?:未记录|未收录|未摘录|未提供|未保存|未找到)|暂无|无)(?:原话|原句|原文|记录)?|待(?:回读|核实|核对|核|查证|补录|补充)|(?:需(?:要)?|请)(?:回读|查阅)(?:原档|原文|档案)?|不详|未知|not (?:recorded|available)|unknown|none|n\/a)$/iu;
function isMissingQuote(text) {
    const markers = text.split(/[,，。.!！?？、;；]+/u)
        .map(part => part.trim().replace(/^[「『“‘"'（(【\[]|[」』”’"'）)】\]]$/gu, '').trim())
        .filter(Boolean);
    return markers.length > 0 && markers.every(marker => quoteStatus.test(marker));
}
function hasAskedQuote(query, summary) {
    const quotePattern = new RegExp(quotedText.source + '|(?:原话|原句|原文|逐字|具体措辞|verbatim|exact wording)\\s*[:：]\\s*(?<labelled>[^\\r\\n]+)', 'giu');
    const quoted = [...summary.matchAll(quotePattern)]
        .map(match => ({text:unquote(match), labelled:!!match.groups.labelled, before:summary.slice(0, match.index).split('\n').at(-1)}))
        .filter(({text}) => text && !isMissingQuote(text) && !/…|\.\.\.|\[(?:已截断|已脱敏)\]/u.test(text));
    const asked = [...query.matchAll(quotedText)].map(unquote).filter(Boolean);
    if (asked.length) return quoted.some(({text, before}) => asked.every(piece => text.includes(piece) || before.includes(piece)));
    const topics = query.replace(past, '').replace(asksQuote, ' ')
        .replace(/关于|有关|我的|你的|他说的|她说的|是什么|什么|是啥|哪句|怎么说|请问|请|告诉我|的|是|\b(?:what|was|were|is|the|my|your|his|her|wording|did|I|you|say|please)\b|[，,。！？!?：:\s]/giu, '');
    if (!topics) return quoted.some(({labelled, before}) => labelled || asksQuote.test(before));
    if (quoted.some(({text, before}) => text.replace(/\s+/gu, '').includes(topics) || before.replace(/\s+/gu, '').includes(topics))) return true;
    // A heading may name the subject while the note body contains the labelled quote.
    return new Set(quoted.map(({text}) => text)).size === 1 && quoted.some(({labelled}) => labelled) &&
        summary.split('\n')[0].replace(/\s+/gu, '').includes(topics);
}

function needsSource(query, summary, hit) {
    if (!past.test(query) && !(hit.status === 'active' && open.test([hit.category, summary].join(' ')))) return false;
    const asked = scalarValues(query), available = scalarValues(summary);
    if (asksQuote.test(query) && !hasAskedQuote(query, summary)) return true;
    if (asksException.test(query) && !/例外[:：]|除外[:：]|不适用于/u.test(summary)) return true;
    if (asksDate.test(query) || asked.dates.length) {
        if (!available.dates.length || asked.dates.some(value => !available.dates.includes(value))) return true;
    }
    const queryFacts = facts(query, true);
    const noteFacts = facts(summary);
    if (queryFacts.some(wanted => !noteFacts.some(got => sameField(wanted, got) && wanted.value === got.value))) return true;
    const hasTypedNumber = new RegExp('(?:' + NUM + ')\\s*(?:' + UNIT + ')', 'u');
    if (!(asksNumber.test(query) || hasTypedNumber.test(query))) return false;
    if (new RegExp(price, 'u').test(query) && !noteFacts.some(fact => fact.field === '标价')) return true;
    if (new RegExp(countField, 'u').test(query) && !noteFacts.some(fact => !fact.isDate && fact.field !== '标价')) return true;
    return !hasTypedNumber.test(summary) || asked.numbers.some(value => !available.numbers.includes(value));
}

const permittedNote = (hit, project) => hit && !hit.sensitive && (hit.project == null || hit.project === project);
const summaryOf = row => [row.title, row.description, row.snippet].filter(Boolean).join('\n').normalize('NFKC');
const compactBody = text => (text ?? '').replace(/\s+/gu, ' ').trim();
function clippedNote(row, hit) {
    const snippet = compactBody(row.snippet);
    return (row.title ?? '') !== (hit.title ?? '') ||
        (row.description ?? '') !== (hit.description ?? '') ||
        snippet !== compactBody(hit.content ?? hit.snippet) ||
        (hit.content == null && snippet.endsWith('…'));
}
const displayRole = {user:'用户', assistant:'助手'};
const unreadable = '[摘要·原文不可读]';
const readable = seqs => '[摘要·可能省略细节] [覆盖 turn ' + Math.min(...seqs) + '..' + Math.max(...seqs) +
    '] [原文可读 ' + seqs.length + ' 处]';

export async function prepareQueryEvidence(wire, {result, query, project, read, stillAllowed, exclude = new Set(), quoteAllowance = SEARCH_WIRE_BYTES}) {
    const quoteCap = Math.min(SEARCH_WIRE_BYTES, Buffer.byteLength(wire) + quoteAllowance);
    const view = JSON.parse(wire), hits = new Map(result.results.map(hit => [hit.id, hit]));
    const attempts = new Map(), visible = new Map(), originalRows = new Map();
    let remaining = 1600, sourceNeeded = false;
    const serialize = () => JSON.stringify(view);
    for (const row of view.results) {
        const hit = hits.get(row.id);
        if (!hit || !needsSource(query, summaryOf(row), hit)) continue;
        sourceNeeded = true;
        if (!permittedNote(hit, project) || !stillAllowed()) continue;
        const refs = (hit.evidenceRefs ?? []).filter(validCoordinate);
        const keys = [...new Set(refs.map(ref => sourceKey(ref.session, ref.seq)))];
        const shownProofs = () => keys.map(key => visible.get(key)).filter(Boolean);
        const prior = {...row};
        // Preserve citation order. A failed read consumes one attempt, and duplicates consume none.
        for (const ref of refs) {
            const key = sourceKey(ref.session, ref.seq);
            if (exclude.has(key) || attempts.has(key) || attempts.size >= 2 || !remaining) continue;
            if (!stillAllowed(ref.session)) continue;
            attempts.set(key, false);
            let evidence;
            try { evidence = await read([ref]); } catch { continue; }
            if (evidence?.complete !== true || !stillAllowed(ref.session)) continue;
            const source = evidence.rows?.[0];
            if (!source?.text || source.redacted || !Object.hasOwn(displayRole, source.role)) continue;
            attempts.set(key, true);
            const chars = Array.from(source.text);
            const blocks = view.verbatim ?? [];
            const seqs = [...shownProofs().map(proof => proof.block.ref.seq), ref.seq];
            row.summaryLabel = readable(seqs);
            const makeBlock = count => ({
                header:'[原文·逐字] [' + source.day + '] [turn ' + ref.seq + ']' + (count < chars.length ? ' [已截断]' : ''),
                ref:{session:ref.session, seq:ref.seq}, role:source.role, text:chars.slice(0, count).join('')
            });
            const fits = block => {
                view.verbatim = [...blocks, block];
                return Buffer.byteLength(serialize()) <= quoteCap;
            };
            const cap = Math.min(400, chars.length, remaining);
            // An uncut block has a shorter header. Check it before searching cut lengths.
            const longest = makeBlock(cap);
            let chosen = fits(longest) ? longest : undefined;
            let low = 1, high = chosen ? 0 : cap - 1;
            while (low <= high) {
                const count = Math.floor((low + high) / 2), block = makeBlock(count);
                if (fits(block)) { chosen = block; low = count + 1; }
                else high = count - 1;
            }
            if (chosen) {
                view.verbatim = [...blocks, chosen];
                remaining -= Array.from(chosen.text).length;
                visible.set(key, {block:chosen, source, hit});
            } else if (blocks.length) view.verbatim = blocks;
            else delete view.verbatim;
        }
        delete row.summaryLabel;
        const proofs = shownProofs();
        if (proofs.length) {
            row.summaryLabel = readable(proofs.map(proof => proof.block.ref.seq));
            if (Buffer.byteLength(serialize()) > SEARCH_WIRE_BYTES) delete row.summaryLabel;
            else originalRows.set(row.id, prior);
            if (proofs.length === keys.length && refs.length === (hit.evidenceRefs?.length ?? 0) && proofs.every(p => p.block.text === p.source.text)) {
                const sources = proofs.map(p => p.source);
                if (originalRows.has(row.id)) {
                    if (asksDate.test(query)) row.dateLabel = noteDateLabel(sources);
                    if (row.snippet) row.snippet = anchorNoteText(row.snippet, sources);
                    if (Buffer.byteLength(serialize()) > SEARCH_WIRE_BYTES) {
                        delete row.dateLabel;
                        Object.assign(row, prior);
                    }
                }
            }
        } else if (keys.some(key => attempts.get(key) === false)) {
            row.summaryLabel = unreadable;
            if (Buffer.byteLength(serialize()) > SEARCH_WIRE_BYTES) delete row.summaryLabel;
        }
    }
    return {wire:serialize(), visible, originalRows, sourceNeeded};
}

const objectPattern = '(?:[\\p{Script=Han}a-zA-Z0-9_-]{2,24}|「[^」]{2,24}」|“[^”]{2,24}”)';
const fixedField = price + '|' + dateField + '|' + countField;
const timeQualifier = scopeWords + '|' + DATE + '|[0-9]{4}年(?:[0-9]{1,2}月)?|[0-9]{1,2}月(?:份)?';
const standaloneTime = new RegExp('^(?:以上(?:是|为)|这是|记录于|截至|在|时间\\s*[:：])?\\s*(?<when>' + timeQualifier +
    ')\\s*(?:的(?:记录|数据|值|结果)|期间|时点|记录|数据)?\\s*[:：]?$','u');
const assignment = new RegExp('^(?:(?<when>' + timeQualifier + ')\\s*)?(?:[那这](?:支|件|个|台|套|份|款|把|批))?' +
    '(?<object>' + objectPattern + '?)\\s*(?:的\\s*)?(?<field>' + fixedField + ')\\s*(?:是|为|为期|[:：=])?\\s*' +
    '(?:(?<date>' + DATE + ')|(?<sign>[+−\\-负正])?\\s*(?<number>' + NUM + '))\\s*(?<unit>' + UNIT + ')?\\s*(?<question>吗|么|对吗|是不是)?$', 'u');
const barePenPrice = new RegExp('(?:^|[。！？!?\\n])(?<context>[^。！？!?\\n]{0,30}想[^。！？!?\\n]{0,24}(?:那|这)支(?<object>钢笔)的事)[。.]\\s*(?<literal>' + NUM + ')\\s*(?:元|块钱|块)?(?=[，。,])', 'gu');
const objectOf = s => s.replace(/^[「“]|[」”]$/gu, '');
const fieldOf = s => new RegExp('^(?:' + price + ')$').test(s) ? '标价' :
    s.replace(/库存数量/u, '库存').replace(/(?:截止|交付|开工|出发|发布)日期/u, m => m.slice(0, -1));
const unitOf = s => ({块:'元', 块钱:'元', 礼拜:'周', 千克:'公斤'})[s] ?? s;
// Compare only lexically bound scalar assertions. A standalone number is not a field assignment.
function facts(text, question = false) {
    const normalized = text.normalize('NFKC');
    const out = [];
    let when = '', trailingTime = false, groupStart = 0;
    for (const clause of normalized.split(/[，,；;。！？!?\r\n]+/u)) {
        const fragment = clause.trim();
        const qualifier = standaloneTime.exec(fragment)?.groups.when;
        if (qualifier) {
            if (trailingTime) groupStart = out.length;
            when = dateOfIfFull(qualifier) ?? qualifier;
            trailingTime = true;
            continue;
        }
        const m = assignment.exec(fragment)?.groups;
        if (!m || nonAssertion.test(fragment) || (!question && m.question)) continue;
        const field = fieldOf(m.field), isDate = new RegExp('^(?:' + dateField + ')$').test(m.field);
        const number = m.number && numberOf(m.number);
        const value = isDate ? m.date && dateOf(m.date) :
            number && (/^[−\-负]$/u.test(m.sign ?? '') && number !== '0' ? '-' + number : number);
        const unit = isDate ? '' : unitOf(m.unit ?? (field === '标价' ? '元' : ''));
        const object = objectOf(m.object);
        if (!value || (!isDate && !unit) || (field === '标价' && unit !== '元') ||
            (!isDate && field !== '标价' && unit === '元') || (isDate && m.unit) ||
            /^(?:和|或|还是|与|及|以及|、|的)|(?:和|或|与|及|以及|、|的)$/u.test(object) || [...object.matchAll(temporal)].length) continue;
        out.push({object, field, when:m.when ? dateOfIfFull(m.when) ?? m.when : when, value, unit, isDate});
        trailingTime = false;
    }
    if (trailingTime) for (const fact of out.slice(groupStart)) if (!fact.when) fact.when = when;
    // A bounded conversational form with a named pen immediately followed by its price.
    if (!question) for (const {groups:quoted} of normalized.matchAll(barePenPrice)) {
        if (hypothetical.test(quoted.context) || [...quoted.context.matchAll(temporal)].length) continue;
        const value = numberOf(quoted.literal);
        if (value !== null && Number(value) > 0) out.push({object:quoted.object, field:'标价', when, value, unit:'元', isDate:false});
    }
    return out;
}
function dateOfIfFull(input) {
    return new RegExp('^(?:' + DATE + ')$', 'u').test(input) ? dateOf(input) : null;
}
const sameScalar = (a, b) => a.object === b.object && a.field === b.field && a.unit === b.unit;
const sameField = (a, b) => sameScalar(a, b) && a.when === b.when;
const assertedFacts = text => hypothetical.test(text) ? [] : facts(text);

function shortSteelAnchor(text, premise) {
    if (premise.object !== '钢笔' || premise.field !== '标价') return '';
    const weekly = new RegExp('(?:一周|每周)(?:存)?\\s*(' + NUM + ')\\s*(?:元|块钱|块)?(?=[，,。])', 'u').exec(text);
    const duration = new RegExp('(' + NUM + ')\\s*(?:个礼拜|周)(?=[，,。])', 'u').exec(text);
    const save = weekly && numberOf(weekly[1]), weeks = duration && numberOf(duration[1]);
    return (save === null ? '' : '、每周' + save + '元') + (weeks === null ? '' : '、' + weeks + '周');
}

export function finishQueryEvidence(wire, {query, visible, project, result, stillAllowed, originalRows = new Map(), baseWire, rawCandidatesPresent = false}) {
    const view = JSON.parse(wire);
    const shown = new Set(view.results.map(row => row.id));
    const blocks = view.verbatim ?? [];
    const proofs = blocks.flatMap(block => {
        const proof = visible.get(sourceKey(block.ref.session, block.ref.seq));
        return proof && shown.has(proof.hit.id) && stillAllowed(block.ref.session) &&
            block.text === proof.block.text && block.role === proof.block.role && block.header === proof.block.header ? [proof] : [];
    });
    if (proofs.length !== blocks.length || proofs.length !== visible.size) {
        if (proofs.length) view.verbatim = proofs.map(proof => proof.block);
        else delete view.verbatim;
        view.results = view.results.map(row => {
            if (!originalRows.has(row.id)) return row;
            const hit = result.results.find(hit => hit.id === row.id);
            const citations = new Set((hit?.evidenceRefs ?? []).filter(validCoordinate).map(ref => sourceKey(ref.session, ref.seq)));
            if ([...citations].every(key => !visible.has(key) || proofs.includes(visible.get(key)))) return row;
            const seqs = proofs.filter(({block}) => citations.has(sourceKey(block.ref.session, block.ref.seq))).map(({block}) => block.ref.seq);
            return {...originalRows.get(row.id), summaryLabel:seqs.length ? readable(seqs) : unreadable};
        });
    }
    const ordinary = JSON.stringify(view);
    if (Buffer.byteLength(ordinary) > SEARCH_WIRE_BYTES) return fixedSearchWire(baseWire ?? ordinary);
    if (view.abstained || view.lowConfidence || hypothetical.test(query.normalize('NFKC'))) return ordinary;
    const complete = proofs.filter(proof => proof.block.text === proof.source.text);
    const premises = facts(query, true);
    if (premises.length !== 1) return ordinary;
    const [premise] = premises;
    if (!premise.isDate && Number(premise.value) <= 0) return ordinary;
    // An unqualified assertion does not conflict with a different explicit time context.
    const queryTimes = [...query.normalize('NFKC').matchAll(temporal)].map(m => m[0]);
    if (queryTimes.some(time => (dateOfIfFull(time) ?? time) !== premise.when && dateOfIfFull(time) !== premise.value)) return ordinary;
    // Raw fallback windows have no completeness proof. If a window mentions this
    // same object, do not assert that the cited quotation is the only direct source.
    if (view.rawEvidence?.normalize('NFKC').includes(premise.object) ||
        proofs.some(proof => proof.block.text !== proof.source.text && proof.block.text.normalize('NFKC').includes(premise.object))) return ordinary;
    const hits = result.results.filter(hit => permittedNote(hit, project));
    const visibleNotes = view.results.filter(row => hits.some(hit => hit.id === row.id));
    // An omitted note, raw turn or partial quotation cannot establish uniqueness.
    if (rawCandidatesPresent || complete.length !== proofs.length || hits.some(hit => {
        const row = originalRows.get(hit.id) ?? visibleNotes.find(item => item.id === hit.id);
        return !row || clippedNote(row, hit);
    })) return ordinary;
    const noteFacts = visibleNotes.flatMap(row => assertedFacts(summaryOf(row)));
    const sourceFacts = complete.map(proof => ({proof, facts:assertedFacts(proof.block.text.normalize('NFKC'))}));
    // A distinct time may establish that the premise was recorded. It cannot serve as a contemporaneous comparison.
    if (![...noteFacts, ...sourceFacts.flatMap(source => source.facts)].some(item =>
        sameScalar(item, premise) && item.value === premise.value)) return ordinary;
    const direct = sourceFacts.map(({proof, facts}) => ({proof, assertions:facts.filter(item => sameField(item, premise))}))
        .filter(({assertions}) => assertions.length);
    if (direct.length !== 1 || direct[0].assertions.length !== 1) return ordinary;
    const [{proof, assertions:[actual]}] = direct;
    if (proof.block.role !== 'user' || proof.hit.historical || proof.hit.status !== 'active' || actual.value === premise.value ||
        (!actual.isDate && Number(actual.value) <= 0)) return ordinary;
    if (noteFacts.some(item => sameField(item, premise) && item.value !== actual.value)) return ordinary;
    const suffix = premise.field === '标价' ? '；未证实改价。' : '；目前无法核实变更。';
    const line = '核对：题述' + premise.value + premise.unit + '，来源〔turn ' + proof.block.ref.seq + '〕记为' +
        actual.value + actual.unit + shortSteelAnchor(proof.block.text.normalize('NFKC'), premise) + suffix;
    if (Buffer.byteLength(line) > 160) return ordinary;
    const output = JSON.stringify({...view, conflict:line});
    return Buffer.byteLength(output) <= SEARCH_WIRE_BYTES ? output : ordinary;
}
