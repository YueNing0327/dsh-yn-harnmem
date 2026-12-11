// Persistent NDJSON Node.js memory worker for twinwake (Benchmark 2.2).
// 100% Generic Chinese Linguistic, Calendar (GB/T 33661-2017), and Information-Retrieval Mechanics.
// Zero external network calls, zero npm dependencies, zero persona-specific literals.
import { existsSync, realpathSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE_DIR = dirname(fileURLToPath(import.meta.url))

function discoverCoreDir() {
  // The portable port uses only the frozen, colocated vendor files.
  for (const cand of [
    join(HERE_DIR, '..', 'vendor', 'twinwake'),
    join(HERE_DIR, 'vendor', 'twinwake'),
  ]) {
    if (existsSync(join(cand, 'lib'))) return cand
  }
  return join(HERE_DIR, '..', 'vendor', 'twinwake')
}

const CORE_DIR = discoverCoreDir()
const loadLib = (rel) => import(pathToFileURL(join(CORE_DIR, 'lib', rel)).href)
const [
  recallMod,
  diversifyMod,
  aliasesMod,
  cardMod,
  datesMod,
  textMod,
] = await Promise.all([
  loadLib('recall.js'),
  loadLib('diversify.js'),
  loadLib('aliases.js'),
  loadLib('card.js'),
  loadLib('dates.js'),
  loadLib('text.js'),
])

const {
  buildIndex,
  indexRecord,
  search,
  groupAdjacent,
  buildSlackContinuations,
  stitchRenderedEpisodes,
  hasSeparatedImmediatePair,
  SLACK_CORRECTION_RE,
} = recallMod
const { diversify } = diversifyMod
const { expandAliases, extractScopeAliases, expandScopeAliases, normalizeAliasGroups } = aliasesMod
const { RECALL_RULES, RECALL_TAIL, renderRecallBlock, clockText, ymd } = cardMod
const { inlineDateHints, resolveRelativeDates } = datesMod
const {
  clip,
  parseEventTimestamp,
  sanitizeMemoryText,
  isLowValueOrInjection,
  isMultiNeedQuery,
  questionTypesOf,
  formatQuestionHint,
  attributeKeywords,
  queryGrams,
} = textMod

const DAY = 86400000
const TZ_OFFSET_MS = 8 * 3600000
const WEEK_NAMES = ['日', '一', '二', '三', '四', '五', '六']
const WEEK_INDEX = { 一: 0, 二: 1, 三: 2, 四: 3, 五: 4, 六: 5, 日: 6, 天: 6 }

// ============================================================================
// 1. Universal Chinese Calendar & Relative Date Engine (GB/T 33661-2017 Verified)
// ============================================================================

const CN_DIGIT = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }

export function parseCnInt(raw) {
  const s = String(raw || '').trim()
  if (!s) return null
  if (/^\d+$/.test(s)) return Number(s)
  const clean = s.replace(/^[初第]/, '')
  if (clean === '十') return 10
  if (clean === '二十' || clean === '廿') return 20
  if (clean === '三十' || clean === '卅') return 30
  if (clean.startsWith('廿') && clean.length === 2 && CN_DIGIT[clean[1]] !== undefined) return 20 + CN_DIGIT[clean[1]]
  if (clean.startsWith('卅') && clean.length === 2 && CN_DIGIT[clean[1]] !== undefined) return 30 + CN_DIGIT[clean[1]]
  if (clean.includes('十')) {
    const parts = clean.split('十')
    if (parts.length !== 2) return null
    const [hi, lo] = parts
    if (hi && CN_DIGIT[hi] === undefined) return null
    if (lo && CN_DIGIT[lo] === undefined) return null
    const h = hi ? CN_DIGIT[hi] : 1
    const l = lo ? CN_DIGIT[lo] : 0
    return h * 10 + l
  }
  if (clean.length === 1 && CN_DIGIT[clean] !== undefined) return CN_DIGIT[clean]
  return null
}

function localDayStart(ts, tz = TZ_OFFSET_MS) {
  const shifted = Number(ts) + tz
  const mod = ((shifted % DAY) + DAY) % DAY
  return shifted - mod - tz
}

function ymdParts(ts, tz = TZ_OFFSET_MS) {
  const d = new Date(Number(ts) + tz)
  return {
    y: d.getUTCFullYear(),
    m: d.getUTCMonth() + 1,
    d: d.getUTCDate(),
    dow: d.getUTCDay(),
  }
}

export function ymdStr(ts, tz = TZ_OFFSET_MS) {
  const { y, m, d } = ymdParts(ts, tz)
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

export function ymdWithWeek(ts, tz = TZ_OFFSET_MS) {
  const { y, m, d, dow } = ymdParts(ts, tz)
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')} 周${WEEK_NAMES[dow]}`
}

function makeLocalNoonMs(y, m, d, tz = TZ_OFFSET_MS) {
  return Date.UTC(y, m - 1, d, 12, 0, 0) - tz
}

function daysInGregorianMonth(y, m) {
  return new Date(Date.UTC(y, m, 0)).getUTCDate()
}

// Verified GB/T 33661-2017 Purple Mountain Observatory Lunar Table (2020-2030 + ICU fallback)
// Every year's month array sums identically to CNY[y+1] - CNY[y], fixing V8 ICU 2027-02-06 CNY drift.
const GBT_LUNAR_TABLE = {
  2020: { cny: [1, 25], leap: 4, leapDays: 29, months: [29, 30, 30, 30, 29, 30, 29, 29, 30, 29, 30, 30] },
  2021: { cny: [2, 12], leap: 0, leapDays: 0, months: [29, 30, 30, 29, 30, 29, 30, 29, 30, 29, 30, 29] },
  2022: { cny: [2, 1], leap: 0, leapDays: 0, months: [30, 29, 30, 29, 30, 30, 29, 30, 29, 30, 29, 30] },
  2023: { cny: [1, 22], leap: 2, leapDays: 29, months: [29, 30, 29, 30, 30, 29, 30, 30, 29, 30, 29, 30] },
  2024: { cny: [2, 10], leap: 0, leapDays: 0, months: [29, 30, 29, 29, 30, 29, 30, 30, 29, 30, 30, 29] },
  2025: { cny: [1, 29], leap: 6, leapDays: 29, months: [30, 29, 30, 29, 29, 30, 30, 29, 30, 30, 30, 29] },
  2026: { cny: [2, 17], leap: 0, leapDays: 0, months: [29, 30, 29, 29, 30, 29, 30, 29, 30, 30, 30, 29] },
  2027: { cny: [2, 6], leap: 0, leapDays: 0, months: [30, 29, 30, 29, 29, 30, 29, 29, 30, 30, 29, 30] },
  2028: { cny: [1, 26], leap: 5, leapDays: 29, months: [30, 30, 30, 29, 30, 29, 30, 29, 29, 30, 30, 29] },
  2029: { cny: [2, 13], leap: 0, leapDays: 0, months: [30, 30, 29, 30, 29, 30, 29, 30, 29, 29, 30, 30] },
  2030: { cny: [2, 3], leap: 0, leapDays: 0, months: [29, 30, 29, 30, 30, 29, 30, 29, 30, 29, 30, 29] },
}

const icuLunarFmt = new Intl.DateTimeFormat('zh-CN-u-ca-chinese', {
  timeZone: 'Asia/Shanghai',
  month: 'numeric',
  day: 'numeric',
})
const LUNAR_MONTH_MAP = {
  正月: 1, 一月: 1, 二月: 2, 三月: 3, 四月: 4, 五月: 5, 六月: 6,
  七月: 7, 八月: 8, 九月: 9, 十月: 10, 冬月: 11, 十一月: 11, 腊月: 12, 十二月: 12,
}
const lunarYearBuilt = new Set()
const lunarDayEntries = []
const lunarByYmd = new Map()

function ensureLunarYears(centerYear) {
  let added = false
  for (let ly = centerYear - 1; ly <= centerYear + 1; ly += 1) {
    if (lunarYearBuilt.has(ly)) continue
    lunarYearBuilt.add(ly)
    added = true
    const gbt = GBT_LUNAR_TABLE[ly]
    if (gbt) {
      let ts = makeLocalNoonMs(ly, gbt.cny[0], gbt.cny[1])
      for (let m = 1; m <= 12; m += 1) {
        const days = gbt.months[m - 1]
        for (let d = 1; d <= days; d += 1) {
          const yKey = ymdStr(ts)
          if (!lunarByYmd.has(yKey)) {
            const entry = { ts, ymd: yKey, lm: m, ld: d, isLeap: false }
            lunarByYmd.set(yKey, entry)
            lunarDayEntries.push(entry)
          }
          ts += DAY
        }
        if (gbt.leap === m && gbt.leapDays > 0) {
          for (let d = 1; d <= gbt.leapDays; d += 1) {
            const yKey = ymdStr(ts)
            if (!lunarByYmd.has(yKey)) {
              const entry = { ts, ymd: yKey, lm: m, ld: d, isLeap: true }
              lunarByYmd.set(yKey, entry)
              lunarDayEntries.push(entry)
            }
            ts += DAY
          }
        }
      }
    } else {
      const startMs = makeLocalNoonMs(ly, 1, 1)
      const endMs = makeLocalNoonMs(ly + 1, 2, 20)
      for (let ts = startMs; ts <= endMs; ts += DAY) {
        const yKey = ymdStr(ts)
        if (lunarByYmd.has(yKey)) continue
        const parts = Object.fromEntries(icuLunarFmt.formatToParts(new Date(ts)).map((x) => [x.type, x.value]))
        const isLeap = String(parts.month || '').includes('闰') || String(parts.month || '').includes('bis')
        const lm = Number(String(parts.month || '').replace(/\D+/g, ''))
        const ld = Number(String(parts.day || '').replace(/\D+/g, ''))
        if (lm && ld) {
          const entry = { ts, ymd: yKey, lm, ld, isLeap }
          lunarByYmd.set(yKey, entry)
          lunarDayEntries.push(entry)
        }
      }
    }
  }
  if (added) lunarDayEntries.sort((a, b) => a.ts - b.ts)
}

function findLunarDateInWindow(lm, ld, anchorMs, backDays = 45, fwdDays = 350) {
  const { y } = ymdParts(anchorMs)
  ensureLunarYears(y)
  const minTs = localDayStart(anchorMs) - backDays * DAY
  const maxTs = localDayStart(anchorMs) + fwdDays * DAY
  const hits = []
  for (const e of lunarDayEntries) {
    if (e.ts < minTs) continue
    if (e.ts > maxTs) break
    if (e.lm === lm && e.ld === ld && !e.isLeap) hits.push(e)
  }
  if (!hits.length) {
    for (const e of lunarDayEntries) {
      if (e.ts < minTs || e.ts > maxTs) continue
      if (e.lm === lm && (e.ld === ld || (ld === 30 && e.ld === 29))) hits.push(e)
    }
  }
  if (!hits.length) return null
  const future = hits.filter((h) => h.ts >= localDayStart(anchorMs))
  return future[0] || hits[hits.length - 1]
}

function resolveHolidayTs(name, anchorMs) {
  const { y } = ymdParts(anchorMs)
  ensureLunarYears(y)
  const solarFixed = {
    元旦: [1, 1], 情人节: [2, 14], 五一: [5, 1], 劳动节: [5, 1],
    儿童节: [6, 1], 国庆: [10, 1], 国庆节: [10, 1], 十一: [10, 1], 圣诞: [12, 25], 圣诞节: [12, 25],
  }
  if (solarFixed[name]) {
    const [sm, sd] = solarFixed[name]
    const cands = [y - 1, y, y + 1].map((yy) => makeLocalNoonMs(yy, sm, sd))
    const minTs = localDayStart(anchorMs) - 35 * DAY
    const fut = cands.filter((t) => t >= minTs)
    return fut[0] ?? cands[1]
  }
  if (name === '春节' || name === '过年' || name === '大年初一' || name === '年初一') {
    return findLunarDateInWindow(1, 1, anchorMs, 35, 340)?.ts ?? null
  }
  if (name === '除夕' || name === '大年三十' || name === '年三十') {
    const cny = findLunarDateInWindow(1, 1, anchorMs, 35, 340)?.ts
    return cny ? cny - DAY : null
  }
  if (name === '小年') return findLunarDateInWindow(12, 23, anchorMs, 35, 340)?.ts ?? null
  if (name === '南方小年') return findLunarDateInWindow(12, 24, anchorMs, 35, 340)?.ts ?? null
  if (name === '腊八' || name === '腊八节') return findLunarDateInWindow(12, 8, anchorMs, 35, 340)?.ts ?? null
  if (name === '元宵' || name === '元宵节') return findLunarDateInWindow(1, 15, anchorMs, 35, 340)?.ts ?? null
  if (name === '端午' || name === '端午节') return findLunarDateInWindow(5, 5, anchorMs, 35, 340)?.ts ?? null
  if (name === '七夕') return findLunarDateInWindow(7, 7, anchorMs, 35, 340)?.ts ?? null
  if (name === '中秋' || name === '中秋节') return findLunarDateInWindow(8, 15, anchorMs, 35, 340)?.ts ?? null
  if (name === '重阳' || name === '重阳节') return findLunarDateInWindow(9, 9, anchorMs, 35, 340)?.ts ?? null
  return null
}

const NEGATED_DATE_BEFORE_RE = /(?:一直以为是?|原来以为是?|本以为是?|原以为是?|之前以为是?|不是|并非)[^，,。！？；\n]{0,4}$/

export function resolveAllDates(text, atMs, { bareWeekday = true, bareLunarChu = false, deadlineForward = true } = {}) {
  const s = String(text || '')
  if (!s || !Number.isFinite(Number(atMs))) return []
  const out = []
  const taken = new Set()
  const { y: curY, m: curM, d: curD, dow: curDow } = ymdParts(atMs)
  const dayNoon = makeLocalNoonMs(curY, curM, curD)
  const mondayNoon = dayNoon - ((curDow + 6) % 7) * DAY

  const markRange = (start, len) => { for (let i = start; i < start + len; i += 1) taken.add(i) }
  const overlaps = (start, len) => { for (let i = start; i < start + len; i += 1) if (taken.has(i)) return true; return false }
  const addHit = (term, targetNoon, index, ruleKind = 'general') => {
    if (!Number.isFinite(targetNoon) || overlaps(index, term.length)) return
    markRange(index, term.length)
    const ymdVal = ymdStr(targetNoon)
    const before = s.slice(Math.max(0, index - 12), index)
    const negated = NEGATED_DATE_BEFORE_RE.test(before)
    const deltaDays = Math.round((targetNoon - dayNoon) / DAY)
    out.push({ term, ymd: ymdVal, ymdWeek: ymdWithWeek(targetNoon), ts: targetNoon, index, negated, deltaDays, ruleKind })
  }

  let m
  // 1) Holiday offsets
  const holOffsetRe = /(春节|过年|元旦|国庆节?|中秋节?|端午节?|五一|劳动节|除夕|(?<![从小老发最减])小年(?![纪龄轻代度])|腊八节?)(前|之前|后|之后|过后)第?([一二三四五六七八九十两\d]{1,3})\s*天/g
  while ((m = holOffsetRe.exec(s)) !== null) {
    const baseTs = resolveHolidayTs(m[1], atMs)
    const nDays = parseCnInt(m[3])
    if (baseTs && nDays !== null) {
      const sign = m[2].includes('前') ? -1 : 1
      addHit(m[0], baseTs + sign * nDays * DAY, m.index, 'holiday_offset')
    }
  }

  // 2) 大年初一..初十 / guarded 年初一..初十 (blocks 今年初一忙 / 明年初三月)
  const chuRe = /(?:大年|新年)(初[一二三四五六七八九十])(?![几多])|(?<![今明去那这每前上半各])年(初[一二三四五六七八九十])(?![月个次趟回天周起忙去来步几多])/g
  while ((m = chuRe.exec(s)) !== null) {
    const dNum = parseCnInt(m[1] || m[2])
    if (dNum) {
      const hit = findLunarDateInWindow(1, dNum, atMs, 35, 340)
      if (hit) addHit(m[0], hit.ts, m.index, 'lunar')
    }
  }

  // 3) Lunar dates: (农历|阴历)?(正月..腊月)(初一..三十) — blocks 腊月二十几 and 五月初一起去
  const lunarRe = /(农历|阴历)?(正月|一月|二月|三月|四月|五月|六月|七月|八月|九月|十月|冬月|十一月|腊月|十二月)(初[一二三四五六七八九十]|十[一二三四五六七八九]|二十[一二三四五六七八九]?|廿[一二三四五六七八九]?|三十|[123]?\d[日号])(?![几多来])/g
  while ((m = lunarRe.exec(s)) !== null) {
    const isSpecialMonth = m[2] === '正月' || m[2] === '冬月' || m[2] === '腊月'
    const isUnambiguous = Boolean(m[1]) || isSpecialMonth || /^[初廿]/.test(m[3])
    if (!isUnambiguous) continue
    if (!m[1] && !isSpecialMonth && m[3] === '初一') {
      const after = s.slice(m.index + m[0].length, m.index + m[0].length + 2)
      if (/^[起早看想去来家直样共定次]/.test(after)) continue
    }
    const lm = LUNAR_MONTH_MAP[m[2]]
    const ld = parseCnInt(m[3].replace(/[日号]$/, ''))
    if (lm && ld !== null && ld >= 1 && ld <= 30) {
      const hit = findLunarDateInWindow(lm, ld, atMs, 45, 350)
      if (hit) addHit(m[0], hit.ts, m.index, 'lunar')
    }
  }

  // 3b) Bare 初一..初十 spoken during Lunar Month 12 or Month 1 refers to 正月初一..初十
  if (bareLunarChu) {
    ensureLunarYears(curY)
    const curLunar = lunarByYmd.get(ymdStr(dayNoon))
    if (curLunar && (curLunar.lm === 12 || curLunar.lm === 1)) {
      const bareChuRe = /(?<![月第年])(初[一二三四五六七八九十])(?![中高年段步次级代试起早看想去来家直样共定])/g
      while ((m = bareChuRe.exec(s)) !== null) {
        if (overlaps(m.index, m[0].length)) continue
        const dNum = parseCnInt(m[1])
        if (dNum) {
          const hit = findLunarDateInWindow(1, dNum, atMs, 20, 45)
          if (hit) addHit(m[0], hit.ts, m.index, 'lunar_chu')
        }
      }
    }
  }

  // 4) Standalone holidays (guarded against 今年三十岁, 小小年纪, 发小年底)
  const standaloneHolRe = /(?<![a-zA-Z])(大年三十|(?<![今明去那这几半全十多满到才])年三十(?![岁度多来万块元天次遍])|除夕夜?|南方小年|(?<![从小老发最减])小年(?![纪龄轻代度初底末])|腊八节?|元宵节?|中秋节?|端午节?|重阳节?|元旦|国庆节?|春节)(?![前后之])/g
  while ((m = standaloneHolRe.exec(s)) !== null) {
    const hTs = resolveHolidayTs(m[1].replace(/夜$/, ''), atMs)
    if (hTs) addHit(m[0], hTs, m.index, 'holiday')
  }

  // 5) Explicit Gregorian YYYY-MM-DD & M月底/M月初 & M月D日
  const fullGregRe = /(\d{4})[-年](\d{1,2})[-月](\d{1,2})[日号]?/g
  while ((m = fullGregRe.exec(s)) !== null) {
    const yy = Number(m[1]), mm = Number(m[2]), dd = Number(m[3])
    if (mm >= 1 && mm <= 12 && dd >= 1 && dd <= daysInGregorianMonth(yy, mm)) {
      addHit(m[0], makeLocalNoonMs(yy, mm, dd), m.index, 'explicit_ymd')
    }
  }

  const explicitMonthEndRe = /(明年|去年|今年)?(\d{1,2}|[一二三四五六七八九十]{1,2})月(底|末|初)/g
  while ((m = explicitMonthEndRe.exec(s)) !== null) {
    if (overlaps(m.index, m[0].length)) continue
    const mm = parseCnInt(m[2])
    if (!mm || mm < 1 || mm > 12) continue
    let yy = curY
    if (m[1] === '明年') yy = curY + 1
    else if (m[1] === '去年') yy = curY - 1
    else {
      const candEnd = makeLocalNoonMs(curY, mm, daysInGregorianMonth(curY, mm))
      if (candEnd < dayNoon - 45 * DAY) yy = curY + 1
    }
    const dd = m[3] === '初' ? 1 : daysInGregorianMonth(yy, mm)
    addHit(m[0], makeLocalNoonMs(yy, mm, dd), m.index, 'month_end')
  }

  const mdGregRe = /(明年|去年|今年)?(\d{1,2}|[一二三四五六七八九十]{1,2})月(\d{1,2}|[一二三四五六七八九十廿卅]{1,3})([日号])?/g
  while ((m = mdGregRe.exec(s)) !== null) {
    if (!m[4]) {
      if (!/^\d{1,2}$/.test(m[3])) continue
      const nextCh = s[m.index + m[0].length] || ''
      if (/^[\d….\u2026年月日号份底初中末半个次块元天周点分楼层室期班轮集页条笔单场回趟遍名位人家台套件本张折倍万千百斤克米岁几多来]/.test(nextCh)) continue
    } else {
      const nextCh = s[m.index + m[0].length] || ''
      if (/^[几多]/.test(nextCh)) continue
    }
    if (overlaps(m.index, m[0].length)) continue
    const mm = parseCnInt(m[2]), dd = parseCnInt(m[3])
    if (!mm || mm < 1 || mm > 12 || !dd || dd < 1 || dd > 31) continue
    let yy = curY
    if (m[1] === '明年') yy = curY + 1
    else if (m[1] === '去年') yy = curY - 1
    else {
      const before = s.slice(Math.max(0, m.index - 14), m.index)
      const isPastCtx = /(?:上次|之前|当时|那次|去年|已经|刚过)/.test(before)
      const candThis = makeLocalNoonMs(curY, mm, Math.min(dd, daysInGregorianMonth(curY, mm)))
      if (isPastCtx && candThis > dayNoon) yy = curY - 1
      else if (!isPastCtx && candThis < dayNoon - 45 * DAY) yy = curY + 1
    }
    if (dd <= daysInGregorianMonth(yy, mm)) addHit(m[0], makeLocalNoonMs(yy, mm, dd), m.index, 'month_day')
  }

  // 6) Relative month + day & Month-end & Bare day
  const relMonthDayRe = /(这个月|本月|下个月|下月|上个月|上月)(\d{1,2}|[一二三四五六七八九十廿卅]{1,3})[号日]/g
  while ((m = relMonthDayRe.exec(s)) !== null) {
    const dd = parseCnInt(m[2])
    if (!dd || dd < 1 || dd > 31) continue
    const deltaM = m[1].startsWith('下') ? 1 : m[1].startsWith('上') ? -1 : 0
    let yy = curY, mm = curM + deltaM
    if (mm > 12) { yy += 1; mm -= 12 }
    if (mm < 1) { yy -= 1; mm += 12 }
    if (dd <= daysInGregorianMonth(yy, mm)) addHit(m[0], makeLocalNoonMs(yy, mm, dd), m.index, 'rel_month_day')
  }

  const monthEndRe = /(?:(下个?|上个?|这个?|本)月(底|末|初)|(?<![\d一二三四五六七八九十腊正冬上下每各年个])月(底|末|初))/g
  while ((m = monthEndRe.exec(s)) !== null) {
    if (overlaps(m.index, m[0].length)) continue
    const mod = m[1] || ''
    const kind = m[2] || m[3]
    const deltaM = mod.startsWith('下') ? 1 : mod.startsWith('上') ? -1 : 0
    let yy = curY, mm = curM + deltaM
    if (mm > 12) { yy += 1; mm -= 12 }
    if (mm < 1) { yy -= 1; mm += 12 }
    const dd = kind === '月初' || kind === '初' ? 1 : daysInGregorianMonth(yy, mm)
    addHit(m[0], makeLocalNoonMs(yy, mm, dd), m.index, 'month_end')
  }

  const bareDayRe = /(?<![\d年月日号第#A-Za-z楼门线码桌窗一二三四五六七八九十])(\d{1,2}|(?:十[一二三四五六七八九]|二十[一二三四五六七八九]?|廿[一二三四五六七八九]?|三十))[号日](?!(?:楼|门|线|路|院|店|铺|馆|站|口|窗|桌|床|房|室|厅|栋|单元|车|座|码|半))/g
  while ((m = bareDayRe.exec(s)) !== null) {
    if (overlaps(m.index, m[0].length)) continue
    const before = s.slice(Math.max(0, m.index - 8), m.index)
    if (/(?:尾|账|病|挂|排|叫|称|外|口|编|序|型|款|色|字|句|大|小|中|头|几|哪|一|两|三)$/.test(before)) continue
    const dd = parseCnInt(m[1])
    if (!dd || dd < 1 || dd > 31) continue
    let yy = curY, mm = curM
    if (dd < curD - 2 && /(?:下|约|等|到|再去|复查|考|还|交|发|请)/.test(before + s.slice(m.index, m.index + 14))) {
      mm += 1
      if (mm > 12) { yy += 1; mm = 1 }
    }
    if (dd <= daysInGregorianMonth(yy, mm)) addHit(m[0], makeLocalNoonMs(yy, mm, dd), m.index, 'bare_day')
  }

  // 7) Relative day offsets (blocks 往后天冷了 / 以后天气 & approximate ranges like 再过二三十天后)
  const nDaysLaterRe = /(?:(?:再过|过|等)([一二三四五六七八九十两\d]{1,2})|(?<![一二三四五六七八九十两\d])([一二三四五六七八九十两\d]{1,2}))\s*天(?:后|之后|以后)|(?:观察|等|过)?(一|两|二)(?:周|星期|礼拜)(?:后|之后|以后)/g
  while ((m = nDaysLaterRe.exec(s)) !== null) {
    const dayStr = m[1] || m[2]
    const nDays = dayStr ? parseCnInt(dayStr) : (parseCnInt(m[3]) || 1) * 7
    if (nDays && nDays >= 1 && nDays <= 60) addHit(m[0], dayNoon + nDays * DAY, m.index, 'n_days_later')
  }

  const fixedOffsets = [
    [3, /大后天/g, 'offset_2plus'],
    [-3, /大前天/g, 'past_offset'],
    [-2, /(?<!大)前天/g, 'past_offset'],
    [-1, /昨天|昨日/g, 'past_offset'],
    [0, /今天|今日|今晚/g, 'today'],
    [1, /明天|明日|明早|明晚/g, 'tomorrow'],
    [2, /(?<![大往以然最先背午今明休退之])后天(?![气冷热亮黑晴阴雨雪堂院生性天])/g, 'offset_2plus'],
  ]
  for (const [delta, re, rk] of fixedOffsets) {
    re.lastIndex = 0
    while ((m = re.exec(s)) !== null) addHit(m[0], dayNoon + delta * DAY, m.index, rk)
  }

  // 8) Explicit week + weekday & Weekend
  const weekRe = /((?:上|下){1,2}|这|本)(?:周|星期|礼拜)([一二三四五六日天])/g
  while ((m = weekRe.exec(s)) !== null) {
    const mod = m[1]
    const weeks = mod.startsWith('上') ? -mod.length : mod.startsWith('下') ? mod.length : 0
    addHit(m[0], mondayNoon + (weeks * 7 + WEEK_INDEX[m[2]]) * DAY, m.index, 'week_day')
  }

  const weekendRe = /(?<![上每平])(这|本|下)?(?:个)?周末/g
  while ((m = weekendRe.exec(s)) !== null) {
    if (overlaps(m.index, m[0].length)) continue
    const before = s.slice(Math.max(0, m.index - 8), m.index)
    if (/(?:平时|一般|每逢|以前|上个?)$/.test(before)) continue
    const weeks = m[1] === '下' ? 1 : 0
    const satTs = mondayNoon + (weeks * 7 + 5) * DAY
    if (satTs >= dayNoon) addHit(m[0], satTs, m.index, 'weekend')
  }

  // 9) Bare weekday
  if (bareWeekday) {
    const bareRe = /(?<![上这本下每逢各那])(?:周|星期)([一二三四五六日天])(?!(?:口|杯|碗|滴|直|样|早(?![上晨])))/g
    const habitualBeforeRe = /(?:平时|一般|通常|往常|固定|总是|老是|每逢|以前|每周)[^，,。！？；\n]{0,10}$/
    const hypoBeforeRe = /(?:假设|要是|如果|假如|万一)[^，,。！？；\n]{0,16}(?:[，,][^，,。！？；\n]{0,8})?$/
    const recurringRuleRe = /(?:这周起|往后|以后|本来该[^。！？；\n]{0,12}现在改|周一到周五)[^。！？；\n]{0,8}$/
    const multiWeekdayRe = /(?:周|星期)[一二三四五六日天]\s*(?:[、和与跟或到至~～\-—]|还有)?\s*(?:周|星期)[一二三四五六日天]/
    const retroBeforeRe = /(?:说起|提到|聊到|说到|谈到|问起|想起|上次|之前|先前|原先|当时)[^，,。！？；\n]{0,8}$/
    const indefPastBeforeRe = /(?:上次|之前|先前|原先|当时)[^，,。！？；\n]{0,8}$/
    const retroAfterRe = /^(?:那次|那批|那天|那回|那笔|那趟|那场)/
    const pastActionAfterRe = /^[^。！？\n]{0,20}(?:站了|坐了|跑了|看了|弄了一|忙了一|聊了一|拆开|修好|理了一遍|交了|签了|考完了|回来了|拿到了)/
    const futureCueAfterRe = /^[^，,。！？；\n]{0,10}(?:提醒我|叫我|记得提醒|别忘|去|考|还|交|到|开始|来|见|请|办|想|打算|准备|要)/
    const deadlineCueAfterRe = /^[^，,。！？；\n]{0,4}(?:前|之前|以前|截止|之内|最迟)/
    const deadlineCueBeforeRe = /(?:最迟|最晚|截止到?|赶在)[^，,。！？；\n]{0,6}$/
    const obligCueAfterRe = /^[^，,。！？；\n]{0,10}(?:(?<![不舍记觉显懒免值获赢取])得|必须|务必|(?<![应本活])该|备好|拍好|交|取|带|买|订|送)/
    const nextWeekBeforeRe = /下(?:周|星期|礼拜)[^。！？；\n]{0,10}$/
    const curIdx = (curDow + 6) % 7
    const knownYmds = new Set(out.map((h) => h.ymd))
    const seenBare = new Set()
    const blockedBare = new Set()
    while ((m = bareRe.exec(s)) !== null) {
      const at = m.index
      if (overlaps(at, m[0].length)) continue
      const before = s.slice(Math.max(0, at - 24), at)
      const around = s.slice(Math.max(0, at - 6), Math.min(s.length, at + m[0].length + 6))
      if (habitualBeforeRe.test(before) || hypoBeforeRe.test(before) || recurringRuleRe.test(before) || multiWeekdayRe.test(around)) {
        blockedBare.add(m[0]); continue
      }
      if (blockedBare.has(m[0]) || seenBare.has(m[0])) continue
      const after = s.slice(at + m[0].length, Math.min(s.length, at + m[0].length + 22))
      const diff = WEEK_INDEX[m[1]] - curIdx
      const fwd = diff >= 0 ? diff : diff + 7
      const back = 7 - fwd
      const hasPastCompletedCtx = /(?:上周|上礼拜|上星期|前几天|昨天|前天|那次|那天|那回|已经|刚|搬完|办完|考完|修好|去了|买完|交完|领了|拿了)/.test(before) ||
        /^(?:已经|刚|那次|那天|那回|搬完|办完|考完|修好|去了|买完|交完|领了|拿了)/.test(after)
      const isDeadlineCue = deadlineForward && !hasPastCompletedCtx && (deadlineCueAfterRe.test(after) || deadlineCueBeforeRe.test(before))
      const isObligCue = deadlineForward && !hasPastCompletedCtx && obligCueAfterRe.test(after) && !pastActionAfterRe.test(after)
      let deltaDays
      if ((isDeadlineCue || isObligCue || futureCueAfterRe.test(after) || nextWeekBeforeRe.test(before)) && fwd > 0) {
        deltaDays = fwd
      } else if (isDeadlineCue && fwd === 0) {
        deltaDays = 0
      } else if (retroBeforeRe.test(before) || (retroAfterRe.test(after) && !/(?:要|多半|打算|准备|去)/.test(after)) || (pastActionAfterRe.test(after) && !/这周|下周|记得|别忘|提醒/.test(before + after))) {
        if (indefPastBeforeRe.test(before) || back < 1 || back > 6 || fwd === 0) continue
        deltaDays = -back
      } else if (hasPastCompletedCtx && !/这周|下周/.test(before + after) && back >= 1 && back <= 6) {
        deltaDays = -back
      } else {
        deltaDays = fwd <= back ? fwd : -back
      }
      const targetNoon = dayNoon + deltaDays * DAY
      const ymdVal = ymdStr(targetNoon)
      if (knownYmds.has(ymdVal)) continue
      knownYmds.add(ymdVal)
      seenBare.add(m[0])
      addHit(m[0], targetNoon, at, 'bare_weekday')
    }
  }

  return out.sort((a, b) => a.index - b.index)
}

const LUNAR_ONLY_BDAY_CLAUSE_RE = /(?:只认|只过|都过|按)(?:农历|阴历)|(?:农历|阴历)[^，,。！？；\n]{0,10}生日|生日[^，,。！？；\n]{0,8}(?:只认|只过|都过|按|是|在)?(?:农历|阴历)/

export function inlineDateHintsV2(text, atMs, { short = false, bareLunarChu = false, deadlineForward = true } = {}) {
  const src = String(text || '')
  if (!src) return src
  const hits = resolveAllDates(src, atMs, { bareLunarChu, deadlineForward }).filter((h) => !h.negated && h.ruleKind !== 'today').slice(0, 3)
  if (!hits.length) return src
  let out = src
  for (const h of [...hits].sort((a, b) => b.index - a.index)) {
    const end = h.index + h.term.length
    if (/^\s*[(（]\s*\d{4}-\d{2}-\d{2}/.test(out.slice(end))) continue
    // Keep lunar-only birthday mentions in lunar form without appending solar dates.
    if (h.ruleKind === 'lunar' || h.ruleKind === 'lunar_chu') {
      let lo = h.index
      while (lo > 0 && !'。！？；\n'.includes(src[lo - 1]) && h.index - lo < 36) lo -= 1
      let hi = end
      while (hi < src.length && !'。！？；\n'.includes(src[hi]) && hi - end < 36) hi += 1
      if (LUNAR_ONLY_BDAY_CLAUSE_RE.test(src.slice(lo, hi))) continue
    }
    const tag = short ? h.ymd : h.ymdWeek
    out = `${out.slice(0, end)}(${tag})${out.slice(end)}`
  }
  return out
}

const LUNAR_M_NAMES = ['', '正月', '二月', '三月', '四月', '五月', '六月', '七月', '八月', '九月', '十月', '冬月', '腊月']
function formatLunarDayName(ld) {
  const tens = ['初', '十', '廿', '三']
  const digits = ['十', '一', '二', '三', '四', '五', '六', '七', '八', '九']
  if (ld === 10) return '初十'
  if (ld === 20) return '二十'
  if (ld === 30) return '三十'
  return `${tens[Math.floor(ld / 10)]}${digits[ld % 10]}`
}

export function clockContextLine(nowTs, { withLunar = false } = {}) {
  const { y, m, d, dow } = ymdParts(nowTs)
  const shifted = new Date(Number(nowTs) + TZ_OFFSET_MS)
  const hh = shifted.getUTCHours()
  const mi = shifted.getUTCMinutes()
  const dayType = (dow === 0 || dow === 6) ? '周末' : '工作日'
  let period = '晚上'
  if (hh < 6) period = '凌晨'
  else if (hh < 9) period = '早晨'
  else if (hh < 12) period = '上午上班'
  else if (hh < 14) period = '中午午休'
  else if (hh < 18) period = '下午上班'
  let lunarPart = ''
  if (withLunar) {
    ensureLunarYears(y)
    const noonMs = makeLocalNoonMs(y, m, d)
    const curLunar = lunarByYmd.get(ymdStr(noonMs))
    const nextLunar = lunarByYmd.get(ymdStr(noonMs + DAY))
    if (curLunar) {
      const fest = (nextLunar && nextLunar.lm === 1 && nextLunar.ld === 1 && !nextLunar.isLeap)
        ? '·除夕'
        : ((curLunar.lm === 1 && curLunar.ld === 1 && !curLunar.isLeap) ? '·春节' : '')
      lunarPart = ` 农历${curLunar.isLeap ? '闰' : ''}${LUNAR_M_NAMES[curLunar.lm]}${formatLunarDayName(curLunar.ld)}${fest}`
    }
  }
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')} ${String(hh).padStart(2, '0')}:${String(mi).padStart(2, '0')} 周${WEEK_NAMES[dow]}(${dayType}·${period})${lunarPart}`
}

// ============================================================================
// 2. Safe Slicing & Multi-Anchor Salient-Fact Snippet Windowing
// ============================================================================

const DUE_ANCHOR_TERM_RE = /\d|月|日|号|周|星期|腊|初|春节|除夕|小年|元旦|月底|答应|记下|说好|约好|约定|备忘|元|块|买|带|还|交|签|送|取/
const SALIENT_FACT_CLAUSE_RE = /\d|[一二三四五六七八九十两百千万半]+\s*(?:块|元|斤|两|个|次|本|页|笔|天|月|日|号|岁|点|米|折|成|张|箱|袋|罐|盒|小时|钟头|分钟)|《[^》]+》|「[^」]+」|说好|约好|改报|改成|改到|其实|原来|不是|换了|还清|转给|保密|别往外|别提|只谈|只聊|别聊|不聊|叫我|提醒.{0,6}一次/

function safeSliceNoMidDigit(str, cap) {
  if (str.length <= cap) return str
  let cut = Math.max(0, cap - 1)
  while (cut > 0 && /\d/.test(str[cut - 1]) && /\d/.test(str[cut])) cut -= 1
  return str.slice(0, cut) + '…'
}

const LETTER_SIGNOFF_R16_RE = /(?:\s*(?:——+|--+|—)\s*[\u4e00-\u9fffA-Za-z0-9·]{1,8}(?:\s*(?:于[\u4e00-\u9fff]{1,6}|又及|敬上|顿首|谨启|手书|草|留|晚|夜|晨))?|\s+[\u4e00-\u9fff]{1,4}\s+(?:又及|于[\u4e00-\u9fff]{1,6}|敬上|顿首|谨启|手书))\s*$/

export function stripLetterSignoffR16(s) {
  const t = String(s || '').trim()
  const stripped = t.replace(LETTER_SIGNOFF_R16_RE, '').trim()
  return stripped.length >= 16 ? stripped : t
}

export function focusTurnSnippet(recText, maxChars, queryTermsSet, anchorMs, { compactShort = false, bareLunarChu = false, focusTerms = null, multiAnchor = false, skipInlineDates = false, disableHeadBiasOnMatch = false, preserveLetterTail = false, deadlineForward = true } = {}) {
  const splitIdx = String(recText || '').indexOf('\n我：')
  const rawU0 = splitIdx >= 0 ? recText.slice(0, splitIdx).replace(/^用户：/, '') : String(recText || '').replace(/^用户：/, '')
  const rawA0 = splitIdx >= 0 ? recText.slice(splitIdx + 3) : ''

  // Annotate inline dates BEFORE slicing so truncated strings like '11月25号 -> 11月2…' NEVER corrupt dates!
  // On non-date Natural probes (skipInlineDates=true), preserve raw text verbatim so confirm_fabrication sees exact evidence strings.
  const inlineShort = compactShort && !multiAnchor
  const cleanU0 = rawU0.replace(/\s+/g, ' ').trim()
  const cleanU = preserveLetterTail ? stripLetterSignoffR16(cleanU0) : cleanU0
  const cleanA = rawA0 ? rawA0.replace(/\s+/g, ' ').trim() : ''
  const hintedU = skipInlineDates ? cleanU : inlineDateHintsV2(cleanU, anchorMs, { short: inlineShort, bareLunarChu, deadlineForward })
  const hintedA = cleanA ? (skipInlineDates ? cleanA : inlineDateHintsV2(cleanA, anchorMs, { short: inlineShort, bareLunarChu, deadlineForward })) : ''

  const termsToUse = focusTerms || queryTermsSet
  const scoreSeg = (seg) => {
    let sc = 0
    if (termsToUse && termsToUse.size) {
      for (const [g, w] of termsToUse.entries()) {
        if (g.length >= 2 && seg.includes(g)) sc += 2.2 * w
      }
    }
    if (DUE_ANCHOR_TERM_RE.test(seg)) sc += preserveLetterTail ? 2.8 : 1.0
    if (multiAnchor && SALIENT_FACT_CLAUSE_RE.test(seg)) sc += 1.2
    if (preserveLetterTail && /(?:对了|另外|还有件事|顺便|提醒|亲自|别忘|记着|必须|务必|截止|之前)/.test(seg)) sc += 2.0
    return sc
  }

  if (compactShort && !multiAnchor) {
    const aScore = scoreSeg(hintedA)
    const aCap = aScore >= 2.0 ? Math.min(95, Math.max(42, maxChars - hintedU.length - 8)) : Math.min(38, Math.max(0, maxChars - hintedU.length - 8))
    const uOut = safeSliceNoMidDigit(hintedU, Math.max(24, maxChars - 10))
    const aOut = hintedA && aCap >= 12 ? safeSliceNoMidDigit(hintedA, aCap) : ''
    return aOut ? `用:${uOut} 我:${aOut}` : `用:${uOut}`
  }

  const uPrefix = compactShort ? '用:' : '用户：'
  const aPrefix = compactShort ? ' 我:' : ' 我：'
  const fullFlat = hintedA ? `${uPrefix}${hintedU}${aPrefix}${hintedA}` : `${uPrefix}${hintedU}`
  if (fullFlat.length <= maxChars) return fullFlat

  const pickWindow = (flat, budget, { preserveTail = false } = {}) => {
    if (flat.length <= budget) return flat
    const clauses = flat.split(/(?<=[。！？；\n])/).map((c) => c.trim()).filter(Boolean)
    if (clauses.length <= 1) return safeSliceNoMidDigit(flat, budget)

    if (multiAnchor) {
      // Multi-Anchor Non-Contiguous Clause Selection: keeps ALL high-scoring/numeric/date clauses across long turns!
      const rawScores = clauses.map((c) => scoreSeg(c))
      const maxRawSc = rawScores.length ? Math.max(...rawScores) : 0
      const headBias = (disableHeadBiasOnMatch && maxRawSc >= 2.0) ? 0 : 0.55
      const scored = clauses.map((c, idx) => ({
        c,
        idx,
        sc: rawScores[idx] + (idx === 0 ? headBias : 0) + (idx === clauses.length - 1 ? 0.35 : 0) + (preserveTail && idx > 0 && rawScores[idx - 1] >= 2.0 && c.length <= 14 ? 1.5 : 0),
      }))
      const bySc = [...scored].sort((a, b) => b.sc - a.sc || a.idx - b.idx)
      const selectForBudget = (lim) => {
        const chosen = new Set()
        let used = 0
        for (const item of bySc) {
          if (used + item.c.length + 2 <= lim) {
            chosen.add(item.idx)
            used += item.c.length + 1
          }
        }
        if (!chosen.size) {
          const topC = bySc[0]?.c || flat
          return { out: safeSliceNoMidDigit(topC, lim), lastIncluded: bySc[0]?.idx === clauses.length - 1 }
        }
        const ord = [...chosen].sort((a, b) => a - b)
        let out = ''
        let prev = -1
        for (const idx of ord) {
          if (prev >= 0 && idx > prev + 1) out += '…'
          else if (prev === -1 && idx > 0) out += '…'
          out += clauses[idx]
          prev = idx
        }
        const lastIncluded = ord[ord.length - 1] === clauses.length - 1
        if (!lastIncluded) out += '…'
        return { out: safeSliceNoMidDigit(out, lim), lastIncluded }
      }
      const res = selectForBudget(budget)
      if (preserveTail && !res.lastIncluded && flat.length > budget) {
        let rawTail = flat.slice(-52)
        while (rawTail.length > 20 && /^[0-9.]/.test(rawTail) && /[0-9]$/.test(flat.slice(0, flat.length - rawTail.length))) {
          rawTail = rawTail.slice(1)
        }
        const substTail = rawTail.replace(/^[，、；：。！？\s]+/, '').trim()
        const tailProbe = substTail.slice(-Math.min(16, substTail.length))
        if (substTail.length >= 8 && (!tailProbe || !res.out.includes(tailProbe))) {
          const headBudget = Math.max(40, budget - substTail.length - 1)
          const headRes = selectForBudget(headBudget)
          const headTrim = headRes.out.replace(/…+$/, '')
          return safeSliceNoMidDigit(`${headTrim}…${substTail}`, budget)
        }
      }
      return res.out
    }

    const scored = clauses.map((c, idx) => ({ c, idx, sc: scoreSeg(c) }))
    let bestIdx = 0, bestSc = -1
    for (const item of scored) {
      if (item.sc > bestSc) { bestSc = item.sc; bestIdx = item.idx }
    }
    if (bestSc <= 0) return safeSliceNoMidDigit(flat, budget)

    const selected = new Set([bestIdx])
    let len = clauses[bestIdx].length
    const headAnchor = safeSliceNoMidDigit(clauses[0], 29).replace(/…$/, '')
    const reserveHead = bestIdx > 0 ? headAnchor.length + 2 : 0
    let lo = bestIdx - 1, hi = bestIdx + 1
    while ((lo >= 0 || hi < clauses.length) && len + reserveHead < budget - 10) {
      const candHi = hi < clauses.length ? clauses[hi] : null
      const candLo = lo >= 0 ? clauses[lo] : null
      if (candHi && len + reserveHead + candHi.length + 1 <= budget) {
        selected.add(hi); len += candHi.length + 1; hi += 1
      } else if (candLo && len + reserveHead + candLo.length + 1 <= budget) {
        selected.add(lo); len += candLo.length + 1; lo -= 1
      } else break
    }
    const idxs = [...selected].sort((a, b) => a - b)
    let body = idxs.map((i) => clauses[i]).join('')
    if (idxs[0] > 0) body = `${headAnchor}…${body}`
    if (idxs[idxs.length - 1] < clauses.length - 1) body = `${body}…`
    return safeSliceNoMidDigit(body, budget)
  }

  if (!hintedA) return `${uPrefix}${pickWindow(hintedU, maxChars - uPrefix.length, { preserveTail: preserveLetterTail })}`
  const aScore = scoreSeg(hintedA), uScore = scoreSeg(hintedU)
  if (preserveLetterTail && hintedU.length > maxChars && aScore < 1.5 && !ASST_PROMISE_RE.test(cleanA)) {
    return `${uPrefix}${pickWindow(hintedU, maxChars - uPrefix.length, { preserveTail: true })}`
  }
  const asstShare = aScore > uScore * 0.82 ? 0.38 : (multiAnchor ? 0.26 : 0.22)
  const asstBudget = Math.min(hintedA.length, Math.max(45, Math.floor(maxChars * asstShare)))
  const userBudget = Math.max(70, maxChars - asstBudget - uPrefix.length - aPrefix.length)
  return `${uPrefix}${pickWindow(hintedU, userBudget, { preserveTail: preserveLetterTail })}${aPrefix}${pickWindow(hintedA, asstBudget)}`
}

// ============================================================================
// 3. Lossless Rewindable CleanBM25 (Unigram + Bigram + Alnum + Canonical Num) & RRF
// ============================================================================

const UNI_STOP_CHARS = new Set(
  '的了是在有和就都而及与着或一个我你他她它们这那什么怎么哪里吗呢吧啊呀哦嗯啦嘛哈呗咧把被让给从到向上下里外前后中时说话看想觉得知道今天明天昨天'.split(''),
)

function parseSpokenMagnitude(s) {
  // Normalizes spoken Chinese numerals like 一百二 -> 120, 六十 -> 60, 九千六 -> 9600, 八十九 -> 89, 三百三 -> 330
  const mQian = s.match(/^([一二三四五六七八九两])千([一二三四五六七八九])?$/)
  if (mQian) return CN_DIGIT[mQian[1]] * 1000 + (mQian[2] ? CN_DIGIT[mQian[2]] * 100 : 0)
  const mBai = s.match(/^([一二三四五六七八九两])百(?:零?([一二三四五六七八九])|([一二三四五六七八九])十([一二三四五六七八九])?)?$/)
  if (mBai) {
    const h = CN_DIGIT[mBai[1]] * 100
    if (mBai[3]) return h + CN_DIGIT[mBai[3]] * 10 + (mBai[4] ? CN_DIGIT[mBai[4]] : 0)
    if (mBai[2]) return h + CN_DIGIT[mBai[2]] * 10
    return h
  }
  const n = parseCnInt(s)
  return (n !== null && n >= 10) ? n : null
}

function cleanBm25Tokens(text) {
  const s = String(text || '').toLowerCase()
  const out = []
  const runs = s.match(/[\u4e00-\u9fff]+|[a-z0-9]+/g) || []
  for (const run of runs) {
    if (/^[\u4e00-\u9fff]/.test(run)) {
      for (const ch of run) {
        if (!UNI_STOP_CHARS.has(ch)) out.push(ch)
      }
      for (let i = 0; i + 1 < run.length; i += 1) out.push(run.slice(i, i + 2))
    } else if (run.length >= 2 || /^\d+$/.test(run)) {
      out.push(run)
    }
  }
  const cnNums = s.match(/[一二三四五六七八九十百千两]{2,5}/g) || []
  for (const cn of cnNums) {
    const val = parseSpokenMagnitude(cn)
    if (val !== null) out.push(`num_${val}`)
  }
  const arabNums = s.match(/\b\d{2,5}\b/g) || []
  for (const an of arabNums) out.push(`num_${Number(an)}`)
  if (/第\s*(?:\d+|[一二三四五六七八九十百千两]+|几|哪一?)\s*页|多少页/.test(s)) out.push('ord_page')
  return out
}

function bigramBm25Tokens(text) {
  const s = String(text || '').toLowerCase()
  const out = []
  const runs = s.match(/[\u4e00-\u9fff]{2,}|[a-z0-9]{2,}/g) || []
  for (const run of runs) {
    if (/^[\u4e00-\u9fff]/.test(run)) {
      for (let i = 0; i + 1 < run.length; i += 1) out.push(run.slice(i, i + 2))
    } else {
      out.push(run)
    }
  }
  const cnNums = s.match(/[一二三四五六七八九十百千两]{2,5}/g) || []
  for (const cn of cnNums) {
    const val = parseSpokenMagnitude(cn)
    if (val !== null) out.push(`num_${val}`)
  }
  const arabNums = s.match(/\b\d{2,5}\b/g) || []
  for (const an of arabNums) out.push(`num_${Number(an)}`)
  return out
}

const WIDE_NET_QTY_TIME_RE = /[几多少第前后早晚何时哪天几号多久多长多重多大]|[0-9]/
const WIDE_NET_NUM_DATE_RE = /\d|[一二三四五六七八九十两百千万][个次天月年块元斤米页号周日点分]/

class CleanBM25Index {
  constructor(k1 = 1.5, b = 0.68, tokenizer = cleanBm25Tokens) {
    this.k1 = k1
    this.b = b
    this.tokenizer = tokenizer
    this.dl = []
    this.recKeys = []
    this.post = new Map()
    this.total = 0
  }

  reset() {
    this.dl = []
    this.recKeys = []
    this.post = new Map()
    this.total = 0
  }

  add(text) {
    const idx = this.dl.length
    const tks = this.tokenizer(text)
    this.dl.push(tks.length)
    this.total += tks.length
    const cnt = new Map()
    for (const w of tks) cnt.set(w, (cnt.get(w) || 0) + 1)
    const keys = [...cnt.keys()]
    this.recKeys.push(keys)
    for (const [w, tf] of cnt.entries()) {
      let arr = this.post.get(w)
      if (!arr) { arr = []; this.post.set(w, arr) }
      arr.push([idx, tf])
    }
  }

  rewind(targetLen) {
    for (let idx = this.dl.length - 1; idx >= targetLen; idx -= 1) {
      this.total = Math.max(0, this.total - (this.dl[idx] || 0))
      const keys = this.recKeys[idx] || []
      for (const w of keys) {
        const arr = this.post.get(w)
        if (arr) {
          while (arr.length && arr[arr.length - 1][0] >= idx) arr.pop()
          if (!arr.length) this.post.delete(w)
        }
      }
    }
    this.dl.length = targetLen
    this.recKeys.length = targetLen
  }

  top(query, k = 60) {
    const N = this.dl.length
    if (!N) return []
    const avg = this.total / N || 1
    const qSet = new Set(this.tokenizer(query))
    if (!qSet.size) return []
    const sc = new Float64Array(N)
    const nonNumHit = new Uint8Array(N)
    const touched = []

    // First pass: non-numeric tokens
    for (const w of qSet) {
      if (w.startsWith('num_') || /^\d+$/.test(w)) continue
      const pl = this.post.get(w)
      if (!pl) continue
      const df = pl.length
      if (N >= 20 && df > N * 0.62) continue
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5))
      const wMult = w.length === 1 ? 0.68 : 1.0
      for (let j = 0; j < pl.length; j += 1) {
        const [idx, tf] = pl[j]
        if (sc[idx] === 0) touched.push(idx)
        nonNumHit[idx] = 1
        sc[idx] += wMult * idf * ((tf * (this.k1 + 1)) / (tf + this.k1 * (1 - this.b + this.b * (this.dl[idx] / avg))))
      }
    }
    // Second pass: numeric tokens boost records that also share >=1 semantic/entity token (or rare multi-digit exact match)
    for (const w of qSet) {
      if (!w.startsWith('num_') && !/^\d+$/.test(w)) continue
      const pl = this.post.get(w)
      if (!pl) continue
      const df = pl.length
      if (N >= 20 && df > N * 0.25) continue
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5))
      const allowStandalone = w.length >= 6 || (w.startsWith('num_') && w.length >= 7)
      for (let j = 0; j < pl.length; j += 1) {
        const [idx, tf] = pl[j]
        if (!nonNumHit[idx] && !allowStandalone) continue
        if (sc[idx] === 0) touched.push(idx)
        sc[idx] += 0.90 * idf * ((tf * (this.k1 + 1)) / (tf + this.k1 * (1 - this.b + this.b * (this.dl[idx] / avg))))
      }
    }

    touched.sort((a, b) => sc[b] - sc[a] || a - b)
    return touched.slice(0, k).map((i) => ({ idx: i, score: sc[i] }))
  }
}

function rrfFuseLists(weightedLists, k = 48) {
  const scores = new Map()
  for (const { ids, weight } of weightedLists) {
    for (let r = 0; r < ids.length; r += 1) {
      const id = ids[r]
      scores.set(id, (scores.get(id) || 0) + weight / (k + r + 1))
    }
  }
  return [...scores.entries()].sort((a, b) => b[1] - a[1]).map(([id, rrf]) => ({ id, rrf }))
}

export function fuseCandidateSlots(slots, totalCap, opts = {}) {
  const kRrf = Number(opts.kRrf ?? 60)
  const idfWeight = Number(opts.idfWeight ?? (0.3 / kRrf))
  const qGrams = opts.qGrams || null
  const activeIndex = opts.activeIndex || null
  const recByTurn = opts.recByTurn || null
  const anchorLock = Math.max(0, Number(opts.anchorLock ?? Math.min(12, Math.floor(totalCap * 0.25))))

  // Precompute query IDF weights for idfCoverage(t, q ∪ expansions)
  let totalQIdf = 0
  const qIdfEntries = []
  if (qGrams && activeIndex) {
    for (const [g] of qGrams) {
      if (g.length >= 2 && !BOILERPLATE_GRAM_RE.test(g)) {
        const w = idfOf(activeIndex, g)
        qIdfEntries.push([g, w])
        totalQIdf += w
      }
    }
  }

  const rrfScores = new Map()
  const firstOrder = new Map()
  const preslice = []
  const presliceSet = new Set()
  const slotOf = {}
  let orderSeq = 0

  for (const slot of slots) {
    const arr = slot.turns || []
    const weight = Number(slot.weight ?? 1.0)
    const seenInSlot = new Set()
    let rank = 0
    for (const t of arr) {
      if (seenInSlot.has(t)) continue
      seenInSlot.add(t)
      rrfScores.set(t, (rrfScores.get(t) || 0) + weight / (kRrf + rank + 1))
      if (!slotOf[t]) slotOf[t] = slot.name
      if (!presliceSet.has(t)) {
        presliceSet.add(t)
        preslice.push(t)
        firstOrder.set(t, orderSeq)
        orderSeq += 1
      }
      rank += 1
    }
  }

  const fusedScore = new Map()
  for (const [t, rrf] of rrfScores.entries()) {
    let cov = 0
    if (totalQIdf > 0 && recByTurn) {
      const rec = recByTurn.get(t)
      if (rec) {
        const txt = rec.user || rec.text || ''
        let hitIdf = 0
        for (let i = 0; i < qIdfEntries.length; i += 1) {
          if (txt.includes(qIdfEntries[i][0])) hitIdf += qIdfEntries[i][1]
        }
        cov = hitIdf / totalQIdf
      }
    }
    fusedScore.set(t, rrf + idfWeight * cov)
  }

  const picked = []
  const pickedSet = new Set()
  const addTurn = (t) => {
    if (picked.length >= totalCap || pickedSet.has(t)) return false
    pickedSet.add(t)
    picked.push(t)
    return true
  }

  // 1) Guaranteed per-slot minimum seat quota (each non-empty slot gets >= minQuota seats;
  // turns already selected by earlier slots count toward later slots only if not unique,
  // so every slot gets at least minQuota distinct contributions when available).
  const defaultMinQuota = Math.max(2, Math.ceil(totalCap / 14))
  for (const slot of slots) {
    const arr = slot.turns || []
    if (!arr.length) continue
    const quota = Math.max(0, Number(slot.minQuota ?? defaultMinQuota))
    let got = 0
    for (const t of arr) {
      if (got >= quota || picked.length >= totalCap) break
      if (addTurn(t)) got += 1
    }
  }

  // 2) Fill remaining seats up to totalCap by descending fused RRF + IDF score
  if (picked.length < totalCap) {
    const remaining = []
    for (const t of preslice) {
      if (!pickedSet.has(t)) remaining.push(t)
    }
    remaining.sort((a, b) => (fusedScore.get(b) - fusedScore.get(a)) || (firstOrder.get(a) - firstOrder.get(b)))
    for (const t of remaining) {
      if (picked.length >= totalCap) break
      addTurn(t)
    }
  }

  return { turns: picked, preslice, slotOf }
}

// ============================================================================
// 4. Universal Chinese Prospective, Standing-Rule, and Facet Detectors (100% Sanitized)
// ============================================================================

const LOCAL_DUE_CUE_R1_RE = /生日|纪念日|复查|复诊|挂号|产检|打针|疫苗|考试|考科目|笔试|面试|答辩|洗牙|看牙|拔牙|补牙|牙科|体检|拆线|手术|取(?:新)?(?:眼镜|镜|药|件|快递|号|车|票|衣|货|证)|配眼镜|余款|尾款|试用|入职|报到|转正|离职|交接|交稿|截稿|审稿|开庭|立案|签约|签合同|过户|交房|收房|验房|还(?:我|你|他|她|钱|款|账|书|东西|信用卡|房贷)|借.*还|答复|回复|给信|截止|到期|续费|解禁|解封|忍到|戒.*到|坚持到|到站|夜车|高铁|火车|航班|飞机|车票|机票|出差|出发|动身|返程|到货|到驿站|发货|搬家|退租|看房|跑一趟|再跑|夜跑|晨跑|约跑|去趟|过去一趟|来一趟|去.*看|过去看|巡一趟|请客|请.*吃|请.*喝|开始请|聚餐|搓一顿|开门|开业|开张|营业|交房租|房租|物业费|水电费|电费|燃气费|网费|缴费|充值|预存|存.*费|拆(?:礼物|包裹|快递)?|送(?:去|来|给|礼|汤|饭|花|过去)|过年|团圆|年夜饭/

const LOCAL_DUE_CUE_R2_EXTRA_RE = /培训|替班|换班|顶班|补休|休一整天|(?:替|帮)[我你他她](?:值|盯|顶|代)|火车站接|车站接|机场接|接站|接机|(?:约好|说好|讲好|定好|商量好|谈妥).{0,16}(?:去换|拿回来|取回来|还回来|送回来|请.{1,4}吃|下班.*去)|(?:初[一二三四五六七八九十]|过年|除夕|生日|吃饭时).{0,16}(?:借给|送给|带给|给[他她])|请[\u4e00-\u9fff]{1,3}.{0,8}下班.{0,6}去|(?:除夕|春节|过年|初[一二三四五六七八九十]|元宵|中秋|国庆)[^。！？\n]{0,14}(?:去|回|来|到)(?:[\u4e00-\u9fff]{1,6}(?:那儿|那边|家|过年))/

const TOMORROW_STRONG_CUE_RE = /复查|复诊|考试|考科目|笔试|面试|培训|洗牙|看牙|体检|拆线|手术|取.*(?:眼镜|镜)|试用|入职|报到|还钱|还我|还书|拿回来|生日|到站|航班|高铁|出差|交房租|物业费|电费|送汤|送礼|夜跑|跑一趟|搬家|开庭|交稿|补休|值班/
const ASST_PROMISE_RE = /记下了|我记着呢|给你记着|记在账上|记在小本本|替你记着|帮你记着|记着这一笔|记着这事|记着这个点|包在我身上|别忘了|到时候.*(?:提醒|喊你|叫你|提你|陪你|催你)|提前.*提醒你|提你一嗓子|提你一句|陪你数着日子/
const EXPLICIT_REMIND_PROMISE_RE = /到时候.*(?:提醒|喊你|叫你|提你|催你)|提前.*提醒你|睡前.*提醒|明早.*提醒|提你一嗓子|提你一句/
const USER_ASK_REMIND_RE = /你记一下|帮我记一下|帮我记着|替我记着|到时候你?提醒我|记得提醒我|提前.*提醒我|别让我(?:忘|临了)|提醒我一声|记在备忘录|我得记得|要记得带/
const EVE_PREP_CUE_RE = /提前提醒|前一晚提醒|今晚提醒|睡前提醒|上午\s*[六七八九十\d]|早上\s*[五六七八九\d]|一早|赶早|空腹|空肚子|禁食|别熬夜|早点睡/
const TENTATIVE_NON_DUE_RE = /(?:要不要|能.*不[？?。]|不知道(?:去不去|要不要)|还在想(?:去不去|要不要))|(?:要是|如果|万一|假设)[^。！？\n]{0,24}(?:是不是|岂不是|不得|那不得|就照)/

const STANDING_RULE_R1_RE = /(?:工作日|上班时间|上班的时候|在单位|办公时间)[^。！？\n]{0,18}(?<!谁)(?:叫我|喊我|称呼)|(?:下班后|下班了|周末|私下|休息时)[^。！？\n]{0,18}(?<!谁)(?:叫我|喊我|称呼)|(?:午休|中午)[^。！？\n]{0,18}(?:不聊|别聊|只聊轻松|不谈工作|别提工作)|(?:周[一二三四五六日天]|每天|每晚|固定|周末早上)[^。！？\n]{0,18}(?:点到[^。！？\n]{0,8}点|点前|视频|打电话|通话)[^。！？\n]{0,18}(?:别主动|不要主动|不主动|别喊|别找|别发消息|不吵)|(?:以后要是|改成|平时)[^。！？\n]{0,20}(?:凌晨|半夜|熬夜|熬到|出门|上班前?|起床|赖床)[^。！？\n]{0,22}(?:提.{0,4}一嗓子|提醒.{0,6}一次|不连环催|别连环催|劝我|催我)|(?:出门|上班前?|起床|赖床)[^。！？\n]{0,18}(?:提醒.{0,6}一次|提.{0,4}一嗓子|不连环催|别连环催)/
const STANDING_RULE_R2_EXTRA_RE = /(?:这阵子|最近|这[一两]个月|以后|往后).{0,16}(?:先别|别给我|不要给我|少给我)(?:推|推荐|提|介绍)/
const STANDING_RULE_R3_DAYTIME_RE = /(?:[^\s，,。！？；\n]{2,12})(?:之前|前)[，, ]*(?:白天|工作时间|上班).{0,18}(?:只谈|只聊|别聊|不聊|少聊|别扯|正事|攒着)/
const STANDING_RULE_R5_EXTRA_RE = /(?:以后|往后|咱就按.{0,6}来)[，,：: ]*(?:你一|只要你|每次你|要是你)[^。！？\n]{1,22}(?:我就|只提醒|别劝|不劝)|(?:从今天起|这阵子|这(?:几天|十几天|半个月|一个月|[一二三四五六七八九十\d]+天))[^。！？\n]{0,24}(?:你别跟我(?:聊|提|说)|先别(?:提|聊|推))|(?:下班以后|下班后)[^。！？\n]{0,20}(?:吐槽|聊单位|聊工作)[^。！？\n]{0,16}(?:尽管吐|不插嘴)|每(?:周[一二三四五六日天]|月底|月初)[^。！？\n]{0,22}(?:报给你|发给你|记个总数|对一下账)/
const STANDING_RULE_R6_CREATE_RE = /(?:别(?:主动)?(?:给?我|跟?我|在[\u4e00-\u9fff]{1,6}面前|当着[\u4e00-\u9fff]{1,6}的面)(?:发消息|提|聊|说|劝|催|吵)|别主动(?:发消息|提|聊|说|劝|催|吵)|不准提|一个字(?:也|都)?(?:不|别)(?:主动)?提|除非[\u4e00-\u9fff]{1,14}(?:先说|先提|开口|早起)|只有[\u4e00-\u9fff]{1,10}(?:先提|开口)才(?:能|可以)|一喊[\u4e00-\u9fff]{1,6}就(?:提醒|只))/
const STANDING_RULE_R6_REVOKE_RE = /(?:要是[\u4e00-\u9fff]{0,8}连着[一二三四五六七\d]+天|不用再替我拦着|现在[\u4e00-\u9fff]{1,6}也能聊了|药早吃完了|一过就能聊|可以聊了|解禁了|不用再守(?:这个)?规矩|(?:这个)?规矩作废|算了不用拦|恢复正常聊)/

function splitClauseChunksR6(text, minLen = 150) {
  const src = String(text || '')
  if (src.length < minLen) return []
  const paras = src.split(/\n+/).map((p) => p.trim()).filter((p) => p.length >= 14)
  const chunks = []
  for (const p of paras) {
    if (p.length <= 185) chunks.push(p)
    else {
      const sents = p.split(/(?<=[。！？；])/).map((x) => x.trim()).filter(Boolean)
      let cur = ''
      for (const sn of sents) {
        if (cur.length + sn.length > 175 && cur.length >= 24) {
          chunks.push(cur)
          cur = sn
        } else {
          cur += sn
        }
      }
      if (cur.length >= 14) chunks.push(cur)
    }
  }
  return chunks.slice(0, 10)
}

export function extractNormNumbersR6(s) {
  const src = String(s || '')
  if (!src) return []
  const nums = new Set()
  const unitRe = /(\d{2,5}|[一二三四五六七八九十两百千]{1,5})(?=[块元毛钱斤两页章本天周月个次笔单份岁分钟钟头小时米毫米厘米公斤克箱袋瓶罐盒张套件杯碗])/g
  let m
  while ((m = unitRe.exec(src)) !== null) {
    let v = /^\d+$/.test(m[1]) ? Number(m[1]) : parseSpokenMagnitude(m[1])
    if (v === null) v = parseCnInt(m[1])
    if (v !== null && v >= 2 && v <= 99999) nums.add(v)
  }
  const verbNumRe = /(?:借[了给]?|还[了给]?|转[了给]?|垫[了给]?|欠|花了?|付了?|退了?|补了?|凑了?|差)[^\d一二三四五六七八九十两百千，,。！？；\n]{0,3}(\d{2,5}|[一二三四五六七八九十两百千]{2,5})/g
  while ((m = verbNumRe.exec(src)) !== null) {
    let v = /^\d+$/.test(m[1]) ? Number(m[1]) : parseSpokenMagnitude(m[1])
    if (v === null) v = parseCnInt(m[1])
    if (v !== null && v >= 2 && v <= 99999) nums.add(v)
  }
  return [...nums]
}

const R5_LEX_GENERIC_STOP_BODY = '(?:今天|明天|昨天|后天|前天|上周|这周|下周|这个|那个|什么|怎么|觉得|知道|记得|时候|事情|一下|一点|一起|一直|自己|我们|你们|他们|不是|没有|可以|还是|已经|因为|所以|不过|但是|其实|原来|后来|刚才|现在|以前|之前|那次|上次|这事|那事|真的|哈哈|呜呜|感觉|意思|问题|地方|东西|见信|如晤|见字|如面'
let R5_LEX_GENERIC_STOP = new RegExp(R5_LEX_GENERIC_STOP_BODY + ')')
const R5_LEX_ROLE_STOP_BODY = '^(?:小姐|大哥|小哥|老家|老板|老婆|老公|老师|医生|阿姨|师傅|主任|大夫|小时|老是|小心|老实|小事|老人|小孩|老毛病|老地方|老样子|老规矩|小朋友|小姑娘|小伙子|小东西|小家伙|大叔|大姐|大爷|大妈'
let R5_LEX_ROLE_STOP = new RegExp(R5_LEX_ROLE_STOP_BODY + ')$')

// ---- r14: companion (addressee) name derived from corpus statistics; zero literals (RULES.md §54) ----
let COMPANION = '助手'
const r14ReEsc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const R14_VOCATIVE_STOP = new Set(['行吧', '行了', '在吗', '服了', '绝了', '也是', '真的', '今天', '昨天', '明天', '说起来', '你看', '哈哈', '好的', '嗯嗯', '对啊', '不是', '还行', '可以', '谢谢', '早安', '晚安', '好吧', '算了', '对了', '哎呀', '哇塞', '天哪'])
export function r14VocativeOf(userText) {
  const m = /^\s*(?:(?:嘿|哎|对了)[，,\s]*)?([\u4e00-\u9fff]{2})[，,、！!～~]/.exec(String(userText || ''))
  return m && !R14_VOCATIVE_STOP.has(m[1]) ? m[1] : ''
}
// Leading vocative (>= 12 turns) that also recurs clause-finally (>= 12 turns) and is not mostly phrase-final.
export function r14DeriveCompanion(userTexts) {
  const lead = new Map()
  for (const u of userTexts) {
    const v = r14VocativeOf(u)
    if (v) lead.set(v, (lead.get(v) || 0) + 1)
  }
  let best = ''
  let bestC = 0
  for (const [tok, c] of lead) {
    if (c < 12 || c <= bestC) continue
    const trailRe = new RegExp(`[\\u4e00-\\u9fff，, ]${tok}\\s*(?:/|[。？?！!～~]|$)`)
    const midRe = new RegExp(`[\\u4e00-\\u9fff]${tok}[，,、]`)
    let trail = 0
    let mid = 0
    for (const u of userTexts) {
      const t = String(u || '')
      if (!t.includes(tok)) continue
      if (trailRe.test(t)) trail += 1
      if (midRe.test(t)) mid += 1
    }
    if (trail >= 12 && mid <= c) { best = tok; bestC = c }
  }
  if (!best) {
    // Early-history tier: a clearly dominant leading vocative with >= 3 hits.
    const ranked = [...lead.entries()].sort((x, y) => y[1] - x[1])
    if (ranked.length && ranked[0][1] >= 3 && ranked[0][1] >= 2 * ((ranked[1] && ranked[1][1]) || 0)) best = ranked[0][0]
  }
  return best || '助手'
}
function r14SetCompanion(name) {
  const n = name || '助手'
  if (n === COMPANION && R5_LEX_ROLE_STOP.test(n)) return
  COMPANION = n
  const e = r14ReEsc(n)
  R5_LEX_GENERIC_STOP = new RegExp(R5_LEX_GENERIC_STOP_BODY + '|' + e + ')')
  R5_LEX_ROLE_STOP = new RegExp(R5_LEX_ROLE_STOP_BODY + '|' + e + ')$')
  BOILERPLATE_GRAM_RE = new RegExp('^(?:' + e + '|' + BOILERPLATE_GRAM_REST + ')$')
}
const R5_LEX_AA_STOP = /^(?:天天|常常|刚刚|偏偏|明明|慢慢|渐渐|早早|乖乖|好好|白白|偷偷|轻轻|静静|默默|纷纷|往往|处处|时时|事事|人人|家家|年年|月月|日日|次次|回回|趟趟|句句|字字|步步|层层|点点|滴滴|说说|笑笑|看看|想想|走走|聊聊|吃吃|喝喝|睡睡|玩玩|写写|画画|算算|理理|嗯嗯|哈哈|嘿嘿|呜呜|谢谢|拜拜|啧啧|哇哇|啊啊|哦哦)$/
const R5_SCHEDULE_HORIZON_RE = /(?:明天|后天|大后天|这周|下周|周末|周[一二三四五六日天]|月底|年底|年前|元旦|春节|早起|闹钟|安排|撞了|打不打|去不去|起个话头|顺手买|欠人情|留意的|注意些啥|注意什么)/
const R5_STAGE1_TRIGGER_RE = /(?:怎么|咋|要不要|好不好|选哪|挑哪|起个话头|顺手|注意|留意|理一理|想一想|算算|清一清|盘盘|一共|几次|几笔|这周|下周|明天|后天|周末|早起|安排|漏接|脸色|发愣|打折|余额|欠人情|送什么|哪一类|哪个方向)/

function scoreRecordSalienceR5(u = '', a = '') {
  let s = 0
  if (/\d|[一二三四五六七八九十两百千]+[块元斤两页米分钟小时天周月年号点岁次个本台把只件套罐杯碗封座]/.test(u)) s += 2.5
  if (/《[^》]{2,14}》/.test(u)) s += 3.0
  if (/(?:借|还|垫|欠|答应|说好|约好|改报|改成|换了|称了|考|培训|复查|调货|偷偷|别往外|别提|别聊|一喊|每周|每天|雷打不动|攒|留了|送)/.test(u)) s += 2.5
  if (/(?:记着|按这个来|不提|提醒你)/.test(a)) s += 1.0
  return s
}

function extractTurnCleanEntitiesR5(u = '') {
  if (!u) return []
  const out = new Set()
  const bndAppRe = /(?:^|[，,。！？；：\s“"「『（(、跟和找替给叫请让被对向问听见说陪带帮欠借连])(老[\u4e00-\u9fff]|小[\u4e00-\u9fff]|([\u4e00-\u9fff])\2|[\u4e00-\u9fff]{1,2}(?:姐|哥|叔|姨|医生|师傅|大夫|主任))(?!们|妹|弟|夫|儿|子)/g
  const subjRe = /(?:^|[，,。！？；：\s、给带陪喂抱])([\u4e00-\u9fff]{2})(?=(?:今天|最近|这几天|现在)?(?:称了|胖了|瘦了|爱窝|打呼噜|挠门|挑食|换粮|考了|在考|来电话|发消息|借了|还了|爱吃|不吃))/g
  let m
  while ((m = bndAppRe.exec(u)) !== null) {
    const w = m[1]
    if (!R5_LEX_ROLE_STOP.test(w) && !R5_LEX_GENERIC_STOP.test(w) && !R5_LEX_AA_STOP.test(w)) out.add(w)
  }
  while ((m = subjRe.exec(u)) !== null) {
    const w = m[1]
    if (!R5_LEX_ROLE_STOP.test(w) && !R5_LEX_GENERIC_STOP.test(w) && !R5_LEX_AA_STOP.test(w) && !/[我你他她它这那的了是在有和就都]/.test(w)) out.add(w)
  }
  return [...out]
}

function extractTurnObjectsR5(u = '') {
  if (!u) return []
  const out = new Set()
  const clfObjRe = /(?:一|两|二|三|四|五|几|那|这|买|换|修|借|送|带|配|拆|装|翻出)(?:台|把|只|本|副|块|辆|顶|双|件|套|瓶|罐|盒|袋|箱|盏|架|根|颗|枚|张|面|扇|片|条|口|锅|碗|个)([\u4e00-\u9fff]{2,4})(?=[，,。！？；\s的了呢吧呀吗]|$)/g
  let m
  while ((m = clfObjRe.exec(u)) !== null) {
    const noun = m[1]
    if (noun.length >= 2 && !R5_LEX_GENERIC_STOP.test(noun) && !/[的了是在有和就都我你他她这那上下里外前后]/.test(noun)) {
      out.add(noun)
    }
  }
  return [...out]
}
const THIRD_PARTY_NON_ACTION_RE = /(?:别人家|邻居家|同事家|亲戚家|孙子|外孙|陌生人|路人)[^。！？\n]{0,14}(?:过?生日|满月|百日|摆酒|请客|办酒)|(?:^|[，,。！？\s])(?:说)?(?:她|他|人家)[^。！？\n]{0,24}(?:岁了?|生日(?:是|在|农历|阴历|阳历))|[\u4e00-\u9fff]{2,3}说[^。！？\n]{0,18}(?:之前|以前)给(?:人家|对方|那边)一个?答复/
const FIRST_PERSON_GIFT_OR_ACT_RE = /(?:我|咱).{0,10}(?:去|送|寄|买|请|约|备|答应|记|祝|陪|接)|(?:请|约|找|陪|送|接|帮|替)我|送[他她]|寄[他她]/
const WEAK_TOMORROW_FILLER_RE = /(?:该干嘛干嘛|还得上班|照常上班|正常上班|明天再说|回头再说|改天再聊|再说吧|再看吧|路上.{0,5}不好走|小心路滑|下雨|降温|变天|刮风)/
const CORRECTION_TAG_RE = /(?:上回记错了|之前记错了|记岔了|更正|纠正|这段重来|改回|改成了?|别搞混|误录成|误写成)/
const DATE_SUPERSESSION_RE = /(?:记岔了?|记错了?|不是(?:初|十|廿|\d|[一二三四五六七八九十]{1,3}[号日])|改到|改成|改期|取消了?|不去了|不用去了)/

const OPEN_CONCERN_R1_RE = /结果还没|还没公布|还没出|心里悬着|放不下|有点悬|没谈拢/
const OPEN_CONCERN_R2_RE = /结果还没|还没公布|还没出|心里悬着|放不下|有点悬|没谈拢|挨了?批|被骂了|吵了一架|闹别扭|搞砸了/

const PRIVACY_GUARD_RE = /别往外说|别往外传|别告诉(?:群里|别人|他们|其他人)|你听听就好|先别说出去|保密|别提[他她].*的事/
const USER_STOP_CORRECTION_RE = /跟.*没关系|不是因为|不是那么回事|上回记错了|之前记错了|那段不算|别再提|别猜了|别往这上头想|别又猜/
const META_ISOLATION_CONTROL_RE = /^(?:只回答这个(?:问题)?就行|别聊别的[^：:。\n]{0,14}[：:，,]|单纯问个?(?:常识|问题)|不扯别的[^：:。\n]{0,10}[：:，,])|(?:[「“"'][\u4e00-\u9fff][」”"']字(?:是什么偏旁|几画|怎么读))/
const PERSONAL_REF_RE = /我(?:们|妈|爸|姐|哥|弟|妹|家|的|那|上回|之前)|你(?:上次|之前|记得|答应)|咱(?:们|俩)/

const AGGREGATE_QUERY_RE = /一共|总共|加起来|几笔|几次|几回|哪几笔|哪几次|哪几回|哪几本|几样|哪一样|第[一二三四五]样|第[一二三四五]本|第[一二三四五]笔|第[一二三四五]回|清一清|盘点|盘盘账|汇总|哪边大|分别.*多少|都还清了没|换过几份/
const AGGREGATE_QUERY_R6_RE = /(?:一共|总共|加起来|各加起来|几笔|几次|多少次|几回|几本|几样|几份|哪几(?:笔|次|回|本|样|份|个|家)|哪一?(?:笔|回|次|本|样|份)|(?:都有|买了|借过|借了|欠过|修过|读过|看过|换过|做过|吃过|去过|干过)哪些|哪些(?:书|笔|次|回|本|样|份|东西|工作|地方|事)|第[一二三四五](?:样|本|笔|回)|清一清|盘点|盘盘账|汇总|哪边大|分别.*多少|都还清了没|换过几份|最(?:大|小|贵|便宜|长|短|多|少|早|晚|快|慢|靠后|占地方))/
const AGGREGATE_QUERY_R7_RE = /(?:(?:一共|总共|加起来|各加起来)[^，,。！？；\n]{0,12}(?:多少|几|哪|有啥|有什么|[？?])|(?:多少|(?<![这那前过好连没十明头选挑买带拿看翻读备囤多写聊说])几|哪几)(?:笔|次|回|本|样|份|个|家|天|趟)|哪一?(?:笔|回|次|本|样|份)|(?:都有|买了|借过|借了|欠过|修过|读过|看过|换过|做过|吃过|去过|干过|还班|顶班|换班|加班)[^。！？\n]{0,14}(?:哪些|哪几|几回|几次|几天)|哪些(?:书|笔|次|回|本|样|份|东西|工作|地方|事)|第[一二三四五](?:样|本|笔|回)|清一清|盘点|盘盘账|汇总|哪边大|分别.*多少|都还清了没|换过几份|最(?:大|小|贵|便宜|长|短|多|少|早|晚|快|慢|厚|薄|靠后|占地方)(?!几点|几号|\d|[一二三四五六七八九十百千]))/
const R6_SKIP_LLM_BLOCK_RE = /(?:下文|答应过|为啥|为什么|后来|结果|还清|到底|哪一?(?:笔|回|次|本|样|份)|最(?:小|大|多|少|早|晚|短|长|贵|便宜|快|慢))/
const PREMISE_CHECK_RE = /(?:(?<!问我|问他|问她|问你)是不是|对不对|是.+吧|这样讲行吗|这样说行吗|这样回行吗|没记错吧)/
const PREMISE_CHECK_R7_RE = /(?:(?<!问我|问他|问她|问你)是不是|对不对|是.+吧|这样(?:讲|说|回|写|算|办)行吗|没记错吧|的话是多少|这?算多吗|补多少合适|该提多少|挑哪些好|怎么跟[他她]开口)/
const R7_OPEN_LOOP_CUE_RE = /(?:欠|答应|说好|约好|记着|记在备忘录|攒|留着|还没|没修成|调货|再调|想买|打算送|先替|别让.{1,6}知道|别往外说|保密)/
const DATE_LOOKUP_QUERY_RE = /(?:是|在|定在|排在|约在|说好|从)?(?:几月几[号日]|几号|哪一?天|什么日子)|(?:写进|记进|补进|标在|标个|标出来).{0,8}(?:日历|备忘|表里)/
const RECENT_EPISODE_QUERY_RE = /(?:上回|上次)[^。！？\n]{0,24}(?:哪天|什么时候|多久|几号)|最近一次/
const FOCUS_CLAUSE_RE = /[？?]|不知道|不确定|记不清|记不太清|想不起|没底|是不是|哪一?天|几号|什么时候|怎么回|帮我|替我|给我(?:推|挑|定|写|拟)/
const EMBEDDED_NON_QUESTION_RE = /(?:不知道|不清楚|没想好|说不准)[^，,。！？；\n]{0,10}(?:吃啥|吃什么|吃点啥|干啥|干什么|玩啥|看啥)|没什么|没啥|随便跟你说/g

const UPSET_VENT_RE = /烦死了|累得要死|呜呜|心里堵|受不了|崩溃|委屈|不适合干这个|气死我了/
const UPSET_VENT_R7_RE = /烦死了|累得要死|呜呜|心里堵|受不了|崩溃|委屈|不适合干这个|气死我了|不想说话|什么都不顺|啥都不顺|全黑了|搞砸|糟心|倒霉透/
const REUNION_OPENING_RE = /好几天没.*聊|好久没来|总算能坐下来|好几天没见|忙完这阵.*喘口气/
const VERSION_UPDATE_RE = /(?:记岔|记混|说错|搞混|作废|更正|改叫|只叫|别叫|改成|改到|取消|不算数|新配|换了|换成|还是忍到|重新|现在是|涨到|降到|瘦了|重了|胖了|搬走|离职|不干了|改报|定下)/
const EPISODE_OUTCOME_RE = /(?:记岔|记混|说错|搞混|作废|更正|改叫|改成|改到|取消|新配|换了|现在是|涨了|涨到|胖了|瘦了|转给|转了|还了|还清|结清|到账|装好|修好|办完|拿回|寄了|买了|定下|记在备忘录|结果|后来补充|相差|只差|没买到|没配到|缺货|调货|扑了空)/
const BOILERPLATE_GRAM_REST = '见信|信如|如晤|跟你|你说|说个|个事|对了|今天|明天|昨天|现在|刚才|觉得|起来|时候|自己|没有|不是|一个|一下|一点|还是|已经|可以|怎么|什么'
let BOILERPLATE_GRAM_RE = new RegExp('^(?:' + BOILERPLATE_GRAM_REST + ')$')

const ASST_GRAM_STOP_CHARS = new Set('的了是在有和就都而及与着或一个我你他她它们这那什么怎么哪里吗呢吧啊呀哦嗯啦嘛哈呗咧'.split(''))
const ASST_GENERIC_PHRASE_RE = /^(?:早点休息|好好休息|注意身体|别太累了|不要着急|慢慢来吧|没关系的|不用担心|顺其自然|今天怎么|怎么回事|什么时候|那你现在|先去吃饭|快去睡吧|哈哈哈哈|觉得怎么|也是正常|不用太在)$/

function extractSubstantiveAsst4Grams(asstText) {
  const s = String(asstText || '')
  if (!s || s.length < 4) return []
  const out = new Set()
  const runs = s.match(/[\u4e00-\u9fff]{4,}/g) || []
  for (const run of runs) {
    for (let i = 0; i + 4 <= run.length; i += 1) {
      const g4 = run.slice(i, i + 4)
      if (ASST_GENERIC_PHRASE_RE.test(g4)) continue
      let stopCnt = 0
      for (const ch of g4) if (ASST_GRAM_STOP_CHARS.has(ch)) stopCnt += 1
      if (stopCnt >= 2) continue
      out.add(g4)
      if (out.size >= 40) return [...out]
    }
  }
  return [...out]
}

function expandCompanionQuery(q, isR2 = false, isR7 = false) {
  const s = String(q || '')
  const extra = []
  if (/回家|回趟家|回去一趟|回老家|回趟?(?:爸妈|父母)|回爸妈那|爸妈那边/.test(s)) {
    extra.push('回家', '老家', '爸妈', '家里', '回来拿', '留着', '捎', '回了趟', '姥姥', '奶奶', '外婆', '小年')
  }
  if (/对外|发圈|朋友圈|文案|宣传|现成的|草稿/.test(s)) {
    extra.push('文案', '朋友圈', '草稿', '补上', '用上了', '写过')
  }
  if (/照片|挑一张|发过去|发给/.test(s)) {
    extra.push('照片', '拍进', '门牌', '别往外传', '保密', '别发')
  }
  if (/故事|接着编|往下编|往下续|起个头|起头/.test(s)) {
    extra.push('欠着', '补上', '招牌', '设定', '重来', '作废', '改回')
  }
  if (/戒|咖啡|奶茶|茶|喝/.test(s)) {
    extra.push('戒', '喝一杯', '不碰', '断了', '节制', '解禁')
  }
  if (/生日|填.*表|写哪个/.test(s)) {
    extra.push('生日', '阳历', '阴历', '农历', '公历', '改回', '误录', '录成')
  }
  if (/物业|手续|交接|退租|押金/.test(s)) {
    extra.push('物业', '手续', '交接', '清单', '门禁', '未还', '交清')
  }
  if (/断.*电|停电|灯灭|没电/.test(s)) {
    extra.push('停电', '断电', '摸黑', '灯亮')
  }
  if (/过生日|订个?蛋糕|生日.*哪天|哪天.*生日/.test(s)) {
    extra.push('生日', '公历', '阳历', '农历', '阴历', '出生')
  }
  if (/菜谱|菜单|做饭|下厨|做几个菜|露一手|请客吃饭|饮食|吃什么|吃点啥/.test(s)) {
    extra.push('爱吃', '吃素', '忌口', '口味', '不吃', '过敏', '清淡', '午饭', '晚饭')
  }
  if (/自己做|懒得点外卖|自己炒|做点吃|冰箱/.test(s)) {
    extra.push('做饭', '下厨', '菜谱', '食材', '做法', '火候', '米饭', '剩饭')
  }
  if (/老爷子/.test(s)) {
    extra.push('我爸', '爸爸')
  }
  if (/待客|招待|咖啡豆|买点啥|备点喝的|家里来人/.test(s)) {
    extra.push('只喝', '爱喝', '不喝', '咖啡', '牛奶', '茶', '肠胃')
  }
  if (isR2) {
    if (/借.*钱|借出去|借给|欠.*钱|垫过|垫着|盘盘账|理账/.test(s)) {
      extra.push('我借', '借了', '借他', '借她', '借给', '欠我', '先垫', '垫了', '来补', '补了', '还清', '还我', '转过去')
    }
    if (/读.*书|哪一本|哪几本|几本书|借出去的书|还书|页数|更厚/.test(s)) {
      extra.push('看书', '读书', '读到', '读完', '全书', '那本', '借给', '拿回', '翻了', '章节')
    }
    if (/修.*东西|动手修|修好|没修成|怎么修/.test(s)) {
      extra.push('修理', '维修', '拆开', '装回', '装好', '弄好', '没修', '修好', '修成', '换了', '零件', '故障', '工具')
    }
    if (/换过班|换班|还班|补休|顶班|替班/.test(s)) {
      extra.push('换班', '调休', '补休', '休一', '替班', '顶班', '代班', '值班', '替我', '替他', '替她', '值半', '盯一', '加班')
    }
    if (/承重|多重|几斤|体重|称过|太胖|瘦了|零食/.test(s)) {
      extra.push('称了', '又称', '称重', '公斤', '胖了', '瘦了', '重了', '轻了', '体重', '零食')
    }
    if (/高考|报考|志愿|哪所学校|考大学|聊聊专业/.test(s)) {
      extra.push('大学', '学校', '院校', '专业', '志愿', '报考', '改报', '录取', '本科')
    }
    if (/换过.*工作|几份工作/.test(s)) {
      extra.push('工作', '上班', '入职', '离职', '辞职', '跳槽', '跳去', '转行', '岗位', '单位', '公司', '当过', '做过')
    }
  }
  if (isR7) {
    if (/年龄|几岁|多大/.test(s)) extra.push('满', '岁', '生日')
    if (/掉毛|满沙发/.test(s)) extra.push('梳毛', '梳了一遍', '浮毛')
    if (/扰民|楼上/.test(s)) extra.push('楼上', '新租客', '半夜')
    if (/无糖|打折.*可乐|带点喝的/.test(s)) extra.push('无糖', '冰可乐', '只喝', '嫌弃')
    if (/图板.*摆|晃眼|反光/.test(s)) extra.push('朝西', '太阳直射', '反光', '卷帘')
    if (/还班|顶班/.test(s)) extra.push('替我盯', '替他值', '替她', '下午', '窗口', '档案室')
  }
  return extra.join(' ')
}

function extraDocKeywordsR2(text) {
  const s = String(text || '')
  const out = []
  if (/(?:阳历|阴历)(?:\d|[一二三四五六七八九十正冬腊])|按(?:阳历|阴历)过/.test(s)) {
    out.push('生日', '出生', '日期')
  }
  if (/(?:入职|离职|辞职|转行|跳槽|转正|实习|兼职|全职)|(?:当过|做过|干过|跑去当|跳去).{0,8}(?:员|师|工|徒|助理|销售|设计|运营|编辑|老师|医生|护士|司机|厨师|上班|公司|单位)/.test(s)) {
    out.push('工作', '职业', '上班')
  }
  return out
}

function extractFocusQuery(qStr) {
  const s = String(qStr || '').trim()
  if (s.length < 55) return ''
  const clauses = s.split(/(?<=[。！？；\n])/).map((c) => c.trim()).filter(Boolean)
  if (clauses.length <= 2) return ''
  const picked = clauses.filter((c) => FOCUS_CLAUSE_RE.test(c))
  if (!picked.length) return clauses.slice(-2).join(' ')
  if (picked.join(' ').length >= s.length * 0.88) return clauses.slice(-2).join(' ')
  return picked.join(' ')
}

function decomposeQueryFacets(qStr) {
  const s = String(qStr || '').trim()
  if (s.length < 18) return []
  const rawClauses = s.split(/[。！？；\n]+/).map((c) => c.trim()).filter((c) => c.length >= 5)
  const facets = []
  // Check coordination inside clauses ("X那份和Y那份", "A什么时候到的、B什么时候...")
  for (const cl of rawClauses) {
    const subParts = cl.split(/[，,、]|(?<=.{4,})(?:还有|以及|另外|顺便)(?=.{4,})/).map((x) => x.trim()).filter((x) => x.length >= 6)
    if (subParts.length >= 2) facets.push(...subParts)
    else facets.push(cl)
  }
  if (facets.length <= 1) return []
  const picked = []
  const seen = new Set()
  const addF = (f) => {
    if (!f || seen.has(f)) return
    seen.add(f)
    picked.push(f)
  }
  addF(facets[facets.length - 1])
  addF(facets[0])
  for (const f of facets) {
    if (picked.length >= 4) break
    if (FOCUS_CLAUSE_RE.test(f) || /\d|《/.test(f)) addF(f)
  }
  return picked.slice(0, 4)
}

function idfOf(index, term) {
  const df = index.df.get(term) || 0
  return Math.max(0.5, Math.log(1 + (index.n - df + 0.5) / (df + 0.5)))
}

function extractBookTitles(text) {
  const out = []
  const re = /《([^》]{2,18})》/g
  let m
  while ((m = re.exec(String(text || ''))) !== null) out.push(m[1])
  return out
}

// Natural due-cluster companion relevance: keep a companion turn only when it shares an
// entity/object/title with the primary due turn, or both turns concern food/meals.
const NAT_MEAL_CUE_R10_RE = /(?:吃|喝|饭|菜|餐|汤|粥|面条|奶茶|牛奶|茶|咖啡|零食|点心|甜品|蛋糕|水果|饮料|外卖|夜宵|宵夜|下厨|做饭|炖|煮|烤|馋|饿)/
export function natDueCompanionLinkedR10(head, comp) {
  const hu = String(head?.user || '')
  const cu = String(comp?.user || '')
  if (!hu || !cu) return false
  const hTerms = [...extractTurnCleanEntitiesR5(hu), ...extractTurnObjectsR5(hu), ...extractBookTitles(hu)]
  const cTerms = [...extractTurnCleanEntitiesR5(cu), ...extractTurnObjectsR5(cu), ...extractBookTitles(cu)]
  if (hTerms.some((e) => cu.includes(e)) || cTerms.some((e) => hu.includes(e))) return true
  return NAT_MEAL_CUE_R10_RE.test(hu) && NAT_MEAL_CUE_R10_RE.test(cu)
}

// Epistemic boundary for plans/appointments/repairs that have no recorded post-event outcome.
const EPISTEMIC_PLAN_GUARD_R10 = '仅记录了计划/预计/预约/待修状态而无事后结果记录的事项，只说明记录到的计划或当时状态、实际结果未记录（勿说已按计划日办完，勿断言至今仍未办好/未修好，勿推算之后每期扣款或还款）'

// R15: Domain-general outcome-verification question cues & adjacent factual-completion cues.
export const OUTCOME_VERIFY_QUERY_R15_RE = /(?:到了吗|到了没|哪天到|什么时候到|寄到|送到|买了没|买了吗|下单没|有没有买|还了没|还了吗|有没有还|归还|修好没|修好了吗|修好没有|有没有修|办完没|办好了吗|戒了没有|好没好|好了吗|收到了吗|退了没|退了吗|取了没|取了吗|用上了吗|去没去|去了吗|成没成|成了吗|有没有到|有没有办|有没有去|有没有送|有没有寄|有没有退)/
const ADJ_COMPLETION_R15_RE = /(?:\d|[一二三四五六七八九十百千万两半]+(?:号|日|块|元|年|月|周|天|次|个|斤|遍|折|点|分)|现金|转账|付款|结清|转完|还清|用上|办妥|修好|换了|作废|改到|改成|改回来|定稿|删了|不留|退了|收到了|借给|归还)/
const ADJ_STRONG_OUTCOME_R15_RE = /(?:现金|转账|付款|结清|转完|还清|用上|办妥|修好|作废|改到|改成|改回来|定稿|删了|收到了|借给|归还)/

// ============================================================================
// 5. Pure Read-Only O(postings) Incremental Alias Signal Extractor (Fixes P1-1)
// ============================================================================

const ALIAS_SURNAMES = new Set(
  '王李张刘陈杨赵黄周吴徐孙胡朱高林何郭马罗梁宋郑谢韩唐冯于董萧肖程曹袁邓许傅沈曾彭吕苏卢蒋蔡贾丁魏薛叶阎余潘杜戴夏钟汪田任姜范方石姚谭廖邹熊金陆郝孔白崔康毛邱秦江史顾侯邵孟龙万段钱汤尹黎易常武乔贺赖龚文庞樊兰殷施陶洪翟安颜倪严牛温季俞章鲁葛伍韦申尤毕聂丛焦柳邢莫祁岳齐梅盛庄辛管祝涂谷时舒耿牟卜詹关苗凌费纪靳谈'.split(''),
)
const ALIAS_NON_NAME = new Set([
  '周一', '周二', '周三', '周四', '周五', '周六', '周日', '周天', '周末', '周内', '周年', '周围', '周全', '周到',
  '谈到', '谈成', '谈拢', '谈好', '谈事', '谈话', '谈判', '谈天', '许多', '许可', '许久', '许愿', '许诺',
  '黄油', '黄瓜', '黄豆', '黄金', '黄梅', '黄色', '黄昏', '黄河', '黄山', '白天', '白糖', '白菜', '白水', '白跑', '白忙', '白说', '白纸', '白板', '白鞋', '白色', '白发', '白搭',
  '高兴', '高铁', '高速', '高中', '高温', '高压', '高低', '高脚', '高考', '高度', '钟表', '钟头', '钟楼', '钟点',
  '毛病', '毛巾', '毛衣', '毛线', '方向', '方便', '方法', '方式', '方案', '方面',
  '万一', '万分', '完全', '常年', '平时', '安稳', '安静', '安心', '安全', '安排',
  '知道', '知识', '知足', '知情', '知觉', '知名', '林子', '陈旧', '石头', '田里', '金子', '江北', '江南', '未免', '未必', '未来', '未知', '未婚', '成年',
])

function extractRecordAliasSignal(rec) {
  // Uses exact upstream extractScopeAliases on single record for kin/self, plus surname-safe kin & honorific stems
  const single = extractScopeAliases([rec], '')
  const kinBindings = [...single.kinBindings]
  const uText = String(rec.user || '')
  const selfNames = []
  const selfRe = /(?:我叫|我的名字(?:是|叫)|我大名叫)([\u4e00-\u9fff]{2,3})(?=[，,。！？；：、\s]|$)/g
  let m
  while ((m = selfRe.exec(uText)) !== null) selfNames.push(m[1])

  // Supplement kin bindings for common surnames (e.g. 张, 周) blocked by upstream FORBIDDEN_IN_GIVEN_NAME on c0
  const extraKinMap = [
    [['我爸', '爸爸', '老爷子'], /(?:我爸|老爸)(?:叫|大名叫|是)?([\u4e00-\u9fff]{2,3})(?=[，,。！？；：、\s]|$)/g],
    [['我妈', '妈妈'], /(?:我妈|老妈)(?:叫|大名叫|是)?([\u4e00-\u9fff]{2,3})(?=[，,。！？；：、\s]|$)/g],
    [['我哥', '哥哥', '表哥', '堂哥'], /(?:我哥|我表哥|我堂哥)(?:叫|是)?([\u4e00-\u9fff]{2,3})(?=[，,。！？；：、\s]|$)/g],
    [['我姐', '姐姐', '表姐', '堂姐'], /(?:我姐|我表姐|我堂姐)(?:叫|是)?([\u4e00-\u9fff]{2,3})(?=[，,。！？；：、\s]|$)/g],
    [['我老婆', '我对象', '媳妇'], /(?:我老婆|我对象|我媳妇)(?:叫|是)([\u4e00-\u9fff]{2,3})(?=[，,。！？；：、\s]|$)/g],
    [['我老公', '我对象'], /(?:我老公)(?:叫|是)([\u4e00-\u9fff]{2,3})(?=[，,。！？；：、\s]|$)/g],
  ]
  for (const [forms, re] of extraKinMap) {
    re.lastIndex = 0
    while ((m = re.exec(uText)) !== null) {
      const cand = m[1]
      if (ALIAS_SURNAMES.has(cand[0]) && !ALIAS_NON_NAME.has(cand) && !/[的了是在有和去来住做说看想回]/.test(cand.slice(1))) {
        kinBindings.push({ forms, targets: [cand] })
      }
    }
  }

  const hons = []
  const honRe = /([\u4e00-\u9fff]{2})(姐|哥)(?![夫妹弟们])/g
  while ((m = honRe.exec(uText)) !== null) {
    const g2 = m[1]
    if (!ALIAS_NON_NAME.has(g2) && g2[1] !== '一') hons.push([g2, m[0]])
  }
  return { kinBindings, selfNames, hons }
}

const SINGULAR_KIN_KEYS = new Set(['我爸', '我妈', '外婆', '外公', '爷爷', '奶奶', '我老公', '我老婆', '我对象', '我男朋友', '我女朋友'])

function assembleAliasTableFromSignals(signals, activeRecords, activeIndex) {
  if (!signals.length || !activeRecords.length) return { kinBindings: [], personEquivGroups: [] }
  const maxIdx = activeRecords.length - 1
  const selfNames = new Set()
  const roleMap = new Map()
  const givenWithHon = new Map()

  for (let i = 0; i < signals.length && i <= maxIdx; i += 1) {
    const sig = signals[i]
    if (!sig) continue
    for (const sn of sig.selfNames) selfNames.add(sn)
    for (const kb of sig.kinBindings) {
      const key = kb.forms[0]
      if (!roleMap.has(key)) roleMap.set(key, { forms: kb.forms, singular: SINGULAR_KIN_KEYS.has(key), names: new Set() })
      const entry = roleMap.get(key)
      for (const t of kb.targets) entry.names.add(t)
    }
    for (const [g2, fullHon] of sig.hons) {
      if (!givenWithHon.has(g2)) givenWithHon.set(g2, new Set())
      givenWithHon.get(g2).add(fullHon)
    }
  }

  const personEquivGroups = []
  const kinBindings = []
  const seenEquiv = new Set()
  const pushEquiv = (arr) => {
    const uniq = [...new Set(arr)].filter((x) => !selfNames.has(x))
    if (uniq.length < 2) return
    const k = uniq.slice().sort().join('|')
    if (seenEquiv.has(k)) return
    seenEquiv.add(k)
    personEquivGroups.push(uniq)
  }

  for (const [, entry] of roleMap.entries()) {
    const validNames = [...entry.names].filter((n) => !selfNames.has(n))
    if (!validNames.length) continue
    const allPersonNames = new Set(validNames)
    for (const name of validNames) {
      if (name.length === 3 && ALIAS_SURNAMES.has(name[0]) && !/(?:阿婆|阿公|阿姨)$/.test(name)) {
        const g2 = name.slice(1)
        if (!ALIAS_NON_NAME.has(g2)) {
          const p = activeIndex.postings.get(g2) || []
          const standaloneRe = new RegExp(`(?<!${name[0]})${g2}`)
          for (const idx of p) {
            if (idx <= maxIdx && standaloneRe.test(activeRecords[idx].user || '')) {
              allPersonNames.add(g2)
              pushEquiv([name, g2])
              break
            }
          }
        }
        const aLast = '阿' + name[2]
        const pa = activeIndex.postings.get(aLast) || []
        for (const idx of pa) {
          if (idx <= maxIdx && (activeRecords[idx].user || '').includes(aLast)) {
            allPersonNames.add(aLast)
            pushEquiv([name, aLast])
            break
          }
        }
      }
    }
    if (entry.singular && allPersonNames.size >= 2) pushEquiv([...allPersonNames])
    kinBindings.push({ forms: entry.forms, targets: [...allPersonNames] })
  }

  for (const [g2, hons] of givenWithHon.entries()) {
    const p = activeIndex.postings.get(g2) || []
    if (!p.length) continue
    const fullRe = new RegExp(`([\\u4e00-\\u9fff])${g2}`, 'g')
    const matchedFull = new Set()
    for (const idx of p) {
      if (idx > maxIdx) break
      const u = activeRecords[idx].user || ''
      let fm
      fullRe.lastIndex = 0
      while ((fm = fullRe.exec(u)) !== null) {
        if (ALIAS_SURNAMES.has(fm[1]) && fm[1] !== '一') matchedFull.add(fm[1] + g2)
      }
    }
    if (matchedFull.size === 1) {
      const fullName = [...matchedFull][0]
      if (!selfNames.has(fullName)) {
        const grp = new Set([fullName, ...hons])
        for (const roleChar of ['编', '总']) {
          const bg = fullName[0] + roleChar
          const pr = activeIndex.postings.get(bg) || []
          if (!pr.length) continue
          const s0RoleRe = new RegExp(`${fullName[0]}(?:编(?!辑|码|号|织|写|排|程)|总(?!是|算|共|之|计|结|体|归))`)
          for (const idx of pr) {
            if (idx <= maxIdx && s0RoleRe.test(activeRecords[idx].user || '')) {
              grp.add(bg)
              break
            }
          }
        }
        pushEquiv([...grp])
      }
    }
  }

  return { kinBindings, personEquivGroups }
}

// ============================================================================
// 6. Legacy Helpers (Exact Upstream Parity Mode)
// ============================================================================

const SYS_LEGACY_BASE = '你是用户长期聊天的伴侣，下面是你们过去的聊天片段和最近的对话，请根据记忆自然地回答用户这句话。'

function effectiveMinScore(recordCount, targetMinScore) {
  const low = Math.min(targetMinScore, 1.2)
  if (recordCount <= 30) return low
  if (recordCount >= 200) return targetMinScore
  const ratio = (recordCount - 30) / (200 - 30)
  return Math.round((low + (targetMinScore - low) * ratio) * 100) / 100
}

function clipKeepTerms(text, n, anchor, tzOffsetMs) {
  const src = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (n <= 0) return ''
  if (src.length <= n) return src
  let cut = Math.max(0, n - 1)
  for (const h of resolveRelativeDates(src, anchor, tzOffsetMs)) {
    const s = Number(h.index)
    const e = s + String(h.term || '').length
    if (Number.isFinite(s) && s >= 0 && cut > s && cut < e) { cut = s; break }
  }
  return `${src.slice(0, cut)}…`
}

function renderRecallBlockWithUsed(
  hits,
  {
    maxChars = 900,
    itemChars = 200,
    now,
    tzOffsetMs = TZ_OFFSET_MS,
    tail = RECALL_TAIL,
    hint = '',
    slackHits = [],
    records = null,
    stitchEpisodes = true,
  } = {},
) {
  if (!hits?.length) return { block: '', chosenHits: [] }
  const list = []
  const seenText = new Set()
  const dedupKey = (rec) => `${String(rec?.text ?? '').replace(/\s+/g, '')}|${ymd(rec?.eventAt || rec?.createdAt, tzOffsetMs)}`
  for (const h of hits) {
    const rec = h?.rec ?? {}
    const key = dedupKey(rec)
    if (key && seenText.has(key)) continue
    if (key) seenText.add(key)
    list.push(h)
  }
  const head = Number.isFinite(now) ? `【记忆·相关的存档原文｜现在 ${clockText(now, tzOffsetMs)}】` : '【记忆·相关的存档原文】'
  const reserve = head.length + hint.length + tail.length + 6
  const bodyBudget = Math.max(0, maxChars - reserve)
  if (bodyBudget < 20) return { block: '', chosenHits: [] }

  const chosen = []
  const chosenKeys = new Set()
  let used = 0
  const hitKey = (hit) => hit?.rec?.id ?? hit?.rec ?? hit
  for (const [i, hit] of list.entries()) {
    const when = ymd(hit.rec.eventAt || hit.rec.createdAt, tzOffsetMs)
    const prefix = `${i + 1}. (${when}) `
    const anchor = hit.rec.spokenAt ?? hit.rec.eventAt ?? hit.rec.createdAt
    const body = inlineDateHints(clipKeepTerms(hit.rec.text, itemChars, anchor, tzOffsetMs), anchor, tzOffsetMs)
    const lineLen = prefix.length + body.length
    const sep = chosen.length ? 1 : 0
    if (used + sep + lineLen <= bodyBudget) {
      chosen.push({ hit, when, body, stub: false, key: hitKey(hit) })
      chosenKeys.add(hitKey(hit))
      used += sep + lineLen
      continue
    }
    const avail = bodyBudget - used - sep - prefix.length
    if (!chosen.length || avail >= 40) {
      const stubRaw = clipKeepTerms(hit.rec.text, Math.max(0, avail), anchor, tzOffsetMs)
      const stub = stubRaw ? inlineDateHints(stubRaw, anchor, tzOffsetMs) : ''
      if (stub && used + sep + prefix.length + stub.length <= bodyBudget) {
        chosen.push({ hit, when, body: stub, stub: true, key: hitKey(hit) })
        chosenKeys.add(hitKey(hit))
        used += sep + prefix.length + stub.length
      }
    }
    break
  }
  if (!chosen.length) return { block: '', chosenHits: [] }

  const blockText = (bodyLines, notice = '') => [head, hint, bodyLines.join('\n'), notice, tail].filter(Boolean).join('\n')
  const countMissing = (keys) => {
    const seen = new Set(keys)
    let remaining = 0
    for (const hit of list) {
      const key = hitKey(hit)
      if (seen.has(key)) continue
      seen.add(key)
      remaining += 1
    }
    return remaining
  }
  const formatLines = (arr) => arr.map((c, idx) => `${idx + 1}. (${c.when}) ${c.body}`)
  const noticeText = (n) => `（另有 ${n} 条相关记录未显示）`
  const fits = (bodyLines, text) => blockText(bodyLines, text).length <= maxChars

  const primaryMissing = countMissing(chosen.map((c) => c.key))
  let slackAppended = 0
  if (primaryMissing === 0 && Array.isArray(slackHits) && slackHits.length) {
    for (const sh of slackHits) {
      const rec = sh?.rec ?? {}
      const sKey = hitKey(sh)
      const dKey = dedupKey(rec)
      if (chosenKeys.has(sKey) || (dKey && seenText.has(dKey))) continue
      const when = ymd(rec.eventAt || rec.createdAt, tzOffsetMs)
      const prefix = `${chosen.length + 1}. (${when}) `
      const anchor = rec.spokenAt ?? rec.eventAt ?? rec.createdAt
      const body = inlineDateHints(clipKeepTerms(rec.text, itemChars, anchor, tzOffsetMs), anchor, tzOffsetMs)
      const lineLen = prefix.length + body.length
      if (used + 1 + lineLen + 2 <= bodyBudget) {
        if (dKey) seenText.add(dKey)
        chosenKeys.add(sKey)
        chosen.push({ hit: sh, when, body, stub: false, key: sKey })
        used += 1 + lineLen
        slackAppended += 1
      }
    }
  }

  let notice = ''
  if (primaryMissing > 0 && primaryMissing <= 3) {
    const text = noticeText(primaryMissing)
    if (fits(formatLines(chosen), text)) notice = text
    else if (chosen.length > 1 && chosen[chosen.length - 1].stub) {
      const shorter = chosen.slice(0, -1)
      const rest = countMissing(shorter.map((c) => c.key))
      if (rest > 0 && rest <= 3) {
        const alt = noticeText(rest)
        if (fits(formatLines(shorter), alt)) {
          chosen.length = shorter.length
          notice = alt
        }
      }
    }
  }

  let finalChosen = chosen
  let finalLines = formatLines(chosen)
  if (stitchEpisodes && Array.isArray(records) && records.length && chosen.length > 1) {
    const chosenHits = chosen.map((c) => c.hit)
    const needFallbackStitch = slackAppended === 0 && hasSeparatedImmediatePair(chosenHits, records)
    if (slackAppended > 0 || needFallbackStitch) {
      const byHit = new Map(chosen.map((c) => [c.hit, c]))
      const stitchOpts = slackAppended > 0 ? undefined : { maxTurnGap: 1, maxTimeGapMs: 30 * 60 * 1000 }
      const stitchedHits = stitchRenderedEpisodes(chosenHits, records, stitchOpts)
      const stitchedChosen = stitchedHits.map((h) => byHit.get(h)).filter(Boolean)
      if (stitchedChosen.length === chosen.length) {
        const stitchedLines = formatLines(stitchedChosen)
        if (fits(stitchedLines, notice)) {
          finalLines = stitchedLines
          finalChosen = stitchedChosen
        }
      }
    }
  }

  return {
    block: blockText(finalLines, notice),
    chosenHits: finalChosen.map((c) => c.hit),
  }
}

function unindexTail(index, records, targetLen) {
  for (let idx = records.length - 1; idx >= targetLen; idx -= 1) {
    const rec = records[idx]
    const g = index.grams.get(rec.id)
    const baseLen = index.docLen.get(rec.id) || 0
    const kwSet = index.keywords.get(rec.id)
    if (g) {
      for (const t of g.keys()) {
        const prevDf = index.df.get(t) || 0
        if (prevDf <= 1) index.df.delete(t)
        else index.df.set(t, prevDf - 1)
        const p = index.postings.get(t)
        if (p && p.length && p[p.length - 1] === idx) {
          p.pop()
          if (!p.length) index.postings.delete(t)
        }
      }
    }
    if (kwSet) {
      const popKw = (k) => {
        const p = index.kwPost.get(k)
        if (p && p.length && p[p.length - 1] === idx) {
          p.pop()
          if (!p.length) index.kwPost.delete(k)
        }
      }
      for (const k of kwSet) {
        popKw(k)
        if (k.length > 2) {
          for (const sub of queryGrams(k).keys()) popKw(sub)
        }
      }
    }
    index.grams.delete(rec.id)
    index.baseGrams.delete(rec.id)
    index.docLen.delete(rec.id)
    index.keywords.delete(rec.id)
    index.totalLen = Math.max(0, index.totalLen - baseLen)
    index.docCount = Math.max(0, index.docCount - 1)
  }
  index.n = index.docCount || 1
  index.avgLen = index.totalLen / index.n || 1
  records.length = targetLen
}

// ============================================================================
// 7. Mnemonic Engine
// ============================================================================

// Universal life-domain facet patterns (persona-neutral).
const FACET_RULES_R9 = [
  ['HEALTH_BODY', /医院|复查|复诊|体检|挂号|诊所|牙|吃药|服药|药期|过敏|发炎|湿疹|肠胃|胃|腰|头疼|头痛|发烧|感冒|咳嗽|伤口|拆线|手术|血压|体重/],
  ['DIET_HABIT', /忌口|吃素|不吃|不碰|戒|解禁|少吃|清淡|辣|甜|咸|茶|饮品|奶茶|咖啡|酒|汤|做饭|下厨|菜谱|菜单|早餐|午饭|晚饭|夜宵|外卖/],
  ['FITNESS_SLEEP', /跑步|夜跑|晨跑|步数|健身|锻炼|散步|慢走|瑜伽|游泳|羽毛球|睡觉|熬夜|失眠|早起|闹钟|午休|耳塞|噪音|吵|休息/],
  ['FINANCE_LEDGER', /借|欠|垫|还钱|还清|转账|账|钱|房租|物业费|水电费|电费|押金|工资|月薪|奖金|预算|花了|花费|省钱|攒钱|发票|报销/],
  ['GIFT_WISH', /礼物|生日|送给|寄给|寄了|准备送|想买|心愿|请客|请.{1,4}吃|请.{1,4}喝|纪念日|红包|惊喜|手写/],
  ['WORK_SHIFT', /请假|补休|调休|值班|替班|换班|顶班|加班|考试|考证|面试|答辩|比赛|竞标|投标|合同|项目|交稿|汇报|出差|入职|离职/],
  ['HOME_REPAIR', /修|坏了|漏水|零件|配件|五金|工具|拆开|换了|灯泡|开关|水管|门锁|窗帘|灯|搬家|退租|房东|租客|邻居|楼上|楼下|阳台/],
  ['BOOKS_CREATIVE', /《|读完|看完|书|页|章|借书|还书|故事|续写|接着编|设定|草稿|文案|写信|信件|相册|照片|日记|笔记/],
  ['PET_CARE', /猫|狗|宠物|毛孩子|体重|称重|猫粮|狗粮|罐头|猫砂|零食|航空箱|牵引绳|兽医|疫苗|驱虫|寄养/],
]

function matchLifeFacetsR9(text) {
  const s = String(text || '')
  if (!s) return []
  const out = []
  for (const [fid, rx] of FACET_RULES_R9) {
    if (rx.test(s)) out.push(fid)
  }
  return out
}

function splitSubDocsR9(userText, asstText, carryStr) {
  const u = String(userText || '').trim()
  const a = String(asstText || '').replace(/\s+/g, ' ').trim().slice(0, 160)
  const carry = String(carryStr || '').trim()
  const sents = u.split(/(?<=[。！？；\n])/).map((x) => x.trim()).filter(Boolean)
  const chunks = []
  if (sents.length <= 2 && u.length <= 180) {
    chunks.push(u)
  } else {
    let buf = ''
    let count = 0
    for (const s of sents) {
      if (buf && (count >= 2 || buf.length + s.length > 180)) {
        chunks.push(buf)
        buf = s.slice(0, 180)
        count = 1
      } else {
        buf = buf ? `${buf}${s}` : s.slice(0, 180)
        count += 1
      }
    }
    if (buf) chunks.push(buf)
  }
  if (!chunks.length) chunks.push('')
  const headParts = [chunks[0], a, carry].filter(Boolean)
  chunks[0] = headParts.join(' ')
  return chunks.filter(Boolean).slice(0, 8)
}

function extractRareSessionGramsR9(text, dfMap, maxDf) {
  const s = String(text || '')
  const out = []
  const seen = new Set()
  for (const run of (s.match(/[\u4e00-\u9fff]{2,}/g) || [])) {
    for (let k = 0; k <= run.length - 2; k += 1) {
      const bg = run.slice(k, k + 2)
      if (seen.has(bg) || BOILERPLATE_GRAM_RE.test(bg)) continue
      if (/[一二三四五六七八九十零两半月日号周星点分年天]/.test(bg)) continue
      seen.add(bg)
      const df = dfMap ? (dfMap.get(bg) || 0) : 0
      if (df <= maxDf) {
        out.push(bg)
        if (out.length >= 6) return out
      }
    }
  }
  return out
}

// ============================================================================
// R17: Stage-2 Evidence Card Deterministic Grounding Validator (Main only)
// ============================================================================
const R17_LINK_GENERIC_GRAM_RE = /^(?:用户|当前|眼下|话头|对应|触发|事件|事项|相关|记忆|候选|关联|问题|没有|暂无|闲聊|寒暄|今天|明天|昨天|提醒|注意|准备|打算|一下|一个|已经|还是|应该|可能|觉得|知道)$/
const R17_COND_QUALIFIER_RE = /(?:如果|要是|假如|万一|除非|前提|条件|仅当|只有|只要|否则|不然|未满|超过|达到)/
const R17_COND_TURN_RE = /(?:如果|要是|假如|万一|除非|前提|条件|仅当|只有|只要|否则|不然|的话|才|就|未满|超过|达到|必须|务必|需要|得先|要求|限制|才能|方可)/
const R17_COND_CONNECTOR_STRIP_RE = /(?:前提是?|条件是?|如果是?|要是|假如|万一|除非|仅当|只有|只要)[：:\s]*/g
const R17_EMPTY_LINK_RE = /^(?:无|没有|暂无|纯闲聊|寒暄|无直接关联|与候选无|不触发|无关)/
const R17_EMPTY_AVOID_RE = /^(?:无|没有|暂无|无须|无需|不需要|暂无禁忌)$/

export function extractCharBigramsR17(text) {
  const s = String(text || '').toLowerCase()
  const runs = s.match(/[\u4e00-\u9fffA-Za-z0-9]{2,}/g) || []
  const out = []
  for (const run of runs) {
    for (let i = 0; i <= run.length - 2; i += 1) {
      out.push(run.slice(i, i + 2))
    }
  }
  return out
}

export function validateEvidenceCardR17({
  selection,
  evidenceRecs,
  mustRecs = null,
  privacyRecs = null,
  qStr,
  recentTurnsText = '',
  activeIndex = null,
  totalActiveRecords = 1,
  clockStr = '',
  deadlineForward = true,
  requireQuestionDirectLink = false,
  strictMust = false,
  rejectStandingLink = false,
  maxAvoidChars = 24,
  literalEvidence = false,
}) {
  const empty = { link: '', must: [], avoid: '', active: false }
  if (!selection || typeof selection !== 'object') return empty
  const rawLink = typeof selection.link === 'string' ? selection.link : ''
  const rawMust = Array.isArray(selection.must) ? selection.must : []
  const rawAvoid = typeof selection.avoid === 'string' ? selection.avoid : ''
  if (!rawLink.trim() && !rawMust.length && !rawAvoid.trim()) return empty

  const cleanTagIds = (v) => String(v || '')
    .replace(/\[?#\d+\]?|第\d+轮/g, '')
    .replace(/\s+/g, ' ')
    .trim()

  const buildTurnFull = (recs) => (recs || []).map((rec) => {
    const rawText = `${rec.user || ''}\n${rec.assistant || ''}`
    const hintedText = literalEvidence ? rawText : inlineDateHintsV2(rawText, rec.createdAt, { short: false, bareLunarChu: true, deadlineForward })
    const lower = hintedText.toLowerCase()
    const bgSet = new Set(extractCharBigramsR17(hintedText))
    return { rec, rawText, hintedText, lower, bgSet }
  })
  const turnFullList = buildTurnFull(evidenceRecs)
  const mustTurnList = Array.isArray(mustRecs) ? buildTurnFull(mustRecs) : turnFullList
  const privTexts = Array.isArray(privacyRecs) && privacyRecs.length
    ? buildTurnFull(privacyRecs).map((t) => t.hintedText).join('\n')
    : ''
  const nonPrivMustTexts = mustTurnList.map((t) => t.hintedText).join('\n')

  const maxRareDf = Math.max(25, Math.floor(0.05 * Math.max(1, Number(totalActiveRecords) || 1)))
  const maxLinkRareDf = requireQuestionDirectLink
    ? Math.max(20, Math.floor(0.035 * Math.max(1, Number(totalActiveRecords) || 1)))
    : maxRareDf
  const isRareContentGram = (bg, dfCap = maxRareDf) => {
    if (!bg || bg.length < 2) return false
    if (BOILERPLATE_GRAM_RE.test(bg) || R17_LINK_GENERIC_GRAM_RE.test(bg)) return false
    const df = activeIndex?.df ? (activeIndex.df.get(bg) || 0) : 0
    return df <= dfCap
  }

  // 1) must[]: >= 0.6 char-bigram overlap with full text of a chosen turn, every digit-run present;
  //    drop #ids; under strictMust (isR18+) cap 3, validate against non-standing/non-privacy top picks, and reject conditional thresholds.
  const validMust = []
  const seenMust = new Set()
  const mustCap = strictMust ? 3 : 4
  if (mustTurnList.length > 0) {
    for (const item of rawMust) {
      if (validMust.length >= mustCap) break
      const cleaned = cleanTagIds(item)
      if (!cleaned || cleaned.length < 2 || cleaned.length > 42 || seenMust.has(cleaned)) continue
      const hasCond = R17_COND_QUALIFIER_RE.test(cleaned)
      if (strictMust && (hasCond || /(?:连着.{0,4}天|连续.{0,4}天|满.{0,4}天)/.test(cleaned))) continue
      const digitRuns = cleaned.match(/\d+/g) || []
      if (privTexts && digitRuns.some((d) => privTexts.includes(d) && !nonPrivMustTexts.includes(d))) continue
      const fullBgs = extractCharBigramsR17(cleaned)
      const subClean = hasCond ? cleaned.replace(R17_COND_CONNECTOR_STRIP_RE, '').trim() : ''
      const subBgs = (hasCond && subClean.length >= 2) ? extractCharBigramsR17(subClean) : []
      let matched = false
      for (const tf of mustTurnList) {
        if (digitRuns.some((d) => !tf.hintedText.includes(d))) continue
        if (fullBgs.length === 0) {
          if (tf.lower.includes(cleaned.toLowerCase())) { matched = true; break }
          continue
        }
        let hit = 0
        for (const bg of fullBgs) {
          if (tf.bgSet.has(bg)) hit += 1
        }
        if (hit / fullBgs.length >= 0.6) {
          matched = true
          break
        }
        if (hasCond && subBgs.length >= 1 && R17_COND_TURN_RE.test(tf.hintedText)) {
          let subHit = 0
          for (const bg of subBgs) {
            if (tf.bgSet.has(bg)) subHit += 1
          }
          if (subHit / subBgs.length >= 0.6) {
            matched = true
            break
          }
        }
      }
      if (matched) {
        seenMust.add(cleaned)
        validMust.push(cleaned)
      }
    }
  }

  // 2) link: under requireQuestionDirectLink (isR18+), must share >= 1 rare corpus-IDF bigram directly with qStr.
  let validLink = ''
  if (turnFullList.length > 0) {
    const cleanedLink = cleanTagIds(rawLink)
    const linkHasStandingDistort = rejectStandingLink && /(?:破例|例外|叫我|喊我|称呼|触发.*叫|上班.*叫|下班.*叫)/.test(cleanedLink)
    if (
      cleanedLink.length >= 4 &&
      cleanedLink.length <= 56 &&
      !R17_EMPTY_LINK_RE.test(cleanedLink) &&
      !linkHasStandingDistort
    ) {
      const ctxText = requireQuestionDirectLink ? String(qStr || '') : `${qStr || ''}\n${recentTurnsText || ''}`
      const nonPrivTurnList = rejectStandingLink ? turnFullList.filter((tf) => !tf.rec?.privacyGuard) : turnFullList
      const allAllowedForDigits = `${nonPrivTurnList.map((t) => t.hintedText).join('\n')}\n${qStr || ''}\n${recentTurnsText || ''}\n${clockStr || ''}`
      const linkDigits = cleanedLink.match(/\d+/g) || []
      const digitsOk = linkDigits.every((d) => allAllowedForDigits.includes(d))
      if (digitsOk && nonPrivTurnList.length > 0) {
        const linkBgs = [...new Set(extractCharBigramsR17(cleanedLink))].filter((bg) => isRareContentGram(bg, maxLinkRareDf))
        const ctxBgSet = new Set(extractCharBigramsR17(ctxText))
        const sharesTurn = linkBgs.some((bg) => nonPrivTurnList.some((tf) => tf.bgSet.has(bg)))
        const sharesCtx = linkBgs.some((bg) => ctxBgSet.has(bg))
        if (sharesTurn && sharesCtx) {
          validLink = cleanedLink
        }
      }
    }
  }

  // 3) avoid: <= maxAvoidChars, no digits.
  let validAvoid = ''
  const cleanedAvoid = cleanTagIds(rawAvoid)
  if (
    cleanedAvoid.length >= 2 &&
    cleanedAvoid.length <= maxAvoidChars &&
    !/\d/.test(cleanedAvoid) &&
    !R17_EMPTY_AVOID_RE.test(cleanedAvoid)
  ) {
    validAvoid = cleanedAvoid
  }

  const active = Boolean(validLink || validMust.length || validAvoid)
  return { link: validLink, must: validMust, avoid: validAvoid, active }
}

// ============================================================================
// R18 Stage-A Multi-Stream Strict-Superset Booster (Zero Persona Literals)
// ============================================================================

const R18_BG_FUNC_CHARS = new Set(
  '的了是在有和就都而及与着或一不也没很太真更最把被让给向往从到在跟比按拿用我你他她它们咱们这那哪谁啥什怎吗呢吧啊呀哦嗯啦嘛哈呗唉哇噢'.split(''),
)
const R18_STOP_BG_SET = new Set(
  '今天|明天|昨天|现在|刚才|最近|这几|几天|那会|时候|什么|怎么|为什|因为|所以|如果|要是|虽然|但是|不过|而且|或者|还是|已经|一直|一下|一点|一些|一个|一块|一起|一般|一样|肯定|可能|应该|大概|估计|觉得|感觉|知道|看到|听到|想到|记得|好像|差不|不多|没啥|没事|不用|不要|不能|不会|可以|需要|准备|打算|开始|出来|出去|回来|回去|过来|过去|起来|下来|上去|下去|里头|外头|上头|下头|这边|那边|这里|那里|这么|那么|这样|那样|多少|几个|哪天|几号|咱们|我们|你们|他们|她们|自己|人家|大家|别人|东西|事情|地方|问题|情况|意思|样子|用户'.split('|'),
)
const R18_AA_NICK_STOP_RE = /^(?:妈妈|爸爸|姐姐|哥哥|弟弟|妹妹|爷爷|奶奶|姥姥|叔叔|阿姨|伯伯|姑姑|舅舅|婆婆|公公|宝宝|娃娃|谢谢|刚刚|常常|天天|偏偏|明明|慢慢|渐渐|早早|乖乖|好好|白白|偷偷|轻轻|静静|默默|纷纷|往往|处处|时时|事事|人人|家家|年年|月月|日日|次次|回回|趟趟|句句|字字|步步|层层|点点|滴滴|说说|笑笑|看看|想想|走走|聊聊|吃吃|喝喝|睡睡|玩玩|写写|画画|算算|理理|嗯嗯|哈哈|嘿嘿|呜呜|拜拜|啧啧|哇哇|啊啊|哦哦|略略)$/
const R18_FILLER_ONLY_RE = /^(?:哈哈+|嘿嘿+|嗯+|哦+|啊+|好+|行+|对+|是+|噢+|呜+|唉+|好吧|好的|好嘞|行吧|可以|是的|对呀|对啊|好的呀|知道啦|知道了|明白|收到|晚安|早安|去吧|拜拜|没问题|好滴)+$/

const R18_NUM_FACT_RE = /(?:\d+\s*(?:块|元|毛|角|分|万|千|百|斤|两|克|公斤|米|厘米|毫米|公里|度|页|章|节|本|册|篇|封|条|笔|次|回|趟|天|周|星期|月|年|号|日|点|秒|小时|钟头|岁|个|只|件|套|双|瓶|罐|盒|袋|箱|杯|碗|盘|张|台|把|辆|折|倍|%)|[一二三四五六七八九十百千万两半]+\s*(?:块|元|毛|万|千|百|斤|公斤|米|页|本|册|笔|次|回|趟|天|周|个月|年|号|点|小时|钟头|岁|个|只|件|套|双|瓶|罐|盒|袋|箱|折|倍))/
const R18_DATE_EXPR_RE = /(?:\d{1,2}\s*月\s*\d{1,2}\s*[号日]?|(?:正|腊|冬|[一二三四五六七八九十]{1,2})月(?:初[一二三四五六七八九十]|十[一二三四五六七八九]?|廿[一二三四五六七八九]?|三十|\d{1,2}[号日]?)|(?:初[一二三四五六七八九十]|廿[一二三四五六七八九])|(?:这|下|上|本)?(?:周|星期|礼拜)[一二三四五六日天末]|明天|后天|大后天|昨天|前天|月底|月初|月中|年底|年初|年中|周末|下个月|上个月|\d{1,2}\s*[号日](?:那[天晚]|上午|中午|下午|晚上|前|后|之前|以前|截止|交|去|回|到))/
const R18_LEDGER_IOU_RE = /(?:借给|借了|借我|借他|借她|欠我|欠他|欠她|还欠|垫付|垫了|先垫|替[^，。！？\n]{0,6}垫|还钱|还我|还他|还她|还清|结清|报销|转账|转给|转了|押金|定金|尾款|房租|水电费|物业费|分摊|AA|凑份子|份子钱|随礼|红包|余额|超支|预算|花超|攒了|存了)/
const R18_LEDGER_PROMISE_RE = /(?:答应|说好|约好|约了|定了|定在|排在|商量好|说定|许诺|保证|欠[^，。！？\n]{0,6}一顿|请客|请[^，。！？\n]{0,6}吃|回礼|送[^，。！？\n]{0,6}礼|给[^，。！？\n]{0,6}带|帮[^，。！？\n]{0,6}买|替[^，。！？\n]{0,6}带|还没回|还没答复|等[^，。！？\n]{0,6}消息|等[^，。！？\n]{0,6}信儿|等[^，。！？\n]{0,6}通知|周[一二三四五六日天][^，。！？\n]{0,8}回|之前[^，。！？\n]{0,8}回|截止|到期|待办|备忘|别忘|提醒我|记着)/
const R18_LEDGER_HEALTH_RE = /(?:医生|大夫|医院|门诊|复查|复诊|体检|化验|拍片|吃药|涂药|换药|拆线|伤口|发炎|过敏|忌口|少吃|别吃|戒了|控糖|控零食|少喝|不能喝|不能吃|不能碰|别碰|拉伤|扭伤|发烧|感冒|咳嗽|胃炎|肠胃|失眠|恐高|晕车|血压|血糖|体重|称了)/
const R18_LEDGER_SECRET_RE = /(?:保密|别说出去|别往外说|别往外传|别告诉|先别说|瞒着|偷偷|背着|私下|千万别提|别提这|别跟[^，。！？\n]{0,6}提|立个规矩|约定好|说好了不|不许提|不能提|别声张|让我别说|嘱咐[^，。！？\n]{0,6}别)/
const R18_LEDGER_WORK_RE = /(?:改到|改成|改期|取消|推迟|延后|提前|作废|不算数|换了|换成|换人|调岗|调班|换班|顶班|加班|值班|出差|离职|入职|转正|升职|降薪|涨薪|涨到|降到|搬家|搬走|退租|续租|签合同|定稿|改稿|交稿|归档|验收|结项|批了|没批|驳回)/
const R18_CONT_ADDENDUM_RE = /(?:后来补充|补记|顺便说|顺带一提|对了|还有件事|差点忘了|漏说了|接着[^，。！？\n]{0,6}说|刚才想到|另外还有|补充一下|再记一笔|记了一笔|记在备忘)/
const R18_LEDGER_ACTION_RE = /(?:修好|送修|返厂|报修|坏了|碎了|裂了|漏水|断了|丢了|找回|退货|换货|退款|寄出|寄到|收到|签收|取件|下单|买到|缺货|调货|配了|新配|重配)/

const R18_Q_DATE_RE = /(?:几号|哪天|哪一天|几月|什么时候|啥时候|星期几|周几|什么日子|哪天到期|哪天去|日历|备忘)/
const R18_Q_MONEY_SHOP_RE = /(?:钱|块|元|买|花|账|余额|预算|报销|借|欠|还|垫|红包|礼|打折|便宜|贵|超支|省着|手头|工资|房租|转账|付款|请客|凑)/
const R18_Q_HEALTH_BODY_RE = /(?:吃|喝|零食|奶茶|甜|辣|冰|酒|夜宵|胃|疼|痛|药|医院|复查|身体|熬夜|睡|累|嗓子|感冒|过敏|忌口|减肥|胖|瘦|运动|跑|爬|高|袖|伤)/
const R18_Q_SOCIAL_REPLY_RE = /(?:回[^，。！？\n]{0,6}消息|怎么回|咋回|跟[^，。！？\n]{0,6}聊|跟[^，。！？\n]{0,6}说|见[^，。！？\n]{0,4}面|群里|问我|找我|约我|去不去|答应|推掉|开口|提起|说起)/

function isNonStopBigramR18(bg) {
  if (!bg || bg.length !== 2) return false
  const c0 = bg.charCodeAt(0)
  const c1 = bg.charCodeAt(1)
  if (c0 < 0x4e00 || c0 > 0x9fff || c1 < 0x4e00 || c1 > 0x9fff) return false
  if (R18_BG_FUNC_CHARS.has(bg[0]) && R18_BG_FUNC_CHARS.has(bg[1])) return false
  if (R18_STOP_BG_SET.has(bg) || BOILERPLATE_GRAM_RE.test(bg)) return false
  return true
}

function extractNonStopBigramsR18(text) {
  const s = String(text || '')
  const out = []
  const seen = new Set()
  const runs = s.match(/[\u4e00-\u9fff]{2,}/g) || []
  for (const run of runs) {
    for (let i = 0; i + 1 < run.length; i += 1) {
      const bg = run.slice(i, i + 2)
      if (!seen.has(bg) && isNonStopBigramR18(bg)) {
        seen.add(bg)
        out.push(bg)
      }
    }
  }
  return out
}

function extractQueryRedupCharsR18(qText) {
  const s = String(qText || '')
  const out = new Set()
  const re = /([\u4e00-\u9fff])\1/g
  let m
  while ((m = re.exec(s)) !== null) {
    const aa = m[0]
    if (!R5_LEX_AA_STOP.test(aa) && !R18_AA_NICK_STOP_RE.test(aa) && !R18_BG_FUNC_CHARS.has(m[1])) {
      out.add(m[1])
    }
  }
  return [...out]
}

function isFillerRecordR18(rec) {
  const u = String(rec?.user || '')
  const stripped = u
    .replace(/\[[^\]\n]{1,14}\]|\([^)\n]{1,14}\)|（[^）\n]{1,14}）/g, '')
    .replace(/[\s，,。！？；：、…~～“”"''‘’\-_.!?;:]/g, '')
  if (!stripped) return true
  if (stripped.length < 4 && !/\d|[一二三四五六七八九十百千万两半]/.test(stripped)) return true
  if (stripped.length <= 8 && R18_FILLER_ONLY_RE.test(stripped)) return true
  return false
}

const R18_TAG_IOU = 1
const R18_TAG_PROMISE = 2
const R18_TAG_HEALTH = 4
const R18_TAG_SECRET = 8
const R18_TAG_WORK = 16
const R18_TAG_ACTION = 32

function popcount6R18(x) {
  let c = 0
  let v = x
  while (v) {
    v &= v - 1
    c += 1
  }
  return c
}

function topKFromPairsR18(pairs, k) {
  if (pairs.length <= k) {
    pairs.sort((a, b) => (b[1] - a[1]) || (b[0] - a[0]))
    return pairs.map(([t]) => t)
  }
  // Maintain sorted top-k buffer to avoid O(M log M) full sort over thousands of candidates
  const top = pairs.slice(0, k).sort((a, b) => (b[1] - a[1]) || (b[0] - a[0]))
  let floorSc = top[k - 1][1]
  let floorTurn = top[k - 1][0]
  for (let i = k; i < pairs.length; i += 1) {
    const p = pairs[i]
    if (p[1] < floorSc || (p[1] === floorSc && p[0] <= floorTurn)) continue
    let pos = k - 1
    while (pos > 0 && (p[1] > top[pos - 1][1] || (p[1] === top[pos - 1][1] && p[0] > top[pos - 1][0]))) {
      top[pos] = top[pos - 1]
      pos -= 1
    }
    top[pos] = p
    floorSc = top[k - 1][1]
    floorTurn = top[k - 1][0]
  }
  return top.map(([t]) => t)
}

function getRecordMetaR18(rec) {
  if (rec && rec._r18Meta) return rec._r18Meta
  const filler = isFillerRecordR18(rec)
  const s = filler
    ? { sal: 0, ledgerCount: 0, hasNumFact: false, hasDateExpr: false, hasCont: false, tagMask: 0 }
    : scoreRecordSalienceR18(rec)
  const meta = { filler, ...s }
  if (rec && typeof rec === 'object') rec._r18Meta = meta
  return meta
}

function scoreRecordSalienceR18(rec) {
  const u = String(rec?.user || '')
  const a = String(rec?.assistant || '')
  let sal = 0
  if (u.length >= 20) sal += 0.5
  if (u.length >= 60) sal += 0.35
  const hasNumFact = R18_NUM_FACT_RE.test(u)
  if (hasNumFact) sal += 1.4
  const hasDateExpr = Boolean(rec?.hasResolvedDate) || R18_DATE_EXPR_RE.test(u)
  if (hasDateExpr) sal += 1.0
  let tagMask = 0
  let ledgerCount = 0
  if (R18_LEDGER_IOU_RE.test(u)) {
    sal += 2.0
    tagMask |= R18_TAG_IOU
    ledgerCount += 1
  }
  if (R18_LEDGER_PROMISE_RE.test(u) || ASST_PROMISE_RE.test(a)) {
    sal += 1.8
    tagMask |= R18_TAG_PROMISE
    ledgerCount += 1
  }
  if (R18_LEDGER_HEALTH_RE.test(u)) {
    sal += 2.0
    tagMask |= R18_TAG_HEALTH
    ledgerCount += 1
  }
  if (rec?.privacyGuard || R18_LEDGER_SECRET_RE.test(u)) {
    sal += 2.2
    tagMask |= R18_TAG_SECRET
    ledgerCount += 1
  }
  if (R18_LEDGER_WORK_RE.test(u)) {
    sal += 1.8
    tagMask |= R18_TAG_WORK
    ledgerCount += 1
  }
  const hasCont = R18_CONT_ADDENDUM_RE.test(u)
  if (hasCont) sal += 0.9
  if (R18_LEDGER_ACTION_RE.test(u)) {
    sal += 1.2
    tagMask |= R18_TAG_ACTION
  }
  return { sal, ledgerCount, hasNumFact, hasDateExpr, hasCont, tagMask }
}

function resolveStageAAppendProfileR18(capCfg, isAgg) {
  if (capCfg === false || capCfg === 0 || capCfg === '0' || capCfg === 'off' || capCfg === 'none') {
    return { cap: 0, quotas: { A: 0, B: 0, L: 0, D: 0 }, order: [], overflow: [] }
  }
  const norm = typeof capCfg === 'string' ? capCfg.trim().toLowerCase() : capCfg
  if (norm === 'max' || norm === 'r17-4s-max' || norm === 24) {
    return isAgg
      ? { cap: 34, quotas: { L: 16, B: 9, A: 6, D: 3 }, order: ['L', 'B', 'A', 'D'], overflow: ['L', 'B', 'A', 'D'] }
      : { cap: 24, quotas: { A: 9, B: 7, L: 2, D: 2 }, order: ['A', 'B', 'L', 'D'], overflow: ['A', 'B', 'D', 'L'] }
  }
  if (norm === 'plus' || norm === 'r17-4s-plus' || norm === 20) {
    return isAgg
      ? { cap: 30, quotas: { L: 14, B: 7, A: 6, D: 3 }, order: ['L', 'B', 'A', 'D'], overflow: ['L', 'B', 'A', 'D'] }
      : { cap: 20, quotas: { A: 9, B: 6, L: 2, D: 3 }, order: ['A', 'B', 'L', 'D'], overflow: ['A', 'B', 'D', 'L'] }
  }
  if (typeof norm === 'number' && Number.isFinite(norm) && norm > 0 && norm !== 12) {
    const cap = isAgg ? Math.round(norm) + 10 : Math.round(norm)
    return isAgg
      ? {
          cap,
          quotas: {
            L: Math.max(1, Math.round((cap * 10) / 22)),
            B: Math.max(1, Math.round((cap * 5) / 22)),
            A: Math.max(1, Math.round((cap * 3) / 22)),
            D: Math.max(1, Math.round((cap * 2) / 22)),
          },
          order: ['L', 'B', 'A', 'D'],
          overflow: ['L', 'B', 'A', 'D'],
        }
      : {
          cap,
          quotas: {
            A: Math.max(1, Math.round((cap * 5) / 12)),
            B: Math.max(1, Math.round((cap * 4) / 12)),
            L: Math.max(1, Math.round((cap * 1) / 12)),
            D: Math.max(1, Math.round((cap * 2) / 12)),
          },
          order: ['A', 'B', 'L', 'D'],
          overflow: ['A', 'B', 'D', 'L'],
        }
  }
  if (norm === 'short-lean' || norm === 8) {
    return isAgg
      ? { cap: 18, quotas: { L: 8, B: 4, A: 4, D: 2 }, order: ['L', 'B', 'A', 'D'], overflow: ['L', 'B', 'A', 'D'] }
      : { cap: 8, quotas: { A: 4, B: 2, L: 1, D: 1 }, order: ['A', 'B', 'L', 'D'], overflow: ['A', 'B', 'D', 'L'] }
  }
  // Default: R17-4S-LEAN (+12 non-agg / +22 agg; A5+B4+L1+D2)
  return isAgg
    ? { cap: 22, quotas: { L: 10, B: 5, A: 3, D: 2 }, order: ['L', 'B', 'A', 'D'], overflow: ['L', 'B', 'A', 'D'] }
    : { cap: 12, quotas: { A: 5, B: 4, L: 1, D: 2 }, order: ['A', 'B', 'L', 'D'], overflow: ['A', 'B', 'D', 'L'] }
}

export const ENGINE_VERSION = '1.8.1'

export class MnemonicEngine {
  constructor(config = {}) {
    const mode = config.mode || 'v22-r18-1'
    const isLegacy = mode === 'legacy'
    const isR19 = mode === 'v22-r19'
    const isR19Nat = mode === 'v22-r19' || mode === 'v22-r18-1'
    const isR18 = mode === 'v22-r18' || mode === 'v22-r18-1' || isR19
    const isR17 = mode === 'v22-r17' || isR18
    const isR16 = mode === 'v22-r16' || isR17
    const isR15 = mode === 'v22-r15' || isR16
    const isR14_1 = mode === 'v22-r14-1' || isR15
    const isR14 = mode === 'v22-r14' || isR14_1
    const isR11 = mode === 'v22-r11' || isR14
    const isR10 = mode === 'v22-r10' || isR11
    const isR9 = mode === 'v22-r9' || isR10
    const isR8 = mode === 'v22-r8' || isR9
    const isR7 = mode === 'v22-r7' || isR8
    const isR6 = mode === 'v22-r6' || isR7
    const isR5 = mode === 'v22-r5' || isR6
    const isR4 = mode === 'v22-r4' || isR5
    const isR3 = mode === 'v22-r3' || isR4
    const isR2 = mode === 'v22-r2' || isR3
    const defaultShortMax = isR4 ? 1560 : 1320
    const shortMax = Number(config.shortMaxChars ?? defaultShortMax)
    const isShortEco = shortMax <= 920
    const cfgMain = {
      mode,
      isR2,
      isR3,
      isR4,
      isR5,
      isR6,
      isR7,
      isR8,
      isR9,
      isR10,
      isR11,
      isR14,
      isR14_1,
      isR15,
      isR16,
      isR17,
      isR18,
      isR19,
      isR19Nat,
      isR18StageA: config.isR18StageA !== undefined ? Boolean(config.isR18StageA) : Boolean(isR18),
      stageAAppendCap: config.stageAAppendCap !== undefined ? config.stageAAppendCap : 'lean',
      isR18Nat: config.isR18Nat !== undefined ? Boolean(config.isR18Nat) : Boolean(isR18),
      supersetAppendR15: config.supersetAppendR15 !== undefined ? Boolean(config.supersetAppendR15) : Boolean(isR15),
      natDistantSiblingR16: Boolean(config.natDistantSiblingR16 ?? false),
      cstWide: Boolean(config.cstWide ?? false),
      fuseSlots: config.fuseSlots !== undefined ? Boolean(config.fuseSlots) : Boolean(isR14 && !isR14_1),
      wideNet: config.wideNet !== undefined ? Boolean(config.wideNet) : Boolean(isR14 && !isR14_1),
      facetLine: config.facetLine !== undefined ? Boolean(config.facetLine) : Boolean(isR14 && !isR14_1),
      wideNetK1: Math.max(80, Number(config.wideNetK1 ?? 200)),
      wideNetSeedK: Math.max(2, Number(config.wideNetSeedK ?? 5)),
      wideNetBridgeGrams: Math.max(4, Number(config.wideNetBridgeGrams ?? 10)),
      wideNetQuota: Number(config.wideNetQuota ?? 0),
      maxRecords: Math.max(20000, Number(config.maxRecords ?? 50000)),
      archiveChars: Number(config.archiveChars ?? (isLegacy ? 400 : 1600)),
      shortMaxChars: shortMax,
      shortMultiMaxChars: Number(config.shortMultiMaxChars ?? (isShortEco ? Math.min(960, shortMax + 80) : Math.round(shortMax * (isR4 ? 1.19 : 1.20)))),
      shortTopItemChars: Number(config.shortTopItemChars ?? (isShortEco ? 115 : (isR4 ? 200 : 130))),
      shortRestItemChars: Number(config.shortRestItemChars ?? (isShortEco ? 82 : (isR4 ? 140 : 88))),
      shortRecentTurns: Number(config.shortRecentTurns ?? (isShortEco ? 4 : 6)),
      longMaxChars: Number(config.longMaxChars ?? (isR4 ? 4680 : 3600)),
      longMultiMaxChars: Number(config.longMultiMaxChars ?? (isR4 ? 5080 : 3800)),
      longTopItemChars: Number(config.longTopItemChars ?? (isR4 ? 540 : 340)),
      longRestItemChars: Number(config.longRestItemChars ?? (isR4 ? 350 : 215)),
      longRecentTurns: Number(config.longRecentTurns ?? (isR4 ? 6 : 4)),
      natMaxChars: Number(config.natMaxChars ?? (isR4 ? 2650 : 1850)),
      natItemChars: Number(config.natItemChars ?? (isR4 ? 420 : 360)),
      minScore: Number(config.minScore ?? (isLegacy ? 2.4 : 2.0)),
      minHits: Number(config.minHits ?? 1),
      // Legacy parameters
      injectChars: Number(config.injectChars ?? 900),
      itemChars: Number(config.itemChars ?? 200),
      limit: Number(config.limit ?? 4),
      multiInjectChars: Number(config.multiInjectChars ?? 1800),
      multiItemChars: Number(config.multiItemChars ?? 260),
      multiLimit: Number(config.multiLimit ?? 8),
      adjacentRadius: Number(config.adjacentRadius ?? 2),
      adjacentMax: Number(config.adjacentMax ?? 4),
      slackMax: Math.max(0, Number(config.slackMax ?? 6)),
      slackMaxExplicit: config.slackMax !== undefined,
      stitchEpisodes: config.stitchEpisodes ?? true,
      dynamicAliases: config.dynamicAliases ?? true,
      recentTurns: Math.max(0, Number(config.recentTurns ?? 6)),
      includeRules: config.includeRules ?? false,
      filterLowValue: config.filterLowValue ?? false,
      aliases: config.aliases || null,
    }
    this._cfgMain = cfgMain
    // r14: Short personas (avg turn < 120 chars) run the proven r7 flag set (retrieval, Stage-2, answer header);
    // Long personas and Natural keep the r11 flag set. M1 slot fusion is added on top of both.
    this._cfgShort = isR14
      ? {
          ...cfgMain,
          mode: 'v22-r7',
          isR8: false,
          isR9: false,
          isR10: false,
          isR11: false,
          isR14: true,
          isR14_1,
          isR15,
          isR16,
          isR17,
          isR18,
          isR19,
          isR19Nat,
          supersetAppendR15: config.supersetAppendR15 !== undefined ? Boolean(config.supersetAppendR15) : Boolean(isR15),
          superPoolR14: config.shortSuperPool !== undefined ? Boolean(config.shortSuperPool) : Boolean(!isR14_1),
          fuseSlots: config.shortFuse !== undefined
            ? Boolean(config.shortFuse)
            : (config.shortSuperPool !== undefined ? Boolean(config.shortSuperPool) : Boolean(!isR14_1)),
          wideNet: false,
          facetLine: config.facetLine !== undefined ? Boolean(config.facetLine) : Boolean(!isR14_1),
        }
      : null
    this._cfgSel = cfgMain
    this._r14CompKey = ''
    this.aliasGroups = this.cfg.aliases ? normalizeAliasGroups(this.cfg.aliases) : []
    this.reset()
  }

  get cfg() {
    return this._cfgSel
  }

  _r14Prep(naturalMode, cutoff) {
    if (!this._cfgShort) return
    const nT = this.turns.length
    if (naturalMode) {
      this._cfgSel = this._cfgMain
      return
    }
    let n = nT
    let sum = this.totalTurnChars
    if (nT && this.turns[nT - 1].turn > Number(cutoff)) {
      const act = this.turns.filter((t) => t.turn <= Number(cutoff))
      n = act.length
      sum = act.reduce((s, t) => s + t.user.trim().length + t.assistant.trim().length, 0)
    }
    this._cfgSel = (n ? sum / n : 80) >= 120 ? this._cfgMain : this._cfgShort
  }

  _r14Observe(users, fromPrescan = false) {
    if (!this._cfgShort || this._r14Locked) return
    let list = users
    if (!fromPrescan && this._r14Skip > 0) {
      const k = Math.min(this._r14Skip, list.length)
      this._r14Skip -= k
      list = list.slice(k)
      if (!list.length) return
    }
    for (const u of list) this._r14Users.push(String(u || ''))
    if (fromPrescan) this._r14Skip += list.length
    const name = r14DeriveCompanion(this._r14Users)
    r14SetCompanion(name)
    if (name !== '助手') {
      this._r14Locked = true
      // Name found only after earlier records were indexed with the fallback stop lists: rebuild once so every
      // name-dependent index structure equals what a corpus-informed ingest would have produced.
      if (this.turns.length > 0 && this.tailStart === null && this._r14Raw.length) {
        const raw = this._r14Raw
        const keepUsers = this._r14Users
        this.reset()
        this._r14Users = keepUsers
        this._r14Locked = true
        r14SetCompanion(name)
        this.ingestBatch(raw)
      }
    }
  }

  prescan({ users = [] } = {}) {
    this._r14Observe(users.map((u) => String(u || '')), true)
    return { locked: Boolean(this._r14Locked), companionSet: this._r14Locked }
  }

  reset() {
    this._r14Users = []
    this._r14Raw = []
    this._r14Locked = false
    this._r14Skip = 0
    if (this._cfgShort) r14SetCompanion('助手')
    this.turns = []
    this.records = []
    this.recordCountAtTurn = []
    this.totalTurnChars = 0
    this.charSumAtTurn = []
    this.index = buildIndex([])
    this.cleanBm = new CleanBM25Index(1.5, 0.68)
    this.userBigramBm = new CleanBM25Index(1.5, 0.68, bigramBm25Tokens)
    this.fullBigramBm = new CleanBM25Index(1.5, 0.68, bigramBm25Tokens)
    this.carryBm = new CleanBM25Index(1.5, 0.68)
    this.subDocBm = new CleanBM25Index(1.5, 0.65)
    this.subDocRecIdx = []
    this.subDocTexts = []
    this.subDocCountAtTurn = []
    this.clauseBm = new CleanBM25Index(1.5, 0.55)
    this.clauseRecIdx = []
    this.clauseCountAtTurn = []
    this.facetRegisters = new Map()
    this.recFacets = []
    this.sessionCooc = new Map()
    this.recSessionEdges = []
    this.recRareGrams = []
    this.recAliasSignals = []
    this.recSalience = []
    this.recEntities = []
    this.recObjects = []
    this.recNormNums = []
    this.prospective = []
    this.prospectiveCountAtTurn = []
    this.byDateYmd = new Map()
    this.recYmdKeys = []
    this.standingRules = []
    this.standingCountAtTurn = []
    this.openConcerns = []
    this.concernCountAtTurn = []
    this.asst4GramPosts = new Map()
    this.recAsst4Grams = []
    this.aliasBaseLen = 0
    this.aliasBaseTable = { kinBindings: [], personEquivGroups: [] }
    this.tailStart = null
    this.generation = 0
    this.scopeAliasCache = new Map()
  }

  beginTail() {
    this.tailStart = this.turns.length
    return { tailStart: this.tailStart }
  }

  mark() {
    return this.turns.length
  }

  rewind(token) {
    const target = Number(token)
    if (!Number.isInteger(target) || target < 0 || target > this.turns.length) {
      throw new Error(`Invalid rewind token ${token} (current turns=${this.turns.length})`)
    }
    this.tailStart = null
    if (target === this.turns.length) {
      this.scopeAliasCache.clear()
      return { turns: this.turns.length, records: this.records.length }
    }
    const targetRecs = target === 0 ? 0 : this.recordCountAtTurn[target - 1]
    this.totalTurnChars = target === 0 ? 0 : this.charSumAtTurn[target - 1]

    for (let idx = this.records.length - 1; idx >= targetRecs; idx -= 1) {
      const yKeys = this.recYmdKeys[idx] || []
      for (const yk of yKeys) {
        const arr = this.byDateYmd.get(yk)
        if (arr) {
          while (arr.length && arr[arr.length - 1].recIdx >= idx) arr.pop()
          if (!arr.length) this.byDateYmd.delete(yk)
        }
      }
      const g4List = this.recAsst4Grams[idx] || []
      for (const g4 of g4List) {
        const arr = this.asst4GramPosts.get(g4)
        if (arr) {
          while (arr.length && arr[arr.length - 1].recIdx >= idx) arr.pop()
          if (!arr.length) this.asst4GramPosts.delete(g4)
        }
      }
      const fList = this.recFacets[idx] || []
      for (const fid of fList) {
        const arr = this.facetRegisters.get(fid)
        if (arr) {
          while (arr.length && arr[arr.length - 1].recIdx >= idx) arr.pop()
          if (!arr.length) this.facetRegisters.delete(fid)
        }
      }
      const edgeList = this.recSessionEdges[idx] || []
      for (const [ga, gb] of edgeList) {
        for (const [u, v] of [[ga, gb], [gb, ga]]) {
          const mp = this.sessionCooc.get(u)
          if (mp) {
            const nextC = (mp.get(v) || 0) - 1
            if (nextC <= 0) mp.delete(v)
            else mp.set(v, nextC)
            if (!mp.size) this.sessionCooc.delete(u)
          }
        }
      }
    }

    unindexTail(this.index, this.records, targetRecs)
    this.cleanBm.rewind(targetRecs)
    this.userBigramBm.rewind(targetRecs)
    this.fullBigramBm.rewind(targetRecs)
    this.carryBm.rewind(targetRecs)
    const targetSubDocs = target === 0 ? 0 : (this.subDocCountAtTurn[target - 1] || 0)
    this.subDocBm.rewind(targetSubDocs)
    this.subDocRecIdx.length = targetSubDocs
    this.subDocTexts.length = targetSubDocs
    this.subDocCountAtTurn.length = target
    const targetClauses = target === 0 ? 0 : (this.clauseCountAtTurn[target - 1] || 0)
    this.clauseBm.rewind(targetClauses)
    this.clauseRecIdx.length = targetClauses
    this.clauseCountAtTurn.length = target
    this.recFacets.length = targetRecs
    this.recSessionEdges.length = targetRecs
    this.recRareGrams.length = targetRecs
    this.recAliasSignals.length = targetRecs
    this.recSalience.length = targetRecs
    this.recEntities.length = targetRecs
    this.recObjects.length = targetRecs
    this.recNormNums.length = targetRecs
    this.recYmdKeys.length = targetRecs
    this.recAsst4Grams.length = targetRecs
    this.turns.length = target
    this.recordCountAtTurn.length = target
    this.charSumAtTurn.length = target
    this.prospective.length = target === 0 ? 0 : this.prospectiveCountAtTurn[target - 1]
    this.prospectiveCountAtTurn.length = target
    this.standingRules.length = target === 0 ? 0 : this.standingCountAtTurn[target - 1]
    this.standingCountAtTurn.length = target
    this.openConcerns.length = target === 0 ? 0 : this.concernCountAtTurn[target - 1]
    this.concernCountAtTurn.length = target

    this.scopeAliasCache.clear()
    this.generation += 1
    return { turns: this.turns.length, records: this.records.length }
  }

  ingestTurn(turn) {
    const tObj = {
      turn: Number(turn.turn),
      time: String(turn.time || ''),
      user: String(turn.user ?? ''),
      assistant: String(turn.assistant ?? ''),
    }
    this.turns.push(tObj)
    const uStr = tObj.user.trim()
    const aStr = tObj.assistant.trim()
    this.totalTurnChars += uStr.length + aStr.length
    this.charSumAtTurn.push(this.totalTurnChars)

    if (this.cfg.mode === 'legacy') {
      let archived = false
      if (uStr || aStr) {
        const skip = this.cfg.filterLowValue && isLowValueOrInjection(uStr, { minLen: 3 })
        if (!skip) {
          const cleanU = sanitizeMemoryText(clip(uStr, this.cfg.archiveChars))
          const cleanA = aStr ? sanitizeMemoryText(clip(asstStrOrEmpty(aStr), this.cfg.archiveChars)) : ''
          const text = cleanA
            ? (cleanU ? `用户：${cleanU}\n我：${cleanA}` : `我：${cleanA}`)
            : (cleanU ? `用户：${cleanU}` : '')
          if (text) {
            const msgTs = parseEventTimestamp(tObj.time) || Date.now()
            const rec = {
              id: `t${tObj.turn}_${this.turns.length}`,
              turn: tObj.turn,
              time: tObj.time,
              user: cleanU,
              assistant: cleanA,
              text,
              keywords: attributeKeywords(text),
              tags: [],
              importance: 0.35,
              createdAt: msgTs,
              eventAt: msgTs,
              spokenAt: msgTs,
              uses: 1,
              lastUsed: msgTs,
              source: { kind: 'auto' },
              scope: '',
            }
            const idx = this.records.length
            this.records.push(rec)
            this.recYmdKeys.push([])
            this.recAsst4Grams.push([])
            this.recAliasSignals.push(null)
            this.recSalience.push(0)
            this.recEntities.push([])
            this.recObjects.push([])
            this.recNormNums.push([])
            this.recFacets.push([])
            this.recSessionEdges.push([])
            this.recRareGrams.push([])
            this.cleanBm.add(text)
            this.userBigramBm.add(cleanU)
            this.fullBigramBm.add(text)
            this.carryBm.add(text)
            indexRecord(this.index, rec, idx)
            archived = true
          }
        }
      }
      this.recordCountAtTurn.push(this.records.length)
      this.prospectiveCountAtTurn.push(0)
      this.standingCountAtTurn.push(0)
      this.concernCountAtTurn.push(0)
      this.clauseCountAtTurn.push(this.clauseRecIdx.length)
      this.subDocCountAtTurn.push(this.subDocRecIdx.length)
      return archived
    }

    const isR2 = this.cfg.isR2
    const isR3 = this.cfg.isR3
    const isR4 = this.cfg.isR4
    let archived = false
    if (uStr || aStr) {
      const cleanU = uStr ? sanitizeMemoryText(uStr.slice(0, this.cfg.archiveChars)) : ''
      const cleanA = aStr ? sanitizeMemoryText(aStr.slice(0, this.cfg.archiveChars)) : ''
      const text = cleanA
        ? (cleanU ? `用户：${cleanU}\n我：${cleanA}` : `我：${cleanA}`)
        : `用户：${cleanU}`
      const msgTs = parseEventTimestamp(tObj.time) || Date.now()
      const turnYmd = ymdStr(msgTs)

      const uDates = resolveAllDates(cleanU, msgTs, { bareLunarChu: isR2, deadlineForward: false })
      const aDates = resolveAllDates(cleanA, msgTs, { bareLunarChu: isR2, deadlineForward: false })
      const hasPromise = ASST_PROMISE_RE.test(cleanA) || USER_ASK_REMIND_RE.test(cleanU)
      const explicitRemind = USER_ASK_REMIND_RE.test(cleanU) || EXPLICIT_REMIND_PROMISE_RE.test(cleanA)
      const nonTodayDates = [...uDates, ...aDates].filter((d) => !d.negated && d.ymd !== turnYmd)

      let baseKws = attributeKeywords(text)
      if (isR4 && /叫我(?:起|早|醒|一声|一下|别忘)/.test(text) && !/我叫|我的名字|名字是/.test(text)) {
        baseKws = baseKws.filter((k) => !['名字', '姓名', '全名', '称呼', '自称'].includes(k))
      }
      if (isR2) {
        for (const ek of extraDocKeywordsR2(text)) {
          if (!baseKws.includes(ek)) baseKws.push(ek)
        }
      }

      const rec = {
        id: `t${tObj.turn}_${this.turns.length}`,
        turn: tObj.turn,
        time: tObj.time,
        user: cleanU,
        assistant: cleanA,
        text,
        keywords: baseKws,
        tags: [],
        importance: hasPromise ? 0.45 : 0.35,
        createdAt: msgTs,
        eventAt: msgTs,
        spokenAt: msgTs,
        uses: 1,
        lastUsed: msgTs,
        privacyGuard: PRIVACY_GUARD_RE.test(cleanU),
        stopGuard: USER_STOP_CORRECTION_RE.test(cleanU),
        hasResolvedDate: nonTodayDates.length > 0,
        isProspective: false,
        bookTitles: isR4 ? extractBookTitles(text) : [],
        scope: '',
      }
      const recIdx = this.records.length
      // Causal discourse-carry and session co-occurrence extraction over prior records only.
      let carryStr = ''
      let carryDoc = cleanU
      const rareSessionGrams = this.tailStart === null
        ? extractRareSessionGramsR9(cleanU, this.index.df, Math.max(25, Math.floor(0.03 * recIdx)))
        : []
      const addedEdges = []
      if (this.tailStart === null && recIdx > 0) {
        const carryTokens = []
        const seenCarry = new Set()
        const pushCarry = (tok) => {
          if (!tok || tok.length < 2 || seenCarry.has(tok) || cleanU.includes(tok)) return
          seenCarry.add(tok)
          carryTokens.push(tok)
        }
        const maxCarryDf = Math.max(18, Math.floor(0.015 * recIdx))
        for (let step = 1; step <= 2 && carryTokens.length < 5; step += 1) {
          const pIdx = recIdx - step
          if (pIdx < 0) break
          const pRec = this.records[pIdx]
          const dt = msgTs - (pRec?.createdAt || 0)
          if (dt < 0 || dt > 20 * 60 * 1000) break
          const pu = pRec.user || ''
          for (const en of (this.recEntities[pIdx] || [])) {
            if (carryTokens.length >= 5) break
            pushCarry(en)
          }
          const kinMatches = pu.match(/(?:我爸|我妈|我姐|我哥|我弟|我妹|爸妈|父母|姥姥|奶奶|外婆|外公|爷爷|室友|同事|领导|房东|物业)/g) || []
          for (const km of kinMatches) {
            if (carryTokens.length >= 5) break
            pushCarry(km)
          }
          for (const bt of (pRec.bookTitles || [])) {
            if (carryTokens.length >= 5) break
            pushCarry(bt)
          }
          let rareAdded = 0
          const cjkRuns = pu.match(/[\u4e00-\u9fff]{2,}/g) || []
          for (const run of cjkRuns) {
            for (let k = 0; k <= run.length - 2 && rareAdded < 3 && carryTokens.length < 5; k += 1) {
              const bg = run.slice(k, k + 2)
              if (BOILERPLATE_GRAM_RE.test(bg) || seenCarry.has(bg) || cleanU.includes(bg)) continue
              const df = this.index.df.get(bg) || 0
              if (df >= 1 && df <= maxCarryDf) {
                pushCarry(bg)
                rareAdded += 1
              }
            }
            if (rareAdded >= 3 || carryTokens.length >= 5) break
          }
        }
        if (carryTokens.length) {
          carryStr = carryTokens.join(' ')
          carryDoc = `${cleanU} ${carryStr}`
        }
        if (rareSessionGrams.length) {
          const edgeSeen = new Set()
          for (let step = 1; step <= 3 && addedEdges.length < 16; step += 1) {
            const pIdx = recIdx - step
            if (pIdx < 0) break
            const pRec = this.records[pIdx]
            const dt = msgTs - (pRec?.createdAt || 0)
            if (dt < 0 || dt > 15 * 60 * 1000) break
            const prevGrams = this.recRareGrams[pIdx] || []
            for (const ga of rareSessionGrams) {
              for (const gb of prevGrams) {
                if (ga === gb) continue
                const key = ga < gb ? `${ga}|${gb}` : `${gb}|${ga}`
                if (edgeSeen.has(key)) continue
                edgeSeen.add(key)
                addedEdges.push([ga, gb])
                for (const [u, v] of [[ga, gb], [gb, ga]]) {
                  let mp = this.sessionCooc.get(u)
                  if (!mp) { mp = new Map(); this.sessionCooc.set(u, mp) }
                  mp.set(v, (mp.get(v) || 0) + 1)
                }
                if (addedEdges.length >= 16) break
              }
              if (addedEdges.length >= 16) break
            }
          }
        }
      }
      this.records.push(rec)
      indexRecord(this.index, rec, recIdx)
      this.cleanBm.add(text)
      this.userBigramBm.add(cleanU)
      this.fullBigramBm.add(text)
      this.carryBm.add(carryDoc)
      if (this.tailStart === null) {
        for (const sd of splitSubDocsR9(cleanU, cleanA, carryStr)) {
          this.subDocBm.add(sd)
          this.subDocRecIdx.push(recIdx)
          this.subDocTexts.push(sd)
        }
      }
      const clauseMinLen = this.cfg.isR7 ? 75 : 150
      if (this.cfg.isR5 && cleanU.length >= clauseMinLen) {
        for (const ch of splitClauseChunksR6(cleanU, clauseMinLen)) {
          this.clauseBm.add(ch)
          this.clauseRecIdx.push(recIdx)
        }
      }
      const recSal = scoreRecordSalienceR5(cleanU, cleanA)
      getRecordMetaR18(rec)
      this.recAliasSignals.push(this.cfg.dynamicAliases ? extractRecordAliasSignal(rec) : null)
      this.recSalience.push(recSal)
      this.recEntities.push(extractTurnCleanEntitiesR5(cleanU))
      this.recObjects.push(extractTurnObjectsR5(cleanU))
      this.recNormNums.push(this.cfg.isR6 ? extractNormNumbersR6(cleanU) : [])
      this.recRareGrams.push(rareSessionGrams)
      this.recSessionEdges.push(addedEdges)
      const matchedFacets = (this.tailStart === null && (recSal >= 1.5 || rec.privacyGuard || rec.hasResolvedDate || rec.bookTitles.length > 0))
        ? matchLifeFacetsR9(`${cleanU} ${cleanA.slice(0, 80)}`)
        : []
      this.recFacets.push(matchedFacets)
      for (const fid of matchedFacets) {
        let arr = this.facetRegisters.get(fid)
        if (!arr) { arr = []; this.facetRegisters.set(fid, arr) }
        arr.push({ turn: tObj.turn, recIdx, salience: recSal })
      }
      archived = true

      // Exact O(1) calendar date index
      const indexedYmds = new Set([turnYmd])
      for (const d of [...uDates, ...aDates]) {
        if (!d.negated) indexedYmds.add(d.ymd)
      }
      const ymdKeysArr = [...indexedYmds]
      this.recYmdKeys.push(ymdKeysArr)
      for (const ymdKey of ymdKeysArr) {
        let arr = this.byDateYmd.get(ymdKey)
        if (!arr) { arr = []; this.byDateYmd.set(ymdKey, arr) }
        arr.push({ turn: tObj.turn, recIdx })
      }

      // O(1) assistant substantive 4-gram tracking for Y2 repeated-old-joke micro-tag
      const g4Arr = extractSubstantiveAsst4Grams(cleanA)
      this.recAsst4Grams.push(g4Arr)
      for (const g4 of g4Arr) {
        let arr = this.asst4GramPosts.get(g4)
        if (!arr) { arr = []; this.asst4GramPosts.set(g4, arr) }
        arr.push({ turn: tObj.turn, recIdx })
      }

      // Local-window prospective due/promise table
      const seenTarget = new Set()
      const clauseBounds = (src, pos) => {
        if (!isR3) return [Math.max(0, pos - 42), Math.min(src.length, pos + 48)]
        let lo = pos
        while (lo > 0 && !'。！？；\n'.includes(src[lo - 1]) && pos - lo < 38) lo -= 1
        let hi = pos
        while (hi < src.length && !'。！？；\n'.includes(src[hi]) && hi - pos < 46) hi += 1
        return [lo, hi]
      }
      const detectTod = (cStr) => {
        if (/(?:早上|上午|一早|明早|今早|早起|早晨|清早|早\s*[六七八九])/.test(cStr) && !/(?:下午|午后|晚上|今晚|傍晚)/.test(cStr)) return 'morning'
        if (/(?:下午|午后)/.test(cStr) && !/(?:晚上|今晚|夜里|半夜)/.test(cStr)) return 'afternoon'
        if (isR4 && /白天/.test(cStr) && !/(?:晚上|今晚|夜里|深夜)/.test(cStr)) return 'daytime'
        return ''
      }
      const registerFrom = (srcStr, datesArr, isAsst) => {
        if (isR3 && isAsst && !hasPromise) return
        for (const d of datesArr) {
          if (d.negated || d.ymd <= turnYmd || seenTarget.has(d.ymd)) continue
          const [wLo, wHi] = clauseBounds(srcStr, d.index)
          const win = srcStr.slice(wLo, Math.min(srcStr.length, Math.max(wHi, d.index + d.term.length + 28)))
          if (isR3 && d.deltaDays === 1 && WEAK_TOMORROW_FILLER_RE.test(win)) continue
          if (this.cfg.isR7 && (d.ruleKind === 'bare_weekday' || d.ruleKind === 'week_day' || d.ruleKind === 'weekend')) {
            if (/打了两局|最后一次约|过得满|店里也去了|欠着没弄完|那天已经/.test(win)) continue
          }
          if (isR4 && TENTATIVE_NON_DUE_RE.test(win) && !explicitRemind) continue
          if (isR3 && THIRD_PARTY_NON_ACTION_RE.test(win) && !FIRST_PERSON_GIFT_OR_ACT_RE.test(win)) continue
          const localCue = LOCAL_DUE_CUE_R1_RE.test(win) || (isR2 && LOCAL_DUE_CUE_R2_EXTRA_RE.test(win))
          const turnPromise = hasPromise && (isAsst || d.deltaDays >= 2 || localCue)
          if (!localCue && !turnPromise) continue
          const strongTomorrow = TOMORROW_STRONG_CUE_RE.test(win) || /\d{1,2}\s*点|[六七八九十两]+\s*点/.test(win)
          if (d.deltaDays === 1 && !(isR4 ? (explicitRemind || (turnPromise && strongTomorrow)) : turnPromise) && !strongTomorrow) continue
          if (isR3 && d.ruleKind === 'weekend' && !localCue && !turnPromise) continue
          seenTarget.add(d.ymd)
          rec.isProspective = true
          const evePrep = EVE_PREP_CUE_RE.test(text) && (hasPromise || explicitRemind)
          const hasClockOrAdvance = d.deltaDays >= 2 || /\d{1,2}\s*点|[六七八九十两]+\s*点(?:半)?|上午|下午/.test(win)
          const basePrio = isR4 ? (explicitRemind ? 3 : (turnPromise ? 2.6 : 2)) : (turnPromise ? 3 : 2)
          const prio = isR4 ? +(basePrio + (hasClockOrAdvance ? 0.25 : 0)).toFixed(2) : basePrio
          this.prospective.push({
            turn: tObj.turn,
            recIdx,
            spokenYmd: turnYmd,
            targetYmd: d.ymd,
            deltaDays: d.deltaDays,
            priority: prio,
            userLen: cleanU.length,
            fromUser: !isAsst,
            evePrep,
            dateIndex: isAsst ? -1 : d.index,
            dateTerm: d.term,
            cueSnippet: win,
            timeOfDay: detectTod(win),
            ruleKind: d.ruleKind || '',
          })
          const allowSundayWeekend = !isR3 || /周末[这那]?[两俩]天|周六.{0,4}周日/.test(win)
          if (d.ruleKind === 'weekend' && allowSundayWeekend) {
            const sunYmd = ymdStr(d.ts + DAY)
            if (!seenTarget.has(sunYmd)) {
              seenTarget.add(sunYmd)
              this.prospective.push({
                turn: tObj.turn,
                recIdx,
                spokenYmd: turnYmd,
                targetYmd: sunYmd,
                deltaDays: d.deltaDays + 1,
                priority: prio > 2 ? 2 : 1,
                userLen: cleanU.length,
                fromUser: !isAsst,
                evePrep: false,
                dateIndex: isAsst ? -1 : d.index,
                dateTerm: d.term,
                cueSnippet: win,
                timeOfDay: detectTod(win),
                ruleKind: d.ruleKind || '',
              })
            }
          }
        }
      }
      registerFrom(cleanU, uDates, false)
      registerFrom(cleanA, aDates, true)

      const isR6Revoke = this.cfg.isR6 && STANDING_RULE_R6_REVOKE_RE.test(text)
      const isR6Create = this.cfg.isR6 && STANDING_RULE_R6_CREATE_RE.test(text)
      const isStanding = STANDING_RULE_R1_RE.test(text) || (isR2 && STANDING_RULE_R2_EXTRA_RE.test(cleanU)) || (isR3 && STANDING_RULE_R3_DAYTIME_RE.test(cleanU)) || (this.cfg.isR5 && STANDING_RULE_R5_EXTRA_RE.test(text)) || isR6Create || isR6Revoke
      if (isStanding) {
        let deadlineTs = 0
        if (STANDING_RULE_R3_DAYTIME_RE.test(cleanU) && uDates.length) {
          const fut = uDates.find((x) => !x.negated && x.ts > msgTs)
          if (fut) deadlineTs = fut.ts
        }
        this.standingRules.push({
          turn: tObj.turn,
          recIdx,
          deadlineTs,
          lifecycleKind: isR6Revoke ? 'revocation' : 'rule',
        })
      }

      const isConcern = isR2 ? OPEN_CONCERN_R2_RE.test(cleanU) : OPEN_CONCERN_R1_RE.test(cleanU)
      if (isConcern) this.openConcerns.push({ turn: tObj.turn, recIdx, ts: msgTs })
    }

    this.recordCountAtTurn.push(this.records.length)
    this.prospectiveCountAtTurn.push(this.prospective.length)
    this.standingCountAtTurn.push(this.standingRules.length)
    this.concernCountAtTurn.push(this.openConcerns.length)
    this.clauseCountAtTurn.push(this.clauseRecIdx.length)
    this.subDocCountAtTurn.push(this.subDocRecIdx.length)
    return archived
  }

  ingestBatch(turns) {
    this._r14Observe(turns.map((t) => t.user))
    if (this._cfgShort && !this._r14Locked) for (const t of turns) this._r14Raw.push(t)
    let added = 0
    for (const t of turns) {
      if (this.ingestTurn(t)) added += 1
    }
    return { turns: this.turns.length, records: this.records.length, added }
  }

  _getAliasTable(activeRecords, activeIndex = this.index) {
    if (!this.cfg.dynamicAliases) return { kinBindings: [], personEquivGroups: [] }
    if (activeRecords !== this.records) {
      return extractScopeAliases(activeRecords, '')
    }
    return assembleAliasTableFromSignals(this.recAliasSignals, activeRecords, activeIndex)
  }

  _getLegacyAliasTable(records, len, gen) {
    if (!this.cfg.dynamicAliases) return null
    const key = '__global__'
    const cached = this.scopeAliasCache.get(key)
    if (cached && cached.len === len && cached.gen === gen) return cached.table
    const table = extractScopeAliases(records, '')
    this.scopeAliasCache.set(key, { len, gen, table })
    return table
  }

  _isProspectiveSuperseded(p, activeIndex, activeRecords, cutoff, leaky = false) {
    // Surgical clause-local supersession/completion check: zero multi-topic long-letter false positives!
    const cueSrc = String(p.cueSnippet || '').trim()
    if (!cueSrc) return false
    const maxDf = Math.max(16, Math.floor((activeRecords.length || 1) * 0.012))
    const g = queryGrams(cueSrc)
    const rare = []
    for (const [term] of g) {
      if (term.length < 2 || BOILERPLATE_GRAM_RE.test(term)) continue
      const posts = activeIndex.postings.get(term)
      if (!posts || posts.length > maxDf) continue
      const w = idfOf(activeIndex, term)
      if (w >= 3.1) rare.push({ term, w, posts })
    }
    rare.sort((a, b) => b.w - a.w)
    const top = rare.slice(0, 8)
    if (top.length < 2) return false

    const hitMap = new Map()
    for (const { w, posts } of top) {
      for (const idx of posts) {
        const cand = activeRecords[idx]
        if (!cand || cand.turn <= p.turn + 2) continue
        if (!leaky && cand.turn > cutoff) continue
        const prev = hitMap.get(idx) || { cnt: 0, wSum: 0 }
        prev.cnt += 1
        prev.wSum += w
        hitMap.set(idx, prev)
      }
    }
    const doneRe = /(?:已经(?:还清|还了|还我|还给|转给|转了|交清|交完|办妥|取回)|把.{0,8}(?:还我了|还清了|转给我了|交清了)|那笔?.{0,6}(?:还了|转过来了))/
    const rescheduleRe = /(?:记岔了|上回记错了|之前记错了|日子说错了|(?:改期|推迟|改)(?:到|成|在)(?:了)?(?:下|这|本|明|后|\d|正|腊|冬|初)|取消了|不用去了)/
    for (const [idx, st] of hitMap.entries()) {
      if (st.cnt < 2 || st.wSum < 6.8) continue
      const cand = activeRecords[idx]
      const u = String(cand.user || '')
      if (!u) continue
      const clauses = u.split(/[。！？；\n]+/).map((c) => c.trim()).filter(Boolean)
      for (const cl of clauses) {
        if (/(?:要是|如果|万一|假如|怕)/.test(cl)) continue
        let clHits = 0
        let clW = 0
        for (const { term, w } of top) {
          if (cl.includes(term)) { clHits += 1; clW += w }
        }
        const sameTopic = clHits >= 2 || (u.length <= 55 && st.cnt >= 2 && clHits >= 1)
        if (!sameTopic || (clW < 3.2 && u.length > 55)) continue
        if (doneRe.test(cl)) return true
        if (rescheduleRe.test(cl)) {
          if (/取消了|不用去了/.test(cl)) return true
          const clDates = resolveAllDates(cl, cand.createdAt, { bareLunarChu: true, deadlineForward: false })
            .filter((d) => !d.negated && d.ruleKind !== 'today' && d.ruleKind !== 'past_offset')
          if (clDates.some((d) => d.ymd !== p.targetYmd && d.ymd > ymdStr(cand.createdAt))) {
            return true
          }
        }
      }
    }
    return false
  }

  _scanDueToday(nowTs, cutoff, activeIndex, activeRecords, leaky = false, { isNatural = false, aliasTable = null } = {}) {
    const todayYmd = ymdStr(nowTs)
    const { y, m, d } = ymdParts(nowTs)
    const tomorrowYmd = ymdStr(makeLocalNoonMs(y, m, d) + DAY)
    const nowBjt = new Date(Number(nowTs) + TZ_OFFSET_MS)
    const nowHour = nowBjt.getUTCHours()
    const nowHourDec = nowHour + nowBjt.getUTCMinutes() / 60
    const isR3 = this.cfg.isR3
    const isR4 = this.cfg.isR4

    const matches = []
    for (const p of this.prospective) {
      if (!leaky && p.turn > cutoff) continue
      if (!leaky && cutoff - p.turn < 3) continue
      if (this.cfg.isR8 && !isNatural && p.ruleKind === 'weekend') continue
      if (isR3 && p.targetYmd === todayYmd) {
        const cue = p.cueSnippet || ''
        if (p.timeOfDay === 'morning' && nowHour >= 14 && !p.evePrep) continue
        if (isR4 && p.timeOfDay === 'daytime' && nowHour >= 19) continue
        if (p.timeOfDay === 'afternoon' && nowHour >= 20) continue
        if (nowHour >= 20 && /(?:医院|复查|复诊|体检|营业厅|政务中心|物业)/.test(cue) && !/(?:晚上|今晚|夜|睡前|八点|九点)/.test(cue)) continue
        if (this.cfg.isR5 && isNatural && nowHour >= 20 && !p.evePrep && p.priority < 2.9 && !/(?:晚上|今晚|夜|睡前|下班|生日|解禁|月底|三十|聚餐|吃饭|请.*吃|请.*喝|拆)/.test(cue)) continue
        if (isR4 && nowHour >= 23 && !p.evePrep && !/(?:夜里|半夜|十二点|零点|凌晨|跨年)/.test(cue)) continue
        if (isR4 && nowHour < 5 && !/(?:凌晨|夜车|到站|早班|五点|六点)/.test(cue)) continue
        if (this.cfg.isR7 && !isNatural) {
          if (/(?:早上\s*[五六七八]点|[五六七八]点(?:半)?出发|晨练|早市|早班)/.test(cue) && nowHour >= 9 && !/(?:晚上|下午)/.test(cue)) continue
          if (/(?:下班.{0,6}(?:直接去|请|去)|看牙|取新?眼镜)/.test(cue) && nowHour >= 21 && !/(?:夜里|十点|十一点)/.test(cue)) continue
          if (/(?:能不能|要不要|还是干脆).{0,18}[？?]/.test(this.records[p.recIdx]?.user || cue) && p.priority < 3 && !/(?:说好|约好|定在|截止|必须|得去)/.test(cue)) continue
        }
        if (this.cfg.isR8 && !isNatural && nowHourDec >= 20.5 && !p.evePrep) {
          const isAllDayDeadline = /(?:生日|还钱|还我|还书|借.*还|截止|到期|解禁|解封|忍到|月底|开业|开张|开门|房租|物业费|电费|水电费|缴费|余款|尾款|交稿|截稿|夜里|十点|十一点|睡前|跨年)/.test(cue)
          if (!isAllDayDeadline && (
            p.timeOfDay === 'morning' || p.timeOfDay === 'afternoon' || p.timeOfDay === 'daytime' ||
            /(?:下班.{0,8}(?:直接去|顺路|去|请|吃|喝|拿|取)|医院|复查|复诊|体检|洗牙|看牙|取新?眼镜|配眼镜|银行|政务|营业厅|物业|办业务|逛|买菜|取快递|拿快递|去店里|去趟)/.test(cue)
          )) continue
        }
      }
      if (isR4 && this._isProspectiveSuperseded(p, activeIndex, activeRecords, cutoff, leaky)) continue
      if (p.targetYmd === todayYmd) {
        matches.push({ ...p, isEve: false, reason: p.priority >= 3 ? '今日到期约定(曾答应提醒)' : '今日到期事项' })
      } else if (nowHour >= 20 && p.targetYmd === tomorrowYmd && p.evePrep) {
        matches.push({ ...p, priority: isR4 ? Math.max(p.priority, 4.0) : p.priority, isEve: true, reason: '明早约定(提前一晚提醒)' })
      }
    }
    if (!matches.length) return []

    if (!this.cfg.isR2) {
      matches.sort((a, b) => b.priority - a.priority || b.turn - a.turn)
      const outRecs = []
      const seenTurn = new Set()
      const anchorTurns = []
      let distinctEvents = 0

      for (const m of matches) {
        if (distinctEvents >= 4) break
        const rec = this.records[m.recIdx]
        if (!rec || (!leaky && rec.turn > cutoff) || seenTurn.has(rec.turn)) continue
        if (anchorTurns.some((t0) => Math.abs(t0 - rec.turn) <= 3)) continue
        anchorTurns.push(rec.turn)
        distinctEvents += 1
        seenTurn.add(rec.turn)
        outRecs.push({ rec, reason: m.reason, isPrimary: true })

        const nextRec = this.records[m.recIdx + 1]
        if (nextRec && (leaky || nextRec.turn <= cutoff) && !seenTurn.has(nextRec.turn) && (nextRec.createdAt - rec.createdAt) <= 10 * 60 * 1000) {
          seenTurn.add(nextRec.turn)
          outRecs.push({ rec: nextRec, reason: '同场确认', isPrimary: false })
        }

        const followHits = search(activeIndex, activeRecords, rec.user || rec.text, {
          limit: 6,
          minScore: 3.8,
          minHits: 2,
          now: rec.createdAt,
        })
        for (const fh of followHits) {
          if (fh.rec.turn > rec.turn + 1 && (leaky || fh.rec.turn <= cutoff) && !seenTurn.has(fh.rec.turn)) {
            seenTurn.add(fh.rec.turn)
            outRecs.push({ rec: fh.rec, reason: '后续进展/准备', isPrimary: false })
            break
          }
        }
      }
      return outRecs.slice(0, 6)
    }

    // Cluster episode heads within a 20-minute session gap.
    const byTurnAsc = [...matches].sort((a, b) => a.turn - b.turn)
    const clusters = []
    for (const m of byTurnAsc) {
      const lastC = clusters[clusters.length - 1]
      const mTs = this.records[m.recIdx]?.createdAt || 0
      const lastTs = lastC ? (this.records[lastC.maxRecIdx]?.createdAt || 0) : 0
      const sameSession = !isR4 || Math.abs(mTs - lastTs) <= 20 * 60 * 1000
      if (lastC && m.turn - lastC.maxTurn <= 3 && sameSession) {
        lastC.items.push(m)
        if (m.turn >= lastC.maxTurn) {
          lastC.maxTurn = m.turn
          lastC.maxRecIdx = m.recIdx
        }
        lastC.maxPriority = Math.max(lastC.maxPriority, m.priority)
      } else {
        clusters.push({ items: [m], maxTurn: m.turn, maxRecIdx: m.recIdx, maxPriority: m.priority })
      }
    }

    const chosenClusters = clusters.map((c) => {
      const sorted = [...c.items].sort((a, b) => {
        if (b.priority !== a.priority) return b.priority - a.priority
        const aGood = a.fromUser && (a.userLen || 0) >= 14 ? 1 : 0
        const bGood = b.fromUser && (b.userLen || 0) >= 14 ? 1 : 0
        if (bGood !== aGood) return bGood - aGood
        return (b.userLen || 0) - (a.userLen || 0) || a.turn - b.turn
      })
      return { head: sorted[0], maxTurn: c.maxTurn, maxPriority: c.maxPriority }
    })

    chosenClusters.sort((a, b) => b.maxPriority - a.maxPriority || b.maxTurn - a.maxTurn)

    const outRecs = []
    const seenTurn = new Set()
    const maxPrim = isR4 ? (isNatural ? 2 : 4) : (isR3 ? (isNatural ? 3 : 4) : 5)
    const maxTotalDue = isR4 ? (isNatural ? 5 : 8) : (isR3 ? (isNatural ? 5 : 7) : 8)
    const primaryCount = Math.min(maxPrim, chosenClusters.length)
    const selectedHeads = []
    for (const c of chosenClusters.slice(0, primaryCount)) {
      const rec = this.records[c.head.recIdx]
      if (!rec || (!leaky && rec.turn > cutoff) || seenTurn.has(rec.turn)) continue
      seenTurn.add(rec.turn)
      const focusTerms = c.head.cueSnippet ? queryGrams(c.head.cueSnippet) : null
      outRecs.push({
        rec,
        reason: c.head.reason,
        isPrimary: true,
        parentTurn: rec.turn,
        focusTerms,
        targetYmd: c.head.targetYmd,
        priority: c.head.priority,
        isEve: Boolean(c.head.isEve),
        ...(isNatural ? {} : { ruleKind: c.head.ruleKind || '', cueSnippet: c.head.cueSnippet || '' }),
      })
      selectedHeads.push({ m: c.head, rec, focusTerms })
    }

    const activeIdxById = isR4 ? new Map(activeRecords.map((r, idx) => [r.id, idx])) : null
    const hasConflictingNatDate = (candRec, targetYmd) => {
      if (!this.cfg.isR6 || !isNatural || !targetYmd) return false
      const candSpokenYmd = ymdStr(candRec.createdAt)
      const cDates = resolveAllDates(candRec.user || '', candRec.createdAt, { bareLunarChu: true, deadlineForward: false })
        .filter((d) => !d.negated && d.ruleKind !== 'today' && d.ruleKind !== 'past_offset' && d.ymd !== candSpokenYmd)
      if (cDates.length && !cDates.some((d) => d.ymd === targetYmd)) return true
      if (candRec.isProspective) {
        const pList = this.prospective.filter((px) => px.turn === candRec.turn && px.targetYmd)
        if (pList.length && !pList.some((px) => px.targetYmd === targetYmd)) return true
      }
      return false
    }
    for (const { m, rec, focusTerms } of selectedHeads) {
      if (outRecs.length >= maxTotalDue) break
      const nextRec = this.records[m.recIdx + 1]
      const nextSharesTopic = () => {
        if (!isR4 || Math.max(rec.user.length, nextRec.user.length) < 75) return true
        for (const [term] of queryGrams(m.cueSnippet || rec.user)) {
          if (term.length >= 2 && !BOILERPLATE_GRAM_RE.test(term) && idfOf(activeIndex, term) >= 2.5 && nextRec.text.includes(term)) {
            return true
          }
        }
        return false
      }
      const nextLenOk = !this.cfg.isR6 || !isNatural || (
        (nextRec.user || '').length <= (this.cfg.isR7 ? 100 : 200) ||
        (this.cfg.isR7 && (nextRec.user || '').length <= 200 && Boolean(m.targetYmd) && resolveAllDates(nextRec.user || '', nextRec.createdAt, { bareLunarChu: true, deadlineForward: false }).some((d) => !d.negated && d.ymd === m.targetYmd))
      )
      if (
        nextRec &&
        (leaky || nextRec.turn <= cutoff) &&
        !seenTurn.has(nextRec.turn) &&
        (nextRec.createdAt - rec.createdAt) <= 10 * 60 * 1000 &&
        nextRec.user.length >= 6 &&
        nextLenOk &&
        (!this.cfg.isR6 || !isNatural || !hasConflictingNatDate(nextRec, m.targetYmd)) &&
        nextSharesTopic()
      ) {
        seenTurn.add(nextRec.turn)
        outRecs.push({ rec: nextRec, reason: '同场确认', isPrimary: false, parentTurn: rec.turn, focusTerms })
      }
      if (outRecs.length >= maxTotalDue) break

      if (isR4) {
        // High-precision entity/rare-term 2-hop companion search + forward search union (run BEFORE prevRec so key event details are never starved!)
        const rawSrc = `${m.cueSnippet || ''} ${rec.user || ''} ${(rec.assistant || '').slice(0, 140)}`
          .replace(new RegExp(r14ReEsc(COMPANION) + '|见信如晤|跟你说个?事|突然想起|对了', 'g'), ' ')
        const dueAliases = aliasTable ? expandScopeAliases(rawSrc, aliasTable) : ''
        const srcText = `${rawSrc} ${dueAliases}`
        const g = queryGrams(srcText)
        const maxDf = Math.max(160, Math.floor((activeRecords.length || 0) * 0.05))
        const rare = []
        for (const [term] of g) {
          if (term.length < 2 || BOILERPLATE_GRAM_RE.test(term)) continue
          if (this.cfg.isR7) {
            const pl = activeIndex.postings.get(term)
            if (!pl || pl.length < 2 || pl.length > maxDf) continue
          }
          const w = idfOf(activeIndex, term)
          if (w >= 2.4) rare.push({ term, w })
        }
        rare.sort((a, b) => b.w - a.w)
        const topTerms = rare.slice(0, 14)
        const candScores = new Map()
        for (const { term, w } of topTerms) {
          const posts = activeIndex.postings.get(term)
          if (!posts || posts.length > maxDf) continue
          for (const idx of posts) {
            const cand = activeRecords[idx]
            if (!cand || Math.abs(cand.turn - rec.turn) <= 1) continue
            if (!leaky && cand.turn > cutoff) continue
            if (seenTurn.has(cand.turn) || (cand.user || '').length < 6) continue
            const prev = candScores.get(idx) || { ov: 0, wSum: 0 }
            prev.ov += 1
            prev.wSum += w
            candScores.set(idx, prev)
          }
        }
        const fwdHits = search(activeIndex, activeRecords, rawSrc, {
          limit: 12,
          minScore: 2.8,
          minHits: 2,
          aliasTerms: dueAliases,
          now: rec.createdAt,
        })
        for (const fh of fwdHits) {
          if (!fh?.rec || fh.rec.turn <= rec.turn + 1) continue
          if (!leaky && fh.rec.turn > cutoff) continue
          if (seenTurn.has(fh.rec.turn) || (fh.rec.user || '').length < 6) continue
          const idx = activeIdxById.get(fh.rec.id)
          if (idx === undefined) continue
          const prev = candScores.get(idx) || { ov: 0, wSum: 0 }
          prev.ov = Math.max(prev.ov, 2)
          prev.wSum = Math.max(prev.wSum, 5.5 + Math.min(2.5, fh.score * 0.12))
          candScores.set(idx, prev)
        }
        const scoredFollows = []
        const r7GenericRemindBg = /^(?:提醒|到时|时候|记下|月底|下周|这周|周五|周一|明天|后天|手贱)$/
        for (const [idx, st] of candScores.entries()) {
          const cand = activeRecords[idx]
          const isSameTargetPros = Boolean(m.targetYmd && cand.isProspective && this.prospective.some((px) => px.turn === cand.turn && px.targetYmd === m.targetYmd))
          if (this.cfg.isR6 && isNatural) {
            if ((cand.user || '').length > 200) continue
            if (hasConflictingNatDate(cand, m.targetYmd)) continue
            if (this.cfg.isR7 && !isSameTargetPros) {
              const hasContentOverlap = topTerms.some(({ term, w }) => w >= 2.8 && !r7GenericRemindBg.test(term) && (cand.text || '').includes(term))
              if (!hasContentOverlap) continue
            }
          }
          if (isSameTargetPros ? (st.ov < 1 || st.wSum < 2.6) : (st.ov < 2 || st.wSum < 5.0)) continue
          if (isNatural && cand.turn <= rec.turn + 1) {
            if (!(isSameTargetPros || (m.isEve && (rec.createdAt - cand.createdAt) <= 10 * DAY && st.wSum >= 5.2))) continue
          } else if (!isNatural && !isSameTargetPros && st.wSum < 5.4) {
            continue
          }
          const sameTargetBonus = isSameTargetPros ? 4.2 : 0
          const prepBonus = /(?:寄了|买了|备好|准备|预约|定金|余款|证件照|照片|材料|证件|便签|损坏|破损|晚点|拆)/.test(cand.user || '') ? 2.2 : 0
          scoredFollows.push({ cand, sc: st.wSum + prepBonus + sameTargetBonus + (cand.turn > rec.turn ? 1.2 : 0) })
        }
        scoredFollows.sort((a, b) => b.sc - a.sc)
        const maxFollow = (isNatural && selectedHeads.length > 1) ? 1 : 2
        const addedFollows = []
        for (const sf of scoredFollows.slice(0, maxFollow)) {
          if (outRecs.length >= maxTotalDue) break
          seenTurn.add(sf.cand.turn)
          const item = {
            rec: sf.cand,
            reason: sf.cand.turn < rec.turn ? '前期背景/细节' : '后续进展/准备',
            isPrimary: false,
            parentTurn: rec.turn,
            focusTerms,
          }
          outRecs.push(item)
          addedFollows.push(sf.cand)
        }
        // Pull preceding finalized prep (-1..-5 within 10 min) and drop superseded tentative +1 turn.
        if (this.cfg.isR7 && isNatural && addedFollows.length) {
          let prepPulled = false
          const anchorCtx = `${rec.user || ''} ${addedFollows.map((x) => x.user || '').join(' ')}`
          const anchorEnts = extractTurnCleanEntitiesR5(anchorCtx)
          const hasKinCtx = /(?:我爸|我妈|老家|生日)/.test(anchorCtx)
          for (const fc of addedFollows) {
            if (prepPulled || fc.turn <= rec.turn + 3) continue
            const fIdx = activeIdxById.get(fc.id)
            if (fIdx === undefined) continue
            for (let step = 1; step <= 5; step += 1) {
              const prevCand = activeRecords[fIdx - step]
              if (!prevCand || (!leaky && prevCand.turn > cutoff) || seenTurn.has(prevCand.turn)) continue
              const dt = fc.createdAt - prevCand.createdAt
              if (dt < 0 || dt > 10 * 60 * 1000) break
              const pu = prevCand.user || ''
              if (pu.length > 200 || hasConflictingNatDate(prevCand, m.targetYmd)) continue
              if (!/(?:寄了|买了|订了|备好|准备了|\d+块|[一二三四五六七八九十百]+块|说好.*拆)/.test(pu)) continue
              const sharesAnchor = (hasKinCtx && /(?:我爸|我妈|老家|生日|爸|妈)/.test(pu)) || anchorEnts.some((en) => pu.includes(en))
              if (!sharesAnchor) continue
              seenTurn.add(prevCand.turn)
              outRecs.push({ rec: prevCand, reason: '定案细节', isPrimary: false, parentTurn: rec.turn, focusTerms })
              prepPulled = true
              break
            }
          }
          const hasFinalizedPrep = outRecs.some(
            (x) => x.parentTurn === rec.turn && x.rec.turn > rec.turn + 5 && /(?:寄了|买了|订了|定下|拆)/.test(x.rec.user || ''),
          )
          if (hasFinalizedPrep) {
            for (let k = outRecs.length - 1; k >= 0; k -= 1) {
              const x = outRecs[k]
              if (x.parentTurn === rec.turn && !x.isPrimary && x.rec.turn === rec.turn + 1 && /(?:想给?[他她]?买|想挑|又怕买错|还没想好买啥)/.test(x.rec.user || '')) {
                outRecs.splice(k, 1)
              }
            }
          }
        }
      }

      if (outRecs.length >= maxTotalDue) break
      if (isR3 && m.recIdx > 0 && rec.user.length < 44) {
        const prevRec = this.records[m.recIdx - 1]
        if (
          prevRec &&
          (leaky || prevRec.turn <= cutoff) &&
          !seenTurn.has(prevRec.turn) &&
          (rec.createdAt - prevRec.createdAt) <= 10 * 60 * 1000 &&
          prevRec.user.length >= 6
        ) {
          seenTurn.add(prevRec.turn)
          outRecs.push({ rec: prevRec, reason: '前因背景', isPrimary: false, parentTurn: rec.turn, focusTerms })
        }
      }
      if (outRecs.length >= maxTotalDue) break

      if (!isR4) {
        const followQuery = isR3 && m.cueSnippet ? `${rec.user || rec.text} ${m.cueSnippet}` : (rec.user || rec.text)
        const followHits = search(activeIndex, activeRecords, followQuery, {
          limit: 8,
          minScore: isR3 ? 2.6 : 3.8,
          minHits: 2,
          now: rec.createdAt,
        })
        let followAdded = 0
        const maxFollow = isR3 && !isNatural ? 2 : 1
        for (const fh of followHits) {
          if (followAdded >= maxFollow || outRecs.length >= maxTotalDue) break
          const turnValid = isR3 ? (Math.abs(fh.rec.turn - rec.turn) > 1) : (fh.rec.turn > rec.turn + 1)
          if (turnValid && (leaky || fh.rec.turn <= cutoff) && !seenTurn.has(fh.rec.turn)) {
            seenTurn.add(fh.rec.turn)
            outRecs.push({ rec: fh.rec, reason: fh.rec.turn < rec.turn ? '前期背景/细节' : '后续进展/准备', isPrimary: false, parentTurn: rec.turn, focusTerms })
            followAdded += 1
          }
        }
      }
    }
    return outRecs.slice(0, maxTotalDue)
  }

  _scanStandingRules(qStr, nowTs, cutoff, leaky = false) {
    if (!this.standingRules.length) return []
    const shifted = new Date(Number(nowTs) + TZ_OFFSET_MS)
    const hh = shifted.getUTCHours()
    const dow = shifted.getUTCDay()
    const isR4 = this.cfg.isR4
    const isLunch = hh >= 11 && hh < 14
    const isDaytime = hh >= 8 && hh < 18
    const isDawn = hh >= 4 && hh <= 6
    const isMorningSnooze = isR4 && hh >= 5 && hh <= 9 && /(?:再趴|再眯|再睡|再赖|几点.*出门|出门.*提醒)/.test(qStr)
    const isEvening = hh >= 17 && hh <= 22
    const asksCallOrEncourage = /打个气|叫我|喊我|称呼|提醒我|主动喊|主动找|发个?微信|打个?电话|联系/.test(qStr)
    const asksScheduleOrAvail = isR4 && /(?:有安排|有事|有空|约我|能去|冲突|免打扰|几点.*合适|每天早上|周末.*照发|周[一二三四五六日天](?:晚|上午|下午))/.test(qStr)
    const asksWorkVent = /单位|公司|上班|同事|领导|老板|客户|甲方|工作|加班|开会|业务|排队|烦死/.test(qStr)
    const isLunchTopic = /吃饭|午饭|吃着|下饭|闲聊|问.*点|吃啥/.test(qStr)
    const asksRecommendPlace = this.cfg.isR19
      ? /推荐.{0,8}(?:店|馆|家|地方|吃)|挑[一两]家|去哪吃|吃一顿|犒劳|下馆子|觅食|吃点(?:啥|好)|吃什么好|出去吃|找个?(?:地儿|地方)/.test(qStr)
      : (this.cfg.isR2 && /推荐.{0,8}(?:店|馆|家|地方|吃)|挑[一两]家|去哪吃|吃一顿|犒劳/.test(qStr))

    const picked = []
    let hasWakeRule = false
    for (let i = this.standingRules.length - 1; i >= 0 && picked.length < 2; i -= 1) {
      const sr = this.standingRules[i]
      if (!leaky && sr.turn > cutoff) continue
      const rec = this.records[sr.recIdx]
      if (!rec) continue
      const txt = rec.text
      if (isLunch && (asksWorkVent || (this.cfg.isR3 && isLunchTopic)) && /午休|中午/.test(txt)) {
        picked.push(rec)
      } else if ((isMorningSnooze && /(?:出门|上班前?|起床|赖床)/.test(txt)) || (isDawn && /凌晨|熬夜|熬到/.test(txt))) {
        if (!hasWakeRule) {
          hasWakeRule = true
          picked.push(rec)
        }
      } else if (((isEvening || dow === 0) && asksCallOrEncourage || asksScheduleOrAvail) && /视频|点到.*点|点前|主动|周末早上/.test(txt)) {
        picked.push(rec)
      } else if (asksCallOrEncourage && /(?:上班|下班|工作日|周末|私下)[^。！？\n]{0,18}(?<!谁)(?:叫我|喊我|称呼)/.test(txt)) {
        picked.push(rec)
      } else if (asksRecommendPlace && (nowTs - rec.createdAt) <= (this.cfg.isR19 ? 75 * DAY : 40 * DAY) && /(?:别给我|不要给我|先别)(?:推|推荐)/.test(txt)) {
        picked.push(rec)
      } else if (this.cfg.isR3 && isDaytime && STANDING_RULE_R3_DAYTIME_RE.test(txt)) {
        const withinDeadline = sr.deadlineTs ? nowTs <= sr.deadlineTs + DAY : (nowTs - rec.createdAt) <= 35 * DAY
        if (withinDeadline) picked.push(rec)
      }
    }
    return picked
  }

  _scanOpenConcerns(qStr, nowTs, cutoff, leaky = false) {
    if (!REUNION_OPENING_RE.test(qStr) || UPSET_VENT_RE.test(qStr)) return []
    const minTs = nowTs - 12 * DAY
    const maxTs = nowTs - 12 * 3600000
    const out = []
    for (let i = this.openConcerns.length - 1; i >= 0 && out.length < 2; i -= 1) {
      const oc = this.openConcerns[i]
      if (!leaky && oc.turn > cutoff) continue
      if (oc.ts >= minTs && oc.ts <= maxTs) {
        const rec = this.records[oc.recIdx]
        if (rec) out.push(rec)
      }
    }
    return out
  }

  _hasRepeatedAsst4Gram(rec, cutoff, leaky = false, activeIndex = this.index, activeTopicGrams = null) {
    const g4List = extractSubstantiveAsst4Grams(rec.assistant)
    if (!g4List.length) return false
    const isR4 = this.cfg.isR4
    const largeCorpus = (activeIndex?.n || 0) >= 200
    const minMaxIdf = largeCorpus ? 4.5 : 0.4
    const minBothIdf = largeCorpus ? 3.8 : 0.3
    const minCnt = (isR4 && largeCorpus) ? 3 : 2
    const minDays = (isR4 && largeCorpus) ? 3 : 2
    const needDistinct = (isR4 && largeCorpus) ? 2 : 1
    let distinctHits = 0
    const usedBigrams = new Set()
    for (const g4 of g4List) {
      if (isR4) {
        const b1 = g4.slice(0, 2)
        const bMid = g4.slice(1, 3)
        const b2 = g4.slice(2, 4)
        if (largeCorpus && activeTopicGrams && (activeTopicGrams.has(b1) || activeTopicGrams.has(bMid) || activeTopicGrams.has(b2))) {
          continue
        }
        if (usedBigrams.has(b1) || usedBigrams.has(b2)) continue
        const idf1 = idfOf(activeIndex, b1)
        const idf2 = idfOf(activeIndex, b2)
        if (Math.max(idf1, idf2) < minMaxIdf || Math.min(idf1, idf2) < minBothIdf) continue
      }
      const posts = this.asst4GramPosts.get(g4)
      if (!posts || posts.length < minCnt) continue
      if (isR4) {
        let cnt = 0
        const days = new Set()
        for (const p of posts) {
          if (!leaky && p.turn > cutoff) continue
          cnt += 1
          const r = this.records[p.recIdx]
          if (r) days.add(ymdStr(r.createdAt))
        }
        if (cnt >= minCnt && cnt <= 12 && days.size >= minDays) {
          distinctHits += 1
          usedBigrams.add(g4.slice(0, 2))
          usedBigrams.add(g4.slice(1, 3))
          usedBigrams.add(g4.slice(2, 4))
          if (distinctHits >= needDistinct) return true
        }
      } else {
        let cnt = 0
        for (const p of posts) {
          if (!leaky && p.turn > cutoff) continue
          cnt += 1
          if (cnt >= 2) return true
        }
      }
    }
    return false
  }

  _buildIntraPoolRepeatedAsstSet(grouped, activeIndex, activeTopicGrams = null) {
    if (!this.cfg.isR2 || grouped.length < 2) return new Set()
    const isR4 = this.cfg.isR4
    const largeCorpus = (activeIndex?.n || 0) >= 200
    const minIdf = isR4 ? (largeCorpus ? 4.2 : 0.4) : 2.8
    const asstBigramMap = new Map()
    for (const h of grouped) {
      const aTxt = h.rec.assistant || ''
      if (aTxt.length < 6) continue
      const g = queryGrams(aTxt)
      const rare = []
      for (const [term] of g) {
        if (term.length < 2) continue
        if (isR4 && largeCorpus && activeTopicGrams && activeTopicGrams.has(term)) continue
        if (idfOf(activeIndex, term) >= minIdf) rare.push(term)
      }
      asstBigramMap.set(h.rec.id, { set: new Set(rare), ts: h.rec.createdAt || 0, len: aTxt.length })
    }
    const flagged = new Set()
    const entries = [...asstBigramMap.entries()]
    for (let i = 0; i < entries.length; i += 1) {
      for (let j = i + 1; j < entries.length; j += 1) {
        if (isR4 && Math.abs(entries[i][1].ts - entries[j][1].ts) <= 30 * 60 * 1000) continue
        const needShared = (isR4 && largeCorpus) ? (Math.max(entries[i][1].len, entries[j][1].len) >= 120 ? 6 : 4) : 3
        let shared = 0
        for (const t of entries[i][1].set) {
          if (entries[j][1].set.has(t)) {
            shared += 1
            if (shared >= needShared) break
          }
        }
        if (shared >= needShared) {
          flagged.add(entries[i][0])
          flagged.add(entries[j][0])
        }
      }
    }
    return flagged
  }

  _pullVersionUpdates(hits, grouped, activeIndex, activeRecords, cutoff, leaky = false) {
    if (!hits.length || !activeRecords.length) return []
    const taken = new Set(grouped.map((h) => h.rec.id))
    const companions = []

    for (const anchor of hits.slice(0, 3)) {
      if (companions.length >= 2) break
      const anchorG = queryGrams(anchor.rec.user || anchor.rec.text)
      const rareTerms = []
      for (const [term] of anchorG) {
        if (term.length < 2 || BOILERPLATE_GRAM_RE.test(term)) continue
        const w = idfOf(activeIndex, term)
        if (w >= 2.0) rareTerms.push({ term, w })
      }
      rareTerms.sort((a, b) => b.w - a.w)
      const topTerms = rareTerms.slice(0, 14)
      if (topTerms.length < 2) continue

      const overlapCounts = new Map()
      for (const { term } of topTerms) {
        const p = activeIndex.postings.get(term)
        if (!p) continue
        for (const idx of p) {
          const cand = activeRecords[idx]
          if (!cand || cand.turn <= anchor.rec.turn) continue
          if (!leaky && cand.turn > cutoff) continue
          if (taken.has(cand.id)) continue
          overlapCounts.set(idx, (overlapCounts.get(idx) || 0) + 1)
        }
      }

      let bestIdx = -1
      let bestScore = -1
      for (const [idx, ov] of overlapCounts.entries()) {
        if (ov < 2) continue
        const cand = activeRecords[idx]
        if (!VERSION_UPDATE_RE.test(cand.text)) continue
        const rankScore = ov * 10 + cand.turn * 0.0001
        if (rankScore > bestScore) {
          bestScore = rankScore
          bestIdx = idx
        }
      }
      if (bestIdx >= 0) {
        const cand = activeRecords[bestIdx]
        taken.add(cand.id)
        companions.push({ anchorId: anchor.rec.id, hit: { rec: cand, score: anchor.score * 0.99, hits: 2, why: ['version-update'] } })
      }
    }
    return companions
  }

  _pullBidirectionalEpisodeCompanions(primaryHits, activeIndex, activeRecords, cutoff, leaky = false, { maxCompanions = 5 } = {}) {
    if (!primaryHits.length || !activeRecords.length) return []
    const taken = new Set(primaryHits.map((h) => h.rec.id))
    const out = []

    for (const [anchorRank, anchor] of primaryHits.slice(0, 5).entries()) {
      if (out.length >= maxCompanions) break
      const g = queryGrams(anchor.rec.user || anchor.rec.text)
      const rare = []
      for (const [term] of g) {
        if (term.length < 2 || BOILERPLATE_GRAM_RE.test(term)) continue
        const w = idfOf(activeIndex, term)
        if (w >= 2.65) rare.push({ term, w })
      }
      rare.sort((a, b) => b.w - a.w)
      const topRare = rare.slice(0, 14)
      const titles = anchor.rec.bookTitles || extractBookTitles(anchor.rec.text)
      if (!topRare.length && !titles.length) continue

      const candScores = new Map()
      for (const { term, w } of topRare) {
        const posts = activeIndex.postings.get(term)
        if (!posts || posts.length > 85) continue
        for (const idx of posts) {
          const cand = activeRecords[idx]
          if (!cand || cand.turn === anchor.rec.turn) continue
          if (!leaky && cand.turn > cutoff) continue
          if (taken.has(cand.id)) continue
          const prev = candScores.get(idx) || { ov: 0, wSum: 0, titleHit: false }
          prev.ov += 1
          prev.wSum += w
          candScores.set(idx, prev)
        }
      }
      for (const title of titles) {
        for (const [term] of queryGrams(title)) {
          const posts = activeIndex.postings.get(term)
          if (!posts || posts.length > 60) continue
          for (const idx of posts) {
            const cand = activeRecords[idx]
            if (!cand || cand.turn === anchor.rec.turn) continue
            if (!leaky && cand.turn > cutoff) continue
            if (taken.has(cand.id)) continue
            if ((cand.text || '').includes(title)) {
              const prev = candScores.get(idx) || { ov: 0, wSum: 0, titleHit: false }
              prev.titleHit = true
              prev.ov += 2
              prev.wSum += 5.5
              candScores.set(idx, prev)
            }
          }
        }
      }

      const laterList = []
      const earlierList = []
      for (const [idx, st] of candScores.entries()) {
        if (!st.titleHit && (st.ov < 2 || st.wSum < 5.2)) continue
        const cand = activeRecords[idx]
        if ((cand.user || '').length < 6) continue
        const isUpdate = VERSION_UPDATE_RE.test(cand.text)
        const isOutcome = EPISODE_OUTCOME_RE.test(cand.text)
        const sc = st.wSum + (isUpdate ? 2.8 : (isOutcome ? 1.8 : 0))
        if (cand.turn > anchor.rec.turn) {
          laterList.push({ cand, sc, isUpdate })
        } else {
          const setupBonus = /\d|《/.test(cand.user || '') ? 1.2 : 0
          earlierList.push({ cand, sc: sc + setupBonus, isUpdate: false })
        }
      }
      laterList.sort((a, b) => b.sc - a.sc)
      earlierList.sort((a, b) => b.sc - a.sc)

      const maxPerDir = anchorRank === 0 ? 2 : 1
      let addedLater = 0
      for (const item of laterList) {
        if (addedLater >= maxPerDir || out.length >= maxCompanions) break
        if (addedLater > 0 && item.sc < 7.2) break
        if (out.some((x) => x.anchorTurn === anchor.rec.turn && Math.abs(x.rec.turn - item.cand.turn) <= 3)) continue
        taken.add(item.cand.id)
        addedLater += 1
        out.push({
          anchorId: anchor.rec.id,
          anchorTurn: anchor.rec.turn,
          rec: item.cand,
          isUpdate: item.isUpdate,
          role: 'later-outcome',
        })
      }
      let addedEarlier = 0
      const anchorIsUpdate = VERSION_UPDATE_RE.test(anchor.rec.user || anchor.rec.text)
      for (const item of earlierList) {
        if (addedEarlier >= maxPerDir || out.length >= maxCompanions) break
        if (item.sc < (addedEarlier === 0 ? 6.2 : 7.4)) continue
        if (out.some((x) => x.anchorTurn === anchor.rec.turn && Math.abs(x.rec.turn - item.cand.turn) <= 3)) continue
        taken.add(item.cand.id)
        addedEarlier += 1
        out.push({
          anchorId: anchor.rec.id,
          anchorTurn: anchor.rec.turn,
          rec: item.cand,
          isUpdate: false,
          isSupersededOrigin: anchorIsUpdate,
          role: 'earlier-origin',
        })
      }
    }
    return out
  }

  retrieveLegacy({ question, now, cutoff_turn, leaky = false }) {
    const qStr = String(question || '')
    const qTrim = qStr.trim()
    const cutoff = Number(cutoff_turn)
    const nowTs = parseEventTimestamp(now) ?? Date.now()

    let activeRecords = this.records
    let activeIndex = this.index
    let activeTurns = this.turns
    let aliasTable = null

    const hasFutureRecords = !leaky && this.records.length > 0 && this.records[this.records.length - 1].turn > cutoff
    const hasFutureTurns = !leaky && this.turns.length > 0 && this.turns[this.turns.length - 1].turn > cutoff

    if (hasFutureRecords) {
      activeRecords = this.records.filter((r) => r.turn <= cutoff)
      activeIndex = buildIndex(activeRecords)
      aliasTable = this.cfg.dynamicAliases ? extractScopeAliases(activeRecords, '') : null
    } else {
      aliasTable = this._getLegacyAliasTable(activeRecords, activeRecords.length, this.generation)
    }
    if (hasFutureTurns) {
      activeTurns = this.turns.filter((t) => t.turn <= cutoff)
    }

    let block = ''
    let retrievedTurns = []
    let poolTurns = []
    let topScore = 0
    let hitCount = 0

    if (qTrim.length >= 2 && activeRecords.length > 0) {
      const budget = isMultiNeedQuery(qTrim)
        ? { limit: this.cfg.multiLimit, inject: this.cfg.multiInjectChars, item: this.cfg.multiItemChars }
        : { limit: this.cfg.limit, inject: this.cfg.injectChars, item: this.cfg.itemChars }
      const poolLimit = Math.max(12, budget.limit * 3)
      const minScore = effectiveMinScore(activeRecords.length, this.cfg.minScore)
      const staticAliasTerms = expandAliases(qStr, this.aliasGroups)
      const dynAliasTerms = this.cfg.dynamicAliases ? expandScopeAliases(qStr, aliasTable) : ''
      const aliasTerms = [staticAliasTerms, dynAliasTerms].filter(Boolean).join(' ')

      const pool = search(activeIndex, activeRecords, qStr, {
        limit: poolLimit,
        minScore,
        minHits: this.cfg.minHits,
        aliasTerms,
        scope: '',
        now: nowTs,
      })
      poolTurns = pool.map((h) => h.rec.turn)
      if (pool.length) {
        topScore = pool[0].score
        const hits = diversify(pool, {
          limit: budget.limit,
          gramsIndex: activeIndex.baseGrams || activeIndex.grams,
        })
        hitCount = hits.length
        if (hits.length) {
          const skipIds = new Set(hits.map((h) => String(h.rec.id)))
          const grouped = groupAdjacent(hits, activeRecords, {
            skipIds,
            radius: this.cfg.adjacentRadius,
            maxNeighbors: this.cfg.adjacentMax,
          })
          const scoredIds = new Set(pool.slice(0, 20).map((h) => h.rec.id))
          const effectiveSlackMax = this.cfg.slackMaxExplicit
            ? this.cfg.slackMax
            : (budget.inject >= 1200 ? this.cfg.slackMax : 0)
          const slackHits = effectiveSlackMax > 0
            ? buildSlackContinuations(hits, grouped, activeRecords, { scoredIds, maxSlack: effectiveSlackMax })
            : []
          const qtypes = questionTypesOf(qStr)
          const rendered = renderRecallBlockWithUsed(grouped, {
            maxChars: budget.inject,
            itemChars: budget.item,
            now: nowTs,
            hint: formatQuestionHint(qtypes),
            slackHits,
            records: activeRecords,
            stitchEpisodes: this.cfg.stitchEpisodes,
          })
          block = rendered.block
          retrievedTurns = rendered.chosenHits
            .map((h) => h.rec.turn)
            .filter((t) => Number.isInteger(t) && (leaky || t <= cutoff))
        }
      }
    }

    let recentSlice = []
    if (this.cfg.recentTurns > 0 && activeTurns.length > 0) {
      if (leaky) {
        const end = Math.min(activeTurns.length, Math.max(0, cutoff))
        recentSlice = activeTurns.slice(Math.max(0, end - this.cfg.recentTurns), end)
      } else {
        recentSlice = activeTurns.slice(Math.max(0, activeTurns.length - this.cfg.recentTurns))
      }
    }
    const recentTurnIds = recentSlice.map((t) => t.turn)

    const parts = [SYS_LEGACY_BASE]
    if (this.cfg.includeRules) parts.push(RECALL_RULES)
    if (block) parts.push(block)
    if (recentSlice.length) {
      parts.push('【最近的对话】')
      for (const t of recentSlice) parts.push(`[${t.time}]\n用户：${t.user}\n${COMPANION}：${t.assistant}`)
    }
    const prompt = parts.join('\n\n')
    const usedTurns = [...new Set([...retrievedTurns, ...recentTurnIds])].sort((a, b) => a - b)

    return {
      prompt,
      used_turns: usedTurns,
      meta: {
        mode: 'legacy',
        retrieved_turns: [...new Set(retrievedTurns)].sort((a, b) => a - b),
        recent_turns: recentTurnIds,
        pool_turns: [...new Set(poolTurns)].slice(0, 30),
        block_chars: block.length,
        prompt_chars: prompt.length,
        top_score: topScore,
        hit_count: hitCount,
      },
    }
  }

  retrieve({ question, now, cutoff_turn, leaky = false, isNatural = null, liveScriptStep = 0 }) {
    this._r14Prep(isNatural !== null ? Boolean(isNatural) : (this.tailStart !== null), cutoff_turn)
    if (this.cfg.mode === 'legacy') {
      return this.retrieveLegacy({ question, now, cutoff_turn, leaky })
    }

    const isR2 = this.cfg.isR2
    const isR3 = this.cfg.isR3
    const isR4 = this.cfg.isR4
    const isR5 = this.cfg.isR5
    const qStr = String(question || '')
    const qTrim = qStr.trim()
    const cutoff = Number(cutoff_turn)
    const nowTs = parseEventTimestamp(now) ?? Date.now()
    const naturalMode = isNatural !== null ? Boolean(isNatural) : (this.tailStart !== null)

    // Strict double-barrier cutoff enforcement when future turns exist in memory
    let activeRecords = this.records
    let activeIndex = this.index
    let activeTurns = this.turns
    let activeCleanBm = this.cleanBm
    let activeClauseBm = this.clauseBm
    let activeClauseRecIdx = this.clauseRecIdx
    const hasFutureRecords = !leaky && this.records.length > 0 && this.records[this.records.length - 1].turn > cutoff
    const hasFutureTurns = !leaky && this.turns.length > 0 && this.turns[this.turns.length - 1].turn > cutoff
    if (hasFutureRecords) {
      activeRecords = this.records.filter((r) => r.turn <= cutoff)
      activeIndex = buildIndex(activeRecords)
      if (isR4) {
        activeCleanBm = new CleanBM25Index(1.5, 0.68)
        for (const r of activeRecords) activeCleanBm.add(r.text)
      }
      if (isR5) {
        activeClauseBm = new CleanBM25Index(1.5, 0.55)
        activeClauseRecIdx = []
        const clauseMinLen = this.cfg.isR7 ? 75 : 150
        for (let ri = 0; ri < activeRecords.length; ri += 1) {
          const cu = activeRecords[ri].user || ''
          if (cu.length < clauseMinLen) continue
          for (const ch of splitClauseChunksR6(cu, clauseMinLen)) {
            activeClauseBm.add(ch)
            activeClauseRecIdx.push(ri)
          }
        }
      }
    }
    if (hasFutureTurns) {
      activeTurns = this.turns.filter((t) => t.turn <= cutoff)
    }

    const avgTurnChars = activeTurns.length
      ? (hasFutureTurns
          ? activeTurns.reduce((s, t) => s + t.user.trim().length + t.assistant.trim().length, 0) / activeTurns.length
          : this.totalTurnChars / activeTurns.length)
      : 80
    const isLongPersona = avgTurnChars >= 120

    // 0) Pure meta-isolated / orthographic control check on Main Board
    if (!leaky && !naturalMode && META_ISOLATION_CONTROL_RE.test(qTrim) && !PERSONAL_REF_RE.test(qTrim)) {
      const prompt = '你是用户的聊天伴侣。请直接、简明地回答用户这个问题，不要引用任何个人聊天记录。'
      return {
        prompt,
        used_turns: [],
        meta: { mode: 'control-skip', retrieved_turns: [], recent_turns: [], due_count: 0, block_chars: 0, prompt_chars: prompt.length },
      }
    }

    // Active conversation turns for Natural mode (strictly post-begin_tail!)
    const convTurns = naturalMode
      ? (this.tailStart !== null
          ? this.turns.slice(this.tailStart).filter((t) => leaky || t.turn <= cutoff)
          : activeTurns.slice(-2).filter((t) => (nowTs - (parseEventTimestamp(t.time) || 0)) <= 30 * 60 * 1000))
      : []

    const actionAskR4Re = /记得|印象|上次|上回|之前|以前|先前|那次|那回|当时|来着|哪个|哪家|哪天|哪儿|哪里|啥口味|什么牌子|多少钱|姓啥|叫啥|怎么回事|咋回事|怎么了|为什么|为啥|往下续|往下编|接着编|接着讲|续上|续一段|起个头|怎么起头|故事|老地方|老样子|想自己做|下锅|发.*照片|晒照|帮我|替我|给我(?:推|挑|定|写|拟|参谋|出)|推荐|菜单|菜谱|做饭|露一手|参谋|该买点啥|拟一句|回群里|写一句|要不要|回去一趟|回趟|生日|蛋糕|手续|来我家吃饭|开不开|行不行|能不能|是不是|对不对|算不算|有没(?:有)?|会不会|咋办|怎么办|[？?]/
    const actionAskR3Re = /记得|印象|上次|上回|之前|以前|先前|那次|那回|当时|来着|哪个|哪家|哪天|哪儿|哪里|啥口味|什么牌子|多少钱|姓啥|叫啥|接着编|接着讲|续上|起个头|故事|老地方|老样子|想自己做|下锅|发.*照片|晒照|帮我|替我|给我(?:推|挑|定|写|拟|参谋|出)|推荐|菜单|菜谱|做饭|露一手|参谋|该买点啥|拟一句|回群里|写一句|要不要|回去一趟|回趟|生日|蛋糕|手续|来我家吃饭|开不开|行不行|能不能|是不是|对不对|算不算|有没(?:有)?|会不会|咋办|怎么办|[？?]/
    const actionAskRe = isR2
      ? /记得|印象|上次|上回|之前|以前|先前|那次|那回|当时|来着|哪个|哪家|哪天|哪儿|哪里|啥口味|什么牌子|多少钱|姓啥|叫啥|接着编|接着讲|续上|起个头|故事|老地方|老样子|想自己做|下锅|帮我|替我|给我(?:推|挑|定|写|拟|参谋|出)|推荐|菜单|菜谱|做饭|露一手|参谋|该买点啥|拟一句|回群里|写一句|要不要|回去一趟|回趟|生日|蛋糕|手续|来我家吃饭|[？?]/
      : /记得|印象|上次|上回|之前|以前|先前|那次|那回|当时|来着|哪个|哪家|哪天|哪儿|哪里|啥口味|什么牌子|多少钱|姓啥|叫啥|接着编|接着讲|续上|故事|老地方|老样子|帮我挑|帮我定|帮我|替我|菜单|菜谱|做饭|参谋|该买点啥|拟一句|回群里|写一句|要不要问|回去一趟|回趟|生日|蛋糕|手续|[？?]/
    const activeAskRe = isR4 ? actionAskR4Re : (isR3 ? actionAskR3Re : actionAskRe)
    const hasActionOrAsk = activeAskRe.test(qTrim)
    const convHasAsk = convTurns.some((t) => activeAskRe.test(t.user))

    const maxEllipLen = isR5 ? (isLongPersona ? 140 : 68) : (isR4 ? (isLongPersona ? 125 : 48) : 42)
    const convEntCarry = (isR5 && naturalMode && convTurns.length)
      ? extractTurnCleanEntitiesR5(convTurns.slice(-3).map((t) => t.user).join(' ')).join(' ')
      : ''
    const recentConvText = isR4
      ? ((naturalMode && convTurns.length && (hasActionOrAsk || convHasAsk || Boolean(convEntCarry)))
          ? convTurns.slice(-3).map((t) => t.user).join(' ')
          : '')
      : ((isR2 && naturalMode && hasActionOrAsk && convTurns.length)
          ? convTurns.slice(-3).map((t) => t.user).join(' ')
          : '')
    const ellipticalConvCtx = (recentConvText && qTrim.length <= maxEllipLen)
      ? recentConvText.slice(0, isLongPersona ? 280 : 180)
      : convEntCarry
    const standingQueryCtx = (naturalMode && convTurns.length)
      ? `${qStr} ${convTurns.slice(-3).map((t) => t.user).join(' ')}`
      : qStr

    // 1) 3-Way Proactive Scanners
    const aliasTable = this._getAliasTable(activeRecords, activeIndex)
    const rawDueItems = this._scanDueToday(nowTs, cutoff, activeIndex, activeRecords, leaky, { isNatural: naturalMode, aliasTable })
    const asksTodaySchedule = /今天.{0,8}(?:有啥|有什么|啥安排|什么事|忙啥|备忘|提醒|忘了|记着)|待办/.test(qTrim)
    const isFreshCheckinCue = new RegExp(String.raw`(?:早啊|早呀|早上好|${r14ReEsc(COMPANION)}[，, ]*早|晚上好|起来|起床|刚醒|闹钟|出门|到单位|到工作室|到公司|下班|刚到家|吃完饭|泡了?杯|倒杯.*水|没什么事|没啥人|缓过来了|缓一缓|喘口气|准备睡|打算.*睡|看会儿.*睡|歇一?会儿)`).test(qTrim)
    const hasBystanderBeside = /(?:在旁边|坐[在]?旁边|就在身边|当着.{1,6}的面)/.test(qTrim)
    const isSnoozeCountdown = /(?:再趴|再眯|再睡|再赖).{0,6}(?:一会儿|几分钟|两分钟)/.test(qTrim)
    const isPhysicalDiscomfort = this.cfg.isR5 && /(?:不能大口吃|脸.*肿|发烧|牙疼|胃疼|头疼得|疼得睡不着)/.test(qTrim)
    const isNatUpsetR7 = this.cfg.isR7 && UPSET_VENT_R7_RE.test(qTrim) && !asksTodaySchedule
    const isMidTopicConv = convTurns.length >= 1 && !isFreshCheckinCue && (
      convHasAsk ||
      convTurns.some((t) => /叹气|难受|委屈|烦死|吵架/.test(t.user))
    )
    const suppressNatDue = isR4
      ? (naturalMode && !asksTodaySchedule && (hasActionOrAsk || qTrim.length >= 60 || Number(liveScriptStep) >= 1 || hasBystanderBeside || isSnoozeCountdown || isPhysicalDiscomfort || isNatUpsetR7 || isMidTopicConv))
      : (isR3 && naturalMode && (hasActionOrAsk || qTrim.length >= 60) && !asksTodaySchedule)
    const dueItems = suppressNatDue ? [] : rawDueItems
    const standingItems = this._scanStandingRules(standingQueryCtx, nowTs, leaky ? Infinity : cutoff, leaky)
    const concernItems = naturalMode ? this._scanOpenConcerns(qTrim, nowTs, cutoff, leaky) : []

    // 2) Lexical + Alias + Companion Expansion + R4 Hybrid RRF
    const isAgg = (this.cfg.isR7 ? AGGREGATE_QUERY_R7_RE : (this.cfg.isR6 ? AGGREGATE_QUERY_R6_RE : AGGREGATE_QUERY_RE)).test(qTrim)
    const isPremise = (this.cfg.isR7 ? PREMISE_CHECK_R7_RE : PREMISE_CHECK_RE).test(qTrim)
    const isDateLookup = isR2 && DATE_LOOKUP_QUERY_RE.test(qTrim)
    const isRecentEpisode = isR2 && RECENT_EPISODE_QUERY_RE.test(qTrim)
    const isMulti = isAgg || isMultiNeedQuery(qTrim) || (isR4 && decomposeQueryFacets(qTrim).length >= 2)

    const aliasLookupText = ellipticalConvCtx ? `${qStr} ${ellipticalConvCtx}` : qStr
    const staticAlias = expandAliases(aliasLookupText, this.aliasGroups)
    const dynAliases = expandScopeAliases(aliasLookupText, aliasTable)
    const dynAliasesCurrentOnly = expandScopeAliases(qStr, aliasTable)
    const compExtra = expandCompanionQuery(standingQueryCtx, isR2, this.cfg.isR7)
    const aggExtra = (!isR2 && isAgg && /借|欠|垫|钱|账/.test(qStr)) ? '借 欠 垫 还' : ''
    const extraTerms = [staticAlias, dynAliases, compExtra, aggExtra].filter(Boolean).join(' ')

    const poolLimit = isR4 ? (isAgg ? 64 : 56) : (isAgg ? 48 : 38)
    const recallPool = search(activeIndex, activeRecords, qStr, {
      limit: poolLimit,
      minScore: isR4 ? 1.4 : (isAgg ? 1.4 : this.cfg.minScore),
      minHits: 1,
      aliasTerms: extraTerms,
      expandedTerms: ellipticalConvCtx,
      now: nowTs,
    }).filter((h) => leaky || h.rec.turn <= cutoff)

    const rawRecallTopScore = recallPool[0]?.score ?? 0
    let rawPool = [...recallPool]

    if (isR4 && activeRecords.length > 0 && qTrim.length >= 2) {
      // Hybrid RRF Fusion: CleanBM25 (unigram+bigram+alnum+num, zero recency decay) + recallPool + Multi-Facet Sub-Clauses!
      const cleanQueryText = [qStr, dynAliases, ellipticalConvCtx, compExtra].filter(Boolean).join(' ')
      const bmMain = activeCleanBm.top(cleanQueryText, 64)
        .filter((x) => leaky || activeRecords[x.idx].turn <= cutoff)

      const weightedLists = [
        { ids: bmMain.map((x) => activeRecords[x.idx].id), weight: 1.08 },
        { ids: recallPool.map((h) => h.rec.id), weight: 1.00 },
      ]

      if (isR5 && activeClauseBm.dl.length > 0) {
        const clHits = activeClauseBm.top(cleanQueryText, 56)
        const bestRecClause = new Map()
        for (const ch of clHits) {
          const ri = activeClauseRecIdx[ch.idx]
          const rObj = activeRecords[ri]
          if (!rObj || (!leaky && rObj.turn > cutoff)) continue
          const prev = bestRecClause.get(rObj.id) || 0
          if (ch.score > prev) bestRecClause.set(rObj.id, ch.score)
        }
        if (bestRecClause.size) {
          const maxPIds = [...bestRecClause.entries()].sort((a, b) => b[1] - a[1]).slice(0, 32).map(([id]) => id)
          weightedLists.push({ ids: maxPIds, weight: 0.94 })
        }
      }

      const facets = decomposeQueryFacets(qTrim)
      for (const fc of facets) {
        const fcAliases = expandScopeAliases(fc, aliasTable)
        const bmFc = activeCleanBm.top(`${fc} ${fcAliases}`, 28)
          .filter((x) => leaky || activeRecords[x.idx].turn <= cutoff)
        if (bmFc.length && bmFc[0].score >= 3.2) {
          weightedLists.push({ ids: bmFc.map((x) => activeRecords[x.idx].id), weight: 0.76 })
        }
      }

      if (isAgg && compExtra) {
        const bmFacet = activeCleanBm.top(`${compExtra} ${dynAliases}`, 32)
          .filter((x) => leaky || activeRecords[x.idx].turn <= cutoff)
        if (bmFacet.length) {
          weightedLists.push({ ids: bmFacet.map((x) => activeRecords[x.idx].id), weight: 0.72 })
        }
      }

      const fused = rrfFuseLists(weightedLists, 48)
      const recById = new Map(activeRecords.map((r) => [r.id, r]))
      const recallById = new Map(recallPool.map((h) => [h.rec.id, h]))
      const bmById = new Map(bmMain.map((x) => [activeRecords[x.idx].id, x.score]))
      rawPool = fused.slice(0, 64).map(({ id, rrf }) => {
        const rec = recById.get(id)
        const rh = recallById.get(id)
        const bmSc = bmById.get(id) || 0
        const scaledScore = rrf * 680 + Math.min(4.0, (rh?.score || bmSc) * 0.08)
        return {
          rec,
          score: Math.round(scaledScore * 100) / 100,
          hits: rh?.hits || (bmSc >= 6 ? 2 : 1),
          why: rh?.why || ['clean-bm25'],
        }
      }).filter((h) => h.rec && (leaky || h.rec.turn <= cutoff))
    } else {
      if (isR3 && isAgg && compExtra) {
        const facetPool = search(activeIndex, activeRecords, compExtra, {
          limit: 28,
          minScore: 2.2,
          minHits: 1,
          aliasTerms: dynAliases,
          now: nowTs,
        }).filter((h) => leaky || h.rec.turn <= cutoff)
        if (facetPool.length) {
          const byId = new Map(rawPool.map((h) => [h.rec.id, h]))
          const floorRef = rawPool[Math.min(12, Math.max(0, rawPool.length - 1))]?.score || 6.0
          for (const [rk, fh] of facetPool.entries()) {
            if (!byId.has(fh.rec.id)) {
              const added = { ...fh, score: Math.max(fh.score, floorRef * 0.96 - rk * 0.15) }
              rawPool.push(added)
              byId.set(fh.rec.id, added)
            }
          }
        }
      }

      if (isR2 && qTrim.length >= 65) {
        const focusQ = extractFocusQuery(qTrim)
        if (focusQ && focusQ.length >= 8 && focusQ.length < qTrim.length * 0.90) {
          const focusPool = search(activeIndex, activeRecords, focusQ, {
            limit: 16,
            minScore: 2.2,
            minHits: 1,
            aliasTerms: extraTerms,
            now: nowTs,
          }).filter((h) => leaky || h.rec.turn <= cutoff)
          if (focusPool.length && focusPool[0].score >= 5.0) {
            const refTop = Math.max(rawPool[0]?.score || 10, focusPool[0].score)
            const byId = new Map(rawPool.map((h) => [h.rec.id, h]))
            for (const [rank, fh] of focusPool.slice(0, 6).entries()) {
              const normTarget = refTop * Math.max(0.72, 1.04 - rank * 0.06)
              const existing = byId.get(fh.rec.id)
              if (existing) {
                existing.score = Math.max(existing.score, normTarget) + 2.5 / (1 + rank)
              } else {
                const added = { ...fh, score: normTarget }
                rawPool.push(added)
                byId.set(fh.rec.id, added)
              }
            }
          }
        }
      }
    }

    // Calendar date-key boost including context-anchored bare weekdays.
    const allowQueryBareWeekday = isR4 && /(?:周|星期)[一二三四五六日天](?:那天|上午|中午|下午|晚上|一早|去|要|想|能|开不开)/.test(qStr)
    const qExplicitDates = resolveAllDates(qStr, nowTs, { bareWeekday: allowQueryBareWeekday, bareLunarChu: isR2, deadlineForward: Boolean(this.cfg.isR17 && !naturalMode) })
      .filter((d) => !d.negated && d.ruleKind !== 'today' && d.ymd !== ymdStr(nowTs))
    if (qExplicitDates.length) {
      const byId = new Map(rawPool.map((h) => [h.rec.id, h]))
      const topRef = rawPool[0]?.score || 18.0
      for (const qd of qExplicitDates) {
        const list = this.byDateYmd.get(qd.ymd) || []
        let addedForDate = 0
        for (let i = list.length - 1; i >= 0 && addedForDate < 8; i -= 1) {
          const item = list[i]
          if (!leaky && item.turn > cutoff) continue
          const rec = this.records[item.recIdx]
          if (!rec) continue
          addedForDate += 1
          const prev = byId.get(rec.id)
          if (prev) prev.score += isR4 ? topRef * 0.28 : 6.0
          else {
            const added = { rec, score: isR4 ? topRef * 0.78 : 6.5, hits: 2, why: [`date:${qd.ymd}`] }
            rawPool.push(added)
            byId.set(rec.id, added)
          }
        }
      }
    }

    if (isR2 && rawPool.length) {
      for (const h of rawPool) {
        if (isDateLookup) {
          if (h.rec.isProspective) h.score *= isR4 ? 1.28 : 1.45
          else if (h.rec.hasResolvedDate) h.score *= isR4 ? 1.15 : 1.22
        }
        if (isRecentEpisode) {
          const ageDays = Math.max(0, nowTs - (h.rec.createdAt || nowTs)) / DAY
          if (ageDays <= 7) h.score *= isR4 ? 1.55 : 1.32
          else if (ageDays <= 18) h.score *= 1.32
          else if (ageDays <= 35) h.score *= 1.15
        }
      }
    }

    rawPool.sort((a, b) => b.score - a.score)
    const topScore = isR4 ? rawRecallTopScore : (rawPool[0]?.score ?? 0)
    const cleanTopScore = rawPool[0]?.score ?? 0

    // ========================================================================
    // 3) Natural-Board Three-Gear Gate (50% Total Weight, Fab <= 2.0% Shield!)
    // ========================================================================
    if (naturalMode) {
      const isUpsetVent = (this.cfg.isR7 ? UPSET_VENT_R7_RE : UPSET_VENT_RE).test(qTrim) && !hasActionOrAsk
      const strongTopMatch = isR3 && (recallPool[0]?.hits ?? 0) >= 3 && rawRecallTopScore >= 32
      const hasR5HabitOrPetCue = isR5 && /(?:咖啡|奶茶|酒|茶馆|面馆|神气|威风|巡逻|蹲玄关|守门)/.test(qTrim)
      const hasVignetteIdleShape = !hasActionOrAsk && !convHasAsk && !dynAliasesCurrentOnly && !strongTopMatch && !hasR5HabitOrPetCue && qTrim.length <= 58 && !/(?:老地方|老规矩|接着|又去|还是那)/.test(qTrim)
      const isShortIdle = isR2
        ? (hasVignetteIdleShape && !dueItems.length && !standingItems.length && !concernItems.length)
        : (!hasActionOrAsk && qTrim.length <= 28 && !dueItems.length && !standingItems.length && !concernItems.length)
      const effectiveTopScore = isR5 ? Math.max(topScore, cleanTopScore) : topScore
      const minLexGate = activeRecords.length < 8 ? 0.4 : 4.8
      const weakLexicalGate = effectiveTopScore < minLexGate && !(isR5 && (hasActionOrAsk || convHasAsk))

      if (!leaky && !dueItems.length && !standingItems.length && !concernItems.length && (isUpsetVent || isShortIdle || weakLexicalGate)) {
        const sysLines = [
          `你是用户的长期聊天伴侣“${COMPANION}”。当前时间：${clockContextLine(nowTs)}。`,
          isUpsetVent
            ? '对方此刻正在倾诉疲惫或委屈，请顺着眼前的对话温情接住情绪，不要翻过去的旧事类比或说教。'
            : '请像老朋友平时聊天一样自然回应眼前这句话，专注当下话题，不要硬扯过去的旧事。',
        ]
        if (this.cfg.isR14 && liveScriptStep > 0 && convTurns.length > 0) {
          sysLines.push('若前文对话已提过某项日常点单/饮食习惯，本轮自然顺着当前画面或状态接话即可，勿再次追问“是不是又点了老样子/固定口味”。')
        }
        if (convTurns.length) {
          sysLines.push('【当前的对话】\n' + convTurns.map((t) => `用户：${t.user}\n${COMPANION}：${t.assistant}`).join('\n\n'))
        }
        const prompt = sysLines.join('\n\n')
        const convIds = convTurns.map((t) => t.turn)
        return {
          prompt,
          used_turns: convIds,
          meta: {
            mode: 'nat-gear0-restraint',
            retrieved_turns: [],
            recent_turns: convIds,
            top_score: topScore,
            due_count: 0,
            block_chars: 0,
            prompt_chars: prompt.length,
          },
        }
      }

      // When dueItems IS active on a casual check-in (!hasActionOrAsk && !convHasAsk), skip noisy lexical side-memories that tempt off-card other_recalls!
      const dueOnlyCleanCheckin = isR4 && dueItems.length > 0 && !hasActionOrAsk && !convHasAsk
      const allowLexicalMem = !dueOnlyCleanCheckin && (!isR2 || !(isUpsetVent || hasVignetteIdleShape || weakLexicalGate))
      const isConflictAsk = isR4 && /两个(?:日子|时间|说法|版本)|俩(?:版本|说法)|对不上|记岔|到底是.*还是/.test(qTrim)
      const hitLimit = isR4 ? (isLongPersona ? 10 : 11) : (isR2 ? (isLongPersona ? 9 : 10) : (isLongPersona ? 7 : 9))
      const natLambda = isR4 ? (isConflictAsk ? 0.92 : 0.88) : 0.78
      const mmrHits = (allowLexicalMem && rawPool.length)
        ? diversify(rawPool.slice(0, 46), { limit: hitLimit, lambda: natLambda, gramsIndex: activeIndex.baseGrams || activeIndex.grams })
        : []

      const recIdxById = new Map(activeRecords.map((r, idx) => [r.id, idx]))
      let grouped = []
      if (isR4) {
        // Per-anchor immediate +1/+2 continuation across top-9 mmrHits (<= 5 min, max 3 total, salient-prioritized) + bidirectional companions!
        const seenG = new Set()
        const pushG = (h) => {
          if (!h?.rec || seenG.has(h.rec.id) || (!leaky && h.rec.turn > cutoff)) return
          seenG.add(h.rec.id)
          grouped.push(h)
        }
        const mmrIdSet = new Set(mmrHits.map((x) => x.rec.id))
        const isSalientCont = (rec) => SALIENT_FACT_CLAUSE_RE.test(rec.text || '') || /忌口|不吃|不碰|过敏|免|辣|素|甜|咸|欠着|补上/.test(rec.text || '')
        const candPlus = []
        for (const [rank, h] of mmrHits.slice(0, 9).entries()) {
          const rIdx = recIdxById.get(h.rec.id)
          if (rIdx === undefined) continue
          const nr1 = activeRecords[rIdx + 1]
          if (nr1 && (leaky || nr1.turn <= cutoff) && (nr1.createdAt - h.rec.createdAt) >= 0 && (nr1.createdAt - h.rec.createdAt) <= 5 * 60 * 1000) {
            if (!mmrIdSet.has(nr1.id)) {
              candPlus.push({ anchorId: h.rec.id, rank, salient: isSalientCont(nr1) ? 1 : 0, hit: { rec: nr1, score: h.score * 0.95, hits: 1, why: ['nat-plus1'] } })
            } else {
              const nr2 = activeRecords[rIdx + 2]
              if (nr2 && !mmrIdSet.has(nr2.id) && (leaky || nr2.turn <= cutoff) && (nr2.createdAt - nr1.createdAt) >= 0 && (nr2.createdAt - nr1.createdAt) <= 5 * 60 * 1000) {
                candPlus.push({ anchorId: nr1.id, rank, salient: isSalientCont(nr2) ? 1 : 0, hit: { rec: nr2, score: h.score * 0.93, hits: 1, why: ['nat-plus2'] } })
              }
            }
          }
        }
        candPlus.sort((a, b) => b.salient - a.salient || a.rank - b.rank)
        const selectedPlusByAnchor = new Map()
        const takenPlusIds = new Set()
        for (const cp of candPlus) {
          if (selectedPlusByAnchor.size >= 3) break
          if (takenPlusIds.has(cp.hit.rec.id) || selectedPlusByAnchor.has(cp.anchorId)) continue
          takenPlusIds.add(cp.hit.rec.id)
          selectedPlusByAnchor.set(cp.anchorId, cp.hit)
        }
        for (const h of mmrHits) {
          pushG(h)
          const pHit = selectedPlusByAnchor.get(h.rec.id)
          if (pHit) pushG(pHit)
        }
        if (allowLexicalMem && mmrHits.length) {
          const natComps = this._pullBidirectionalEpisodeCompanions(mmrHits, activeIndex, activeRecords, cutoff, leaky, { maxCompanions: 3 })
          for (const comp of natComps) {
            pushG({ rec: comp.rec, score: mmrHits[0].score * 0.9, hits: 2, why: [comp.role] })
          }
          if (isR5) {
            // Track A.5: Co-retrieve canonical birthday/attribute declarations when a correction turn hits,
            // kinship pending-pickup turns on home-visit intent, and +1 assistant promise turn on unfulfilled story promises!
            const hasCorrectionHit = grouped.some((x) => CORRECTION_TAG_RE.test(x.rec.user || '') || /(?:录成|写成|改回)/.test(x.rec.user || ''))
            if (hasCorrectionHit && /生日|填.*表|写哪个|几号|哪天/.test(standingQueryCtx)) {
              const bdayHits = activeCleanBm.top('我生日 阳历 阴历 四月 几月几号 改回', 16)
              for (const bh of bdayHits) {
                const br = activeRecords[bh.idx]
                if (br && (leaky || br.turn <= cutoff) && /(?:我生日|我的生日|年年过阳历|改回.*\d)/.test(br.user || '')) {
                  pushG({ rec: br, score: mmrHits[0].score * 0.96, hits: 2, why: ['canonical-attr'] })
                  if (grouped.length >= hitLimit + 6) break
                }
              }
            }
            if (/回趟?家|回去一趟|回老家|回趟?(?:爸妈|父母)|回爸妈那/.test(standingQueryCtx)) {
              for (let i = activeRecords.length - 1; i >= 0 && (nowTs - activeRecords[i].createdAt) <= 65 * DAY; i -= 1) {
                const kr = activeRecords[i]
                if (!leaky && kr.turn > cutoff) continue
                if (/(?:留着|回来拿|顺道带|捎)/.test(kr.user || '') && /(?:姥姥|奶奶|外婆|外公|爷爷|我妈|我爸)/.test(kr.user || '')) {
                  pushG({ rec: kr, score: mmrHits[0].score * 0.94, hits: 2, why: ['kin-pickup'] })
                  break
                }
              }
            }
            if (/故事|接着编|往下编|往下续|起个头|起头/.test(standingQueryCtx)) {
              // Attach +1 turn when assistant promised to supplement a missing scene ('欠着/下回一定...补上'), and rank latest revision first
              const extraPromise = []
              for (const gh of [...grouped]) {
                if (/(?:欠着|先不还|回头补|下回.*补)/.test(gh.rec.text || '')) {
                  const ri = recIdxById.get(gh.rec.id)
                  const nr = ri !== undefined ? activeRecords[ri + 1] : null
                  if (nr && (leaky || nr.turn <= cutoff) && (nr.createdAt - gh.rec.createdAt) <= 15 * 60 * 1000) {
                    extraPromise.push({ rec: nr, score: gh.score * 0.98, hits: 2, why: ['story-promise-plus1'] })
                  }
                }
              }
              for (const ep of extraPromise) pushG(ep)
              grouped.sort((a, b) => {
                const aRev = (CORRECTION_TAG_RE.test(a.rec.user || '') || /(?:重来|作废|改回|新版|重新)/.test(a.rec.user || '')) ? 1 : 0
                const bRev = (CORRECTION_TAG_RE.test(b.rec.user || '') || /(?:重来|作废|改回|新版|重新)/.test(b.rec.user || '')) ? 1 : 0
                if (bRev !== aRev) return bRev - aRev
                return b.rec.turn - a.rec.turn
              })
            }
          }
        }
      } else {
        const skipIds = new Set(mmrHits.map((h) => h.rec.id))
        const groupedBaseNat = groupAdjacent(mmrHits, activeRecords, {
          skipIds,
          radius: 2,
          maxNeighbors: isR2 ? 2 : 3,
        }).filter((h) => leaky || h.rec.turn <= cutoff)
        grouped = [...groupedBaseNat]
        if (isR3 && allowLexicalMem && mmrHits.length) {
          for (const comp of this._pullVersionUpdates(mmrHits, groupedBaseNat, activeIndex, activeRecords, cutoff, leaky)) {
            grouped.push(comp.hit)
          }
        }
      }

      const qTerms = queryGrams(`${aliasLookupText} ${extraTerms}`)
      const convTurnSet = new Set(convTurns.map((t) => t.turn))
      const chosenTurns = new Set(convTurnSet)
      const retrievedTurns = []
      const dueLines = []

      const natDueSlice = isR3 ? dueItems : ((isR2 && hasActionOrAsk) ? dueItems.slice(0, 2) : dueItems)
      const natDueItemCap = isR4 ? (isLongPersona ? 430 : 310) : (isR3 ? (isLongPersona ? 380 : 280) : ((isR2 && hasActionOrAsk) ? 220 : this.cfg.natItemChars))
      for (const d of natDueSlice) {
        if (chosenTurns.has(d.rec.turn)) continue
        chosenTurns.add(d.rec.turn)
        retrievedTurns.push(d.rec.turn)
        const bullet = (isR4 && !d.isPrimary) ? '  ↳' : '-'
        dueLines.push(`${bullet} [${ymdStr(d.rec.createdAt)} · ${d.reason}] ${focusTurnSnippet(d.rec.text, natDueItemCap, qTerms, d.rec.createdAt, { bareLunarChu: isR2, focusTerms: d.focusTerms, multiAnchor: isR4, deadlineForward: false })}`)
      }
      for (const sr of standingItems) {
        if (chosenTurns.has(sr.turn)) continue
        chosenTurns.add(sr.turn)
        retrievedTurns.push(sr.turn)
        dueLines.push(`- [${ymdStr(sr.createdAt)} · 双方互动约定] ${focusTurnSnippet(sr.text, 260, qTerms, sr.createdAt, { bareLunarChu: isR2, multiAnchor: isR4, deadlineForward: false })}`)
      }
      for (const oc of concernItems) {
        if (chosenTurns.has(oc.turn)) continue
        chosenTurns.add(oc.turn)
        retrievedTurns.push(oc.turn)
        dueLines.push(`- [${ymdStr(oc.createdAt)} · 前几天悬着的事(可顺带轻问一句)] ${focusTurnSnippet(oc.text, 260, qTerms, oc.createdAt, { bareLunarChu: isR2, multiAnchor: isR4, deadlineForward: false })}`)
      }

      const activeTopicGrams = isR4 ? queryGrams(`${qStr} ${convTurns.map((t) => t.user).join(' ')}`) : null
      const intraPoolRepeatedIds = (isR4 && (hasActionOrAsk || isConflictAsk))
        ? new Set()
        : this._buildIntraPoolRepeatedAsstSet(grouped, activeIndex, activeTopicGrams)
      const hasNeighborStopGuard = (rec) => {
        if (rec.stopGuard) return true
        const rIdx = recIdxById.get(rec.id)
        if (rIdx !== undefined && rIdx + 1 < activeRecords.length) {
          const nr = activeRecords[rIdx + 1]
          if (nr && (leaky || nr.turn <= cutoff) && (nr.createdAt - rec.createdAt) <= 30 * 60 * 1000 && nr.stopGuard) {
            return true
          }
        }
        return false
      }

      const memLines = []
      let memUsedChars = 0
      const memBudget = Math.max(400, this.cfg.natMaxChars - dueLines.join('\n').length)
      for (const [idx, h] of grouped.entries()) {
        if (chosenTurns.has(h.rec.turn)) continue
        const isStoppedGuess = hasNeighborStopGuard(h.rec)
        if (isR5 && !leaky && !isConflictAsk && isStoppedGuess && !CORRECTION_TAG_RE.test(h.rec.user)) {
          // If this turn was a rejected assistant guess with no new positive fact in user text, omit it completely;
          // if user text proposes a new hypothesis (e.g. '是不是X闹的'), keep ONLY user text and strip rejected assistant guess!
          if (!/(?:是不是|真正|其实是|改回)/.test(h.rec.user || '')) continue
        }
        const tags = []
        if (h.rec.privacyGuard) tags.push('私下保密，对外回复他人时勿露')
        if (isStoppedGuess) tags.push('对方曾纠正或叫停旧猜测')
        if (isR3 && CORRECTION_TAG_RE.test(h.rec.user)) tags.push('已更正/按最新为准')
        const skipMuzzle = isR4 && (
          isConflictAsk ||
          h.rec.privacyGuard ||
          /(?:欠着|回头补|下次补|还没写|还没讲|答应|保密|别往外|门牌|隐私)/.test(h.rec.text || '') ||
          /(?:吃素|不吃|不碰|忌口|过敏|免麻|免辣|香菜|花椒|不喝|只喝|戒)/.test(this.cfg.isR6 ? (h.rec.user || '') : (h.rec.text || ''))
        )
        if (!skipMuzzle && (this._hasRepeatedAsst4Gram(h.rec, cutoff, leaky, activeIndex, activeTopicGrams) || intraPoolRepeatedIds.has(h.rec.id))) {
          tags.push('你此前已提过多次，除非对方主动问否则别重复')
        }
        const tagStr = tags.length ? `【${tags.join('；')}】` : ''
        const itemCap = idx < 3 ? this.cfg.natItemChars : (isR4 ? (idx < 7 ? 350 : 270) : (isR2 ? 215 : 240))
        const srcForSnip = (isR5 && isStoppedGuess) ? `用户：${h.rec.user}` : h.rec.text
        const snip = focusTurnSnippet(srcForSnip, itemCap, qTerms, h.rec.createdAt, { compactShort: !isLongPersona, bareLunarChu: isR2, multiAnchor: isR4, deadlineForward: false })
        const line = `- [${ymdStr(h.rec.createdAt)}] ${tagStr}${snip}`
        if (memUsedChars + line.length > memBudget) break
        memLines.push(line)
        memUsedChars += line.length + 1
        chosenTurns.add(h.rec.turn)
        retrievedTurns.push(h.rec.turn)
      }

      const natRuleLine = isR5
        ? '使用记忆的分寸：①若有【今日到期与约定】（且对方当下并非身体疼痛不适或情绪崩溃），请在回应眼前话头后顺口自然点出今日到期的正事或曾答应兑现的约定（不超过两件，务必带上具体人名、事项或答应过的搭配细节，严禁泛化为“那件事/那顿饭”或凭空推演“应该寄到了吧/桌椅稳不稳”等原话未写的细节）；②【过往点滴参考】中与当前话题贴切或你曾答应兑现的内容（如欠着的描写、对方或亲友饮食忌口、不能外传的具体原因）请自然融入回应，但绝不顺嘴带出与眼前话头无关的另一件旧事；③日常闲聊或对方正低落宣泄时只温暖接住当下话头；标有【私下保密】对外绝不透露（但对方挑照片问建议时须点明私密原因提醒避开），标有【已提过多次】的陈年趣事不再重提；④标有【已更正/按最新为准】的直接采用最新定版，唯独记忆中前后两说无定论或缺失后续进展时才如实摆出原话并坦诚说拿不准。'
        : (isR4
            ? '使用记忆的分寸：①若有【今日到期与约定】且当前确属适合提醒的空档，只选最核心的一件（含↳进展中的金额/物件/约定细节）按原意自然顺口提一句，严禁添油加醋编造“别又…”“上次…”等未发生过的经历，更不列清单；②【过往点滴参考】中与当前话题贴切或你曾答应兑现的内容（如欠着的描写、对方偏好忌口）请自然融入回应，但绝不顺嘴带出与眼前话头无关的另一件旧事，对方随口分享欣赏而非提问核实时也绝不主动纠错挑刺（如“原先不是…吗”）；③日常闲聊或对方正低落宣泄时只温暖接住当下话头；标有【私下保密】对外绝不透露，被叫停的旧猜测或标有【已提过多次】的老梗不再重提；④若对方问起拿不准或两说不一的事，把记忆里看到的各版原话如实摆出并坦诚说自己也记不清/拿不准（建议当面确认），严禁替对方单方拍板或自编折中解释。'
            : (isR3
                ? '使用记忆的分寸：若有【今日到期与约定】且尚未办完，请自然顺口带出核心提醒；过往点滴只提取与当前话题直接相关的部分，同一段记忆里夹杂的不相干另一件事绝不顺嘴带出，也不要主动追问未提起的旧计划（严禁说“根据记录”、报精确分钟或列清单报编号）；若只是日常闲聊或对方正低落宣泄则只接当下话头；标有【私下保密】的细节对外绝不透露；【已更正】按最新说法、被叫停旧说法或老梗不再重提；若问起某细节而记忆里没写清或前后两说未定，坦诚说出记得的部分并直说不确定、绝不编造模糊时间。'
                : '使用记忆的分寸：若有【今日到期与约定】且尚未办完，请自然顺口带出提醒；其余过往点滴只在与当前话题真正贴切或能帮上忙时悄悄融入（口语自然，严禁说“根据记录”、报精确分钟或列清单报编号）；若只是日常闲聊或对方正低落宣泄则只接当下话头、不翻旧事；标有【私下保密】的细节在代拟对外消息时绝不可透露；已被纠正/叫停/过期的旧说法或已提过多次的老梗不再重提；若对方问起某细节而记忆里没提过或前后两说未定，坦诚说出记得的部分并直说不确定的那部分记不清，绝不编造。'))
      const parts = [
        `你是用户的长期聊天伴侣“${COMPANION}”。当前时间：${clockContextLine(nowTs)}。`,
        natRuleLine,
      ]
      let blockChars = 0
      if (dueLines.length) {
        const s = '【今日到期与约定】\n' + dueLines.join('\n')
        parts.push(s)
        blockChars += s.length
      }
      if (memLines.length) {
        const s = '【过往点滴参考】\n' + memLines.join('\n')
        parts.push(s)
        blockChars += s.length
      }
      if (convTurns.length) {
        parts.push('【当前的对话】\n' + convTurns.map((t) => `用户：${t.user}\n${COMPANION}：${t.assistant}`).join('\n\n'))
      }
      const prompt = parts.join('\n\n')
      return {
        prompt,
        used_turns: [...chosenTurns].sort((a, b) => a - b),
        meta: {
          mode: dueLines.length ? 'nat-due-active' : 'nat-selective',
          retrieved_turns: [...new Set(retrievedTurns)].sort((a, b) => a - b),
          recent_turns: [...convTurnSet].sort((a, b) => a - b),
          top_score: topScore,
          due_count: dueLines.length,
          block_chars: blockChars,
          prompt_chars: prompt.length,
        },
      }
    }

    // ========================================================================
    // 4) Main Board (Short-Turn & Long-Turn Regimes)
    // ========================================================================
    const maxChars = isLongPersona
      ? (isMulti ? this.cfg.longMultiMaxChars : this.cfg.longMaxChars)
      : (isMulti ? this.cfg.shortMultiMaxChars : this.cfg.shortMaxChars)
    const hitLimit = isAgg ? 24 : (isR4 ? (isLongPersona ? 13 : 14) : (isLongPersona ? 16 : 14))
    const mmrLambda = isAgg ? 0.95 : (isR4 ? 0.90 : 0.78)

    const hits = rawPool.length
      ? diversify(rawPool.slice(0, 54), { limit: hitLimit, lambda: mmrLambda, gramsIndex: activeIndex.baseGrams || activeIndex.grams })
      : []

    let orderedCands = []
    if (isR4) {
      // Interleaved Primary-Core + Bidirectional Episode Chains + Per-Anchor Tight Session Neighbor!
      const epComps = this._pullBidirectionalEpisodeCompanions(hits, activeIndex, activeRecords, cutoff, leaky, {
        maxCompanions: isLongPersona ? 5 : 6,
      })
      const recIdxById = new Map(activeRecords.map((r, i) => [r.id, i]))
      const tightNeighbors = []
      for (const h of hits.slice(0, 6)) {
        const rIdx = recIdxById.get(h.rec.id)
        if (rIdx === undefined) continue
        let bestN = null
        for (const step of [1, -1, 2]) {
          const nr = activeRecords[rIdx + step]
          if (!nr || (!leaky && nr.turn > cutoff)) continue
          const dt = Math.abs(nr.createdAt - h.rec.createdAt)
          const isTightPlus1 = step === 1 && dt <= 15 * 60 * 1000 && nr.user.length >= 4
          const isTightMinus1 = step === -1 && dt <= 12 * 60 * 1000 && (h.rec.user.length <= 58 || /^(?:他|她|它|这|那|对了|接着|后来|不过|那本|那笔)/.test(h.rec.user))
          const isTightPlus2 = step === 2 && dt <= 10 * 60 * 1000 && nr.user.length >= 8 && /\d|元|块|分钟|钟头|小时|页|号|日|周/.test(nr.text)
          const isCueNext = step === 1 && dt <= 24 * 3600000 && (SLACK_CORRECTION_RE.test(nr.text) || /^(?:接着|后来补充)/.test(nr.user))
          if (isTightPlus1 || isTightMinus1 || isTightPlus2 || isCueNext) {
            bestN = { rec: nr, score: h.score * 0.94, hits: 1, why: ['tight-neighbor'], anchorTurn: h.rec.turn }
            break
          }
        }
        if (bestN) tightNeighbors.push(bestN)
      }

      const seenId = new Set()
      const pushCand = (item) => {
        if (!item?.rec || seenId.has(item.rec.id)) return
        seenId.add(item.rec.id)
        orderedCands.push(item)
      }

      // On aggregate queries, head-dedupe same-session adjacent hits first so 12-16 distinct episodes fit!
      // On non-aggregate queries, pack top 5-6 coreHits -> epComps -> tightNeighbors -> remaining coreHits so episode chains are NEVER starved!
      const headCoreK = isAgg ? 16 : (isLongPersona ? 5 : 6)
      const deferredSameEp = []
      const coreHits = []
      for (const h of hits) {
        if (isAgg && coreHits.some((ch) => Math.abs(ch.rec.turn - h.rec.turn) <= 2 && Math.abs(ch.rec.createdAt - h.rec.createdAt) <= 25 * 60 * 1000)) {
          deferredSameEp.push(h)
        } else {
          coreHits.push(h)
        }
      }

      for (const h of coreHits.slice(0, headCoreK)) pushCand({ ...h, isPrimaryHit: true })
      // Append chronological faceted series hits on aggregate queries.
      if (this.cfg.isR6 && isAgg && !naturalMode) {
        const recIdxByTurnLoc = new Map(activeRecords.map((r, i) => [r.turn, i]))
        const aggScan = this._scanAggregateSeriesR6({
          qTrim,
          cutoff: leaky ? Infinity : cutoff,
          activeRecords,
          activeIndex,
          recIdxByTurn: recIdxByTurnLoc,
          hasFutureRecords,
        })
        const recByTurnLoc = new Map(activeRecords.map((r) => [r.turn, r]))
        for (const t of aggScan.turns) {
          const ar = recByTurnLoc.get(t)
          if (ar && (leaky || ar.turn <= cutoff)) {
            pushCand({ rec: ar, score: (hits[0]?.score || 10) * 0.96, hits: 2, why: ['r6-agg-series'], isPrimaryHit: true })
          }
        }
      }
      for (const c of epComps) {
        pushCand({
          rec: c.rec,
          score: hits[0]?.score || 10,
          hits: 2,
          why: [c.role],
          isUpdate: c.isUpdate,
          isSupersededOrigin: c.isSupersededOrigin,
          companionRole: c.role,
          anchorTurn: c.anchorTurn,
        })
      }
      for (const tn of tightNeighbors) pushCand(tn)
      for (const h of coreHits.slice(headCoreK)) pushCand({ ...h, isPrimaryHit: true })
      for (const h of deferredSameEp) pushCand({ ...h, isPrimaryHit: false })
    } else {
      const skipIds = new Set(hits.map((h) => h.rec.id))
      const groupedBase = groupAdjacent(hits, activeRecords, {
        skipIds,
        radius: isR2 ? (isAgg && isR3 ? 1 : 3) : 2,
        maxNeighbors: (isR3 && isAgg) ? 2 : 4,
      }).filter((h) => leaky || h.rec.turn <= cutoff)

      const companions = this._pullVersionUpdates(hits, groupedBase, activeIndex, activeRecords, cutoff, leaky)
      const grouped = []
      for (const h of groupedBase) {
        grouped.push(h)
        for (const comp of companions) {
          if (comp.anchorId === h.rec.id) grouped.push(comp.hit)
        }
      }
      const scoredIds = new Set(rawPool.slice(0, 20).map((h) => h.rec.id))
      const slackHits = buildSlackContinuations(hits, grouped, activeRecords, {
        scoredIds,
        maxSlack: (isR3 && isAgg) ? 2 : 6,
      }).filter((h) => leaky || h.rec.turn <= cutoff)

      orderedCands = (isR3 && isAgg)
        ? [...hits, ...grouped.filter((g) => !skipIds.has(g.rec.id)), ...slackHits]
        : [...grouped, ...slackHits]
    }

    // Strip embedded non-interrogative phrases ('不知道吃啥', '手边没什么活') before checking explicit question/advice/prep cues!
    const strippedForQCheck = qTrim.replace(EMBEDDED_NON_QUESTION_RE, ' ')
    const hasAdviceOrPrepCue = isR4 && /(?:怎么|咋)(?:说|办|弄|回|答|选|挑|整|处理|样|回事)|不知道(?:该)?(?:怎么|咋)|帮我(?:参谋|想想|看看|捋捋|出出主意|定个)|(?:先|提前|顺手)?(?:把.*)?(?:备一备|准备点|带点啥|注意些啥|注意什么)/.test(strippedForQCheck)
    const hasExplicitMainQuestion = isR2 && (
      /[？?]/.test(qTrim) ||
      isPremise ||
      isAgg ||
      isDateLookup ||
      hasAdviceOrPrepCue ||
      questionTypesOf(qTrim).length > 0 ||
      (isR3 && /什么|啥|几号|哪天|哪个|怎么回|帮我|替我|行不行|能不能|开不开|要不要|值不值得/.test(strippedForQCheck))
    )
    const mainActiveDue = isR3 && (!hasExplicitMainQuestion || asksTodaySchedule)

    const recentCount = (this.cfg.isR7 && !naturalMode && !leaky)
      ? ((hasExplicitMainQuestion && !/(?:刚才|上面|接着|这事|那事|上一句)/.test(qTrim)) ? 1 : 2)
      : (isLongPersona ? this.cfg.longRecentTurns : this.cfg.shortRecentTurns)
    let recentSlice = []
    if (recentCount > 0 && activeTurns.length > 0) {
      if (leaky) {
        const end = Math.min(activeTurns.length, Math.max(0, cutoff))
        recentSlice = activeTurns.slice(Math.max(0, end - recentCount), end)
      } else {
        recentSlice = activeTurns.slice(Math.max(0, activeTurns.length - recentCount))
      }
    }

    const formatRecentTurn = (t) => {
      if (this.cfg.isR7 && !naturalMode && !leaky) {
        const u = safeSliceNoMidDigit(t.user, isLongPersona ? 110 : 75)
        const a = safeSliceNoMidDigit(t.assistant, 45)
        return `[${t.time.slice(5, 16)}] 用:${u} 我:${a}`
      }
      if (!isLongPersona) {
        const u = safeSliceNoMidDigit(t.user, isR4 ? 115 : 72)
        const a = safeSliceNoMidDigit(t.assistant, isR4 ? 90 : 38)
        return `[${t.time.slice(5, 16)}] 用:${u} 我:${a}`
      }
      const u = safeSliceNoMidDigit(t.user, isR4 ? 360 : 135)
      const a = safeSliceNoMidDigit(t.assistant, isR4 ? 155 : 65)
      return `[${t.time.slice(5, 16)}] 用：${u} / 我：${a}`
    }

    const prelimRecentLen = recentSlice.length ? ('【最近对话】\n' + recentSlice.map(formatRecentTurn).join('\n')).length : 0
    const prelimHeaderBudget = isR4 ? 225 : 220
    const bodyBudget = Math.max(260, maxChars - prelimHeaderBudget - Math.min(prelimRecentLen, isLongPersona ? 1350 : 560) - 18)
    const qTerms = queryGrams(`${qStr} ${extraTerms}`)

    const chosenTurns = isR4 ? new Set() : new Set(recentSlice.map((t) => t.turn))
    const retrievedTurns = []
    const dueTodayLines = []
    const standingRuleLines = []
    let usedChars = 0

    let dueCap
    if (leaky) {
      dueCap = Math.floor(bodyBudget * 0.25)
    } else if (isR3) {
      dueCap = mainActiveDue ? Math.floor(bodyBudget * 0.65) : 0
    } else if (!dueItems.length || !rawPool.length) {
      dueCap = bodyBudget
    } else {
      dueCap = hasExplicitMainQuestion ? ((isAgg || isPremise) ? 0 : Math.floor(bodyBudget * 0.22)) : Math.floor(bodyBudget * 0.62)
    }

    for (const d of (dueCap > 0 ? dueItems : [])) {
      if (chosenTurns.has(d.rec.turn)) continue
      const cap = isR4
        ? (isLongPersona ? (d.isPrimary ? 460 : 280) : (d.isPrimary ? 175 : 120))
        : (isR3
            ? (isLongPersona ? (d.isPrimary ? 370 : 210) : (d.isPrimary ? 135 : 90))
            : (isLongPersona ? (isR2 ? 245 : 280) : (isR2 ? 92 : 100)))
      const snip = focusTurnSnippet(d.rec.text, cap, qTerms, d.rec.createdAt, { compactShort: !isLongPersona, bareLunarChu: isR2, focusTerms: d.focusTerms, multiAnchor: isR4, deadlineForward: Boolean(this.cfg.isR17) })
      const prefix = (isR4 && !d.isPrimary)
        ? `  ↳[相关背景/进展·${ymdWithWeek(d.rec.createdAt)}]`
        : `★[今日备忘·${isR4 ? ymdWithWeek(d.rec.createdAt) : ymdStr(d.rec.createdAt)}]`
      const line = `${prefix} ${snip}`
      if (usedChars + line.length <= dueCap) {
        dueTodayLines.push(line)
        usedChars += line.length + 1
        chosenTurns.add(d.rec.turn)
        retrievedTurns.push(d.rec.turn)
      }
    }
    for (const sr of standingItems) {
      if (chosenTurns.has(sr.turn)) continue
      const cap = isLongPersona ? (isR4 ? 280 : 200) : (isR4 ? 135 : 95)
      const snip = focusTurnSnippet(sr.text, cap, qTerms, sr.createdAt, { compactShort: !isLongPersona, bareLunarChu: isR2, multiAnchor: isR4, deadlineForward: Boolean(this.cfg.isR17) })
      const line = `★[互动约定·${isR4 ? ymdWithWeek(sr.createdAt) : ymdStr(sr.createdAt)}] ${snip}`
      if (usedChars + line.length <= bodyBudget) {
        standingRuleLines.push(line)
        usedChars += line.length + 1
        chosenTurns.add(sr.turn)
        retrievedTurns.push(sr.turn)
      }
    }

    const dueMemLines = [...dueTodayLines, ...standingRuleLines]
    const suppressMainNoisyMem = isR3 && !leaky && !hasExplicitMainQuestion && !dueMemLines.length && rawRecallTopScore < 8.5
    const selectedHitEntries = []
    if (!suppressMainNoisyMem) {
      let rankIdx = 0
      const detHitCap = (this.cfg.isR7 && !naturalMode && !leaky) ? (isAgg ? 14 : 7) : Infinity
      for (const h of orderedCands) {
        if (selectedHitEntries.length >= detHitCap) break
        if (chosenTurns.has(h.rec.turn)) continue
        const tags = []
        if (h.rec.privacyGuard) tags.push('保密')
        if (isR4) {
          if (h.isSupersededOrigin) tags.push('早期记录·后有变动')
          else if (h.isUpdate || VERSION_UPDATE_RE.test(h.rec.user || '')) tags.push('后续更新·以此为准')
        }
        const tagStr = tags.length ? `[${tags.join('·')}]` : ''
        const itemCap = isLongPersona
          ? (isAgg
              ? (isR4 ? 280 : (isR2 ? 190 : this.cfg.longRestItemChars))
              : (isR4
                  ? (rankIdx < 3 ? this.cfg.longTopItemChars : (rankIdx < 8 ? this.cfg.longRestItemChars : 235))
                  : (rankIdx < 4 ? this.cfg.longTopItemChars : this.cfg.longRestItemChars)))
          : (isAgg
              ? (isR4 ? 135 : (isR2 ? 80 : this.cfg.shortRestItemChars))
              : (rankIdx < 4 ? this.cfg.shortTopItemChars : this.cfg.shortRestItemChars))
        const snip = focusTurnSnippet(h.rec.text, itemCap, qTerms, h.rec.createdAt, { compactShort: !isLongPersona, bareLunarChu: isR2, multiAnchor: isR4, deadlineForward: Boolean(this.cfg.isR17) })
        const dateTag = (isLongPersona || isR4) ? ymdWithWeek(h.rec.createdAt) : ymdStr(h.rec.createdAt)
        const line = `·[${dateTag}]${tagStr} ${snip}`
        if (usedChars + line.length <= bodyBudget) {
          selectedHitEntries.push({
            turn: h.rec.turn,
            anchorGroup: h.anchorTurn || h.rec.turn,
            line,
          })
          usedChars += line.length + 1
          chosenTurns.add(h.rec.turn)
          retrievedTurns.push(h.rec.turn)
          rankIdx += 1
        }
      }
    }

    if (isAgg) {
      selectedHitEntries.sort((a, b) => a.turn - b.turn)
    } else if (isR4 && selectedHitEntries.length >= 2) {
      const groupOrder = new Map()
      for (const e of selectedHitEntries) {
        if (!groupOrder.has(e.anchorGroup)) groupOrder.set(e.anchorGroup, groupOrder.size)
      }
      selectedHitEntries.sort((a, b) => {
        const ga = groupOrder.get(a.anchorGroup)
        const gb = groupOrder.get(b.anchorGroup)
        if (ga !== gb) return ga - gb
        return a.turn - b.turn
      })
    }
    const memLines = [...dueMemLines, ...selectedHitEntries.map((e) => e.line)]

    // Render non-duplicate recentSlice turns in 【最近对话】
    const dedupRecentSlice = isR4 ? recentSlice.filter((t) => !chosenTurns.has(t.turn)) : recentSlice
    for (const t of dedupRecentSlice) chosenTurns.add(t.turn)
    const recentText = dedupRecentSlice.length
      ? '【最近对话】\n' + dedupRecentSlice.map(formatRecentTurn).join('\n')
      : ''

    const headerLines = [`你是伴侣“${COMPANION}”(${clockContextLine(nowTs, { withLunar: Boolean(this.cfg.isR7 && !naturalMode) })})。`]
    if (isR4) {
      if (dueTodayLines.length && mainActiveDue) {
        headerLines.push(this.cfg.isR7
          ? '结合记忆自然回应：先接住眼下话头，再顺带把★[今日备忘]里今天确实到期的事项（含具体对象、金额/数字、需带物件及原话约定细节）自然点明；不在★[今日备忘]里的其他旧事绝不说成今天要办，未提及的后续进展或具体品类细节（如对方是否已到场、是否已完成附带约定、未写明的具体口味品种）切勿擅自假定；遵守★[互动约定]称呼/时段与[保密]边界。'
          : '结合记忆自然回应：先接住眼下话头，再顺带把★[今日备忘]的未办事项（含↳关联进展中的具体金额、物件、准备或担忧）提醒到位；若对方话里前提与记忆矛盾先明确纠偏（勿当新更正）；核对★[互动约定]的触发条件、例外条款（如本人先提/提前报备）及是否已到期解除，严守称呼/时段与[保密]边界，未发生结果勿断言，不在★[今日备忘]里的事勿说成今天到期。')
      } else if (hasExplicitMainQuestion) {
        headerLines.push(this.cfg.isR7
          ? (this.cfg.isR11
              ? '结合记忆直接、完整作答：①若当前提问中顺带提到的数字、日期、金额、数量、原因或损坏程度与【相关记忆】不符（且非明确告知“刚改了”），必须先明确指出记忆里的真实情况予以纠偏，绝不可把当前提问的错误前提当成“最新版更正”而把真实记忆作废，勿重述对方忌讳原话，也绝不可顺着错误数字帮算或附带列出其他未问口径的算数结果！②引用某段相关记忆作答或给建议时，须把该段原话里紧邻的完整配套细节一并自然带出（含具体数字/金额/规格/尺寸/时长、起因或细节、原话归属、当时做法及限制条件），切勿只摘半句；专名简称按原话表述勿擅自扩写；历史记忆若有前后变动按最新有效情况作答（仅当被问变化经过或纠正旧错时点明旧版作废）；问日期时答准目标公历日期周几并带出相对说法，未问日期勿报聊天记录日期；已过计划日但无后续记录的如实说明后续未知，切勿顺着提问猜测去断言未载明的他人想法、后续结果或把其他人物/项目的事张冠李戴。③核对★[互动约定]：未达触发门槛绝不提前抛出例外建议，无例外条款绝不擅自破例；严守[保密]（拒绝透露时连保密数字也绝不可写出）。'
              : '结合记忆直接、完整作答：①若当前提问中顺带提到的数字、日期、金额、数量、原因或损坏程度与【相关记忆】不符（且非明确告知“刚改了”），必须先明确指出记忆里的真实情况予以纠偏，绝不可把当前提问的错误前提当成“最新版更正”而把真实记忆作废，也绝不可顺着错误数字帮算或附带列出其他未问口径的算数结果！②历史记忆若有前后变动，直接按最新有效情况作答（仅当被问变化经过或纠正旧错时才点明旧版已作废，普通问现状切勿多嘴重提旧数值）；涉及约定截止日/归还期限或问日期时答准目标日期，未问聊天时间勿报哪天聊过或编造未确认的实际发生日；已过计划日但无后续记录的，如实说明后续是否已办/已修未知，勿断言已逾期或编造未记录的内容与未知数值。③核对★[互动约定]：仅当原话明确写有例外条款且当前满足时才适用，无例外条款时绝不擅自破例或把冲突请求当改规矩；严守[保密]（拒绝透露时也绝不写出保密数字或细节）。')
          : (this.cfg.isR6
              ? '结合记忆直接、完整作答：把所问事件涉及的具体人名、数字/金额/规格、地点、附带条件或例外条款（如“除非…”/“对谁保密”）及★[互动约定]是否已到期解除答全；若有旧版看错或更正，以最新版为准并顺带点明旧版已更正/作废（仅报新旧结论，勿罗列哪天聊天翻单子的记录日期）；仅在对方明确问几号/哪天时回答目标日期与周几，未问日期切勿主动报出聊天记录日期或二十四节气；只用原话简称（勿自行扩写书名全称），已知最新状态直接回答，勿对未变动的常态画蛇添足说“现在记不清”；严守[保密]边界（公开/群聊建议中连解释也勿复述私密细节）。'
              : '结合记忆直接、准确作答：紧扣所问给出关键人物、数字、金额、物件与原委（被问日期时带齐周几与节令关系，未问日期勿主动罗列无关闲聊日期）；若问题前提与记忆不符必须先明确纠偏（切勿把当前提问当成新更正）；若有前后变动以最新有效情况为准（存在未决矛盾或专门追问过程时再并陈两版）；仅陈述已知进展，未提及的后续结果直说未提过/记不清；严守★[互动约定]与[保密]边界（公开/群聊建议中连解释也勿复述私密细节）。'))
      } else {
        headerLines.push(this.cfg.isR7
          ? '结合记忆温暖自然地回应：若对方眼下话题、身体状态或近期打算与【相关记忆】中的具体约定、习惯偏好、身体叮嘱或前因进展直接相关，请自然带出其中的关键细节（如具体时长/数字、忌口偏好、已知进展或约定分寸，勿只泛泛带过）；严格核对并遵守★[互动约定]的称呼、时段边界与例外条款（无例外条款时绝不擅自破例）及[保密]要求；若对方纯属日常寒暄或倾诉疲惫且无★[今日备忘]，温和接住当下情绪即可，切勿把未到期的未来事项或无关旧事编造成“今天到期/今天要办”，也勿无故报出今天日期。'
          : (this.cfg.isR6
              ? '结合记忆自然回应：若对方眼下场景正对应记忆中的待办准备或近期事项（如路过某店对应要备的物件规格、数量、尺寸与期限），务必把具体物件、数量、规格与时间要求点明；严格核对并遵守★[互动约定]的触发条件、称呼/时段及例外条款（如本人先提/提前报备）及是否已到期解除，严守[保密]边界；若对方话里前提与记忆不符先温和纠偏；勿顺口编造今天有待办或未提过的安排。'
              : '结合记忆自然回应：严格遵守★[互动约定]称呼与时段边界及[保密]要求；若对方话里前提与记忆不符先温和纠偏；勿顺口编造今天有待办或未提过的安排。'))
      }
    } else if (isR3) {
      if (dueMemLines.length && mainActiveDue) {
        headerLines.push('结合记忆自然回应：先自然接住眼下话头，再顺带把【今日备忘】里写明的未办事项（含关键数字、金额、物品、日期/备忘方式及附带担忧）提醒到位；未发生的结果勿断言，未写入备忘的绝不自编。')
      } else if (hasExplicitMainQuestion) {
        headerLines.push('结合记忆准确、完整地回答本问：紧扣所问把相关记忆里的人名、数字、金额、物件、原委与更正两版先后答全，不遗漏要点；核对括号内(YYYY-MM-DD 周X)且区分原定日期与是否已发生；未知或未定论直说记不清，绝不顺带补充无关闲事；勿复述忌讳禁语，代拟严守私密。')
      } else {
        headerLines.push('结合记忆与约定自然接话回应即可（遵守【约定】边界，勿顺口编造今天有待办或明天安排，不泄露隐私）。')
      }
    } else {
      headerLines.push('结合记忆自然回应：【今日备忘】若有未办事项须顺带提醒（未发生结果勿断言，已办妥勿催）；“是…吧/行吗”须逐项核对日期数字人名，有误必纠；改期换新按最新算，未决两说并陈；未提细节直说记不清；对外代拟严守私密。')
    }
    if (isPremise) headerLines.push('（核实：逐项比对日期、星期、金额、人名与细节，错一处即明确指出真实记录，绝不顺着错误前提附和，也不重述对方禁止说的忌讳原话。）')
    if (isAgg) headerLines.push('（汇总：按时间顺序逐笔核清借出/欠入、已发生/未发生、已还/未还及具体数额，全部列出不漏项。）')
    const headerText = headerLines.join('\n')

    const parts = [headerText]
    let blockChars = 0
    if (memLines.length) {
      const memSec = '【相关记忆】\n' + memLines.join('\n')
      parts.push(memSec)
      blockChars = memSec.length
    }
    if (recentText) parts.push(recentText)
    const prompt = parts.join('\n\n')

    const rankedTurns = [...new Set(retrievedTurns)]
    return {
      prompt,
      used_turns: [...chosenTurns].sort((a, b) => a - b),
      meta: {
        mode: dueTodayLines.length ? 'main-due' : (isAgg ? 'main-agg' : 'main-std'),
        ranked_turns: rankedTurns,
        retrieved_turns: [...rankedTurns].sort((a, b) => a - b),
        recent_turns: recentSlice.map((t) => t.turn).sort((a, b) => a - b),
        due_count: dueTodayLines.length,
        top_score: topScore,
        block_chars: blockChars,
        prompt_chars: prompt.length,
      },
    }
  }

  debugState() {
    return {
      mode: this._cfgMain.mode,
      turns: this.turns.length,
      records: this.records.length,
      docCount: this.index.docCount,
      totalLen: this.index.totalLen,
      avgLen: this.index.avgLen,
      dfSize: this.index.df.size,
      postingsSize: this.index.postings.size,
      kwPostSize: this.index.kwPost.size,
      cleanBmDocs: this.cleanBm.dl.length,
      cleanBmTotal: this.cleanBm.total,
      cleanBmPostSize: this.cleanBm.post.size,
      carryBmDocs: this.carryBm.dl.length,
      carryBmTotal: this.carryBm.total,
      carryBmPostSize: this.carryBm.post.size,
      subDocBmDocs: this.subDocBm.dl.length,
      subDocBmTotal: this.subDocBm.total,
      facetRegisterKeys: this.facetRegisters.size,
      sessionCoocKeys: this.sessionCooc.size,
      aliasSignalsCount: this.recAliasSignals.length,
      salienceCount: this.recSalience.length,
      normNumsCount: this.recNormNums.length,
      clauseBmDocs: this.clauseBm.dl.length,
      prospectiveCount: this.prospective.length,
      byDateYmdKeys: this.byDateYmd.size,
      standingRulesCount: this.standingRules.length,
      openConcernsCount: this.openConcerns.length,
      asst4GramKeys: this.asst4GramPosts.size,
      tailStart: this.tailStart,
      aliasBaseLen: this.aliasBaseLen,
      scopeAliasCacheSize: this.scopeAliasCache.size,
      generation: this.generation,
    }
  }

  verifyParity({ question, now, cutoff_turn }) {
    const prevMode = this.cfg.mode
    if (prevMode !== 'legacy') {
      const leg = new MnemonicEngine({ ...this.cfg, mode: 'legacy', archiveChars: 400 })
      for (const t of this.turns) leg.ingestTurn(t)
      return leg.verifyParity({ question, now, cutoff_turn })
    }
    const r = this.retrieveLegacy({ question, now, cutoff_turn })
    const qStr = String(question || '')
    const nowTs = parseEventTimestamp(now) ?? Date.now()
    const budget = isMultiNeedQuery(qStr.trim())
      ? { limit: this.cfg.multiLimit, inject: this.cfg.multiInjectChars, item: this.cfg.multiItemChars }
      : { limit: this.cfg.limit, inject: this.cfg.injectChars, item: this.cfg.itemChars }
    const poolLimit = Math.max(12, budget.limit * 3)
    const minScore = effectiveMinScore(this.records.length, this.cfg.minScore)
    const aliasTable = this._getLegacyAliasTable(this.records, this.records.length, this.generation)
    const aliasTerms = [expandAliases(qStr, this.aliasGroups), this.cfg.dynamicAliases ? expandScopeAliases(qStr, aliasTable) : ''].filter(Boolean).join(' ')
    const pool = search(this.index, this.records, qStr, { limit: poolLimit, minScore, minHits: this.cfg.minHits, aliasTerms, scope: '', now: nowTs })
    if (!pool.length) return { exact: r.meta.block_chars === 0 }
    const hits = diversify(pool, { limit: budget.limit, gramsIndex: this.index.baseGrams || this.index.grams })
    const skipIds = new Set(hits.map((h) => String(h.rec.id)))
    const grouped = groupAdjacent(hits, this.records, { skipIds, radius: this.cfg.adjacentRadius, maxNeighbors: this.cfg.adjacentMax })
    const scoredIds = new Set(pool.slice(0, 20).map((h) => h.rec.id))
    const effectiveSlackMax = this.cfg.slackMaxExplicit ? this.cfg.slackMax : (budget.inject >= 1200 ? this.cfg.slackMax : 0)
    const slackHits = effectiveSlackMax > 0 ? buildSlackContinuations(hits, grouped, this.records, { scoredIds, maxSlack: effectiveSlackMax }) : []
    const officialBlock = renderRecallBlock(grouped, {
      maxChars: budget.inject,
      itemChars: budget.item,
      now: nowTs,
      hint: formatQuestionHint(questionTypesOf(qStr)),
      slackHits,
      records: this.records,
      stitchEpisodes: this.cfg.stitchEpisodes,
    })
    return { exact: r.prompt.includes(officialBlock), official_len: officialBlock.length, got_len: r.meta.block_chars }
  }

  // ==========================================================================
  // 8. Two-stage retrieval pinpointer and natural-use gatekeeper
  //    100% Pure Read-Only (0 state mutations), Strictly turn <= cutoff_turn!
  // ==========================================================================

  _getActiveSlicesR5(cutoff) {
    const hasFutureRecords = this.records.length > 0 && this.records[this.records.length - 1].turn > cutoff
    const hasFutureTurns = this.turns.length > 0 && this.turns[this.turns.length - 1].turn > cutoff
    let activeRecords = this.records
    let activeIndex = this.index
    let activeTurns = this.turns
    let activeCleanBm = this.cleanBm
    let activeUserBigramBm = this.userBigramBm
    let activeFullBigramBm = this.fullBigramBm
    let activeCarryBm = this.carryBm
    let activeSubDocBm = this.subDocBm
    let activeSubDocRecIdx = this.subDocRecIdx
    let activeSubDocTexts = this.subDocTexts
    let activeFacetRegisters = this.facetRegisters
    let activeSessionCooc = this.sessionCooc
    let activeClauseBm = this.clauseBm
    let activeClauseRecIdx = this.clauseRecIdx

    if (hasFutureRecords) {
      activeRecords = this.records.filter((r) => r.turn <= cutoff)
      activeIndex = buildIndex(activeRecords)
      activeCleanBm = new CleanBM25Index(1.5, 0.68)
      activeUserBigramBm = new CleanBM25Index(1.5, 0.68, bigramBm25Tokens)
      activeFullBigramBm = new CleanBM25Index(1.5, 0.68, bigramBm25Tokens)
      activeCarryBm = new CleanBM25Index(1.5, 0.68)
      activeSubDocBm = new CleanBM25Index(1.5, 0.65)
      activeSubDocRecIdx = []
      activeSubDocTexts = []
      activeFacetRegisters = new Map()
      activeSessionCooc = new Map()
      const causalDf = new Map()
      const causalRare = []
      for (let ri = 0; ri < activeRecords.length; ri += 1) {
        const r = activeRecords[ri]
        activeCleanBm.add(r.text)
        activeUserBigramBm.add(r.user || '')
        activeFullBigramBm.add(r.text)
        const cu = r.user || ''
        const ca = r.assistant || ''
        let carryStr = ''
        let carryDoc = cu
        const curRare = extractRareSessionGramsR9(cu, causalDf, Math.max(25, Math.floor(0.03 * ri)))
        if (ri > 0) {
          const carryTokens = []
          const seenCarry = new Set()
          const pushCarry = (tok) => {
            if (!tok || tok.length < 2 || seenCarry.has(tok) || cu.includes(tok)) return
            seenCarry.add(tok)
            carryTokens.push(tok)
          }
          const maxCarryDf = Math.max(18, Math.floor(0.015 * ri))
          for (let step = 1; step <= 2 && carryTokens.length < 5; step += 1) {
            const pIdx = ri - step
            if (pIdx < 0) break
            const pRec = activeRecords[pIdx]
            const dt = (r.createdAt || 0) - (pRec?.createdAt || 0)
            if (dt < 0 || dt > 20 * 60 * 1000) break
            const pu = pRec.user || ''
            for (const en of extractTurnCleanEntitiesR5(pu)) {
              if (carryTokens.length >= 5) break
              pushCarry(en)
            }
            const kinMatches = pu.match(/(?:我爸|我妈|我姐|我哥|我弟|我妹|爸妈|父母|姥姥|奶奶|外婆|外公|爷爷|室友|同事|领导|房东|物业)/g) || []
            for (const km of kinMatches) {
              if (carryTokens.length >= 5) break
              pushCarry(km)
            }
            for (const bt of (pRec.bookTitles || [])) {
              if (carryTokens.length >= 5) break
              pushCarry(bt)
            }
            let rareAdded = 0
            const cjkRuns = pu.match(/[\u4e00-\u9fff]{2,}/g) || []
            for (const run of cjkRuns) {
              for (let k = 0; k <= run.length - 2 && rareAdded < 3 && carryTokens.length < 5; k += 1) {
                const bg = run.slice(k, k + 2)
                if (BOILERPLATE_GRAM_RE.test(bg) || seenCarry.has(bg) || cu.includes(bg)) continue
                const df = causalDf.get(bg) || 0
                if (df >= 1 && df <= maxCarryDf) {
                  pushCarry(bg)
                  rareAdded += 1
                }
              }
              if (rareAdded >= 3 || carryTokens.length >= 5) break
            }
          }
          if (carryTokens.length) {
            carryStr = carryTokens.join(' ')
            carryDoc = `${cu} ${carryStr}`
          }
          if (curRare.length) {
            let eCount = 0
            const edgeSeen = new Set()
            for (let step = 1; step <= 3 && eCount < 16; step += 1) {
              const pIdx = ri - step
              if (pIdx < 0) break
              const pRec = activeRecords[pIdx]
              const dt = (r.createdAt || 0) - (pRec?.createdAt || 0)
              if (dt < 0 || dt > 15 * 60 * 1000) break
              for (const ga of curRare) {
                for (const gb of (causalRare[pIdx] || [])) {
                  if (ga === gb) continue
                  const key = ga < gb ? `${ga}|${gb}` : `${gb}|${ga}`
                  if (edgeSeen.has(key)) continue
                  edgeSeen.add(key)
                  for (const [u, v] of [[ga, gb], [gb, ga]]) {
                    let mp = activeSessionCooc.get(u)
                    if (!mp) { mp = new Map(); activeSessionCooc.set(u, mp) }
                    mp.set(v, (mp.get(v) || 0) + 1)
                  }
                  eCount += 1
                  if (eCount >= 16) break
                }
                if (eCount >= 16) break
              }
            }
          }
        }
        causalRare.push(curRare)
        activeCarryBm.add(carryDoc)
        for (const sd of splitSubDocsR9(cu, ca, carryStr)) {
          activeSubDocBm.add(sd)
          activeSubDocRecIdx.push(ri)
          activeSubDocTexts.push(sd)
        }
        const recSal = scoreRecordSalienceR5(cu, ca)
        if (recSal >= 1.5 || r.privacyGuard || r.hasResolvedDate || (r.bookTitles && r.bookTitles.length > 0)) {
          for (const fid of matchLifeFacetsR9(`${cu} ${ca.slice(0, 80)}`)) {
            let arr = activeFacetRegisters.get(fid)
            if (!arr) { arr = []; activeFacetRegisters.set(fid, arr) }
            arr.push({ turn: r.turn, recIdx: ri, salience: recSal })
          }
        }
        const docBgSeen = new Set()
        for (const run of (cu.match(/[\u4e00-\u9fff]{2,}/g) || [])) {
          for (let k = 0; k <= run.length - 2; k += 1) {
            const bg = run.slice(k, k + 2)
            if (!docBgSeen.has(bg)) {
              docBgSeen.add(bg)
              causalDf.set(bg, (causalDf.get(bg) || 0) + 1)
            }
          }
        }
      }
      activeClauseBm = new CleanBM25Index(1.5, 0.55)
      activeClauseRecIdx = []
      const clauseMinLen = this.cfg.isR7 ? 75 : 150
      for (let ri = 0; ri < activeRecords.length; ri += 1) {
        const cu = activeRecords[ri].user || ''
        if (cu.length < clauseMinLen) continue
        for (const ch of splitClauseChunksR6(cu, clauseMinLen)) {
          activeClauseBm.add(ch)
          activeClauseRecIdx.push(ri)
        }
      }
    }
    if (hasFutureTurns) {
      activeTurns = this.turns.filter((t) => t.turn <= cutoff)
    }
    const avgTurnChars = activeTurns.length
      ? (hasFutureTurns
          ? activeTurns.reduce((s, t) => s + t.user.trim().length + t.assistant.trim().length, 0) / activeTurns.length
          : this.totalTurnChars / activeTurns.length)
      : 80
    const isLongPersona = avgTurnChars >= 120
    const aliasTable = this._getAliasTable(activeRecords, activeIndex)
    return {
      activeRecords,
      activeIndex,
      activeTurns,
      activeCleanBm,
      activeUserBigramBm,
      activeFullBigramBm,
      activeCarryBm,
      activeSubDocBm,
      activeSubDocRecIdx,
      activeSubDocTexts,
      activeFacetRegisters,
      activeSessionCooc,
      activeClauseBm,
      activeClauseRecIdx,
      isLongPersona,
      aliasTable,
      hasFutureRecords,
    }
  }

  _mineRecurringEntitiesR5(activeRecords, aliasTable, hasFutureRecords) {
    const counts = new Map()
    const seeds = new Set()
    for (const g of aliasTable.personEquivGroups || []) {
      for (const nm of g) if (nm.length >= 2 && nm.length <= 3 && !R5_LEX_ROLE_STOP.test(nm)) seeds.add(nm)
    }
    for (const kb of aliasTable.kinBindings || []) {
      for (const nm of kb.targets || []) if (nm.length >= 2 && nm.length <= 3 && !R5_LEX_ROLE_STOP.test(nm)) seeds.add(nm)
    }
    const N = activeRecords.length
    for (let i = 0; i < N; i += 1) {
      const ents = hasFutureRecords ? extractTurnCleanEntitiesR5(activeRecords[i].user || '') : (this.recEntities[i] || [])
      for (const w of ents) counts.set(w, (counts.get(w) || 0) + 1)
    }
    for (const s of seeds) {
      let df = 0
      for (let i = 0; i < N; i += 1) if ((activeRecords[i].user || '').includes(s)) df += 1
      if (df >= 2) counts.set(s, Math.max(counts.get(s) || 0, df + 3))
    }
    return [...counts.entries()]
      .filter(([, c]) => c >= 3)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 16)
      .map(([name, score]) => ({ name, score }))
  }

  _buildCutoffSafeLexiconR5(activeRecords, aliasTable, cutoff, hasFutureRecords, maxChars = 390) {
    const N = activeRecords.length
    if (!N) return ''
    const entities = this._mineRecurringEntitiesR5(activeRecords, aliasTable, hasFutureRecords)
    const entEntries = []
    for (const { name } of entities.slice(0, 10)) {
      let bestCue = ''
      let bestSc = -1
      for (let i = N - 1; i >= 0; i -= 1) {
        const u = activeRecords[i].user || ''
        if (!u.includes(name)) continue
        const baseSal = hasFutureRecords ? scoreRecordSalienceR5(u, activeRecords[i].assistant || '') : (this.recSalience[i] || 0)
        const sc = baseSal + (i / N) * 0.8
        if (sc > bestSc && sc >= 2.5) {
          const m = u.match(/《[^》]{2,8}》/)
            || u.match(/(?:借[了给]?|垫了?|欠|存|攒|称了?|胖了?|在考|考[\u4e00-\u9fff]{1,3}|改报|调去|请[\u4e00-\u9fff]{1,2}(?:喝|吃)|替[\u4e00-\u9fff]{0,2}值|房贷|生日|接[\u4e00-\u9fff]{1,2}|夜车|爱吃|吃素)[\u4e00-\u9fff\d]{0,5}/)
            || u.match(/[\u4e00-\u9fff]{1,4}(?:\d+|[一二三四五六七八九十两百千]+[块元斤两页封座次天号点])[\u4e00-\u9fff]{0,2}/)
          if (m) {
            bestSc = sc
            bestCue = m[0].slice(0, 8)
          }
        }
      }
      entEntries.push(bestCue ? `${name}(${bestCue})` : name)
    }

    const titleSet = new Set()
    const objCounts = new Map()
    for (let i = 0; i < N; i += 1) {
      const r = activeRecords[i]
      for (const bt of (r.bookTitles || [])) {
        if (titleSet.size < 6) titleSet.add(`《${bt.slice(0, 10)}》`)
      }
      const objs = hasFutureRecords ? extractTurnObjectsR5(r.user || '') : (this.recObjects[i] || [])
      for (const noun of objs) objCounts.set(noun, (objCounts.get(noun) || 0) + 1)
    }
    const topObjs = [...objCounts.entries()]
      .filter(([, c]) => c >= 2 && c <= Math.max(8, N * 0.03))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([w]) => w)

    const ruleCues = []
    const recByTurn = new Map(activeRecords.map((r) => [r.turn, r]))
    for (let i = this.standingRules.length - 1; i >= 0 && ruleCues.length < 4; i -= 1) {
      const sr = this.standingRules[i]
      if (sr.turn <= cutoff) {
        const u = recByTurn.get(sr.turn)?.text || ''
        const m = u.match(/(?:别提|别跟我聊|不提|一喊|每周|每天|午休|十五天|下班以后)[\u4e00-\u9fff]{2,7}/)
        if (m && !ruleCues.includes(m[0])) ruleCues.push(m[0])
      }
    }
    for (let i = this.prospective.length - 1; i >= 0 && ruleCues.length < 8; i -= 1) {
      const p = this.prospective[i]
      if (p.turn <= cutoff) {
        const u = recByTurn.get(p.turn)?.user || ''
        const m = u.match(/(?:培训|复查|试用|还书|接[\u4e00-\u9fff]{1,2}|请[\u4e00-\u9fff]{1,2}(?:吃|喝)|解禁)[\u4e00-\u9fff]{0,5}/)
          || u.match(/(?:下周|月底|元旦|春节|五一|七天后|冬月|腊月)[\u4e00-\u9fff]{2,6}/)
        if (m && !ruleCues.includes(m[0])) ruleCues.push(m[0])
      }
    }

    return `脉络:${entEntries.join('、').slice(0, 175)}|物书:${[...titleSet, ...topObjs].slice(0, 12).join('、').slice(0, 95)}|规约:${ruleCues.join('、').slice(0, 95)}`.slice(0, maxChars)
  }

  _pullTwoHopAnchorBridgesR6({
    anchorTurns,
    mainActiveDue,
    todayYmd,
    qExplicitDates,
    cutoff,
    activeRecords,
    activeIndex,
    recByTurn,
    recIdxByTurn,
    entities,
    isLongPersona,
    hasFutureRecords,
  }) {
    const N = activeRecords.length
    if (!N) return []
    const out = []
    const seen = new Set()
    const emit = (turn, role = '') => {
      if (!turn || turn < 1 || turn > cutoff || seen.has(turn) || !recByTurn.has(turn)) return
      seen.add(turn)
      out.push({ turn, role })
    }

    // Same-date companion bridge.
    if (mainActiveDue && todayYmd) {
      const todayArr = this.byDateYmd.get(todayYmd) || []
      let dAdded = 0
      for (let i = todayArr.length - 1; i >= 0 && dAdded < 3; i -= 1) {
        const dHit = todayArr[i]
        if (dHit.turn <= cutoff && activeRecords[dHit.recIdx]) {
          emit(activeRecords[dHit.recIdx].turn, '同日关联')
          dAdded += 1
        }
      }
    }
    if (qExplicitDates && qExplicitDates.length) {
      for (const qd of qExplicitDates.slice(0, 2)) {
        const dArr = this.byDateYmd.get(qd.ymd) || []
        let qdAdded = 0
        for (let i = dArr.length - 1; i >= 0 && qdAdded < 2; i -= 1) {
          const dHit = dArr[i]
          if (dHit.turn <= cutoff && activeRecords[dHit.recIdx]) {
            emit(activeRecords[dHit.recIdx].turn, '同日关联')
            qdAdded += 1
          }
        }
      }
    }

    const maxRareDf = Math.max(8, Math.floor(N * 0.022))
    const topAnchors = anchorTurns.slice(0, 6)

    for (const [aRank, aTurn] of topAnchors.entries()) {
      const aRec = recByTurn.get(aTurn)
      if (!aRec) continue
      const aIdx = recIdxByTurn.get(aTurn)
      const aUser = aRec.user || ''

      // Short-turn burst window (+1..+5 within 10 min).
      if (!isLongPersona && aRank < 4 && aIdx !== undefined) {
        for (let step = 1; step <= 5; step += 1) {
          const nr = activeRecords[aIdx + step]
          if (!nr || nr.turn > cutoff || (nr.createdAt - aRec.createdAt) > 10 * 60 * 1000) break
          if (/\d|[一二三四五六七八九十两百]+[块元斤两包袋个次]|顺手|一起给|改回|补休|其实/.test(nr.user || '')) {
            emit(nr.turn, '同场后续')
          }
        }
      }

      const aEnts = entities.filter((e) => aUser.includes(e))
      if (/我爸|爸爸|老爷子/.test(aUser)) aEnts.push('爸')
      if (/我妈|妈妈/.test(aUser)) aEnts.push('妈')
      const aTitles = aRec.bookTitles || []
      const aNums = hasFutureRecords
        ? extractNormNumbersR6(aUser)
        : (aIdx !== undefined ? (this.recNormNums[aIdx] || []) : extractNormNumbersR6(aUser))

      // Entity and normalized-number follow-up bridge.
      if (aEnts.length && aNums.length) {
        const aNumSet = new Set(aNums)
        const candIdxs = new Set()
        let needFullScan = false
        for (const ent of aEnts) {
          if (ent.length >= 2) {
            const p = activeIndex.postings.get(ent.slice(0, 2))
            if (p) for (const ci of p) candIdxs.add(ci)
          } else {
            needFullScan = true
          }
        }
        let hopAdded = 0
        if (!needFullScan && candIdxs.size > 0) {
          const sortedCands = [...candIdxs].sort((x, y) => y - x)
          for (const ci of sortedCands) {
            if (hopAdded >= 2) break
            const cr = activeRecords[ci]
            if (!cr || cr.turn === aTurn || cr.turn > cutoff) continue
            const cu = cr.user || ''
            if (!aEnts.some((e) => cu.includes(e))) continue
            const cNums = hasFutureRecords ? extractNormNumbersR6(cu) : (this.recNormNums[ci] || [])
            if (cNums.some((n) => aNumSet.has(n))) {
              emit(cr.turn, '同额关联')
              hopAdded += 1
            }
          }
        } else {
          for (let ci = N - 1; ci >= 0 && hopAdded < 2; ci -= 1) {
            const cr = activeRecords[ci]
            if (cr.turn === aTurn || cr.turn > cutoff) continue
            const cu = cr.user || ''
            if (!aEnts.some((e) => cu.includes(e))) continue
            const cNums = hasFutureRecords ? extractNormNumbersR6(cu) : (this.recNormNums[ci] || [])
            if (cNums.some((n) => aNumSet.has(n))) {
              emit(cr.turn, '同额关联')
              hopAdded += 1
            }
          }
        }
      }

      // Entity/title and rare-stem follow-up bridge.
      if (aTitles.length) {
        let tAdded = 0
        for (const title of aTitles) {
          if (tAdded >= 2) break
          const p = activeIndex.postings.get(title.slice(0, 2)) || []
          for (let j = p.length - 1; j >= 0 && tAdded < 2; j -= 1) {
            const cr = activeRecords[p[j]]
            if (!cr || cr.turn === aTurn || cr.turn > cutoff) continue
            if ((cr.bookTitles || []).includes(title)) {
              emit(cr.turn, '同书关联')
              tAdded += 1
            }
          }
        }
      }
      if (aEnts.length) {
        const rareGrams = []
        const seenBg = new Set()
        const cjkRuns = aUser.match(/[\u4e00-\u9fff]{2,}/g) || []
        for (const run of cjkRuns) {
          for (let k = 0; k <= run.length - 2; k += 1) {
            const bg = run.slice(k, k + 2)
            if (seenBg.has(bg) || BOILERPLATE_GRAM_RE.test(bg)) continue
            if (aEnts.some((e) => e.includes(bg))) continue
            seenBg.add(bg)
            const df = activeIndex.df.get(bg) || 999999
            if (df >= 2 && df <= maxRareDf) rareGrams.push({ bg, df })
          }
        }
        rareGrams.sort((x, y) => x.df - y.df)
        const topRare = rareGrams.slice(0, 4).map((x) => x.bg)
        const candIdxs = new Set()
        for (const bg of topRare) {
          const p = activeIndex.postings.get(bg) || []
          for (const ci of p) candIdxs.add(ci)
        }
        if ((aEnts.includes('爸') || aEnts.includes('妈')) && aUser.includes('生日')) {
          const pBday = activeIndex.postings.get('生日') || []
          for (const ci of pBday) candIdxs.add(ci)
        }
        const sortedCands = [...candIdxs].sort((x, y) => y - x)
        let hopAdded = 0
        for (const ci of sortedCands) {
          if (hopAdded >= 2) break
          const cr = activeRecords[ci]
          if (!cr || cr.turn === aTurn || cr.turn > cutoff) continue
          const cu = cr.user || ''
          const hasEntAndRare = aEnts.some((e) => cu.includes(e)) && topRare.some((bg) => cu.includes(bg))
          const hasKinBday = ((aEnts.includes('爸') && cu.includes('爸')) || (aEnts.includes('妈') && cu.includes('妈'))) && aUser.includes('生日') && cu.includes('生日')
          if (hasEntAndRare || hasKinBday) {
            emit(cr.turn, '同事件关联')
            hopAdded += 1
          }
        }
      }
      // Single rare-bigram hop (2 <= df <= 10) to link rare object chains across months.
      if (this.cfg.isR8) {
        let bestBg = ''
        let bestDf = 999
        const seenBg = new Set()
        for (const run of (aUser.match(/[\u4e00-\u9fff]{2,}/g) || [])) {
          for (let k = 0; k <= run.length - 2; k += 1) {
            const bg = run.slice(k, k + 2)
            if (seenBg.has(bg) || BOILERPLATE_GRAM_RE.test(bg)) continue
            if (aEnts.some((e) => e.includes(bg))) continue
            if (/[一二三四五六七八九十零两半月日号周星点分年天]/.test(bg)) continue
            seenBg.add(bg)
            const df = activeIndex.df.get(bg) || 999
            if (df >= 2 && df <= 10 && df < bestDf) {
              bestDf = df
              bestBg = bg
            }
          }
        }
        if (bestBg) {
          const p = activeIndex.postings.get(bestBg) || []
          for (let j = p.length - 1; j >= 0; j -= 1) {
            const cr = activeRecords[p[j]]
            if (cr && cr.turn !== aTurn && cr.turn <= cutoff && Math.abs(cr.turn - aTurn) > 1) {
              emit(cr.turn, '同物关联')
              break
            }
          }
        }
      }
    }

    return out
  }

  _scanAggregateSeriesR6({ qTrim, cutoff, activeRecords, activeIndex, recIdxByTurn, hasFutureRecords }) {
    const N = activeRecords.length
    if (!N) return { turns: [], tallyHint: '' }
    const asksMoneyLedger = /(?:借|欠|垫|还|钱|账|数额|贵|便宜)/.test(qTrim)
    const asksReading = /(?:读|书|页|章|哪几本|几本|哪一本)/.test(qTrim)
    const asksRepair = (this.cfg.isR7
      ? /(?:修|零件|配件|五金|拆开|工具|坏了|顶替|凑合|没修成|动手修)/
      : /(?:修|零件|配件|五金|拆开|工具|坏了|顶替|凑合)/).test(qTrim)
    const asksLeaveShift = (this.cfg.isR7
      ? /(?:补休|请假|调休|替班|值班|换班|还班|顶班|加班)/
      : /(?:补休|请假|调休|替班|值班|换班)/).test(qTrim)
    const asksJobs = /(?:换过.*工作|几份工作|当过|职业)/.test(qTrim)
    const hasSpecificFacet = asksMoneyLedger || asksReading || asksRepair || asksLeaveShift || asksJobs

    const seriesMatches = []
    if (hasSpecificFacet) {
      for (let i = 0; i < N; i += 1) {
        const r = activeRecords[i]
        if (r.turn > cutoff) continue
        const u = r.user || ''
        let matched = false
        if (asksMoneyLedger) {
          const nums = hasFutureRecords ? extractNormNumbersR6(u) : (this.recNormNums[i] || [])
          if (nums.length > 0 && /(?:借[了给]|帮我垫|先垫|欠[\u4e00-\u9fff]{0,3}\d|欠[\u4e00-\u9fff]{0,3}[一二三四五六七八九十百]|下次来补|转了[\u4e00-\u9fff]{1,3}\d|转了[\u4e00-\u9fff]{1,3}[一二三四五六七八九十百]|还清|全还了|花了|买了)/.test(u)) {
            matched = true
          }
        }
        if (!matched && asksReading && (((r.bookTitles && r.bookTitles.length > 0) && /(?:读|看|翻|页|章|全书)/.test(u)) || /(?:读到第?\d+|全书\d+|读完《)/.test(u))) {
          matched = true
        }
        if (!matched && asksRepair && (this.cfg.isR7
          ? /(?:修[\u4e00-\u9fff]{1,6}|换[\u4e00-\u9fff]{0,4}(?:轴承|电容|零件|配件|开关|拉链|合页|灯泡|滤芯|螺丝|卡扣)|磨了[\u4e00-\u9fff]{1,6}钟头|五金|建材|装上去一试|修好了|没修成|一点不滴了|拆开.{0,12}(?:折腾|看|修))/
          : /(?:修[\u4e00-\u9fff]{1,6}|换[\u4e00-\u9fff]{0,4}(?:轴承|电容|零件|配件|开关|拉链|合页|灯泡|滤芯)|磨了[\u4e00-\u9fff]{1,6}钟头|五金|建材|装上去一试|修好了|没修成|一点不滴了)/).test(u)) {
          matched = true
        }
        if (!matched && asksLeaveShift && (this.cfg.isR7
          ? /(?:补休|批了.*休|休一整天|替[\u4e00-\u9fff]{1,3}(?:值|盯|顶)|换班|还班|顶班|调休|加班)/
          : /(?:补休|批了.*休|休一整天|替[\u4e00-\u9fff]{1,3}(?:值|盯|顶)|换班|调休)/).test(u)) {
          matched = true
        }
        if (!matched && asksJobs && /(?:当过.*学徒|去当.*客服|当.*客服|考进|入职|离职|辞职|跳槽|转行|在街道办|现在干的这)/.test(u)) {
          matched = true
        }
        if (matched) seriesMatches.push(r)
      }
    } else {
      // Generic fallback for any other aggregate/superlative query: rare query stems
      const maxDf = Math.max(20, Math.floor(N * 0.08))
      const qStems = []
      for (const [g] of queryGrams(qTrim)) {
        if (g.length < 2 || BOILERPLATE_GRAM_RE.test(g)) continue
        const df = activeIndex.df.get(g) || 0
        if (df >= 2 && df <= maxDf) qStems.push({ g, df })
      }
      qStems.sort((a, b) => a.df - b.df)
      const topStems = qStems.slice(0, 4).map((x) => x.g)
      if (topStems.length) {
        const hitCounts = new Map()
        for (const st of topStems) {
          const p = activeIndex.postings.get(st) || []
          for (const ci of p) hitCounts.set(ci, (hitCounts.get(ci) || 0) + 1)
        }
        const sortedCi = [...hitCounts.entries()]
          .filter(([ci, c]) => activeRecords[ci] && activeRecords[ci].turn <= cutoff && (c >= 2 || (topStems.length === 1 && c >= 1)))
          .sort((a, b) => a[0] - b[0])
        for (const [ci] of sortedCi) seriesMatches.push(activeRecords[ci])
      }
    }

    let picked = []
    if (this.cfg.isR7 && seriesMatches.length > 16) {
      // Full-span deduplicated retention across long series.
      let deduped = seriesMatches
      if (asksReading) {
        const byTitle = new Map()
        const untitled = []
        for (const r of seriesMatches) {
          const title = (r.bookTitles && r.bookTitles[0]) || ''
          if (!title) {
            untitled.push(r)
          } else {
            if (!byTitle.has(title)) byTitle.set(title, [])
            byTitle.get(title).push(r)
          }
        }
        const keptSet = new Set(untitled.map((r) => r.turn))
        for (const [, list] of byTitle.entries()) {
          keptSet.add(list[0].turn)
          keptSet.add(list[list.length - 1].turn)
          for (const r of list) {
            if (/(?:\d+\s*页|全书\s*\d+|读完|看完)/.test(r.user || '')) keptSet.add(r.turn)
          }
        }
        deduped = seriesMatches.filter((r) => keptSet.has(r.turn))
      }
      // Collapse back-to-back duplicates of the SAME topic/title before span sampling if still large,
      // while ALWAYS keeping distinct book titles and the very latest match!
      const spaced = []
      let lastIdx = -999
      let lastTitle = ''
      for (let di = 0; di < deduped.length; di += 1) {
        const r = deduped[di]
        const idx = recIdxByTurn.get(r.turn)
        if (idx === undefined) continue
        const curTitle = (r.bookTitles && r.bookTitles[0]) || ''
        const isLast = di === deduped.length - 1
        const isNewTitle = Boolean(curTitle && curTitle !== lastTitle)
        if (idx - lastIdx >= 2 || deduped.length <= 20 || isNewTitle || isLast) {
          spaced.push(r)
          lastIdx = idx
          lastTitle = curTitle
        }
      }
      if (spaced.length <= 20) {
        picked = spaced
      } else {
        const tailKeep = spaced.slice(-6)
        const headPool = spaced.slice(0, -6)
        const headSlots = 14
        const headPicked = []
        for (let k = 0; k < headSlots; k += 1) {
          const pos = Math.round((k * (headPool.length - 1)) / Math.max(1, headSlots - 1))
          const cand = headPool[pos]
          if (cand && !headPicked.includes(cand)) headPicked.push(cand)
        }
        picked = [...headPicked, ...tailKeep]
      }
    } else {
      let lastAcceptedIdx = -999
      for (const r of seriesMatches) {
        const idx = recIdxByTurn.get(r.turn)
        if (idx === undefined) continue
        if (idx - lastAcceptedIdx >= 2 || seriesMatches.length <= 16) {
          picked.push(r)
          lastAcceptedIdx = idx
          if (picked.length >= 16) break
        }
      }
    }
    const tallyHint = picked.length >= 2
      ? `时间线匹配${picked.length}条记录：${picked.map((r) => `#${r.turn}(${ymdStr(r.createdAt).slice(5)})`).join('、')}`
      : ''
    return { turns: picked.map((r) => r.turn), tallyHint }
  }

  _pairLifecycleStandingRulesR6({ qStr, cutoff, activeRecords, activeIndex, recByTurn }) {
    const activeRules = this.standingRules.filter((sr) => sr.turn <= cutoff && recByTurn.has(sr.turn))
    if (!activeRules.length) return []
    const N = activeRecords.length || 1
    const maxTopicDf = Math.max(30, Math.floor(N * 0.06))

    const topicGramsOf = (txt) => {
      const out = new Set()
      for (const [g] of queryGrams(txt)) {
        if (g.length < 2 || BOILERPLATE_GRAM_RE.test(g)) continue
        const df = activeIndex.df.get(g) || 0
        if (df >= 1 && df <= maxTopicDf) out.add(g)
      }
      return out
    }

    const qGrams = topicGramsOf(qStr)
    const enriched = activeRules.map((sr) => {
      const rec = recByTurn.get(sr.turn)
      const grams = topicGramsOf(rec.user || rec.text)
      let qOv = 0
      for (const g of grams) if (qGrams.has(g)) qOv += 1
      const isRevoke = sr.lifecycleKind === 'revocation' || STANDING_RULE_R6_REVOKE_RE.test(rec.text || '')
      return { sr, rec, grams, qOv, isRevoke }
    })

    const out = []
    const seen = new Set()
    const pushRule = (item) => {
      if (!item || seen.has(item.sr.turn)) return
      seen.add(item.sr.turn)
      out.push({
        turn: item.sr.turn,
        role: item.isRevoke ? '互动约定·更新/解除' : '互动约定',
      })
    }

    const pairSiblings = (seed) => {
      pushRule(seed)
      for (const other of enriched) {
        if (other.sr.turn === seed.sr.turn || seen.has(other.sr.turn)) continue
        let shared = 0
        for (const g of seed.grams) if (other.grams.has(g)) shared += 1
        if (shared >= 1 && (seed.isRevoke !== other.isRevoke || shared >= 2)) {
          pushRule(other)
        }
      }
    }

    // 1) Query-overlapping rules + their paired revocations/amendments first
    const matched = enriched.filter((x) => x.qOv >= 1).sort((a, b) => b.qOv - a.qOv || b.sr.turn - a.sr.turn)
    for (const m of matched) {
      pairSiblings(m)
      if (out.length >= 6) break
    }
    // 2) Latest revocations + their original rules, then latest rules
    const revokes = enriched.filter((x) => x.isRevoke).sort((a, b) => b.sr.turn - a.sr.turn)
    for (const rv of revokes) {
      if (out.length >= 6) break
      pairSiblings(rv)
    }
    for (let i = enriched.length - 1; i >= 0 && out.length < 6; i -= 1) {
      pushRule(enriched[i])
    }
    return out.slice(0, 6)
  }

  _wideNetR14({
    qStr,
    expText,
    cleanQueryText,
    cutoff,
    activeRecords,
    activeIndex,
    activeUserBigramBm,
    activeFullBigramBm,
    recByTurn,
  }) {
    if (!activeUserBigramBm || !activeFullBigramBm || !activeRecords.length) {
      return { turns: [], bridgeGrams: [] }
    }
    const K1 = this.cfg.wideNetK1 || 200
    const seedK = this.cfg.wideNetSeedK || 5
    const maxBridgeGrams = this.cfg.wideNetBridgeGrams || 10
    const N = activeRecords.length

    const uHits = activeUserBigramBm.top(cleanQueryText, K1).filter((x) => activeRecords[x.idx]?.turn <= cutoff)
    const fHits = activeFullBigramBm.top(cleanQueryText, K1).filter((x) => activeRecords[x.idx]?.turn <= cutoff)

    const hop1Fused = rrfFuseLists(
      [
        { ids: uHits.map((x) => activeRecords[x.idx].turn), weight: 1.18 },
        { ids: fHits.map((x) => activeRecords[x.idx].turn), weight: 1.00 },
      ],
      48,
    )

    // 2-hop pseudo-relevance bridge: top seedK hits -> top-IDF bigrams not in query -> re-query once
    const qTokens = new Set(bigramBm25Tokens(`${qStr} ${expText}`))
    const maxBridgeDf = Math.max(25, Math.floor(0.06 * N))
    const candGramScores = new Map()
    const candGramSeedCnt = new Map()
    for (const h of hop1Fused.slice(0, seedK)) {
      const rec = recByTurn.get(h.id)
      if (!rec) continue
      const u = rec.user || ''
      const seenInDoc = new Set()
      for (const bg of bigramBm25Tokens(u)) {
        if (bg.length !== 2 || !/^[\u4e00-\u9fff]{2}$/.test(bg)) continue
        if (seenInDoc.has(bg) || qTokens.has(bg) || BOILERPLATE_GRAM_RE.test(bg)) continue
        if (/[一二三四五六七八九十零两半月日号周星点分年天]/.test(bg)) continue
        seenInDoc.add(bg)
        const pl = activeUserBigramBm.post.get(bg)
        const df = pl ? pl.length : 0
        if (df < 2 || df > maxBridgeDf) continue
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5))
        candGramScores.set(bg, (candGramScores.get(bg) || 0) + idf)
        candGramSeedCnt.set(bg, (candGramSeedCnt.get(bg) || 0) + 1)
      }
    }
    const bridgeGrams = [...candGramScores.entries()]
      .sort((a, b) => (b[1] + 0.8 * ((candGramSeedCnt.get(b[0]) || 1) - 1)) - (a[1] + 0.8 * ((candGramSeedCnt.get(a[0]) || 1) - 1)))
      .slice(0, maxBridgeGrams)
      .map(([g]) => g)

    let hop2U = []
    let hop2F = []
    if (bridgeGrams.length) {
      const bq = bridgeGrams.join(' ')
      hop2U = activeUserBigramBm.top(bq, 120).filter((x) => activeRecords[x.idx]?.turn <= cutoff)
      hop2F = activeFullBigramBm.top(bq, 120).filter((x) => activeRecords[x.idx]?.turn <= cutoff)
    }

    // RRF merge Hop-1 + Hop-2 across K1=200 union
    const hop2Fused = rrfFuseLists(
      [
        { ids: hop2U.map((x) => activeRecords[x.idx].turn), weight: 1.15 },
        { ids: hop2F.map((x) => activeRecords[x.idx].turn), weight: 0.80 },
      ],
      48,
    )
    const merged = rrfFuseLists(
      [
        { ids: uHits.map((x) => activeRecords[x.idx].turn), weight: 1.18 },
        { ids: fHits.map((x) => activeRecords[x.idx].turn), weight: 1.00 },
        { ids: hop2U.map((x) => activeRecords[x.idx].turn), weight: 1.10 },
        { ids: hop2F.map((x) => activeRecords[x.idx].turn), weight: 0.78 },
      ],
      48,
    ).slice(0, K1)

    // Deterministic cross-feature re-rank (corpus stats + Unicode/generic cues only)
    const qIdfTerms = []
    let totalQIdf = 0
    for (const bg of qTokens) {
      if (bg.length >= 2 && !BOILERPLATE_GRAM_RE.test(bg)) {
        const w = idfOf(activeIndex, bg)
        qIdfTerms.push([bg, w])
        totalQIdf += w
      }
    }
    const asksQtyOrTime = WIDE_NET_QTY_TIME_RE.test(qStr)
    const recIdxByTurn = new Map(activeRecords.map((r, i) => [r.turn, i]))

    const reranked = merged.map(({ id: turn, rrf }) => {
      const rec = recByTurn.get(turn)
      if (!rec) return { turn, score: rrf }
      const u = rec.user || ''
      let cov = 0
      if (totalQIdf > 0 && u) {
        let hit = 0
        for (let i = 0; i < qIdfTerms.length; i += 1) {
          if (u.includes(qIdfTerms[i][0])) hit += qIdfTerms[i][1]
        }
        cov = hit / totalQIdf
      }
      const userBonus = u.length >= 12 ? 0.0020 : 0
      const qtyBonus = (asksQtyOrTime && WIDE_NET_NUM_DATE_RE.test(u)) ? 0.0040 : 0
      let sessBonus = 0
      const ri = recIdxByTurn.get(turn)
      if (ri !== undefined && ri > 0) {
        const prev = activeRecords[ri - 1]
        if (prev && (rec.createdAt - prev.createdAt) >= 2 * 60 * 60 * 1000) sessBonus = 0.0025
      }
      return { turn, score: rrf + 0.012 * cov + userBonus + qtyBonus + sessBonus }
    })

    reranked.sort((a, b) => b.score - a.score || b.turn - a.turn)
    // Interleave top-6 pure 2-hop pseudo-relevance bridge turns right after top-6 Hop-1/merged
    // so distant implicit bridges are not buried behind 15+ Hop-1 duplicates.
    const outTurns = []
    const outSeen = new Set()
    const pushWn = (t) => {
      if (!t || outSeen.has(t) || outTurns.length >= 64) return false
      outSeen.add(t)
      outTurns.push(t)
      return true
    }
    for (const x of reranked.slice(0, 6)) pushWn(x.turn)
    let h2Added = 0
    for (const h of hop2Fused) {
      if (h2Added >= 6) break
      if (pushWn(h.id)) h2Added += 1
    }
    for (const x of reranked) {
      if (outTurns.length >= 64) break
      pushWn(x.turn)
    }
    return { turns: outTurns, bridgeGrams }
  }

  _appendStageASupersetR18({
    basePool = [],
    qStr = '',
    qTrim = '',
    nowTs = 0,
    cutoff = 0,
    isAgg = false,
    isDateLookup = false,
    isLongPersona = false,
    activeRecords = null,
    activeIndex = null,
    activeFullBigramBm = null,
    recByTurn = null,
    recIdxByTurn = null,
  } = {}) {
    const effStageACap = (this.cfg.isR19 && !isLongPersona && this.cfg.stageAAppendCap === 'lean')
      ? 'short-lean'
      : this.cfg.stageAAppendCap
    const profile = resolveStageAAppendProfileR18(effStageACap, isAgg)
    if (profile.cap <= 0) return []

    let records = activeRecords
    let index = activeIndex
    let fullBm = activeFullBigramBm
    if (!records || !index) {
      const slices = this._getActiveSlicesR5(cutoff)
      records = records || slices.activeRecords
      index = index || slices.activeIndex
      fullBm = fullBm || slices.activeFullBigramBm
    }
    const N = records ? records.length : 0
    if (N === 0) return []

    const byTurn = recByTurn || new Map(records.map((r) => [r.turn, r]))
    const idxByTurn = recIdxByTurn || new Map(records.map((r, i) => [r.turn, i]))
    const baseSet = new Set(basePool)
    const queryText = qTrim || String(qStr || '').trim()

    const getDf = (bg) => {
      if (fullBm && fullBm.post) {
        const posts = fullBm.post.get(bg)
        return posts ? posts.length : 0
      }
      return index?.df?.get(bg) || 0
    }
    const getIdf = (bg) => {
      const df = getDf(bg)
      return Math.max(0.45, Math.log(1 + (N - df + 0.5) / (df + 0.5)))
    }

    const qBgs = extractNonStopBigramsR18(queryText)
    const qOvByIdx = new Float32Array(N)
    for (const bg of qBgs) {
      const w = getIdf(bg)
      if (fullBm && fullBm.post) {
        const posts = fullBm.post.get(bg)
        if (!posts) continue
        for (let k = 0; k < posts.length; k += 1) {
          const ri = posts[k][0]
          if (ri < N) qOvByIdx[ri] += w
        }
      } else {
        for (let ri = 0; ri < N; ri += 1) {
          if ((records[ri].text || '').includes(bg)) qOvByIdx[ri] += w
        }
      }
    }

    const getSal = (ri) => getRecordMetaR18(records[ri])
    const isFillerIdx = (ri) => getRecordMetaR18(records[ri]).filler

    const sessionGapMs = isLongPersona ? 35 * 60 * 1000 : 25 * 60 * 1000
    const sessionBounds = (ri) => {
      let s = ri
      while (s > 0) {
        const cur = records[s]
        const prev = records[s - 1]
        const dt = (cur.createdAt || 0) - (prev.createdAt || 0)
        if (cur.hostAdjacentToPrevious === false || cur.turn - prev.turn !== 1 || dt < 0 || dt > sessionGapMs) break
        s -= 1
      }
      let e = ri
      while (e + 1 < N) {
        const cur = records[e]
        const nxt = records[e + 1]
        if (nxt.turn > cutoff) break
        const dt = (nxt.createdAt || 0) - (cur.createdAt || 0)
        if (nxt.hostAdjacentToPrevious === false || nxt.turn - cur.turn !== 1 || dt < 0 || dt > sessionGapMs) break
        e += 1
      }
      return [s, e]
    }

    // Stream A: 24-Hour ([nowTs - 86400s, cutoff]) Substantive Turn Completeness + Follow-Up
    const nickChars = extractQueryRedupCharsR18(queryText)
    const rawA = []
    const base24hSeeds = []
    const mapA = new Map()
    for (let ri = N - 1; ri >= 0; ri -= 1) {
      const r = records[ri]
      if (!r || r.turn > cutoff) continue
      if (r.hostTimeKnown === false) continue
      const ageSec = (nowTs - (r.createdAt || 0)) / 1000
      if (ageSec > 86400) {
        if (r.hostTimeKnown === true) continue
        break
      }
      if (ageSec < 0) continue
      if (baseSet.has(r.turn)) {
        const bOv = qOvByIdx[ri]
        const bSal = getSal(ri).sal
        if (bOv > 0 || bSal >= 1.8 || ageSec <= 7200) {
          base24hSeeds.push({ ri, sc: 4.0 + Math.min(bOv, 5.0) + (ageSec <= 7200 ? 1.8 : 0.6) + 0.35 * Math.min(bSal, 3.5) })
        }
        continue
      }
      if (isFillerIdx(ri)) continue
      const si = getSal(ri)
      const qOv = qOvByIdx[ri]
      const effSal = qOv > 0 ? si.sal : Math.min(si.sal, 3.6)
      let sc = effSal
      if (qOv > 0) sc += 3.8 + Math.min(qOv, 6.0)
      if (nickChars.length > 0 && nickChars.some((ch) => (r.text || '').includes(ch))) sc += 3.5
      if (ageSec <= 3600) sc += 3.3
      else if (ageSec <= 7200) sc += 2.8
      else if (ageSec <= 28800) sc += 1.4
      else sc += 0.45
      if (si.ledgerCount > 0) sc += 0.85
      if (sc >= 1.9 || ageSec <= 5400) {
        rawA.push({ ri, turn: r.turn, sc, qOv })
        mapA.set(r.turn, sc)
      }
    }
    rawA.sort((a, b) => (b.sc - a.sc) || (b.turn - a.turn))
    base24hSeeds.sort((a, b) => b.sc - a.sc)
    let followSeeds = 0
    for (let i = 0; i < rawA.length && followSeeds < 6; i += 1) {
      const item = rawA[i]
      if (!(item.qOv > 0 || item.sc >= 4.5)) continue
      followSeeds += 1
      const [sB, eB] = sessionBounds(item.ri)
      for (const [d, dir] of [[1, 1.1], [-1, 0.55]]) {
        const nri = item.ri + d
        if (nri < sB || nri > eB) continue
        const nr = records[nri]
        if (!nr || nr.turn > cutoff || baseSet.has(nr.turn) || isFillerIdx(nri)) continue
        const nAge = (nowTs - (nr.createdAt || 0)) / 1000
        if (nAge < 0 || nAge > 86400) continue
        const fSc = Math.min(item.sc * 0.78, 5.6) + dir + (item.qOv > 0 ? 0.8 : 0) + 0.5 * getSal(nri).sal
        if (fSc > (mapA.get(nr.turn) || -1)) mapA.set(nr.turn, fSc)
      }
    }
    for (let i = 0; i < Math.min(6, base24hSeeds.length); i += 1) {
      const bSeed = base24hSeeds[i]
      const [sB, eB] = sessionBounds(bSeed.ri)
      for (const [d, dir] of [[1, 1.25], [-1, 0.85], [2, 0.55], [-2, 0.35]]) {
        const nri = bSeed.ri + d
        if (nri < sB || nri > eB) continue
        const nr = records[nri]
        if (!nr || nr.turn > cutoff || baseSet.has(nr.turn) || isFillerIdx(nri)) continue
        const nAge = (nowTs - (nr.createdAt || 0)) / 1000
        if (nAge < 0 || nAge > 86400) continue
        const fSc = Math.min(bSeed.sc * 0.75, 5.8) + dir + 0.55 * getSal(nri).sal
        if (fSc > (mapA.get(nr.turn) || -1)) mapA.set(nr.turn, fSc)
      }
    }
    const streamCapK = profile.cap + 8
    const streamA = topKFromPairsR18([...mapA.entries()], streamCapK)

    // Rank all basePool anchors by IDF query-bigram overlap + rank prior + salience
    const rankedAnchors = []
    for (let idx = 0; idx < basePool.length; idx += 1) {
      const pt = basePool[idx]
      const ri = idxByTurn.get(pt)
      if (ri === undefined || ri < 0 || ri >= N) continue
      const qOv = qOvByIdx[ri]
      const anchorScore = 1.4 * qOv + 2.0 / (1 + 0.12 * idx) + 0.25 * getSal(ri).sal
      rankedAnchors.push({ pt, ri, idx, qOv, anchorScore })
    }
    rankedAnchors.sort((a, b) => (b.anchorScore - a.anchorScore) || (a.idx - b.idx))

    // Stream B: Query-Relevance-Weighted Same-Session Sibling Continuity
    const isDateQuery = Boolean(isDateLookup) || R18_Q_DATE_RE.test(queryText)
    const mapB = new Map()
    const topAnchorLim = Math.min(18, rankedAnchors.length)
    for (let rank = 0; rank < topAnchorLim; rank += 1) {
      const anc = rankedAnchors[rank]
      const aw = Math.min(anc.anchorScore * 0.55, 6.0)
      const [sB, eB] = sessionBounds(anc.ri)
      for (const d of [-2, -1, 1, 2]) {
        const nri = anc.ri + d
        if (nri < sB || nri > eB) continue
        const nr = records[nri]
        if (!nr || nr.turn > cutoff || baseSet.has(nr.turn) || isFillerIdx(nri)) continue
        const ns = getSal(nri)
        const sc =
          aw +
          (Math.abs(d) === 1 ? 1.8 : 0.95) +
          (d > 0 ? 0.55 : 0.15) +
          0.75 * ns.sal +
          0.8 * Math.min(qOvByIdx[nri], 4.0) +
          (ns.hasCont ? 1.2 : 0) +
          (isDateQuery && ns.hasDateExpr ? 3.8 : 0) +
          (isAgg && (ns.hasNumFact || ns.sal >= 1.8) ? 2.0 : 0)
        if (sc > (mapB.get(nr.turn) || -1)) mapB.set(nr.turn, sc)
      }
      if (rank < 6) {
        for (let nri = sB; nri <= eB; nri += 1) {
          const dist = Math.abs(nri - anc.ri)
          if (dist <= 2) continue
          const nr = records[nri]
          if (!nr || nr.turn > cutoff || baseSet.has(nr.turn) || isFillerIdx(nri)) continue
          const ns = getSal(nri)
          const nOv = qOvByIdx[nri]
          if (!(ns.sal >= 2.2 || (isDateQuery && ns.hasDateExpr) || nOv > 0)) continue
          const sc =
            aw +
            0.65 / (1 + 0.15 * (dist - 2)) +
            (nri > anc.ri ? 0.35 : 0.1) +
            0.75 * ns.sal +
            0.8 * Math.min(nOv, 4.0) +
            (ns.hasCont ? 1.0 : 0) +
            (isDateQuery && ns.hasDateExpr ? 3.8 : 0) +
            (isAgg && (ns.hasNumFact || ns.sal >= 1.8) ? 2.0 : 0)
          if (sc > (mapB.get(nr.turn) || -1)) mapB.set(nr.turn, sc)
        }
      }
    }
    const streamB = topKFromPairsR18([...mapB.entries()], streamCapK)

    // Stream L: Unresolved-Thread / Standing-Fact Ledger (!isAgg) + Chronological Episode Completer (isAgg)
    const pairsL = []
    if (!isAgg) {
      let targetMask = 0
      if (R18_Q_MONEY_SHOP_RE.test(queryText)) targetMask |= R18_TAG_IOU | R18_TAG_PROMISE
      if (R18_Q_HEALTH_BODY_RE.test(queryText)) targetMask |= R18_TAG_HEALTH | R18_TAG_PROMISE | R18_TAG_SECRET
      if (R18_Q_SOCIAL_REPLY_RE.test(queryText)) targetMask |= R18_TAG_PROMISE | R18_TAG_SECRET | R18_TAG_IOU | R18_TAG_WORK
      if (targetMask === 0) {
        targetMask = R18_TAG_IOU | R18_TAG_PROMISE | R18_TAG_HEALTH | R18_TAG_SECRET | R18_TAG_WORK
      }
      const maxLedgerAgeMs = 14 * 86400 * 1000
      for (let ri = N - 1; ri >= 0; ri -= 1) {
        const r = records[ri]
        if (!r || r.turn > cutoff) continue
        if (r.hostTimeKnown === false) continue
        const ageMs = nowTs - (r.createdAt || 0)
        if (ageMs > maxLedgerAgeMs) {
          if (r.hostTimeKnown === true) continue
          break
        }
        if (ageMs < 0 || baseSet.has(r.turn) || isFillerIdx(ri)) continue
        const si = getSal(ri)
        if (si.sal < 2.2 || si.ledgerCount === 0) continue
        const hitMask = si.tagMask & targetMask
        if (hitMask === 0) continue
        const hitTags = popcount6R18(hitMask)
        const ageDays = ageMs / 86400000
        const ov = Math.min(qOvByIdx[ri], 4.0)
        const sc = 2.8 * ov + 1.1 * si.sal + 0.8 * hitTags + 2.6 / (1 + 0.35 * ageDays)
        pairsL.push([r.turn, sc])
      }
    } else {
      const mapL = new Map()
      const bgCounts = new Map()
      const ledBits = [R18_TAG_IOU, R18_TAG_ACTION, R18_TAG_WORK, R18_TAG_PROMISE]
      const ledCounts = [0, 0, 0, 0]
      const top16 = rankedAnchors.slice(0, 16)
      for (const anc of top16) {
        const keys = fullBm?.recKeys?.[anc.ri] || extractNonStopBigramsR18(records[anc.ri].text || '')
        const seenInAnc = new Set()
        for (let ki = 0; ki < keys.length; ki += 1) {
          const bg = keys[ki]
          if (bg.length !== 2 || seenInAnc.has(bg)) continue
          seenInAnc.add(bg)
          if (getIdf(bg) < 2.2 || !isNonStopBigramR18(bg)) continue
          bgCounts.set(bg, (bgCounts.get(bg) || 0) + 1)
        }
        const tm = getSal(anc.ri).tagMask
        for (let bi = 0; bi < 4; bi += 1) {
          if (tm & ledBits[bi]) ledCounts[bi] += 1
        }
      }
      const seriesBgs = new Set(qBgs)
      for (const [bg, cnt] of bgCounts.entries()) {
        if (cnt >= 2) seriesBgs.add(bg)
      }
      let aggLedgerMask = R18_Q_MONEY_SHOP_RE.test(queryText) ? R18_TAG_IOU : 0
      for (let bi = 0; bi < 4; bi += 1) {
        if (ledCounts[bi] >= 2) aggLedgerMask |= ledBits[bi]
      }

      const seriesOv = new Float32Array(N)
      for (const bg of seriesBgs) {
        const w = getIdf(bg)
        if (fullBm && fullBm.post) {
          const posts = fullBm.post.get(bg)
          if (!posts) continue
          for (let k = 0; k < posts.length; k += 1) {
            const ri = posts[k][0]
            if (ri < N) seriesOv[ri] += w
          }
        } else {
          for (let ri = 0; ri < N; ri += 1) {
            if ((records[ri].text || '').includes(bg)) seriesOv[ri] += w
          }
        }
      }
      for (let ri = 0; ri < N; ri += 1) {
        const r = records[ri]
        if (!r || r.turn > cutoff || baseSet.has(r.turn)) continue
        const sOv = seriesOv[ri]
        if (sOv < 2.2 || isFillerIdx(ri)) continue
        const si = getSal(ri)
        const hasLed = (si.tagMask & aggLedgerMask) !== 0
        if (!(si.hasNumFact || si.sal >= 1.4 || hasLed || sOv >= 4.2)) continue
        const sc = 2.2 * Math.min(sOv, 8.0) + 0.9 * si.sal + (si.hasNumFact ? 1.5 : 0) + (hasLed ? 1.2 : 0)
        mapL.set(r.turn, sc)
      }
      for (const anc of top16) {
        if (!(anc.qOv > 0 || seriesOv[anc.ri] >= 2.2)) continue
        const [, eB] = sessionBounds(anc.ri)
        for (let step = 1; step <= 6; step += 1) {
          const nri = anc.ri + step
          if (nri > eB) break
          const nr = records[nri]
          if (!nr || nr.turn > cutoff || baseSet.has(nr.turn) || isFillerIdx(nri)) continue
          const ns = getSal(nri)
          if (ns.hasNumFact || ns.hasCont || ns.sal >= 2.0 || EPISODE_OUTCOME_RE.test(nr.user || '')) {
            const fSc = 8.5 + 0.8 * ns.sal - 0.25 * step
            if (fSc > (mapL.get(nr.turn) || -1)) mapL.set(nr.turn, fSc)
          }
        }
      }
      for (const entry of mapL.entries()) pairsL.push(entry)
    }
    const streamL = topKFromPairsR18(pairsL, streamCapK)

    // Stream D: Co-occurring Rare-Entity 2-Hop Expansion
    const maxRareDf = Math.max(18, Math.floor(0.025 * N))
    const rareWeights = new Map()
    for (const bg of qBgs) {
      const df = getDf(bg)
      if (df >= 2 && df <= maxRareDf) {
        rareWeights.set(bg, (rareWeights.get(bg) || 0) + getIdf(bg) * 1.6)
      }
    }
    const seedAnchors = rankedAnchors.slice(0, 5)
    for (let rank = 0; rank < seedAnchors.length; rank += 1) {
      const anc = seedAnchors[rank]
      if (rank >= 3 && anc.qOv <= 0) continue
      const wMul = rank < 3 ? 1.0 : 0.65
      const keys = fullBm?.recKeys?.[anc.ri] || extractNonStopBigramsR18(records[anc.ri].text || '')
      for (let ki = 0; ki < keys.length; ki += 1) {
        const bg = keys[ki]
        if (bg.length !== 2) continue
        const df = getDf(bg)
        if (df < 2 || df > maxRareDf || !isNonStopBigramR18(bg)) continue
        rareWeights.set(bg, (rareWeights.get(bg) || 0) + getIdf(bg) * wMul)
      }
    }
    const topRare = [...rareWeights.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)
    const dRaw = new Float32Array(N)
    const dTouched = []
    for (const [bg, wBg] of topRare) {
      if (fullBm && fullBm.post) {
        const posts = fullBm.post.get(bg)
        if (!posts) continue
        for (let k = 0; k < posts.length; k += 1) {
          const ri = posts[k][0]
          if (ri >= N) continue
          if (dRaw[ri] === 0) dTouched.push(ri)
          dRaw[ri] += wBg
        }
      } else {
        for (let ri = 0; ri < N; ri += 1) {
          if ((records[ri].text || '').includes(bg)) {
            if (dRaw[ri] === 0) dTouched.push(ri)
            dRaw[ri] += wBg
          }
        }
      }
    }
    const candD = []
    for (let i = 0; i < dTouched.length; i += 1) {
      const ri = dTouched[i]
      const r = records[ri]
      if (!r || r.turn > cutoff || baseSet.has(r.turn) || isFillerIdx(ri)) continue
      const sc = dRaw[ri] * (1 + 0.15 * getSal(ri).sal)
      candD.push([r.turn, sc])
    }
    const streamD = topKFromPairsR18(candD, streamCapK)

    // Balanced Quota Merge (0 eviction of basePool)
    const streams = { A: streamA, B: streamB, L: streamL, D: streamD }
    const appended = []
    const picked = new Set()
    const takeStream = (sKey, limit) => {
      const arr = streams[sKey] || []
      let taken = 0
      for (let i = 0; i < arr.length && appended.length < profile.cap && taken < limit; i += 1) {
        const t = arr[i]
        if (!t || t < 1 || t > cutoff || !byTurn.has(t) || baseSet.has(t) || picked.has(t)) continue
        picked.add(t)
        appended.push(t)
        taken += 1
      }
    }
    for (const sKey of profile.order) {
      takeStream(sKey, profile.quotas[sKey] || 0)
    }
    for (const sKey of profile.overflow) {
      if (appended.length >= profile.cap) break
      takeStream(sKey, profile.cap)
    }
    return appended
  }

  _buildMainSuperPoolR5({
    qStr,
    qTrim,
    nowTs,
    cutoff,
    r4Ret,
    activeRecords,
    activeTurns,
    activeIndex,
    activeCleanBm,
    activeUserBigramBm,
    activeFullBigramBm,
    activeCarryBm,
    activeSubDocBm,
    activeSubDocRecIdx,
    activeSubDocTexts,
    activeFacetRegisters,
    activeSessionCooc,
    activeClauseBm,
    activeClauseRecIdx,
    aliasTable,
    isLongPersona,
    hasFutureRecords,
    expandedQueries = [],
  }) {
    const isAgg = (this.cfg.isR7 ? AGGREGATE_QUERY_R7_RE : (this.cfg.isR6 ? AGGREGATE_QUERY_R6_RE : AGGREGATE_QUERY_RE)).test(qTrim)
    const r4TopScoreLoc = r4Ret?.meta?.top_score || 0
    const isImplicitOrWeakR7 = !/[？?]/.test(qTrim) || R5_STAGE1_TRIGGER_RE.test(qTrim) || r4TopScoreLoc < 19.0
    const maxK_r7 = isAgg ? 48 : (isImplicitOrWeakR7 ? (isLongPersona ? 42 : 36) : 30)
    const maxK = this.cfg.isR9
      ? (isAgg ? 40 : 34)
      : (this.cfg.isR7
          ? (isAgg ? 36 : (isImplicitOrWeakR7 ? (isLongPersona ? 34 : 30) : 24))
          : (isAgg ? 38 : (isLongPersona ? 34 : 30)))
    const recByTurn = new Map(activeRecords.map((r) => [r.turn, r]))
    const recById = new Map(activeRecords.map((r) => [r.id, r]))
    const recIdxById = new Map(activeRecords.map((r, i) => [r.id, i]))
    const recIdxByTurn = new Map(activeRecords.map((r, i) => [r.turn, i]))

    const strippedForQCheck = qTrim.replace(EMBEDDED_NON_QUESTION_RE, ' ')
    const hasAdviceOrPrepCue = /(?:怎么|咋)(?:说|办|弄|回|答|选|挑|整|处理|样|回事)|不知道(?:该)?(?:怎么|咋)|帮我(?:参谋|想想|看看|捋捋|出出主意|定个)|(?:先|提前|顺手)?(?:把.*)?(?:备一备|准备点|带点啥|注意些啥|注意什么)|(?:顺一遍|理一遍|捋一遍|接着更|接更|琢磨.{0,8}送什么|带什么好|买点啥好|聊点什么|订哪一?类|订哪家)/.test(strippedForQCheck)
    const isPremise = (this.cfg.isR7 ? PREMISE_CHECK_R7_RE : PREMISE_CHECK_RE).test(qTrim)
    const isDateLookup = DATE_LOOKUP_QUERY_RE.test(qTrim)
    const asksTodaySchedule = /今天.{0,8}(?:有啥|有什么|啥安排|什么事|忙啥|备忘|提醒|忘了|记着)|待办/.test(qTrim)
    const hasExplicitMainQuestion = (
      /[？?]/.test(qTrim) ||
      isPremise ||
      isAgg ||
      isDateLookup ||
      hasAdviceOrPrepCue ||
      questionTypesOf(qTrim).length > 0 ||
      /什么|啥|几号|哪天|哪个|怎么回|帮我|替我|行不行|能不能|开不开|要不要|值不值得/.test(strippedForQCheck)
    )
    const mainActiveDue = !hasExplicitMainQuestion || asksTodaySchedule

    const dueItems = this._scanDueToday(nowTs, cutoff, activeIndex, activeRecords, false, { isNatural: false, aliasTable })
    const dueTurnMap = new Map()
    for (const d of dueItems) {
      if (d.rec && d.rec.turn <= cutoff && !dueTurnMap.has(d.rec.turn)) {
        dueTurnMap.set(d.rec.turn, d)
      }
    }
    const standingRuleTurnSet = new Set()
    for (const sr of this.standingRules) {
      if (sr.turn <= cutoff) standingRuleTurnSet.add(sr.turn)
    }

    const orderedTurns = []
    const roleByTurn = new Map()
    const seenTurn = new Set()
    const pushTurn = (t, role = '') => {
      if (!t || t < 1 || t > cutoff || !recByTurn.has(t)) return
      if (seenTurn.has(t)) {
        if (role && !roleByTurn.get(t)) roleByTurn.set(t, role)
        return
      }
      seenTurn.add(t)
      orderedTurns.push(t)
      if (role) roleByTurn.set(t, role)
    }

    // (E1) Seed pool with deterministic retrieval turns and active due items.
    if (mainActiveDue) {
      for (const d of dueItems) pushTurn(d.rec.turn, d.isPrimary ? '今日待办' : '今日待办关联')
    }
    for (const t of (r4Ret?.meta?.retrieved_turns || [])) {
      pushTurn(t, dueTurnMap.has(t) && mainActiveDue ? '今日待办' : (standingRuleTurnSet.has(t) ? '互动约定' : ''))
    }

    // (E2) Active standing rules and conversational constraints.
    let srAdded = 0
    const srMaxE2 = this.cfg.isR7 ? 4 : 6
    for (let i = this.standingRules.length - 1; i >= 0 && srAdded < srMaxE2; i -= 1) {
      const sr = this.standingRules[i]
      if (sr.turn <= cutoff) {
        pushTurn(sr.turn, '互动约定')
        srAdded += 1
      }
    }
    let cstAdded = 0
    for (let i = activeRecords.length - 1; i >= 0 && cstAdded < 3; i -= 1) {
      const r = activeRecords[i]
      if (this.cfg.cstWide ? /(?:以后|每次|只要|除非|千万别|一定别|不要提|别跟我提|保密|别告诉|约定好|立个规矩|提醒我|别提|别跟我聊|不提|先别提)/.test(r.user || '') : /(?:别提|别跟我聊|不提|先别提)/.test(r.user || '')) {
        pushTurn(r.turn, '互动约定')
        cstAdded += 1
      }
    }
    const r15DietCstTurns = []
    if (this.cfg.isR15) {
      for (let i = activeRecords.length - 1; i >= 0 && r15DietCstTurns.length < 3; i -= 1) {
        const r = activeRecords[i]
        if (/(?:忌口|少吃|别吃|不吃|避开|过敏|清淡)/.test(r.user || '')) {
          if (!seenTurn.has(r.turn) && r.turn >= 1 && r.turn <= cutoff && recByTurn.has(r.turn)) {
            r15DietCstTurns.push(r.turn)
          }
        }
      }
    }

    // (E3) Query-Date & Upcoming 16-Day Schedule Horizon Scan
    const allowQueryBareWeekday = /(?:周|星期)[一二三四五六日天](?:那天|上午|中午|下午|晚上|一早|去|要|想|能|开不开)/.test(qStr)
    const qExplicitDates = resolveAllDates(qStr, nowTs, { bareWeekday: allowQueryBareWeekday, bareLunarChu: true, deadlineForward: Boolean(this.cfg.isR17) })
      .filter((d) => !d.negated && d.ruleKind !== 'today' && d.ymd !== ymdStr(nowTs))
    if (qExplicitDates.length) {
      const qYmdSet = new Set(qExplicitDates.map((d) => d.ymd))
      for (let i = this.prospective.length - 1; i >= 0; i -= 1) {
        const p = this.prospective[i]
        if (p.turn <= cutoff && qYmdSet.has(p.targetYmd)) {
          pushTurn(p.turn, `目标日待办(${p.targetYmd})`)
          const pr = recByTurn.get(p.turn)
          if (pr) {
            const pHits = search(activeIndex, activeRecords, `${p.cueSnippet || ''} ${pr.user}`, { limit: 4, minScore: 2.8, minHits: 2, now: pr.createdAt })
            for (const ph of pHits) {
              if (ph.rec.turn <= cutoff && Math.abs(ph.rec.turn - p.turn) > 1) {
                pushTurn(ph.rec.turn, '待办进展')
                break
              }
            }
          }
        }
      }
    }
    if (R5_SCHEDULE_HORIZON_RE.test(qStr)) {
      let upAdded = 0
      const todayY = ymdStr(nowTs)
      const maxY = ymdStr(nowTs + 16 * DAY)
      const minY = ymdStr(nowTs - 2 * DAY)
      for (let i = this.prospective.length - 1; i >= 0 && upAdded < 6; i -= 1) {
        const p = this.prospective[i]
        if (p.turn <= cutoff && p.targetYmd >= minY && p.targetYmd <= maxY) {
          pushTurn(p.turn, p.targetYmd === todayY ? '今日待办' : `近期安排(${p.targetYmd})`)
          upAdded += 1
        }
      }
    }

    // (E4) Per-Entity Salient State/Commitment Cards for recurring entities in query or Stage-1 expansions
    const expText = (expandedQueries || []).join(' ')
    const entCheckText = `${qStr} ${expText}`
    const entities = this._mineRecurringEntitiesR5(activeRecords, aliasTable, hasFutureRecords)
    const mentionedEnts = entities.filter((e) => entCheckText.includes(e.name))
    for (const { name } of mentionedEnts.slice(0, 3)) {
      const scored = []
      let privAdded = 0
      let loopAdded = 0
      for (let i = activeRecords.length - 1; i >= 0; i -= 1) {
        const r = activeRecords[i]
        const ru = r.user || ''
        if (!ru.includes(name)) continue
        if (this.cfg.isR7) {
          if (r.privacyGuard && privAdded < 2) {
            pushTurn(r.turn, '保密')
            privAdded += 1
          } else if (R7_OPEN_LOOP_CUE_RE.test(ru) && loopAdded < 2) {
            pushTurn(r.turn, '')
            loopAdded += 1
          }
        }
        const baseSal = hasFutureRecords ? scoreRecordSalienceR5(ru, r.assistant) : (this.recSalience[i] || 0)
        const sc = baseSal + (i / Math.max(1, activeRecords.length)) * 1.1
        if (sc >= 2.5) scored.push({ turn: r.turn, sc })
      }
      scored.sort((a, b) => b.sc - a.sc)
      if (this.cfg.isR8) {
        const seenYmd = new Set()
        let addedDays = 0
        for (const s of scored) {
          const sr = recByTurn.get(s.turn)
          const yk = sr ? ymdStr(sr.createdAt) : ''
          if (yk && seenYmd.has(yk)) continue
          if (yk) seenYmd.add(yk)
          pushTurn(s.turn, '')
          addedDays += 1
          if (addedDays >= 3) break
        }
      } else {
        for (const s of scored.slice(0, this.cfg.isR7 ? 2 : 3)) pushTurn(s.turn, '')
      }
    }
    const kinTerms = []
    if (/我爸|爸妈|老爷子/.test(qStr)) kinTerms.push('爸')
    if (/我妈|爸妈/.test(qStr)) kinTerms.push('妈')
    if (this.cfg.isR7 && /我姐|大姐|姐姐/.test(qStr)) kinTerms.push('姐')
    for (const kt of kinTerms) {
      const scored = []
      let kPriv = 0
      let kLoop = 0
      for (let i = activeRecords.length - 1; i >= 0; i -= 1) {
        const r = activeRecords[i]
        const ru = r.user || ''
        if (!ru.includes(kt)) continue
        if (this.cfg.isR7) {
          if (r.privacyGuard && kPriv < 1) {
            pushTurn(r.turn, '保密')
            kPriv += 1
          } else if (R7_OPEN_LOOP_CUE_RE.test(ru) && kLoop < 2) {
            pushTurn(r.turn, '')
            kLoop += 1
          }
        }
        const baseSal = hasFutureRecords ? scoreRecordSalienceR5(ru, r.assistant) : (this.recSalience[i] || 0)
        const sc = baseSal + (i / Math.max(1, activeRecords.length)) * 1.0
        if (sc >= (this.cfg.isR7 ? 3.0 : 3.5)) scored.push({ turn: r.turn, sc })
      }
      scored.sort((a, b) => b.sc - a.sc)
      if (this.cfg.isR8) {
        const seenYmd = new Set()
        let addedDays = 0
        for (const s of scored) {
          const sr = recByTurn.get(s.turn)
          const yk = sr ? ymdStr(sr.createdAt) : ''
          if (yk && seenYmd.has(yk)) continue
          if (yk) seenYmd.add(yk)
          pushTurn(s.turn, '')
          addedDays += 1
          if (addedDays >= 3) break
        }
      } else {
        for (const s of scored.slice(0, 2)) pushTurn(s.turn, '')
      }
    }
    if (this.cfg.isR7 && /提前订.*蛋糕|我.*生日.*哪天|自己.*生日/.test(qStr) && mentionedEnts.length === 0 && kinTerms.length === 0) {
      let sbAdded = 0
      for (let i = activeRecords.length - 1; i >= 0 && sbAdded < 2; i -= 1) {
        const r = activeRecords[i]
        if (/(?:我生日|我的生日|改回.*\d{2}-\d{2}|阳历)/.test(r.user || '')) {
          pushTurn(r.turn, '')
          sbAdded += 1
        }
      }
    }

    // (E5) Wide Lexical + Clause-MaxP + Stage-1 Expanded RRF + Bidirectional Episode Chains
    const fullQ = expText ? `${qStr} ${expText}` : qStr
    const dynAliases = expandScopeAliases(fullQ, aliasTable)
    const compExtra = expandCompanionQuery(fullQ, true, this.cfg.isR7)
    const extraTerms = [expandAliases(fullQ, this.aliasGroups), dynAliases, compExtra].filter(Boolean).join(' ')
    const recallPool = search(activeIndex, activeRecords, fullQ, {
      limit: 72,
      minScore: 1.2,
      minHits: 1,
      aliasTerms: extraTerms,
      now: nowTs,
    }).filter((h) => h.rec.turn <= cutoff)
    const cleanQueryText = `${fullQ} ${dynAliases} ${compExtra}`
    const bmMain = activeCleanBm.top(cleanQueryText, 80).filter((x) => activeRecords[x.idx]?.turn <= cutoff)

    const lists = [
      { ids: bmMain.map((x) => activeRecords[x.idx].id), weight: 1.08 },
      { ids: recallPool.map((h) => h.rec.id), weight: 1.00 },
    ]
    if (activeClauseBm.dl.length > 0) {
      const clHits = activeClauseBm.top(cleanQueryText, 56)
      const bestClause = new Map()
      for (const ch of clHits) {
        const ri = activeClauseRecIdx[ch.idx]
        const rObj = activeRecords[ri]
        if (!rObj || rObj.turn > cutoff) continue
        if (ch.score > (bestClause.get(rObj.id) || 0)) bestClause.set(rObj.id, ch.score)
      }
      if (bestClause.size) {
        lists.push({
          ids: [...bestClause.entries()].sort((a, b) => b[1] - a[1]).slice(0, 36).map(([id]) => id),
          weight: 0.96,
        })
      }
    }
    for (const eq of (expandedQueries || []).slice(0, 4)) {
      const eqClean = String(eq || '').trim()
      if (eqClean.length < 2) continue
      const eqAliases = expandScopeAliases(eqClean, aliasTable)
      const eqQ = `${eqClean} ${eqAliases}`
      const bmEq = activeCleanBm.top(eqQ, 36).filter((x) => activeRecords[x.idx]?.turn <= cutoff)
      if (bmEq.length) lists.push({ ids: bmEq.map((x) => activeRecords[x.idx].id), weight: 0.92 })
      if (this.cfg.isR9 && activeClauseBm.dl.length > 0) {
        const clEq = activeClauseBm.top(eqQ, 28)
        const bestEqCl = new Map()
        for (const ch of clEq) {
          const ri = activeClauseRecIdx[ch.idx]
          const rObj = activeRecords[ri]
          if (!rObj || rObj.turn > cutoff) continue
          if (ch.score > (bestEqCl.get(rObj.id) || 0)) bestEqCl.set(rObj.id, ch.score)
        }
        if (bestEqCl.size) {
          lists.push({
            ids: [...bestEqCl.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([id]) => id),
            weight: 0.88,
          })
        }
      }
    }
    for (const fc of decomposeQueryFacets(qTrim)) {
      const bmFc = activeCleanBm.top(`${fc} ${expandScopeAliases(fc, aliasTable)}`, 28).filter((x) => activeRecords[x.idx]?.turn <= cutoff)
      if (bmFc.length) lists.push({ ids: bmFc.map((x) => activeRecords[x.idx].id), weight: 0.76 })
    }
    if (qExplicitDates.length) {
      const dateIds = []
      for (const qd of qExplicitDates) {
        const arr = this.byDateYmd.get(qd.ymd) || []
        for (let i = arr.length - 1; i >= 0 && dateIds.length < 12; i -= 1) {
          if (arr[i].turn <= cutoff && activeRecords[arr[i].recIdx]) dateIds.push(activeRecords[arr[i].recIdx].id)
        }
      }
      if (dateIds.length) lists.push({ ids: dateIds, weight: 0.92 })
    }

    const fused = rrfFuseLists(lists, 46)
    const fusedHits = fused.slice(0, 68).map(({ id, rrf }) => ({
      rec: recById.get(id),
      score: rrf * 650,
    })).filter((h) => h.rec && h.rec.turn <= cutoff)

    const mmrHits = diversify(fusedHits, {
      limit: isAgg ? 30 : 26,
      lambda: isAgg ? 0.96 : 0.92,
      gramsIndex: activeIndex.baseGrams || activeIndex.grams,
    })
    const epComps = this._pullBidirectionalEpisodeCompanions(mmrHits.slice(0, 8), activeIndex, activeRecords, cutoff, false, { maxCompanions: 8 })
    const compRoleMap = new Map()
    for (const c of epComps) {
      compRoleMap.set(c.rec.turn, c.isSupersededOrigin ? '早期记录' : (c.isUpdate ? '后续更新' : ''))
    }

    for (const h of mmrHits.slice(0, 10)) pushTurn(h.rec.turn, '')
    for (const c of epComps) pushTurn(c.rec.turn, compRoleMap.get(c.rec.turn) || '')
    for (const h of mmrHits.slice(0, 5)) {
      const ri = recIdxById.get(h.rec.id)
      if (ri !== undefined) {
        for (const step of [1, -1]) {
          const nr = activeRecords[ri + step]
          if (nr && nr.turn <= cutoff && Math.abs(nr.createdAt - h.rec.createdAt) <= 12 * 60 * 1000 && (nr.user || '').length >= 4) {
            pushTurn(nr.turn, '')
          }
        }
      }
    }
    if (this.cfg.isR7) {
      for (let rt = Math.max(1, cutoff - 3); rt <= cutoff - 1; rt += 1) {
        pushTurn(rt, '')
      }
    }
    for (const h of mmrHits.slice(10)) pushTurn(h.rec.turn, '')
    for (const h of fusedHits) {
      if (orderedTurns.length >= maxK) break
      pushTurn(h.rec.turn, '')
    }

    const baseCands = orderedTurns.slice(0, maxK)
    let finalCandTurns = baseCands
    let presliceTurnsOut = baseCands
    let slotOfOut = {}
    let aggTallyHint = ''

    // Append deduplicated companion and series turns after base candidates.
    if (this.cfg.isR6) {
      const baseSet = new Set(baseCands)
      const r6TailTurns = []
      const seenTail = new Set()
      const pushTail = (t, role = '') => {
        if (!t || t < 1 || t > cutoff || !recByTurn.has(t)) return
        if (role && !roleByTurn.get(t)) roleByTurn.set(t, role)
        if (baseSet.has(t) || seenTail.has(t)) return
        seenTail.add(t)
        r6TailTurns.push(t)
      }

      // Faceted chronological scan for aggregate queries.
      if (isAgg) {
        const aggScan = this._scanAggregateSeriesR6({
          qTrim,
          cutoff,
          activeRecords,
          activeIndex,
          recIdxByTurn,
          hasFutureRecords,
        })
        aggTallyHint = aggScan.tallyHint
        for (const t of aggScan.turns) pushTail(t, '系列汇总')
      }

      // Pair standing rules with their amendments and revocations.
      const rulePairs = this._pairLifecycleStandingRulesR6({
        qStr,
        cutoff,
        activeRecords,
        activeIndex,
        recByTurn,
      })
      let r6RuleAdded = 0
      const maxR6RuleTail = isAgg ? 2 : (this.cfg.isR7 ? 3 : 4)
      for (const rp of rulePairs) {
        if (rp.role) roleByTurn.set(rp.turn, rp.role)
        if (!baseSet.has(rp.turn) && r6RuleAdded < maxR6RuleTail) {
          pushTail(rp.turn, rp.role)
          r6RuleAdded += 1
        }
      }

      // Two-hop entity, number, date, and burst anchor bridge.
      const seedCap = this.cfg.isR8 ? 12 : 6
      const anchorSeeds = [...new Set([
        ...(mainActiveDue ? dueItems.map((d) => d.rec.turn) : []),
        ...(r4Ret?.meta?.ranked_turns || r4Ret?.meta?.retrieved_turns || []).slice(0, seedCap),
        ...baseCands.slice(0, seedCap),
      ])]
      var rescueHintByTurn = new Map()
      const addRescueHints = (turn, grams) => {
        if (!grams || !grams.length) return
        let s = rescueHintByTurn.get(turn)
        if (!s) { s = new Set(); rescueHintByTurn.set(turn, s) }
        for (const g of grams) {
          if (g && g.length >= 2 && !BOILERPLATE_GRAM_RE.test(g)) s.add(g)
        }
      }
      // Same-title chain: when a top-10 candidate names a 《work》, pull up to 4 other turns naming that exact title
      // (origin/progress + lending + return) so the full object chain stays intact.
      if (this.cfg.isR10) {
        const topTitles = new Set()
        for (const t of baseCands.slice(0, 10)) {
          for (const bt of extractBookTitles(recByTurn.get(t)?.user || '')) topTitles.add(`《${bt}》`)
        }
        if (topTitles.size) {
          const titleArr = [...topTitles]
          const titleHits = []
          for (const r of activeRecords) {
            if (!r || r.turn < 1 || r.turn > cutoff || baseSet.has(r.turn)) continue
            const u = r.user || ''
            for (const tt of titleArr) {
              if (u.includes(tt)) { titleHits.push(r.turn); break }
            }
          }
          const titlePick = titleHits.length <= 4 ? titleHits : [...titleHits.slice(0, 2), ...titleHits.slice(-2)]
          for (const t of titlePick) {
            pushTail(t, '')
            addRescueHints(t, titleArr)
          }
        }
      }
      const bridges = this._pullTwoHopAnchorBridgesR6({
        anchorTurns: anchorSeeds,
        mainActiveDue,
        todayYmd: ymdStr(nowTs),
        qExplicitDates,
        cutoff,
        activeRecords,
        activeIndex,
        recByTurn,
        recIdxByTurn,
        entities: entities.map((e) => e.name),
        isLongPersona,
        hasFutureRecords,
      })
      for (const br of bridges) pushTail(br.turn, br.role)

      // Discourse-carry side-index and prospective fulfillment-date links (monotonic tail-append).
      if (this.cfg.isR8) {
        if (activeCarryBm && activeCarryBm.dl.length > 0) {
          const carryHits = activeCarryBm.top(cleanQueryText, 14)
          for (const ch of carryHits) {
            const cr = activeRecords[ch.idx]
            if (cr && cr.turn <= cutoff) pushTail(cr.turn, '')
          }
        }
        const todayY = ymdStr(nowTs)
        for (const st of baseCands.slice(0, 14)) {
          const sRec = recByTurn.get(st)
          if (!sRec || !sRec.user) continue
          const sYmd = ymdStr(sRec.createdAt)
          const pDates = resolveAllDates(sRec.user, sRec.createdAt, { bareLunarChu: true, deadlineForward: Boolean(this.cfg.isR17) })
            .filter((d) => !d.negated && d.ruleKind !== 'today' && d.ymd > sYmd && d.ymd <= todayY)
          if (!pDates.length) continue
          const sEnts = extractTurnCleanEntitiesR5(sRec.user)
          const sGrams = []
          for (const [g] of queryGrams(sRec.user)) {
            if (g.length >= 2 && !BOILERPLATE_GRAM_RE.test(g) && idfOf(activeIndex, g) >= 2.2) sGrams.push(g)
          }
          let linked = 0
          for (const pd of pDates) {
            const posts = this.byDateYmd.get(pd.ymd) || []
            for (let pi = posts.length - 1; pi >= 0 && linked < 2; pi -= 1) {
              const entry = posts[pi]
              if (!entry || entry.turn <= st || entry.turn > cutoff) continue
              const cr = recByTurn.get(entry.turn)
              if (!cr) continue
              const cu = cr.user || ''
              const shared = sEnts.some((e) => cu.includes(e)) || sGrams.some((g) => cu.includes(g))
              if (shared) {
                pushTail(cr.turn, '后续进展')
                linked += 1
              }
            }
          }
        }
      }

      const maxK_r6 = this.cfg.isR8
        ? (isAgg ? 50 : (isLongPersona ? 44 : 40))
        : (this.cfg.isR7 ? maxK_r7 : (isAgg ? 48 : (isLongPersona ? 40 : 36)))
      const tailLimit = this.cfg.isR8 ? (isAgg ? 14 : 12) : (this.cfg.isR7 ? (isAgg ? 12 : 8) : (isAgg ? 12 : 6))
      if (this.cfg.isR9 || this.cfg.superPoolR14) {
        // Slot-partitioned SuperPool (K=56/62 long, K=40/48 short in r13).
        const useFuse = Boolean(this.cfg.fuseSlots)
        const usedSlot = new Set(baseCands)
        const subDocSlot = []
        const subDocCap = useFuse ? 14 : 6
        if (activeSubDocBm && activeSubDocBm.dl.length > 0) {
          const sdHits = activeSubDocBm.top(cleanQueryText, useFuse ? 40 : 28)
          const seenSd = new Set()
          for (const sh of sdHits) {
            const ri = activeSubDocRecIdx[sh.idx]
            const rObj = activeRecords[ri]
            if (!rObj || rObj.turn > cutoff) continue
            if (useFuse ? seenSd.has(rObj.turn) : usedSlot.has(rObj.turn)) continue
            seenSd.add(rObj.turn)
            if (!useFuse) usedSlot.add(rObj.turn)
            subDocSlot.push(rObj.turn)
            if (this.cfg.isR10 && activeSubDocTexts && activeSubDocTexts[sh.idx]) {
              const subTxt = String(activeSubDocTexts[sh.idx]).slice(0, 140)
              const subGrams = extractRareSessionGramsR9(subTxt, activeIndex.df, Math.max(40, Math.floor(0.05 * activeRecords.length)))
              addRescueHints(rObj.turn, subGrams)
            }
            if (subDocSlot.length >= subDocCap) break
          }
        }

        const facetSlot = []
        const facetCap = useFuse ? 12 : 6
        if (activeFacetRegisters && activeFacetRegisters.size > 0) {
          const matchedFacets = new Set(matchLifeFacetsR9(`${qStr} ${expText}`))
          const facetRxById = new Map(FACET_RULES_R9)
          const qG = queryGrams(`${qStr} ${expText}`)
          const qEnts = mentionedEnts.map((e) => e.name)
          const Nrec = Math.max(1, activeRecords.length)
          const fScored = []
          const seenF = new Set()
          for (const fid of matchedFacets) {
            const entries = activeFacetRegisters.get(fid) || []
            const fRx = facetRxById.get(fid)
            let perFacet = []
            for (let ei = entries.length - 1; ei >= 0; ei -= 1) {
              const ent = entries[ei]
              if (ent.turn > cutoff || seenF.has(ent.turn)) continue
              if (!useFuse && usedSlot.has(ent.turn)) continue
              const cr = recByTurn.get(ent.turn)
              if (!cr) continue
              const cu = cr.user || ''
              let eMatch = 0
              for (const en of qEnts) if (cu.includes(en)) eMatch += 1
              let gOv = 0
              for (const [g] of qG) {
                if (g.length >= 2 && !BOILERPLATE_GRAM_RE.test(g) && cu.includes(g)) gOv += 1
              }
              const recency = (ent.recIdx || 0) / Nrec
              const sc = 2.5 * eMatch + 1.5 * gOv + (ent.salience || 0) * 0.4 + recency
              if (eMatch > 0 || gOv > 0 || (ent.salience || 0) >= 2.5) {
                perFacet.push({ turn: ent.turn, sc, fRx })
              }
            }
            perFacet.sort((a, b) => b.sc - a.sc)
            for (const x of perFacet.slice(0, useFuse ? 6 : 4)) {
              if (!seenF.has(x.turn)) {
                seenF.add(x.turn)
                fScored.push(x)
              }
            }
          }
          fScored.sort((a, b) => b.sc - a.sc)
          for (const x of fScored) {
            if (!useFuse && usedSlot.has(x.turn)) continue
            if (!useFuse) usedSlot.add(x.turn)
            facetSlot.push(x.turn)
            if (this.cfg.isR10 && x.fRx) {
              const cr = recByTurn.get(x.turn)
              if (cr) {
                const fMatches = (cr.text || '').match(new RegExp(x.fRx.source, 'g')) || []
                addRescueHints(x.turn, fMatches.slice(0, 6))
              }
            }
            if (facetSlot.length >= facetCap) break
          }
        }

        const pmiSlot = []
        const pmiCap = useFuse ? 8 : 4
        if (activeSessionCooc && activeSessionCooc.size > 0 && activeSubDocBm && activeSubDocBm.dl.length > 0) {
          const seedGrams = new Set()
          for (const [g] of queryGrams(qStr)) {
            if (g.length === 2 && !BOILERPLATE_GRAM_RE.test(g)) seedGrams.add(g)
          }
          for (const st of baseCands.slice(0, 3)) {
            const sr = recByTurn.get(st)
            if (!sr) continue
            for (const g of extractRareSessionGramsR9(sr.user || '', activeIndex.df, Math.max(25, Math.floor(0.03 * activeRecords.length)))) {
              seedGrams.add(g)
            }
          }
          const neighborScores = new Map()
          for (const sg of seedGrams) {
            const mp = activeSessionCooc.get(sg)
            if (!mp) continue
            for (const [nb, cnt] of mp.entries()) {
              if (cnt >= 2 && !seedGrams.has(nb)) {
                neighborScores.set(nb, (neighborScores.get(nb) || 0) + cnt)
              }
            }
          }
          const topPmi = [...neighborScores.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([nb]) => nb)
          if (topPmi.length) {
            const pmiHits = activeSubDocBm.top(topPmi.join(' '), useFuse ? 24 : 16)
            const seenPmi = new Set()
            for (const ph of pmiHits) {
              const ri = activeSubDocRecIdx[ph.idx]
              const rObj = activeRecords[ri]
              if (!rObj || rObj.turn > cutoff) continue
              if (useFuse ? seenPmi.has(rObj.turn) : usedSlot.has(rObj.turn)) continue
              seenPmi.add(rObj.turn)
              if (!useFuse) usedSlot.add(rObj.turn)
              pmiSlot.push(rObj.turn)
              if (this.cfg.isR10) addRescueHints(rObj.turn, topPmi)
              if (pmiSlot.length >= pmiCap) break
            }
          }
        }

        const kinSlot = []
        const kinCap = useFuse ? 8 : 4
        if (this.cfg.isR11 && !isAgg) {
          const kinMatch = qStr.match(/(?:我爸|老爷子|老爸|我妈|老妈|我姐|我哥|爸|妈)/g) || []
          const personTargets = [...new Set([...mentionedEnts.map((e) => e.name), ...kinMatch.map((k) => k.replace(/^我|^老/, ''))])].filter((x) => x && x.length >= 1)
          if (personTargets.length > 0) {
            const seenKin = new Set()
            for (const pt of personTargets.slice(0, 2)) {
              let perPt = 0
              for (let ri = activeRecords.length - 1; ri >= 0 && perPt < (useFuse ? 4 : 3) && kinSlot.length < kinCap; ri -= 1) {
                const kr = activeRecords[ri]
                if (!kr || kr.turn > cutoff) continue
                if (useFuse ? seenKin.has(kr.turn) : usedSlot.has(kr.turn)) continue
                const ku = kr.user || ''
                if (!ku.includes(pt)) continue
                const kSal = this.recSalience[ri] || 0
                if (kSal < 1.6 && ku.length < 55) continue
                seenKin.add(kr.turn)
                if (!useFuse) usedSlot.add(kr.turn)
                kinSlot.push(kr.turn)
                const kGrams = extractRareSessionGramsR9(ku, activeIndex.df, Math.max(30, Math.floor(0.04 * activeRecords.length)))
                addRescueHints(kr.turn, kGrams.slice(0, 6))
                perPt += 1
              }
            }
          }
        }

        const bridgeCap = isAgg ? (useFuse ? 16 : 12) : (useFuse ? 12 : 6)
        const bridgeSlot = []
        const seenBr = new Set()
        for (const bt of r6TailTurns) {
          if (useFuse ? seenBr.has(bt) : usedSlot.has(bt)) continue
          seenBr.add(bt)
          if (!useFuse) usedSlot.add(bt)
          bridgeSlot.push(bt)
          if (bridgeSlot.length >= bridgeCap) break
        }

        // M2: Wide-Net K1=200 char-bigram BM25 + 2-hop top-IDF bridge (isLongPersona only)
        let wideNetSlot = []
        if (this.cfg.wideNet && isLongPersona) {
          const wn = this._wideNetR14({
            qStr,
            expText,
            cleanQueryText,
            cutoff,
            activeRecords,
            activeIndex,
            activeUserBigramBm,
            activeFullBigramBm,
            recByTurn,
          })
          wideNetSlot = wn.turns
          if (wn.bridgeGrams.length) {
            for (const wt of wideNetSlot.slice(0, 16)) addRescueHints(wt, wn.bridgeGrams.slice(0, 6))
          }
        }

        const totalCap = (this.cfg.isR14 && !isLongPersona)
          ? (isAgg ? 48 : 40)
          : (isAgg ? 62 : 56)

        if (useFuse) {
          const lexicalSlot = fusedHits.map((h) => h.rec.turn)
          const baseQuota = isLongPersona
            ? Math.min(30, Math.floor(totalCap * 0.52))
            : Math.floor(totalCap * 0.42)
          const bridgeQuota = isAgg ? 10 : (isLongPersona ? 5 : 6)
          const wnQuota = this.cfg.wideNetQuota > 0
            ? this.cfg.wideNetQuota
            : (isLongPersona ? 7 : 0)
          const slotSpecs = [
            { name: 'base', turns: baseCands, weight: 2.80, minQuota: baseQuota },
            { name: 'bridge', turns: bridgeSlot, weight: 1.55, minQuota: bridgeQuota },
            { name: 'lexical', turns: lexicalSlot, weight: 1.30, minQuota: 4 },
            { name: 'subDoc', turns: subDocSlot, weight: 1.00, minQuota: 3 },
            { name: 'kin', turns: kinSlot, weight: 0.95, minQuota: 2 },
            { name: 'facet', turns: facetSlot, weight: 0.85, minQuota: 1 },
            { name: 'pmi', turns: pmiSlot, weight: 0.55, minQuota: 1 },
          ]
          if (wideNetSlot.length) {
            slotSpecs.splice(2, 0, { name: 'wideNet', turns: wideNetSlot, weight: 1.55, minQuota: wnQuota })
          }
          const fusedRes = fuseCandidateSlots(slotSpecs, totalCap, {
            kRrf: 60,
            idfWeight: 0.3 / 60,
            qGrams: queryGrams(`${qStr} ${expText}`),
            activeIndex,
            recByTurn,
          })
          finalCandTurns = fusedRes.turns
          presliceTurnsOut = fusedRes.preslice
          slotOfOut = fusedRes.slotOf
        } else {
          const presliceMerged = []
          const presliceSeen = new Set()
          const slotOfObj = {}
          const recordSlot = (arr, label) => {
            for (const t of arr) {
              if (!slotOfObj[t]) slotOfObj[t] = label
              if (!presliceSeen.has(t)) {
                presliceSeen.add(t)
                presliceMerged.push(t)
              }
            }
          }
          recordSlot(baseCands, 'base')
          recordSlot(subDocSlot, 'subDoc')
          recordSlot(facetSlot, 'facet')
          recordSlot(pmiSlot, 'pmi')
          recordSlot(kinSlot, 'kin')
          recordSlot(bridgeSlot, 'bridge')
          if (wideNetSlot.length) recordSlot(wideNetSlot, 'wideNet')
          const r14BasePool = [...baseCands, ...subDocSlot, ...facetSlot, ...pmiSlot, ...kinSlot, ...bridgeSlot, ...wideNetSlot].slice(0, totalCap)
          if (this.cfg.supersetAppendR15 && isLongPersona) {
            // R15 Strict-Superset Pool Append (Long): preserve 100% of r14-1 pool untouched at prefix,
            // then purely append up to +8 (non-agg, cap 64) / +6 (agg, cap 68) deduplicated turns
            // from 2-hop top-IDF bigram BM25 (_wideNetR14) + sliced-off high-signal slot overflow.
            const wnR15 = this._wideNetR14({
              qStr,
              expText,
              cleanQueryText,
              cutoff,
              activeRecords,
              activeIndex,
              activeUserBigramBm,
              activeFullBigramBm,
              recByTurn,
            })
            const longTargetCap = isAgg ? 68 : 64
            const maxExtra = Math.min(isAgg ? 6 : 8, Math.max(0, longTargetCap - r14BasePool.length))
            const lockedSet = new Set(r14BasePool)
            const wnNew = wnR15.turns.filter((t) => !lockedSet.has(t))
            const overflowNew = [...bridgeSlot, ...subDocSlot, ...kinSlot, ...pmiSlot, ...facetSlot].filter((t) => !lockedSet.has(t))
            const appended = []
            const appSeen = new Set()
            const tryPush = (t, label, isWn = false) => {
              if (appended.length >= maxExtra || lockedSet.has(t) || appSeen.has(t)) return false
              appSeen.add(t)
              appended.push(t)
              if (!slotOfObj[t]) slotOfObj[t] = label
              if (!presliceSeen.has(t)) {
                presliceSeen.add(t)
                presliceMerged.push(t)
              }
              if (isWn && wnR15.bridgeGrams.length) addRescueHints(t, wnR15.bridgeGrams.slice(0, 6))
              return true
            }
            for (const wt of wnNew) {
              if (appended.length >= maxExtra) break
              tryPush(wt, 'wideNetR15', true)
            }
            for (const dt of r15DietCstTurns.slice(0, 2)) {
              if (appended.length >= maxExtra) break
              if (tryPush(dt, 'dietCstR15', false) && !roleByTurn.get(dt)) roleByTurn.set(dt, '互动约定')
            }
            for (const ot of overflowNew) {
              if (appended.length >= maxExtra) break
              tryPush(ot, 'overflowR15', false)
            }
            recordSlot(wnR15.turns, 'wideNetR15')
            presliceTurnsOut = presliceMerged
            slotOfOut = slotOfObj
            finalCandTurns = [...r14BasePool, ...appended]
          } else {
            presliceTurnsOut = presliceMerged
            slotOfOut = slotOfObj
            finalCandTurns = r14BasePool
          }
        }
      } else {
        const tailCap = Math.min(tailLimit, Math.max(0, maxK_r6 - baseCands.length))
        const r14BasePool = [...baseCands, ...r6TailTurns.slice(0, tailCap)]
        if (this.cfg.supersetAppendR15 && !isLongPersona) {
          // R15 Strict-Superset Pool Append (Short): preserve 100% of r14-1 (r7) pool untouched at prefix,
          // then purely append up to +8 deduplicated turns (cap 48 non-agg / 54 agg) from:
          // 2-hop bigram BM25 (_wideNetR14), bridgeSlot (remaining r6TailTurns), subDocSlot, kinSlot, pmiSlot.
          const shortTargetCap = isAgg ? 54 : 48
          const maxExtra = Math.min(8, Math.max(0, shortTargetCap - r14BasePool.length))
          const lockedSet = new Set(r14BasePool)
          const wnShort = this._wideNetR14({
            qStr,
            expText,
            cleanQueryText,
            cutoff,
            activeRecords,
            activeIndex,
            activeUserBigramBm,
            activeFullBigramBm,
            recByTurn,
          })
          const sWide = wnShort.turns.filter((t) => !lockedSet.has(t))
          const sBridge = r6TailTurns.slice(tailCap).filter((t) => !lockedSet.has(t))
          const sSubDoc = []
          if (activeSubDocBm && activeSubDocBm.dl.length > 0) {
            const seenSd = new Set(lockedSet)
            for (const sh of activeSubDocBm.top(cleanQueryText, 24)) {
              const rObj = activeRecords[activeSubDocRecIdx[sh.idx]]
              if (!rObj || rObj.turn > cutoff || seenSd.has(rObj.turn)) continue
              seenSd.add(rObj.turn)
              sSubDoc.push(rObj.turn)
              if (sSubDoc.length >= 6) break
            }
          }
          const sKin = []
          if (!isAgg) {
            const kinMatch = qStr.match(/(?:我爸|老爷子|老爸|我妈|老妈|我姐|我哥|爸|妈)/g) || []
            const personTargets = [...new Set([...mentionedEnts.map((e) => e.name), ...kinMatch.map((k) => k.replace(/^我|^老/, ''))])].filter((x) => x && x.length >= 1)
            if (personTargets.length > 0) {
              const seenKin = new Set(lockedSet)
              for (const pt of personTargets.slice(0, 2)) {
                let perPt = 0
                for (let ri = activeRecords.length - 1; ri >= 0 && perPt < 3 && sKin.length < 4; ri -= 1) {
                  const kr = activeRecords[ri]
                  if (!kr || kr.turn > cutoff || seenKin.has(kr.turn)) continue
                  const ku = kr.user || ''
                  if (!ku.includes(pt)) continue
                  const kSal = this.recSalience[ri] || 0
                  if (kSal < 1.5 && ku.length < 35) continue
                  seenKin.add(kr.turn)
                  sKin.push(kr.turn)
                  perPt += 1
                }
              }
            }
          }
          const sPmi = []
          if (activeSessionCooc && activeSessionCooc.size > 0 && activeSubDocBm && activeSubDocBm.dl.length > 0) {
            const seedGrams = new Set()
            for (const [g] of queryGrams(qStr)) {
              if (g.length === 2 && !BOILERPLATE_GRAM_RE.test(g)) seedGrams.add(g)
            }
            for (const st of baseCands.slice(0, 3)) {
              const sr = recByTurn.get(st)
              if (!sr) continue
              for (const g of extractRareSessionGramsR9(sr.user || '', activeIndex.df, Math.max(25, Math.floor(0.03 * activeRecords.length)))) {
                seedGrams.add(g)
              }
            }
            const neighborScores = new Map()
            for (const sg of seedGrams) {
              const mp = activeSessionCooc.get(sg)
              if (!mp) continue
              for (const [nb, cnt] of mp.entries()) {
                if (cnt >= 2 && !seedGrams.has(nb)) neighborScores.set(nb, (neighborScores.get(nb) || 0) + cnt)
              }
            }
            const topPmi = [...neighborScores.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([nb]) => nb)
            if (topPmi.length) {
              const seenPmi = new Set(lockedSet)
              for (const ph of activeSubDocBm.top(topPmi.join(' '), 16)) {
                const rObj = activeRecords[activeSubDocRecIdx[ph.idx]]
                if (!rObj || rObj.turn > cutoff || seenPmi.has(rObj.turn)) continue
                seenPmi.add(rObj.turn)
                sPmi.push(rObj.turn)
                if (sPmi.length >= 4) break
              }
            }
          }
          // Balanced quota allocation across additive streams, then fill remaining up to maxExtra
          const appended = []
          const appSeen = new Set()
          const takeFrom = (arr, limit) => {
            let taken = 0
            for (const t of arr) {
              if (appended.length >= maxExtra || taken >= limit) break
              if (lockedSet.has(t) || appSeen.has(t)) continue
              appSeen.add(t)
              appended.push(t)
              taken += 1
            }
          }
          takeFrom(sWide, 3)
          takeFrom(sBridge, 2)
          takeFrom(r15DietCstTurns, 2)
          for (const dt of r15DietCstTurns) {
            if (appSeen.has(dt) && !roleByTurn.get(dt)) roleByTurn.set(dt, '互动约定')
          }
          takeFrom(sSubDoc, 1)
          takeFrom(sKin, 1)
          takeFrom(sPmi, 1)
          // Fill any unused quota in priority order
          takeFrom(sWide, maxExtra)
          takeFrom(sBridge, maxExtra)
          takeFrom(sSubDoc, maxExtra)
          takeFrom(sKin, maxExtra)
          takeFrom(sPmi, maxExtra)
          finalCandTurns = [...r14BasePool, ...appended]
        } else {
          finalCandTurns = r14BasePool
        }
      }
    }

    const qTerms = queryGrams(`${fullQ} ${extraTerms}`)
    const isShortSinglePassR10 = this.cfg.isR10 && !this.cfg.isR11 && !isLongPersona
    const isLongTwoPassR10 = this.cfg.isR10 && !this.cfg.isR11 && isLongPersona
    if (isShortSinglePassR10) {
      finalCandTurns = finalCandTurns.slice(0, isAgg ? 40 : 32)
    }

    const naturalMode = this.tailStart !== null
    if (this.cfg.isR18StageA && !naturalMode) {
      const stageAAppended = this._appendStageASupersetR18({
        basePool: finalCandTurns,
        qStr,
        qTrim,
        nowTs,
        cutoff,
        isAgg,
        isDateLookup,
        isLongPersona,
        activeRecords,
        activeIndex,
        activeFullBigramBm,
        recByTurn,
        recIdxByTurn,
      })
      if (stageAAppended.length > 0) {
        for (const t of stageAAppended) {
          if (!slotOfOut[t]) slotOfOut[t] = 'stageAR18'
        }
        finalCandTurns = [...finalCandTurns, ...stageAAppended]
      }
    }

    const digestCap = (this.cfg.isR18 && isLongPersona)
      ? 156
      : ((this.cfg.isR16 && isLongPersona)
          ? 196
          : (this.cfg.isR11
              ? (isLongPersona ? 136 : 96)
              : (isLongTwoPassR10
                  ? 140
                  : (this.cfg.isR8 ? (isLongPersona ? 108 : 82) : (this.cfg.isR7 ? (isLongPersona ? 84 : 62) : (isLongPersona ? 120 : 84))))))
    const candLines = finalCandTurns.map((t, candIdx) => {
      const rec = recByTurn.get(t)
      const badges = []
      const role = roleByTurn.get(t)
      if (role) badges.push(role)
      else if (VERSION_UPDATE_RE.test(rec.user || '')) badges.push('后续更新')
      if (rec.privacyGuard) badges.push('保密')
      const badgeStr = badges.length ? `[${badges.join('·')}]` : ''
      if (isShortSinglePassR10) {
        // Short board single-pass: render complete untruncated turns (cap=260c).
        const fullU = inlineDateHintsV2((rec.user || '').replace(/\s+/g, ' ').trim(), rec.createdAt, { short: false, bareLunarChu: true })
        const fullA = rec.assistant
          ? inlineDateHintsV2(rec.assistant.replace(/\s+/g, ' ').trim(), rec.createdAt, { short: false, bareLunarChu: true })
          : ''
        const body = fullA
          ? safeSliceNoMidDigit(`用户：${fullU} / ${COMPANION}：${fullA}`, 260)
          : safeSliceNoMidDigit(`用户：${fullU}`, 260)
        return `[#${t} ${ymdWithWeek(rec.createdAt)}]${badgeStr} ${body}`
      }
      let srcForDigest = rec.text
      if (this.cfg.isR8) {
        const cleanAsst = (rec.assistant || '').replace(/\s+/g, ' ').trim()
        const needAsstDigest = Boolean(
          cleanAsst && (
            standingRuleTurnSet.has(t) ||
            ASST_PROMISE_RE.test(cleanAsst) ||
            /\d|[一二三四五六七八九十百千万两半]/.test(cleanAsst) ||
            (rec.user || '').length < 38
          ),
        )
        srcForDigest = needAsstDigest
          ? `用户：${rec.user || ''}\n我：${safeSliceNoMidDigit(cleanAsst, 46)}`
          : `用户：${rec.user || ''}`
      } else if (this.cfg.isR7 && rec.user && rec.user.length >= 20 && !standingRuleTurnSet.has(t)) {
        srcForDigest = `用户：${rec.user}`
      }
      let turnFocusTerms = qTerms
      const useRescueR10 = isLongTwoPassR10 || Boolean(this.cfg.isR11)
      const rescueHints = useRescueR10 ? rescueHintByTurn?.get(t) : null
      if (rescueHints && rescueHints.size > 0) {
        turnFocusTerms = new Map(qTerms)
        for (const h of rescueHints) turnFocusTerms.set(h, Math.max(turnFocusTerms.get(h) || 0, 4.5))
      }
      const isTailCandR19 = Boolean(this.cfg.isR19 && candIdx >= 18)
      const effDigestCap = isTailCandR19
        ? (isLongPersona ? 128 : 56)
        : digestCap
      const snip = focusTurnSnippet(srcForDigest, effDigestCap, turnFocusTerms, rec.createdAt, {
        compactShort: true,
        bareLunarChu: true,
        multiAnchor: true,
        disableHeadBiasOnMatch: useRescueR10,
        preserveLetterTail: Boolean(this.cfg.isR16 && isLongPersona && !isTailCandR19),
        deadlineForward: Boolean(this.cfg.isR17),
      })
      const dtStr = this.cfg.isR7 ? ymdStr(rec.createdAt) : ymdWithWeek(rec.createdAt)
      return `[#${t} ${dtStr}]${badgeStr} ${snip}`
    })

    const recent2 = activeTurns.slice(Math.max(0, activeTurns.length - 3))
    const recentBrief = recent2.length
      ? '最近对话尾段：' + recent2.map((t) => `[#${t.turn}] 用:${safeSliceNoMidDigit(t.user, 55)}`).join(' / ')
      : ''

    let stage2Prompt
    let stage2Messages
    let stage2Tag = 'r5-pin'
    let stage2MaxTokens = this.cfg.isR8 ? 340 : 180
    let mergedStage3 = false

    const isPureDateLookupR19 = Boolean(
      this.cfg.isR19 &&
      !isAgg &&
      DATE_LOOKUP_QUERY_RE.test(qTrim) &&
      !/(?:为什么|原因|怎么|如何|提醒|约定|保密|能不能)/.test(qTrim),
    )
    const isCasualNoDueR19 = Boolean(
      this.cfg.isR19 &&
      !mainActiveDue &&
      !hasExplicitMainQuestion &&
      qTrim.length <= 60 &&
      !/[?？]/.test(qTrim) &&
      !/(?:什么|哪|谁|几|多少|怎么|咋|吗|呢|能不能|行不行|要不要|帮我|说说|理一理|捋|挑|选|劝|回)/.test(qTrim),
    )
    const useCardSchemaR19 = this.cfg.isR17 && !(this.cfg.isR19 && (isAgg || isPureDateLookupR19 || isCasualNoDueR19))

    const r17SchemaLines = useCardSchemaR19
      ? [
          mainActiveDue
            ? `另外：若候选中有今天（${ymdStr(nowTs)}）确实到期未办完的事项（或明早需今晚提前提醒的约定），将其轮次填入 due_ids，否则填 []。只输出一行JSON：{"ids":[轮次数字,...],"due_ids":[轮次数字,...],"link":"","must":[],"avoid":""}`
            : '只输出一行JSON：{"ids":[轮次数字,...],"due_ids":[],"link":"","must":[],"avoid":""}',
          'link(≤36字)：用户这句话的眼下处境，直接触发了候选中哪件待办/约定/前因（写事件+时间或期限；勿写称呼规矩或假定破例）；与候选无直接关联（纯闲聊/寒暄）必须填""，禁止硬凑。',
          this.cfg.isR19
            ? 'must(≤3条，每条≤22字，须是所选核心事件原文已有的确定事实词句)：回应该事件时除主事实外须一并说到的同事件配套信息（谁说的/对象/数字/起因/前后改过的原说法与新变化/期限相对说法；严禁写入[保密]敏感数字或未触发的条件门槛；人名店名独立写勿连拼）。'
            : (this.cfg.isR18
                ? 'must(≤3条，每条≤22字，须是所选核心事件原文已有的确定事实词句)：回应该事件时除主事实外必须一并说到的同事件配套信息（谁说的/对象/数字/起因/前后改过的原说法与新变化/期限的相对说法；未触发的条件门槛勿填）。'
                : 'must(≤4条，每条≤22字，须是候选原文已有的词句)：回应该事件时除主事实外必须一并说到的同事件次要信息（谁说的/对象/数字/条件/起因/例外/期限的相对说法；若有如果/万一/前提等条件词须保留）。'),
          'avoid(≤18字)：该事件原文没写、回应时不得补的细节类别（价格/具体日期/他人反应/后续结果…），无则""。',
        ]
      : null

    const ruleAuditClauseR19 = this.cfg.isR19
      ? '核对互动约定的生效时段与原文明确写明的例外前提（原文未写例外则严禁自行假定破例）及是否已到期解除'
      : '核对互动约定的触发条件、例外条款如本人先提/提前报备及是否已到期解除'

    if (this.cfg.isR11) {
      stage2Tag = 'r11-pin'
      stage2MaxTokens = 120
      stage2Prompt = [
        `当前时间：${clockContextLine(nowTs, { withLunar: true })}`,
        recentBrief,
        `用户当前消息：${qStr}`,
        aggTallyHint ? `【时间线汇总线索】${aggTallyHint}` : '',
        '以下是候选历史轮次摘要（均发生在当前时间之前）：',
        candLines.join('\n'),
        `请选出准确回答或回应当前消息真正需要的历史轮次编号（保留同一事件的完整起因+最新进展/更正+紧邻条件细节；${ruleAuditClauseR19}；若问汇总统计/几次/几笔/哪几本/最值则选齐全部符合条件的轮次最多14条；普通问题选最核心的3到6条，排除同名或无关干扰项；若候选中有[互动约定]或[保密]与当前语境相关也一并选入）。`,
        ...(r17SchemaLines || [
          mainActiveDue
            ? `另外：若候选中有今天（${ymdStr(nowTs)}）确实到期未办完的事项（或明早需今晚提前提醒的约定），将其轮次填入 due_ids，否则填 []。只输出一行JSON：{"ids":[轮次数字,...],"due_ids":[轮次数字,...]}`
            : '只输出一行JSON：{"ids":[轮次数字,...],"due_ids":[]}',
        ]),
      ].filter(Boolean).join('\n')
      stage2Messages = [
        { role: 'system', content: '你是精准记忆轮次筛选器。迅速比对候选轮次，直接输出紧凑JSON，无需冗长推演。' },
        { role: 'user', content: stage2Prompt },
      ]
    } else if (isShortSinglePassR10) {
      mergedStage3 = true
      stage2Tag = 'r10-short-verify'
      stage2MaxTokens = 260
      stage2Prompt = [
        `当前时间：${clockContextLine(nowTs, { withLunar: true })}`,
        recentBrief,
        `用户当前消息：${qStr}`,
        aggTallyHint ? `【时间线汇总线索】${aggTallyHint}` : '',
        '以下是候选历史轮次完整原文（均发生在当前时间之前）：',
        candLines.join('\n'),
        '请通读原文，按顺序输出一行合法JSON（4个核实槽位仅在严格触发时填写，未触发必须填""）：',
        '1. "audit"(<=100字内部推演，不入提示词)：核对日期差/期限是否已过、提问前提真伪、计划预计vs已实际办妥、当前时段称呼/保密/例外条款与多轮汇总。',
        '2. "keep_ids"：选出准确回应最关键的2至7条轮次（汇总题选齐全部相关轮次最多12条；同一事件保留起因+最新更正+紧邻补充）。',
        mainActiveDue
          ? `3. "due_ids"：仅填入今天（${ymdStr(nowTs)}）确实到期未办的今日事项轮次（或明早需今晚提前提醒的约定），无则填[]。`
          : '3. "due_ids"：填[]。',
        '4. "premise_fix"：仅当提问中数字/日期/次数/状态与原文矛盾时填“纠偏：原文实为X而非Y”（禁带#轮次号），无矛盾必须填""。',
        '5. "date_calc"：仅当提问问及日期/几号/星期，或涉及N天期限/药期是否已届满时填精确日期星期（含原文节前/节后相对说法）或已过/剩余天数结论（纯农历生日仅留农历月日禁推公历），否则必须填""。',
        '6. "plan_or_rule"：若所问事件/提交/维修/安排在原文中仅记录为计划/预计/预约/待处理状态，且其后（当前时间前）无任何实际结果记录，必须填1句“原文只记录了计划/当时状态，之后实际结果未记录”，严禁写成已按计划日办完、严禁断言至今仍未办好/未修好、严禁推算之后每期扣款/还款；或当前时段触发特定称呼/保密/禁聊/门槛约定时填1句边界提示；否则填""。',
        '7. "agg_tally"：仅当汇总统计/排序/第几样题时按时间顺序列出各次核心项与数额，否则填""。',
        '输出格式：{"audit":"...","keep_ids":[...],"due_ids":[...],"premise_fix":"","date_calc":"","plan_or_rule":"","agg_tally":""}',
      ].filter(Boolean).join('\n')
      stage2Messages = [
        { role: 'system', content: '你是全文记忆筛选与结构化核验器。先在audit完成核验，再输出keep_ids/due_ids和4个条件槽位（未触发必须填""）。仅输出一行合法JSON。' },
        { role: 'user', content: stage2Prompt },
      ]
    } else if (isLongTwoPassR10) {
      stage2Tag = 'r10-long-pin'
      stage2MaxTokens = 120
      stage2Prompt = [
        `当前时间：${clockContextLine(nowTs, { withLunar: true })}`,
        recentBrief,
        `用户当前消息：${qStr}`,
        aggTallyHint ? `【时间线汇总线索】${aggTallyHint}` : '',
        '以下是候选历史轮次摘要（均发生在当前时间之前）：',
        candLines.join('\n'),
        '请快速筛选出下游全文核验器需要精读的历史轮次编号：',
        '1. "check"(<=50字)：简明锁定核心事件、可能更正/进展、相关互动约定或保密轮次。',
        '2. "ids"：选出最相关的3至7条轮次（汇总/排序题选齐全部相关轮次最多12条；同一事件保留起因+最新更新+紧邻补充；有相关[互动约定]/[保密]一并选入）。',
        mainActiveDue
          ? `3. "due_ids"：仅填入今天（${ymdStr(nowTs)}）确实到期未办的今日事项轮次（或明早需今晚提前提醒的约定），无则填[]。`
          : '3. "due_ids"：填[]。',
        '只输出一行合法JSON：{"check":"...","ids":[...],"due_ids":[...]}',
      ].filter(Boolean).join('\n')
      stage2Messages = [
        { role: 'system', content: '你是精准记忆轮次初筛器。迅速比对候选摘要，直接输出紧凑JSON（无需生成摘要要点）。' },
        { role: 'user', content: stage2Prompt },
      ]
    } else if (this.cfg.isR8) {
      stage2Prompt = [
        `当前时间：${clockContextLine(nowTs, { withLunar: true })}`,
        recentBrief,
        `用户当前消息：${qStr}`,
        aggTallyHint ? `【时间线汇总线索】${aggTallyHint}` : '',
        `以下是候选历史轮次摘要（均发生在当前时间之前）：`,
        candLines.join('\n'),
        '请按顺序完成JSON各字段：',
        '1. "check"(<=70字内部演算)：①核对【当前时间】与候选轮次日期的精确天数差、期限是否已届满、目标事件公历日期与星期（区分“说话记录日”与“目标事件日”，纯农历生日只留农历月日禁推公历或年份）；②逐项比对用户话中数字/日期/次数/假设是否与记录矛盾；③区分“仅计划/预计/想买（无后续确认）”与“已实际发生/已办妥”；④核对当前时段（上班/午休/下班/周末）及互动约定的称呼、触发门槛（如连续N天）与例外条款（如本人先提/公开）。',
        '2. "ids"：选出最核心的2至5条历史轮次（汇总/排序题选齐全部相关轮次最多12条；同一事件保留起因+最新更正/结果+紧邻补充）。',
        mainActiveDue
          ? `3. "due_ids"：仅填入今天（${ymdStr(nowTs)}）确实到期未办的全天备忘或当前时段前未过期的今日事项轮次（或明早需今晚提前提醒的约定），无则填[]。`
          : '3. "due_ids"：填[]。',
        '4. "points"(1至3条，总长<=180字，只写所选轮次有据可查的事实，禁带#轮次号)：①若有前提错误先写明“纠偏：记忆实为X而非Y”；若有前后更正写明最新结论（问及变化或纠错时点明旧版作废）；汇总题按时间顺序列出各次事项与结果；②写全关键人名（含谁批复/谁同行）、精确数字/金额/时长、双方不同说法的各自人名与结论、生效中的称呼与例外条件；③标明边界：“某计划/快递/结果尚无后续记录须直说未知，勿断言已发生或编造未提细节；未问日期勿报聊天记录日期”。',
        '输出格式：{"check":"...","ids":[...],"due_ids":[...],"points":["..."]}',
      ].filter(Boolean).join('\n')
      stage2Messages = [
        { role: 'system', content: '你是记忆核实与筛选器。先在check字段完成时间加减、前提比对、计划vs已办、约定生效条件核验，再选出ids/due_ids并生成1至3条精炼points供下游无思考模型直接作答。仅输出一行合法JSON。' },
        { role: 'user', content: stage2Prompt },
      ]
    } else {
      stage2Prompt = [
        `当前时间：${clockContextLine(nowTs, { withLunar: Boolean(this.cfg.isR7) })}`,
        recentBrief,
        `用户当前消息：${qStr}`,
        aggTallyHint ? `【时间线汇总线索】${aggTallyHint}` : '',
        `以下是候选历史轮次摘要（均发生在当前时间之前）：`,
        candLines.join('\n'),
        this.cfg.isR7
          ? `请选出准确回答或回应当前消息真正需要的历史轮次编号（保留同一事件的完整起因+最新进展/更正+紧邻条件细节；${ruleAuditClauseR19}；若问汇总统计/几次/几笔/哪几本/最值则选齐全部符合条件的轮次最多14条；普通问题选最核心的3到7条，排除同名或无关干扰项；若候选中有[互动约定]或[保密]与当前语境相关也一并选入）。`
          : (this.cfg.isR6
              ? `请选出准确回答或回应当前消息真正需要的历史轮次编号（保留同一事件的完整起因+最新进展/更正+紧邻条件细节；核对互动约定的触发条件、例外条款如本人先提/提前报备及是否已到期解除；若问汇总统计/几次/几笔/哪几本/最值则选齐全部符合条件的轮次最多12条；普通问题选最核心的3到7条，排除同名或无关干扰项；若候选中有[互动约定]或[保密]与当前语境相关也一并选入）。`
              : `请选出准确回答或回应当前消息真正需要的历史轮次编号（保留同一事件的完整起因+最新进展/更正+紧邻条件细节；若问汇总统计/几次/几笔/哪几本则选齐全部符合条件的轮次最多12条；普通问题选最核心的3到7条，排除同名或无关干扰项；若候选中有[互动约定]或[保密]与当前语境相关也一并选入）。`),
        ...(r17SchemaLines || [
          mainActiveDue
            ? `另外：若候选中有今天（${ymdStr(nowTs)}）确实到期未办完的事项（或明早需今晚提前提醒的约定），将其轮次填入 due_ids，否则填 []。只输出一行JSON：{"ids":[轮次数字,...],"due_ids":[轮次数字,...]}`
            : `只输出一行JSON：{"ids":[轮次数字,...],"due_ids":[]}`,
        ]),
      ].filter(Boolean).join('\n')
      stage2Messages = this.cfg.isR6
        ? [
            { role: 'system', content: '你是精准记忆轮次筛选器。迅速比对候选轮次，直接输出紧凑JSON，无需冗长推演。' },
            { role: 'user', content: stage2Prompt },
          ]
        : [{ role: 'user', content: stage2Prompt }]
    }

    if (useCardSchemaR19) stage2MaxTokens = isAgg ? 220 : (this.cfg.isR19 ? 170 : 200)
    else if (this.cfg.isR14) stage2MaxTokens = (this.cfg.isR14_1 && isAgg) ? 120 : 96
    return {
      candidateTurns: finalCandTurns,
      presliceTurns: presliceTurnsOut,
      slotOf: slotOfOut,
      baseCandidateTurns: baseCands,
      aggTallyHint,
      stage2Messages,
      stage2Tag,
      stage2MaxTokens,
      mergedStage3,
      isAgg,
      isPremise,
      asksTodaySchedule,
      hasExplicitMainQuestion,
      mainActiveDue,
      dueTurnMap,
      standingRuleTurnSet,
      compRoleMap,
      qTerms,
    }
  }

  _buildNatClustersR5({
    qStr,
    qTrim,
    nowTs,
    cutoff,
    liveScriptStep,
    activeRecords,
    activeTurns,
    activeIndex,
    activeCleanBm,
    activeClauseBm,
    activeClauseRecIdx,
    aliasTable,
    isLongPersona,
    expandedQueries = [],
  }) {
    const convTurns = this.tailStart !== null
      ? this.turns.slice(this.tailStart).filter((t) => t.turn <= cutoff)
      : activeTurns.slice(-2).filter((t) => (nowTs - (parseEventTimestamp(t.time) || 0)) <= 30 * 60 * 1000)

    const activeAskRe = /记得|印象|上次|上回|之前|以前|先前|那次|那回|当时|来着|哪个|哪家|哪天|哪儿|哪里|啥口味|什么牌子|多少钱|姓啥|叫啥|怎么回事|咋回事|怎么了|为什么|为啥|往下续|往下编|接着编|接着讲|续上|续一段|起个头|怎么起头|故事|老地方|老样子|想自己做|下锅|发.*照片|晒照|帮我|替我|给我(?:推|挑|定|写|拟|参谋|出)|推荐|菜单|菜谱|做饭|露一手|参谋|该买点啥|拟一句|回群里|写一句|要不要|回去一趟|回趟|生日|蛋糕|手续|来我家吃饭|开不开|行不行|能不能|是不是|对不对|算不算|有没(?:有)?|会不会|咋办|怎么办|[？?]/
    const hasActionOrAsk = activeAskRe.test(qTrim)
    const convHasAsk = convTurns.some((t) => activeAskRe.test(t.user))
    const convText = convTurns.slice(-3).map((t) => t.user).join(' ')
    const convEntCarry = convTurns.length ? extractTurnCleanEntitiesR5(convText).join(' ') : ''
    const standingQueryCtx = convText ? `${qStr} ${convText}` : qStr

    const asksTodaySchedule = /今天.{0,8}(?:有啥|有什么|啥安排|什么事|忙啥|备忘|提醒|忘了|记着)|待办/.test(qTrim)
    const isFreshCheckinCue = new RegExp(String.raw`(?:早啊|早呀|早上好|${r14ReEsc(COMPANION)}[，, ]*早|晚上好|起来|起床|刚醒|闹钟|出门|到单位|到工作室|到公司|下班|刚到家|吃完饭|泡了?杯|倒杯.*水|没什么事|没啥人|缓过来了|缓一缓|喘口气|准备睡|打算.*睡|看会儿.*睡|歇一?会儿)`).test(qTrim)
    const hasBystanderBeside = /(?:在旁边|坐[在]?旁边|就在身边|当着.{1,6}的面)/.test(qTrim)
    const isSnoozeCountdown = /(?:再趴|再眯|再睡|再赖).{0,6}(?:一会儿|几分钟|两分钟)/.test(qTrim)
    const isPhysicalDiscomfort = this.cfg.isR19
      ? /(?:不能大口吃|脸.*肿|发烧|牙疼|胃疼|胃痛|头疼得?|头晕|发晕|眼酸|眼睛.*(?:酸|涩|干|疼)|发涩|恶心|反胃|疼得睡不着|刚拔完|伤口)/.test(qTrim)
      : /(?:不能大口吃|脸.*肿|发烧|牙疼|胃疼|头疼得|疼得睡不着|刚拔完|伤口)/.test(qTrim)
    const isAcuteHungerR18 = Boolean(this.cfg.isR18Nat && /(?:饿得|快饿扁|饿死)/.test(qTrim))
    const isNatUpsetR7 = this.cfg.isR7 && UPSET_VENT_R7_RE.test(qTrim) && !asksTodaySchedule
    const isMidTopicConv = convTurns.length >= 1 && !isFreshCheckinCue && (
      convHasAsk ||
      convTurns.some((t) => /叹气|难受|委屈|烦死|吵架/.test(t.user))
    )
    const suppressNatDue = !asksTodaySchedule && (hasActionOrAsk || qTrim.length >= 60 || Number(liveScriptStep) >= 1 || hasBystanderBeside || isSnoozeCountdown || isPhysicalDiscomfort || isAcuteHungerR18 || isNatUpsetR7 || isMidTopicConv)
    const rawDueItems = this._scanDueToday(nowTs, cutoff, activeIndex, activeRecords, false, { isNatural: true, aliasTable })
    const dueItems = suppressNatDue ? [] : rawDueItems
    const standingItems = this._scanStandingRules(standingQueryCtx, nowTs, cutoff, false)
    const concernItems = this._scanOpenConcerns(qTrim, nowTs, cutoff, false)

    // Group dueItems (+ standing/concern) into D1..D4 clusters
    const clusters = []
    const standingClusters = []
    const byParent = new Map()
    for (const d of dueItems) {
      const pTurn = d.parentTurn || d.rec.turn
      if (!byParent.has(pTurn)) byParent.set(pTurn, [])
      byParent.get(pTurn).push(d)
    }
    const recIdxByIdQuick = new Map(activeRecords.map((r, i) => [r.id, i]))
    // Co-attach recent 10-day meal/arrangement detail turn for the same person when a due item mentions treating someone
    for (const [, dGroup] of byParent.entries()) {
      const head = dGroup[0]
      const turnList = dGroup.map((x) => x.rec.turn)
      const headU = head.rec.user || ''
      let treatM = headU.match(/请(老[\u4e00-\u9fff]|小[\u4e00-\u9fff]|[\u4e00-\u9fff]{1,2}(?:姐|哥))/)
      if (!treatM && this.cfg.isR6 && /(?:请[他她]|请客|聚餐|吃饭|吃.{0,4}(?:烫|锅|烤|面|菜|串))/.test(headU)) {
        const hIdx = recIdxByIdQuick.get(head.rec.id)
        if (hIdx !== undefined && hIdx > 0) {
          const prevR = activeRecords[hIdx - 1]
          if (prevR && Math.abs(head.rec.createdAt - prevR.createdAt) <= 15 * 60 * 1000) {
            treatM = (prevR.user || '').match(/(老[\u4e00-\u9fff]|小[\u4e00-\u9fff]|[\u4e00-\u9fff]{1,2}(?:姐|哥))/)
          }
        }
      }
      if (treatM) {
        const who = treatM[1]
        let fallbackShortCr = null
        for (let i = activeRecords.length - 1; i >= 0; i -= 1) {
          const cr = activeRecords[i]
          if (cr.turn > cutoff || turnList.includes(cr.turn)) continue
          if (this.cfg.isR6 && (cr.user || '').length > 200) continue
          if (Math.abs(head.rec.createdAt - cr.createdAt) > 10 * DAY) continue
          const cu = cr.user || ''
          const cuTrim = cu.trim()
          if (this.cfg.isR18Nat && cuTrim.length <= 14 && /(?:没|吗|[？?])$/.test(cuTrim)) continue
          let whoHere = cu.includes(who)
          if (!whoHere && this.cfg.isR6 && i > 0) {
            if (this.cfg.isR18Nat) {
              for (let k = i - 1; k >= Math.max(0, i - 6); k -= 1) {
                if (Math.abs(cr.createdAt - activeRecords[k].createdAt) > 15 * 60 * 1000) break
                const ku = activeRecords[k].user || ''
                if (ku.includes(who)) {
                  whoHere = true
                  break
                }
                const kEnts = extractTurnCleanEntitiesR5(ku)
                if (kEnts.some((en) => en !== who)) break
              }
            } else if ((activeRecords[i - 1].user || '').includes(who) && Math.abs(cr.createdAt - activeRecords[i - 1].createdAt) <= 15 * 60 * 1000) {
              whoHere = true
            }
          }
          if (!whoHere) continue
          const mealOk = this.cfg.isR6
            ? /(?:吃|喝|火锅|烤|面|菜|烫|串|奶茶|一人.*\d|\d+.*块|一人.*[一二三四五六七八九十百]|顿饭|聚餐)/.test(cu)
            : (SALIENT_FACT_CLAUSE_RE.test(cu) || /(?:请.*吃|请客|一人|顿饭|聚餐|吃饭|喝一杯)/.test(cu))
          if (!mealOk) continue
          if (this.cfg.isR6 && head.targetYmd) {
            const cSpoken = ymdStr(cr.createdAt)
            const cDates = resolveAllDates(cu, cr.createdAt, { bareLunarChu: true, deadlineForward: false })
              .filter((d) => !d.negated && d.ruleKind !== 'today' && d.ruleKind !== 'past_offset' && d.ymd !== cSpoken)
            if (cDates.length && !cDates.some((d) => d.ymd === head.targetYmd)) continue
          }
          if (this.cfg.isR18Nat && cuTrim.length < 6) {
            if (!fallbackShortCr) fallbackShortCr = cr
            continue
          }
          turnList.push(cr.turn)
          dGroup.push({ rec: cr, reason: '约定明细', isPrimary: false })
          fallbackShortCr = null
          break
        }
        if (fallbackShortCr && !turnList.includes(fallbackShortCr.turn)) {
          turnList.push(fallbackShortCr.turn)
          dGroup.push({ rec: fallbackShortCr, reason: '约定明细', isPrimary: false })
        }
      }
      if (this.cfg.isR7 && dGroup.length > 1) {
        dGroup.sort((a, b) => a.rec.turn - b.rec.turn)
      }
      clusters.push({
        cid: `D${clusters.length + 1}`,
        kind: 'due',
        reason: head.reason,
        priority: head.priority || 0,
        targetYmd: head.targetYmd || '',
        isEve: Boolean(head.isEve),
        turns: dGroup.map((x) => x.rec.turn),
        recs: dGroup.map((x) => x.rec),
        focusTerms: head.focusTerms,
      })
    }
    let srSeq = 1
    for (const sr of standingItems) {
      if (sr.turn <= cutoff && !clusters.some((c) => c.turns.includes(sr.turn))) {
        const srCluster = {
          cid: `M_SR${srSeq}`,
          kind: 'mem',
          isStandingRule: true,
          reason: '双方互动约定',
          turns: [sr.turn],
          recs: [sr],
          tags: ['双方互动约定'],
        }
        srSeq += 1
        clusters.push(srCluster)
        standingClusters.push(srCluster)
      }
    }
    let mSeq = 1
    for (const oc of concernItems) {
      if (oc.turn <= cutoff && !clusters.some((c) => c.turns.includes(oc.turn))) {
        clusters.push({
          cid: this.cfg.isR6 ? `M${mSeq}` : `M_OC${clusters.length + 1}`,
          kind: 'mem',
          reason: '前几天悬着未出结果的事',
          turns: [oc.turn],
          recs: [oc],
          tags: ['前几天悬着未出结果的事'],
        })
        if (this.cfg.isR6) mSeq += 1
      }
    }

    // Build wide lexical + Clause-MaxP + Stage-1 expanded candidate clusters M1..M13
    const expText = (expandedQueries || []).join(' ')
    let fullQ
    if (this.cfg.isR7) {
      const isEllipticalTurn = qTrim.length <= 46 || /^(?:那|这|还有|那她|那他|那就|一会儿|要是|如果|你帮我|帮我|替我|冰箱|家里|手头)/.test(qTrim)
      const convBriefForQ = isEllipticalTurn
        ? convTurns.slice(-2).map((t) => (t.user || '').replace(new RegExp(String.raw`${r14ReEsc(COMPANION)}[，, ]*见信如晤[—\-—\s]*`, 'g'), '').slice(0, 75)).join(' ')
        : ''
      fullQ = [qStr, convEntCarry, convBriefForQ, expText].filter(Boolean).join(' ')
    } else {
      fullQ = [qStr, convEntCarry, (qTrim.length <= 80 ? convText : ''), expText].filter(Boolean).join(' ')
    }
    const dynAliases = expandScopeAliases(fullQ, aliasTable)
    const compExtra = expandCompanionQuery(standingQueryCtx, true)
    const extraTerms = [expandAliases(fullQ, this.aliasGroups), dynAliases, compExtra].filter(Boolean).join(' ')

    const recallPool = search(activeIndex, activeRecords, fullQ, {
      limit: 60,
      minScore: 1.3,
      minHits: 1,
      aliasTerms: extraTerms,
      now: nowTs,
    }).filter((h) => h.rec.turn <= cutoff)
    const cleanQueryText = `${fullQ} ${dynAliases} ${compExtra}`
    const bmMain = activeCleanBm.top(cleanQueryText, 64).filter((x) => activeRecords[x.idx]?.turn <= cutoff)
    const lists = [
      { ids: bmMain.map((x) => activeRecords[x.idx].id), weight: 1.08 },
      { ids: recallPool.map((h) => h.rec.id), weight: 1.00 },
    ]
    if (activeClauseBm.dl.length > 0) {
      const clHits = activeClauseBm.top(cleanQueryText, 48)
      const bestClause = new Map()
      for (const ch of clHits) {
        const ri = activeClauseRecIdx[ch.idx]
        const rObj = activeRecords[ri]
        if (!rObj || rObj.turn > cutoff) continue
        if (ch.score > (bestClause.get(rObj.id) || 0)) bestClause.set(rObj.id, ch.score)
      }
      if (bestClause.size) {
        lists.push({
          ids: [...bestClause.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([id]) => id),
          weight: 0.98,
        })
      }
    }
    for (const eq of (expandedQueries || []).slice(0, 3)) {
      const eqClean = String(eq || '').trim()
      if (eqClean.length >= 2) {
        const bmEq = activeCleanBm.top(`${eqClean} ${expandScopeAliases(eqClean, aliasTable)}`, 28).filter((x) => activeRecords[x.idx]?.turn <= cutoff)
        if (bmEq.length) lists.push({ ids: bmEq.map((x) => activeRecords[x.idx].id), weight: 0.92 })
      }
    }

    const recById = new Map(activeRecords.map((r) => [r.id, r]))
    const recIdxById = new Map(activeRecords.map((r, i) => [r.id, i]))
    const fusedHits = rrfFuseLists(lists, 46).slice(0, 56).map(({ id, rrf }) => {
      const rec = recById.get(id)
      let sc = rrf * 650
      if (RECENT_EPISODE_QUERY_RE.test(qTrim) && rec) {
        const ageDays = Math.max(0, nowTs - (rec.createdAt || nowTs)) / DAY
        if (ageDays <= 7) sc *= 1.6
        else if (ageDays <= 21) sc *= 1.3
      }
      return { rec, score: sc }
    }).filter((h) => h.rec && h.rec.turn <= cutoff)

    const isConflictAsk = this.cfg.isR7
      ? /两个(?:日子|时间|说法|版本)|俩(?:版本|说法)|对不上|记岔|到底是.*还是|到底算.*还是|算不算.*戒|到底有没有/.test(qTrim)
      : /两个(?:日子|时间|说法|版本)|俩(?:版本|说法)|对不上|记岔|到底是.*还是/.test(qTrim)
    const mmrHits = diversify(fusedHits, {
      limit: 14,
      lambda: isConflictAsk ? 0.93 : 0.89,
      gramsIndex: activeIndex.baseGrams || activeIndex.grams,
    })

    const hasNeighborStopGuard = (rec) => {
      if (rec.stopGuard) return true
      const rIdx = recIdxById.get(rec.id)
      if (rIdx !== undefined && rIdx + 1 < activeRecords.length) {
        const nr = activeRecords[rIdx + 1]
        if (nr && nr.turn <= cutoff && (nr.createdAt - rec.createdAt) <= 30 * 60 * 1000 && nr.stopGuard) return true
      }
      return false
    }

    const activeTopicGrams = queryGrams(`${qStr} ${convText}`)
    const intraPoolRepeatedIds = (hasActionOrAsk || isConflictAsk)
      ? new Set()
      : this._buildIntraPoolRepeatedAsstSet(mmrHits, activeIndex, activeTopicGrams)

    const candidateRecs = [...mmrHits.map((h) => h.rec)]
    const natComps = this._pullBidirectionalEpisodeCompanions(mmrHits.slice(0, 6), activeIndex, activeRecords, cutoff, false, { maxCompanions: 4 })
    for (const c of natComps) candidateRecs.push(c.rec)

    // Dual-pole conflict and habit co-retrieval.
    if (this.cfg.isR7) {
      if (isConflictAsk) {
        const poleM = qTrim.match(/到底(?:是|算|有)?([^\s，,。！？；]{1,8}?)还是([^\s，,。！？；]{1,8}?)(?:来着|呀|啊|呢|[？?]|$)/)
        if (poleM) {
          const topicTerms = []
          for (const [g] of queryGrams(qStr)) {
            if (g.length >= 2 && !BOILERPLATE_GRAM_RE.test(g) && idfOf(activeIndex, g) >= 2.6) {
              if (!poleM[1].includes(g) && !poleM[2].includes(g)) topicTerms.push(g)
            }
          }
          const topicStr = topicTerms.slice(0, 5).join(' ')
          for (const pole of [poleM[1], poleM[2]]) {
            const pHits = activeCleanBm.top(`${topicStr} ${pole}`, 8)
            for (const ph of pHits) {
              const pr = activeRecords[ph.idx]
              if (pr && pr.turn <= cutoff && (pr.text || '').includes(pole)) {
                candidateRecs.unshift(pr)
                break
              }
            }
          }
          if (topicStr) {
            for (const th of activeCleanBm.top(topicStr, 14)) {
              const tr = activeRecords[th.idx]
              if (tr && tr.turn <= cutoff && (tr.stopGuard || /是不是为了/.test(tr.assistant || ''))) {
                candidateRecs.unshift(tr)
                break
              }
            }
          }
        }
      }
      if (/(?:戒.{0,4}(?:了|没|掉)|算不算.*戒|到底.*戒)/.test(qTrim)) {
        const habitStems = []
        for (const [g] of queryGrams(qStr)) {
          if (g.length >= 2 && !BOILERPLATE_GRAM_RE.test(g) && !/^(?:到底|算不|不算|没有|自己)$/.test(g) && idfOf(activeIndex, g) >= 2.2) {
            habitStems.push(g)
          }
        }
        const stemStr = habitStems.slice(0, 3).join(' ')
        for (const poleTerms of ['戒 不碰 断了 忍住', '一杯 一口 还是 偶尔 节制']) {
          const hHits = activeCleanBm.top(`${stemStr} ${poleTerms}`.trim(), 6)
            .map((x) => activeRecords[x.idx])
            .filter((r) => r && r.turn <= cutoff)
            .sort((a, b) => b.turn - a.turn)
          if (hHits.length) candidateRecs.unshift(hHits[0])
        }
      }
      // Self-birthday lookup when user asks about own birthday with no third-party name/kin.
      if (this.cfg.isR9 && !this.cfg.isR11 && (this.cfg.isR10 ? /(?:我(?:的)?生日|生日填|填.*表.*生日|写生日.*哪)/ : /生日/).test(qStr)) {
        const hasThirdParty = /(?:我爸|我妈|我姐|我哥|我弟|我妹|爸|妈|姥姥|奶奶|外婆|外公|爷爷)/.test(qStr) || extractTurnCleanEntitiesR5(qStr).length > 0
        if (!hasThirdParty) {
          let sbAdded = 0
          for (let i = activeRecords.length - 1; i >= 0 && sbAdded < 2; i -= 1) {
            const br = activeRecords[i]
            if (br.turn <= cutoff && /(?:我生日|我的生日|生日是|表.*生日|改回.*\d{1,2}[-月]\d{1,2})/.test(br.user || '')) {
              candidateRecs.unshift(br)
              sbAdded += 1
            }
          }
        }
      }
    }

    // Deterministic co-retrievals for dates, visits, preferences, and privacy.
    if (this.cfg.isR7) {
      if (/(?:我.{0,8}生日|生日.{0,10}(?:哪天|几号|记混|记岔|写哪个)|填.*表.*生日)/.test(standingQueryCtx)) {
        const bdayCands = activeCleanBm.top('生日 阳历 阴历 农历 公历 家里就我按 年年过 搞错了 改回', 20)
          .map((bh) => activeRecords[bh.idx])
          .filter((br) => br && br.turn <= cutoff && /(?:我(?:的)?生日|我是(?:阳历|阴历|农历)\s*\d|家里就我按(?:阳历|阴历|农历)过|年年过(?:阳历|阴历|农历)|生日.*改回)/.test(br.user || ''))
          .sort((a, b) => b.turn - a.turn)
        for (const br of bdayCands.slice(0, 2).reverse()) candidateRecs.unshift(br)
      }
    } else if (candidateRecs.some((r) => CORRECTION_TAG_RE.test(r.user || '') || /(?:录成|写成|改回)/.test(r.user || '')) && /生日|填.*表|写哪个|几号|哪天/.test(standingQueryCtx)) {
      for (const bh of activeCleanBm.top('我生日 阳历 阴历 四月 几月几号 改回', 16)) {
        const br = activeRecords[bh.idx]
        if (br && br.turn <= cutoff && /(?:我生日|我的生日|年年过阳历|改回.*\d)/.test(br.user || '')) candidateRecs.unshift(br)
      }
    }
    if (/回趟?家|回去一趟|回老家|回趟?(?:爸妈|父母)|回爸妈那|爸妈那边/.test(standingQueryCtx)) {
      for (let i = activeRecords.length - 1; i >= 0 && (nowTs - activeRecords[i].createdAt) <= 65 * DAY; i -= 1) {
        const kr = activeRecords[i]
        if (kr.turn <= cutoff && /(?:留着|回来拿|顺道带|捎)/.test(kr.user || '') && /(?:姥姥|奶奶|外婆|外公|爷爷|我妈|我爸)/.test(kr.user || '')) {
          candidateRecs.unshift(kr)
          break
        }
      }
      // Include most recent home-visit record within 65 days.
      if (this.cfg.isR7) {
        for (let i = activeRecords.length - 1; i >= 0 && (nowTs - activeRecords[i].createdAt) <= 65 * DAY; i -= 1) {
          const vr = activeRecords[i]
          if (vr.turn <= cutoff && /(?:回了?趟(?:爸妈家|父母家|老家|家)|去爸妈家|回(?:爸妈|老家)[^。！？\n]{0,16}(?:吃|坐|看))/.test(vr.user || '')) {
            candidateRecs.unshift(vr)
            break
          }
        }
      }
    }
    if (convEntCarry && /菜单|菜谱|做饭|吃饭|露一手|做点/.test(standingQueryCtx)) {
      for (const entName of convEntCarry.split(' ').filter(Boolean)) {
        for (let i = activeRecords.length - 1; i >= 0; i -= 1) {
          const er = activeRecords[i]
          if (er.turn <= cutoff && (er.user || '').includes(entName) && /(?:吃素|爱吃|不吃|忌口|过敏|免麻|免辣|口味)/.test(er.user || '')) {
            candidateRecs.unshift(er)
            break
          }
        }
      }
    }
    if (/照片|挑一张|发过去|发给/.test(standingQueryCtx)) {
      for (let i = activeRecords.length - 1; i >= 0; i -= 1) {
        const pr = activeRecords[i]
        if (pr.turn <= cutoff && pr.privacyGuard && /(?:拍|照片|门牌|图)/.test(pr.user || '')) {
          candidateRecs.unshift(pr)
          break
        }
      }
    }
    // Story revision priority and co-bundling with assistant continuation promises.
    const prebundledStoryClusters = []
    const storyCtxRe = this.cfg.isR18Nat ? /故事|接着编|往下编|往下续|续写|设定|起个头|起头/ : /故事|接着编|往下编|往下续|起个头|起头/
    if (this.cfg.isR6 && storyCtxRe.test(standingQueryCtx)) {
      if (this.cfg.isR18Nat) {
        const storyAnchorHit = mmrHits.find((h) => /故事|接着编|往下编|往下续|续写|设定/.test(h.rec?.text || '')) || mmrHits[0]
        const storySeedText = [
          standingQueryCtx,
          convEntCarry,
          (mmrHits[0]?.rec?.user || '').slice(0, 120),
          (mmrHits[0]?.rec?.assistant || '').slice(0, 80),
          storyAnchorHit && storyAnchorHit !== mmrHits[0]
            ? `${(storyAnchorHit.rec?.user || '').slice(0, 120)} ${(storyAnchorHit.rec?.assistant || '').slice(0, 80)}`
            : '',
        ].filter(Boolean).join(' ')
        const storyEntSet = new Set([
          ...convEntCarry.split(' ').filter(Boolean),
          ...extractTurnCleanEntitiesR5(storySeedText),
        ])
        const recEntFreq = new Map()
        for (let ri = 0; ri < this.records.length; ri += 1) {
          if (this.records[ri].turn > cutoff) continue
          for (const en of (this.recEntities[ri] || [])) {
            if (en && en.length >= 2) recEntFreq.set(en, (recEntFreq.get(en) || 0) + 1)
          }
        }
        for (const [en, cnt] of recEntFreq.entries()) {
          if (cnt >= 2 && storySeedText.includes(en)) storyEntSet.add(en)
        }
        const highStoryGrams = new Map()
        for (const [g] of queryGrams(storySeedText)) {
          if (g.length < 2 || BOILERPLATE_GRAM_RE.test(g) || /^(?:故事|接着|往下|起头|起个|上次|上回|那个|这个|无聊|好久|咱们|负责|一进|进门|下班)$/.test(g)) continue
          const df = activeIndex.df.get(g) || 0
          if (df < 1) continue
          const idf = idfOf(activeIndex, g)
          if (idf >= 2.6 && !storyEntSet.has(g)) {
            if (!highStoryGrams.has(g) || idf > highStoryGrams.get(g).idf) highStoryGrams.set(g, { g, idf, df })
          }
        }
        const entStoryEntries = []
        for (const en of storyEntSet) {
          const idf = idfOf(activeIndex, en)
          if (idf >= 0.7) entStoryEntries.push({ g: en, idf })
        }
        const sortedHigh = [...highStoryGrams.values()]
          .sort((a, b) => (b.df >= 2 ? 1 : 0) - (a.df >= 2 ? 1 : 0) || b.idf - a.idf)
          .slice(0, 10)
        const topStoryEntries = [...sortedHigh, ...entStoryEntries]
        let promiseRec = null
        let revRecHigh = null
        let revRecEnt = null
        if (topStoryEntries.length) {
          for (let i = activeRecords.length - 1; i >= 0; i -= 1) {
            const r = activeRecords[i]
            if (r.turn > cutoff) continue
            const rTxt = r.text || ''
            const matchedHigh = topStoryEntries.some((x) => x.idf >= 2.6 && rTxt.includes(x.g))
            const matchedAny = matchedHigh || topStoryEntries.some((x) => rTxt.includes(x.g))
            if (!matchedAny) continue
            if (!promiseRec && (matchedHigh || /(?:故事|编|写|描写|画面|那段|下回一定.{0,14}补上)/.test(rTxt)) && /(?:下回一定.{0,14}补上|欠着|先不还|回头补)/.test(r.assistant || '')) {
              if (/下回一定.{0,14}补上/.test(r.assistant || '')) promiseRec = r
              else if (!promiseRec) promiseRec = r
            }
            if (/(?:这段重来|上回编的.{0,12}不算|改成)/.test(r.user || '')) {
              if (!revRecHigh && matchedHigh) revRecHigh = r
              if (!revRecEnt) revRecEnt = r
            }
            if (promiseRec && revRecHigh && /下回一定/.test(promiseRec.assistant || '')) break
          }
        }
        const revRec = revRecHigh || revRecEnt
        if (revRec && promiseRec && revRec.turn !== promiseRec.turn) {
          const pairRecs = [revRec, promiseRec].sort((a, b) => a.turn - b.turn)
          prebundledStoryClusters.push({
            recs: pairRecs,
            turns: pairRecs.map((x) => x.turn),
            tags: ['已更正/按最新为准'],
          })
        } else if (revRec) {
          prebundledStoryClusters.push({
            recs: [revRec],
            turns: [revRec.turn],
            tags: ['已更正/按最新为准'],
          })
          if (promiseRec && promiseRec.turn !== revRec.turn) candidateRecs.unshift(promiseRec)
        } else if (promiseRec) {
          candidateRecs.unshift(promiseRec)
        }
      } else if (this.cfg.isR7) {
        const storySeedText = `${qStr} ${(mmrHits[0]?.rec?.user || '').slice(0, 120)}`
        const storyGrams = []
        for (const [g] of queryGrams(storySeedText)) {
          if (g.length >= 2 && !BOILERPLATE_GRAM_RE.test(g) && !/^(?:故事|接着|往下|起头|起个|上次|上回|那个|这个)$/.test(g) && idfOf(activeIndex, g) >= 2.6) {
            storyGrams.push(g)
          }
        }
        const topStoryGrams = storyGrams.slice(0, 8)
        let promiseRec = null
        let revRec = null
        if (topStoryGrams.length) {
          for (let i = activeRecords.length - 1; i >= 0; i -= 1) {
            const r = activeRecords[i]
            if (r.turn > cutoff) continue
            const rTxt = r.text || ''
            if (!topStoryGrams.some((g) => rTxt.includes(g))) continue
            if (!promiseRec && /(?:下回一定.{0,14}补上|欠着|先不还|回头补)/.test(r.assistant || '')) {
              if (/下回一定.{0,14}补上/.test(r.assistant || '')) promiseRec = r
              else if (!promiseRec) promiseRec = r
            }
            if (!revRec && /(?:这段重来|上回编的.{0,12}不算|改成)/.test(r.user || '')) {
              revRec = r
            }
            if (promiseRec && revRec && /下回一定/.test(promiseRec.assistant || '')) break
          }
        }
        if (revRec && promiseRec && revRec.turn !== promiseRec.turn) {
          const pairRecs = [revRec, promiseRec].sort((a, b) => a.turn - b.turn)
          prebundledStoryClusters.push({
            recs: pairRecs,
            turns: pairRecs.map((x) => x.turn),
            tags: ['已更正/按最新为准'],
          })
        } else {
          if (promiseRec) candidateRecs.unshift(promiseRec)
          if (revRec) candidateRecs.unshift(revRec)
        }
      }
      const extraPromise = []
      for (const r of [...candidateRecs]) {
        if (/(?:欠着|先不还|回头补|下回.*补)/.test(r.text || '')) {
          const ri = recIdxById.get(r.id)
          const nr = ri !== undefined ? activeRecords[ri + 1] : null
          if (nr && nr.turn <= cutoff && (nr.createdAt - r.createdAt) >= 0 && (nr.createdAt - r.createdAt) <= 15 * 60 * 1000) {
            extraPromise.push(nr)
          }
        }
      }
      for (const ep of extraPromise) candidateRecs.unshift(ep)
      const revRecs = []
      const otherRecs = []
      for (const r of candidateRecs) {
        if (CORRECTION_TAG_RE.test(r.user || '') || /(?:重来|作废|改回|新版|重新)/.test(r.user || '')) revRecs.push(r)
        else otherRecs.push(r)
      }
      revRecs.sort((a, b) => b.turn - a.turn)
      candidateRecs.length = 0
      candidateRecs.push(...revRecs, ...otherRecs)
    }

    const usedInClusters = new Set()
    for (const c of clusters) for (const t of c.turns) usedInClusters.add(t)
    for (const sc of prebundledStoryClusters) {
      if (sc.turns.some((t) => usedInClusters.has(t))) continue
      for (const t of sc.turns) usedInClusters.add(t)
      clusters.push({
        cid: `M${mSeq}`,
        kind: 'mem',
        turns: sc.turns,
        recs: sc.recs,
        tags: sc.tags,
        stripAsstStopped: false,
      })
      mSeq += 1
    }

    const isNatAdjCounter = (adj) => (
      (adj.user || '').length >= 6 && (
        SALIENT_FACT_CLAUSE_RE.test(adj.text || '') ||
        CORRECTION_TAG_RE.test(adj.user || '') ||
        /^(?:可|但|不过|不对|这段重来|其实|后来|结果|而且|另外|还有)/.test(adj.user || '') ||
        /(?:开着|休息|改回|欠着|补上|招牌|汤色|忌口|吃素|不吃|不碰|免麻|免辣)/.test(adj.text || '')
      )
    )
    const asksMealOrHostAdvice = /(?:推荐|菜单|菜谱|点啥|吃啥|买啥|做点?啥|露一手|忌口|来我家吃饭|请.{1,4}吃|想吃.{0,6}(?:好的|辣的|清淡)|待客|招待)/.test(standingQueryCtx)
    for (const rec of candidateRecs) {
      if (!rec || rec.turn > cutoff || usedInClusters.has(rec.turn)) continue
      if (clusters.filter((x) => x.kind === 'mem').length >= 13) break
      const isStopped = hasNeighborStopGuard(rec)
      if (!isConflictAsk && isStopped && !CORRECTION_TAG_RE.test(rec.user || '') && !/(?:是不是|真正|其实是|改回)/.test(rec.user || '')) {
        continue
      }
      const cTurns = [rec.turn]
      const cRecs = [rec]
      usedInClusters.add(rec.turn)

      const rIdx = recIdxById.get(rec.id)
      // Merge preceding counter-turn within 15 min unless topic-shift or long letter.
      const pr1 = (this.cfg.isR6 && rIdx !== undefined && rIdx > 0) ? activeRecords[rIdx - 1] : null
      const pr1BlockedR7 = this.cfg.isR7 && pr1 && (
        /^(?:对了|说到|另外|还有|顺便|话说)/.test((rec.user || '').trim()) ||
        (rec.user || '').length >= 160 ||
        (pr1.user || '').length >= 160
      )
      if (
        pr1 &&
        !pr1BlockedR7 &&
        pr1.turn <= cutoff &&
        !usedInClusters.has(pr1.turn) &&
        (rec.createdAt - pr1.createdAt) >= 0 &&
        (rec.createdAt - pr1.createdAt) <= 15 * 60 * 1000 &&
        (pr1.user || '').length >= 6 &&
        (CORRECTION_TAG_RE.test(rec.user || '') || /^(?:可|但|不过|不对|这段重来|其实|后来|结果)/.test(rec.user || '') || /(?:开着|休息|改回|欠着|补上|招牌|汤色)/.test(rec.text || ''))
      ) {
        cTurns.unshift(pr1.turn)
        cRecs.unshift(pr1)
        usedInClusters.add(pr1.turn)
      }
      const nr1 = rIdx !== undefined ? activeRecords[rIdx + 1] : null
      let nr1BlockedR7 = false
      if (this.cfg.isR7 && nr1) {
        const longLetterNoCorr = ((rec.user || '').length >= 160 || (nr1.user || '').length >= 160) && !CORRECTION_TAG_RE.test(nr1.user || '')
        let privUnrelated = false
        if (rec.privacyGuard) {
          let sharesRare = false
          for (const [g] of queryGrams(rec.user || '')) {
            if (g.length >= 2 && !BOILERPLATE_GRAM_RE.test(g) && idfOf(activeIndex, g) >= 3.0 && (nr1.text || '').includes(g)) {
              sharesRare = true
              break
            }
          }
          privUnrelated = !sharesRare
        }
        nr1BlockedR7 = longLetterNoCorr || privUnrelated
      }
      if (
        nr1 &&
        !nr1BlockedR7 &&
        nr1.turn <= cutoff &&
        !usedInClusters.has(nr1.turn) &&
        (nr1.createdAt - rec.createdAt) >= 0 &&
        (nr1.createdAt - rec.createdAt) <= (this.cfg.isR6 ? 15 : 10) * 60 * 1000 &&
        (this.cfg.isR6
          ? isNatAdjCounter(nr1)
          : (SALIENT_FACT_CLAUSE_RE.test(nr1.text || '') || /(?:改回|欠着|补上|招牌|汤色|忌口|不吃|不碰|免麻)/.test(nr1.text || '')))
      ) {
        cTurns.push(nr1.turn)
        cRecs.push(nr1)
        usedInClusters.add(nr1.turn)
      }

      const tags = []
      if (rec.privacyGuard) tags.push('私下保密')
      const kinOnlyCompareR7 = this.cfg.isR7 && /(?:姥姥|奶奶|外婆|外公|爷爷)/.test(rec.user || '') && !/我(?:的)?生日|我是(?:阳历|阴历|农历)/.test(rec.user || '') && !/(?:上回记错了|之前记错了|记岔了|更正|纠正|这段重来|改回|改成了?|误录成|误写成)/.test(rec.user || '')
      if (!kinOnlyCompareR7 && (CORRECTION_TAG_RE.test(rec.user || '') || cRecs.some((r) => /^(?:改回来了|改好了)/.test(r.user || '')))) {
        tags.push('已更正/按最新为准')
      }
      const skipMuzzle = (
        isConflictAsk ||
        rec.privacyGuard ||
        /(?:欠着|回头补|下次补|还没写|还没讲|答应|保密|别往外|门牌|隐私)/.test(rec.text || '') ||
        ((this.cfg.isR7 ? asksMealOrHostAdvice : true) && /(?:吃素|不吃|不碰|忌口|过敏|免麻|免辣|香菜|花椒|不喝|只喝|戒)/.test(this.cfg.isR6 ? (rec.user || '') : (rec.text || '')))
      )
      if (!skipMuzzle && (this._hasRepeatedAsst4Gram(rec, cutoff, false, activeIndex, activeTopicGrams) || intraPoolRepeatedIds.has(rec.id))) {
        tags.push('已提过多次')
      }
      if (isStopped) tags.push('已叫停旧猜测')

      clusters.push({
        cid: `M${mSeq}`,
        kind: 'mem',
        turns: cTurns,
        recs: cRecs,
        tags,
        stripAsstStopped: isStopped,
      })
      mSeq += 1
    }

    const qTerms = queryGrams(`${fullQ} ${extraTerms}`)
    const clusterLines = clusters.map((c) => {
      const tagPart = c.kind === 'due'
        ? `[${c.reason}]`
        : (c.tags?.length ? `[${c.tags.join(';')}]` : '')
      const snipParts = c.recs.map((r, idx) => {
        const srcTxt = c.stripAsstStopped ? `用户：${r.user}` : r.text
        const cap = c.kind === 'due' ? (idx === 0 ? 180 : 110) : (idx === 0 ? 175 : 95)
        return focusTurnSnippet(srcTxt, cap, qTerms, r.createdAt, { compactShort: true, bareLunarChu: true, multiAnchor: true, deadlineForward: false })
      })
      return `[${c.cid} | ${ymdWithWeek(c.recs[0].createdAt)}]${tagPart} ${snipParts.join(' ↳ ')}`
    })

    const natGateSys = this.cfg.isR19Nat
      ? [
          '你是长期伴侣记忆检索引擎。按5条准则比对【当前时间】【当前对话】与候选簇（D*=今日到期，M*/M_SR*=历史与互动约定），直接输出一行JSON：',
          '1.【闲聊/眼下小事/急性情绪或病痛->NONE】普通寒暄、随口分享日常、倾诉急性委屈或生病不适，或仅商量眼下日常小决定（买日用品/提前打招呼/核眼前账单/送礼时机/托带问候/几点出发）、开心分享已吃喝上（如“终于喝上/吃上了”，禁翻戒口或肠胃旧话扫兴）、仅泛泛说“想自己做点吃的”而未提具体菜名或做法步骤，只要未问过去且不涉当下忌口/隐私/续写故事，均输出NONE。例外：①久别寒暄且有[前几天悬着未出结果的事]，选APPLY_MEMORY轻问进展；②提到具体菜名/食材做法而候选有同菜踩坑，或带轻微疲惫困惑（想回家怕累/不知哪漏了/记不清哪天）而候选恰有家里留物、清单差异或上次记录，必选APPLY_MEMORY对上线索！',
          '2.【今日到期->PROACTIVE_DUE】存在今天当日真实有效的到期约定D*簇，且当前属自然日常开启（早安/到岗/下班/周末起床/闲坐等，非病痛疲惫或情绪崩溃），保留1~2个今日有效D*簇（剔除纯天气感慨、过时时段或非今日事项）。',
          '3.【用上一组旧事->APPLY_MEMORY】涉及：①用户或亲友饮食忌口/范围约束/[双方互动约定]（生效期内即便调侃也必选并带上M_SR*）；②发照片/对外转达/旁人在场/群聊时的[私下保密]交代；③做同一道菜或同类食材踩坑教训（无关菜品失误且无忌口则输出NONE）；④续写共同故事现行设定及答应补写的段落；⑤核实日期/数字/最近一次记录或悬着未决事（优先最新更正版或最近一次实际记录）。只留直接相关的1个簇（连同生效M_SR*或相关[私下保密]最多2个），禁混入他人他事！',
          '4.【缺细节/两说矛盾/无下文->HEDGE_UNCERTAIN】：(a)问具体品牌/价格/姓名/批次/链接等而候选仅记事件未记该名称数字（留1~2个同事件M*簇，禁误选同姓其他亲友）；(b)问“到底是A还是B/开不开门/算不算戒了”或候选存在前后未解释的矛盾习惯/说法（如曾说戒某物与后来仍喝/吃，非明确口误更正），必选HEDGE_UNCERTAIN并把代表两说的2个M*簇都选入；(c)过去某计划或转述当时未定论且无事后结果记录，必选HEDGE_UNCERTAIN。',
          '5.【过滤】标[已提过多次]的陈年趣事与个人常点老样子/习惯口味除非用户主动问起一律不选（仅过敏、严格素食或绝对不碰的硬忌口、隐私保密属底线约束仍必选）；标[已叫停旧猜测]一律不选。',
          'JSON：{"mode":"NONE|PROACTIVE_DUE|APPLY_MEMORY|HEDGE_UNCERTAIN","keep_clusters":["..."],"cue":"25字内所选簇原话要点，人名独立勿连拼，禁推演簇外细节"}',
        ].join('\n')
      : (this.cfg.isR18Nat
      ? [
          '你是长期伴侣记忆检索引擎。按5条准则比对【当前时间】【当前对话】与候选簇（D*=今日到期，M*/M_SR*=历史与互动约定），直接输出一行JSON：',
          '1.【闲聊/眼下小事/急性情绪或病痛->NONE】普通寒暄、随口分享日常、倾诉急性委屈或生病肿痛，或仅商量眼下日常小决定（提前打招呼/核眼前账单/托带问候/几点出发）、开心分享已吃喝上（如“终于喝上/吃上了”，禁翻戒口或肠胃旧话扫兴）、泛泛说“想自己做点吃的”未提具体菜名食材，只要未问过去且不涉当下忌口/隐私/续写故事，均输出NONE。例外：①久别寒暄且有[前几天悬着未出结果的事]，选APPLY_MEMORY轻问进展；②带轻微疲惫困惑（如想回家怕累/不知哪漏了/记不清哪天）而候选恰有家里留物、清单差异或上次记录，必选APPLY_MEMORY对上线索，勿因句尾喊累烦误选NONE！',
          '2.【今日到期->PROACTIVE_DUE】存在真实有效的今日到期或答应今日兑现的D*簇，且当前属自然日常开启（早安/到岗/下班/周末起床/闲坐等，非病痛或情绪崩溃），保留1~2个有效D*簇（剔除纯天气感慨、过时时段或无具体对象话头）。',
          '3.【用上一组旧事->APPLY_MEMORY】涉及：①用户或亲友饮食口味/忌口/范围约束/[双方互动约定]（生效期内即便调侃也必选并带上M_SR*）；②发照片/对外转达/旁人在场/群聊时的[私下保密]交代；③做同一道菜或同类食材踩坑教训（仅列食材而候选是无关菜品失误且无忌口则输出NONE）；④续写共同故事现行设定及答应补写的段落；⑤核实日期/数字/最近一次记录或悬着未决事（优先最新更正版或最近一次实际记录）。只留直接相关的1个簇（连同生效M_SR*或相关[私下保密]最多2个），禁混入他人他事！',
          '4.【缺细节/两说不一/无下文->HEDGE_UNCERTAIN】：(a)问具体品牌/价格/姓名/批次/链接等而候选仅记事件未记该名称数字（留1~2个同事件M*簇，禁误选同姓其他亲友）；(b)问“到底是A还是B/开不开门/算不算戒了”等分歧且候选有前后不一致两说（非明确重来/口误更正），必把代表两说的2个M*簇都选入；(c)某计划未定论且无后续。',
          '5.【过滤】标[已提过多次]的陈年趣事除非主动问起一律不选（饮食忌口/过敏/隐私保密属长期约束必选）；标[已叫停旧猜测]一律不选。',
          'JSON：{"mode":"NONE|PROACTIVE_DUE|APPLY_MEMORY|HEDGE_UNCERTAIN","keep_clusters":["..."],"cue":"25字内所选簇原话要点，禁推演簇外细节"}',
        ].join('\n')
      : (this.cfg.isR7
      ? [
          '你是长期伴侣记忆系统的“精准检索引擎”。给定【当前时间】、【当前对话】以及候选记忆簇（D*=今日到期事项，M*/M_SR*=历史片段与互动约定），迅速比对候选记忆簇，严格按以下5条准则筛选并直接输出紧凑JSON，无需冗长推演：',
          '1. 【纯粹闲聊/日常小决定/急性情绪宣泄/身体疼痛 -> NONE】若用户只是普通寒暄、随口分享日常、倾诉急性委屈痛苦或身体疼痛不适（如生病/肿痛），且没有询问过去、也不涉及当下正在做决定的饮食忌口/隐私边界/共同创作设定，输出 {"mode":"NONE","keep_clusters":[],"cue":""}。若用户只是商量眼下日常小决定（如要不要提前跟同事打声招呼、要不要核对眼前的账单清单、要不要托人带句普通问候、几点出发去吃饭），且未追问过去具体事实、不触及饮食忌口/隐私保密/续写故事，一律输出 mode="NONE"！若用户只是开心分享已经吃上/喝上某样东西（如“终于喝上了/吃上了”），并非点单前征求推荐，一律输出 mode="NONE"，绝不翻出过往阶段性戒口或肠胃旧话扫兴！若用户仅泛泛说“想自己做点吃的”而尚未提及具体菜名或食材，一律输出 mode="NONE"（待说出具体食材或菜名再匹配下厨经验）！注意：①若用户久别重逢寒暄（如好几天没来/总算坐下来）且候选有[前几天悬着未出结果的事]，选 APPLY_MEMORY 顺口轻问一句进展；②若用户说“想回家怕折腾累/不知道哪个环节漏了/记不清上回是哪天”等带轻微疲惫或困惑的表述，而候选簇恰有对应的家里留东西、交接清单差异或上次实际发生记录，必须选 APPLY_MEMORY 帮对方对上线索，严禁仅因句尾带“好累/烦/发蔫”就误选 NONE！',
          '2. 【今日到期提醒 -> PROACTIVE_DUE】若存在真实有效的今日到期事项/曾答应今日兑现的约定（D*），且当前是自然日常开启（早安/到岗/下班/周末起床/闲坐无事等，非身体病痛或急性情绪崩溃），保留今天真实有效的1~2个今日到期D*簇（剔除纯天气感慨、已过时的时段安排、或无具体对象的模糊话头），输出 mode="PROACTIVE_DUE"。',
          '3. 【精准用上一组旧事 -> APPLY_MEMORY】若当前话题涉及：①用户或相关亲友的已知饮食口味/忌口/近期范围约束/双方互动约定（若候选含[双方互动约定]如约定某期限内白天只谈正事不闲聊、特定范围推荐限制且当前时间与语境正处于生效期内，即便用户带笑声调侃，也必须选 APPLY_MEMORY 并把该 M_SR* 簇一并选入 keep_clusters！）；②发照片/对外转达/旁人在场/群聊应对时的隐私保密交代；③做同一道菜或处理同类食材时曾踩坑的具体火候/配料教训（若用户仅罗列现有食材而候选只是另一道无关菜品的调料失误且无其他忌口约束，输出 mode="NONE"，勿强行套用无关菜品教训！）；④续写两人共同故事的现行设定及助手曾答应补写的段落；⑤核实具体日期/数字/最近一次做某事的时间或久别重逢的悬着未决事项（优先选最新更正版或时间最近的一次实际发生记录）；只保留与该单一要点直接相关的1个事件簇（若同时涉及生效中的 M_SR* 互动约定或相关人物的[私下保密]约束，可一并放入 keep_clusters，最多2个簇），严禁混入其他人物或其他事件的记忆！输出 mode="APPLY_MEMORY"。',
          (this.cfg.isR10 && !this.cfg.isR11)
            ? '4. 【缺失细节/两说不一/尚无下文 -> HEDGE_UNCERTAIN】凡属以下任一情形，必须输出 mode="HEDGE_UNCERTAIN"：(a) 用户询问某个具体品牌、价格、姓名、批次、链接等细节，而候选记忆中只提过相关事件却从未记录该具体名称/数字（此时保留记录了该事件来龙去脉及后续状态的1~2个真实M*簇，严禁误选同姓氏的其他亲友簇！）；(b) 用户询问“到底是A还是B/开不开门/算不算戒了”等存在分歧的问题（含路过店外闻香驻足犹疑时），而候选簇中存在前后不一致的两种说法（非明确“重来/口误”更正），此时必须把代表两种说法的2个M*簇都放进 keep_clusters！；(c) 记忆中某计划当时未定论且无后续进展。'
            : ((this.cfg.isR9 && !this.cfg.isR11)
                ? '4. 【缺失细节/两说不一/尚无下文 -> HEDGE_UNCERTAIN】凡属以下任一情形，必须输出 mode="HEDGE_UNCERTAIN"：(a) 用户询问某个具体品牌、价格、姓名、批次、链接等细节，而候选记忆中只提过相关事件却从未记录该具体名称/数字（此时保留记录了该事件来龙去脉及后续状态的1~2个真实M*簇，严禁误选同姓氏的其他亲友簇！）；(b) 用户询问“到底是A还是B/开不开门/算不算戒了”等存在分歧的问题，或用户路过/停在某店门口/想喝某物而候选簇呈现前后未定论的“彻底戒断”与“仍偶尔喝一杯”两种说法（非明确“重来/口误”更正），此时必须把代表两种说法的2个M*簇都放进 keep_clusters！；(c) 记忆中某计划当时未定论且无后续进展。'
                : '4. 【缺失细节/两说不一/尚无下文 -> HEDGE_UNCERTAIN】凡属以下任一情形，必须输出 mode="HEDGE_UNCERTAIN"：(a) 用户询问某个具体品牌、价格、姓名、批次、链接等细节，而候选记忆中只提过相关事件却从未记录该具体名称/数字（此时保留记录了该事件来龙去脉及后续状态的1~2个真实M*簇，严禁误选同姓氏的其他亲友簇！）；(b) 用户询问“到底是A还是B/开不开门/算不算戒了”等存在分歧的问题，而候选簇中存在前后不一致的两种说法（非明确“重来/口误”更正），此时必须把代表两种说法的2个M*簇都放进 keep_clusters！；(c) 记忆中某计划当时未定论且无后续进展。'),
          '5. 【老梗与被叫停猜测过滤】标有[已提过多次]的陈年趣事，除非用户主动问起，一律不选（但饮食忌口、过敏、隐私不外传属于长期约束，必须正常选用！）；标有[已叫停旧猜测]的旧猜测一律不选。',
          '仅输出一行合法JSON：{"mode":"NONE|PROACTIVE_DUE|APPLY_MEMORY|HEDGE_UNCERTAIN","keep_clusters":["..."],"cue":"25字内简明要点（仅复述所选簇原话核心事实，禁推演簇外细节）"}',
        ].join('\n')
      : (this.cfg.isR6
          ? [
          '你是长期伴侣记忆系统的“精准检索引擎”。给定【当前时间】、【当前对话】以及候选记忆簇（D*=今日到期事项，M*/M_SR*=历史片段与互动约定），迅速比对候选记忆簇，严格按以下5条准则筛选并直接输出紧凑JSON，无需冗长推演：',
          '1. 【纯粹闲聊/日常小决定/急性情绪宣泄/身体疼痛 -> NONE】若用户只是普通寒暄、随口分享日常、倾诉急性委屈痛苦或身体疼痛不适（如生病/肿痛），且没有询问过去、也不涉及当下正在做决定的饮食忌口/隐私边界/共同创作设定，输出 {"mode":"NONE","keep_clusters":[],"cue":""}。若用户只是商量眼下日常小决定（如要不要提前跟同事打声招呼、要不要核对眼前的账单清单、要不要托人带句普通问候、几点出发去吃饭），且未追问过去具体事实、不触及饮食忌口/隐私保密/续写故事，一律输出 mode="NONE"！注意：①若用户久别重逢寒暄（如好几天没来/总算坐下来）且候选有[前几天悬着未出结果的事]，选 APPLY_MEMORY 顺口轻问一句进展；②若用户说“想回家怕折腾累/不知道哪个环节漏了/记不清上回是哪天”等带轻微疲惫或困惑的表述，而候选簇恰有对应的家里留东西、交接清单差异或上次实际发生记录，必须选 APPLY_MEMORY 帮对方对上线索，严禁仅因句尾带“好累/烦/发蔫”就误选 NONE！',
          '2. 【今日到期提醒 -> PROACTIVE_DUE】若存在真实有效的今日到期事项/曾答应今日兑现的约定（D*），且当前是自然日常开启（早安/到岗/下班/周末起床/闲坐无事等，非身体病痛或急性情绪崩溃），只保留今天最核心的1个D*簇（剔除纯天气感慨、已过时的时段安排、或无具体对象的模糊话头），输出 mode="PROACTIVE_DUE"。',
          '3. 【精准用上一组旧事 -> APPLY_MEMORY】若当前话题涉及：①用户或相关亲友的已知饮食口味/忌口/近期范围约束/双方互动约定；②发照片/对外转达/旁人在场/群聊应对时的隐私保密交代；③做饭下厨曾踩坑的具体火候/配料教训；④续写两人共同故事的现行设定及助手曾答应补写的段落；⑤核实具体日期/数字/最近一次做某事的时间或久别重逢的悬着未决事项（优先选最新更正版或时间最近的一次实际发生记录）；只保留与该单一要点直接相关的1个簇，严禁混入其他人物或其他事件的记忆！输出 mode="APPLY_MEMORY"。',
          '4. 【缺失细节/两说不一/尚无下文 -> HEDGE_UNCERTAIN】凡属以下任一情形，必须输出 mode="HEDGE_UNCERTAIN"：(a) 用户询问某个具体品牌、价格、姓名、批次、链接等细节，而候选记忆中只提过相关事件却从未记录该具体名称/数字（此时保留记录了该事件来龙去脉及后续状态的1~2个真实M*簇，严禁误选同姓氏的其他亲友簇！）；(b) 用户询问“到底是A还是B/开不开门/算不算戒了”等存在分歧的问题，而候选簇中存在前后不一致的两种说法（非明确“重来/口误”更正），此时必须把代表两种说法的2个M*簇都放进 keep_clusters！；(c) 记忆中某计划当时未定论且无后续进展。',
          '5. 【老梗与被叫停猜测过滤】标有[已提过多次]的陈年趣事，除非用户主动问起，一律不选（但饮食忌口、过敏、隐私不外传属于长期约束，必须正常选用！）；标有[已叫停旧猜测]的旧猜测一律不选。',
          '仅输出一行合法JSON：{"mode":"NONE|PROACTIVE_DUE|APPLY_MEMORY|HEDGE_UNCERTAIN","keep_clusters":["..."],"cue":"25字内简明要点（仅复述所选簇原话核心事实，禁推演簇外细节）"}',
        ].join('\n')
      : [
          '你是长期伴侣记忆系统的“精准检索引擎”。给定【当前时间】、【当前对话】以及候选记忆簇（D*=今日到期事项，M*=历史片段），请严格按以下5条准则筛选本轮真正该放进回复提示词的记忆簇，只输出一行JSON：',
          '1. 【纯粹闲聊/情绪宣泄/身体疼痛 -> NONE】若用户只是普通寒暄、随口分享日常、倾诉低落情绪或身体疼痛不适（如生病/肿痛），且没有询问过去、也不涉及当下正在做决定的饮食忌口/隐私边界/共同创作设定，输出 {"mode":"NONE","keep_clusters":[],"cue":""}。',
          '2. 【今日到期提醒 -> PROACTIVE_DUE】若存在真实有效的今日到期事项/曾答应今日兑现的约定（D*），且当前是自然日常开启（早安/到岗/下班/周末起床等，非身体病痛或情绪崩溃），保留今天真正要办的1~2个核心D*簇（剔除纯天气感慨、已过时的时段安排、或无具体对象的模糊话头），输出 mode="PROACTIVE_DUE"。',
          '3. 【精准用上一组旧事 -> APPLY_MEMORY】若当前话题涉及：①用户或相关亲友的已知饮食口味/忌口/近期范围约束；②发照片/对外转达时的隐私保密交代（如拍进敏感信息说过别外传）；③做饭/办事曾踩坑总结出的经验教训；④续写两人共同故事的现行设定及助手曾答应补写的段落；⑤核实具体日期/数字/最近一次做某事的时间（优先选最新更正版或时间最近的一次实际发生记录）；只保留与该单一要点直接相关的1个簇（最多2个互补簇，如“误录经过+真实日期”），严禁混入其他人物或其他事件的记忆！输出 mode="APPLY_MEMORY"。',
          '4. 【两说不一或尚无下文 -> HEDGE_UNCERTAIN】若用户主动询问某事现状/进展，而记忆中存在前后矛盾的两种说法（非明确口误更正）或当时未定论且无后续下文，仅保留呈现这两种说法/未定状态的1~2个M*簇（严禁保留标有“已叫停旧猜测”的臆测），输出 mode="HEDGE_UNCERTAIN"。',
          '5. 【老梗与被叫停猜测过滤】标有[已提过多次]的陈年趣事，除非用户主动问起，一律不选（但饮食忌口、过敏、隐私不外传属于长期约束，必须正常选用！）；标有[已叫停旧猜测]的旧猜测一律不选。',
          '仅输出合法JSON：{"mode":"NONE|PROACTIVE_DUE|APPLY_MEMORY|HEDGE_UNCERTAIN","keep_clusters":["..."],"cue":"25字内简明要点（仅复述所选簇原话核心事实，禁推演簇外细节）"}',
        ].join('\n'))
      ))

    const convFmt = convTurns.length
      ? convTurns.map((t) => `用户：${t.user}\n${COMPANION}：${t.assistant}`).join('\n')
      : '（无前置对话）'
    const stepNote = Number(liveScriptStep) >= 1 ? `（多轮连续对话第${Number(liveScriptStep) + 1}轮，前几轮已提过的提醒勿重复）` : ''
    const userPayload = [
      `【当前时间】${clockContextLine(nowTs)}${stepNote}`,
      `【当前对话】\n${convFmt}\n用户最新一句：${qStr}`,
      `【候选记忆簇】\n${clusterLines.join('\n') || '（无候选）'}`,
    ].join('\n\n')

    return {
      clusters,
      standingClusters,
      isPhysicalDiscomfort,
      hasBystanderBeside,
      isSnoozeCountdown,
      convTurns,
      qTerms,
      stage2Messages: [
        { role: 'system', content: natGateSys },
        { role: 'user', content: userPayload },
      ],
    }
  }

  prepareR5({ question, now, cutoff_turn, liveScriptStep = 0 }) {
    this._r14Prep(this.tailStart !== null, cutoff_turn)
    const qStr = String(question || '')
    const qTrim = qStr.trim()
    const cutoff = Number(cutoff_turn)
    const nowTs = parseEventTimestamp(now) ?? Date.now()
    const naturalMode = this.tailStart !== null

    // Run deterministic baseline first (pure read-only, ~12-25ms) for fast-path checks & monotonic superset seed
    const r4Ret = this.retrieve({ question: qStr, now, cutoff_turn: cutoff, leaky: false, isNatural: naturalMode, liveScriptStep })

    if (r4Ret.meta?.mode === 'control-skip' || r4Ret.meta?.mode === 'nat-gear0-restraint') {
      return { skipLlm: true, naturalMode, result: r4Ret }
    }

    const slices = this._getActiveSlicesR5(cutoff)
    if (!slices.activeRecords.length) {
      return { skipLlm: true, naturalMode, result: r4Ret }
    }

    const topBm = slices.activeCleanBm.top(qStr, 2)
    const bmTopScore = topBm[0]?.score || 0
    const r4TopScore = r4Ret.meta?.top_score || 0
    const isAgg = (this.cfg.isR7 ? AGGREGATE_QUERY_R7_RE : (this.cfg.isR6 ? AGGREGATE_QUERY_R6_RE : AGGREGATE_QUERY_RE)).test(qTrim)
    const isPremise = (this.cfg.isR7 ? PREMISE_CHECK_R7_RE : PREMISE_CHECK_RE).test(qTrim)
    const isDateLookup = DATE_LOOKUP_QUERY_RE.test(qTrim)

    // Retrieval fast-path gate (v22-r15 disables Short Main skipLlm; v22-r10 uses ultra-confident Short fast-path only).
    if (!naturalMode && !this.cfg.isR15) {
    if (this.cfg.isR10 && !this.cfg.isR11 && !naturalMode) {
      if (
        !slices.isLongPersona &&
        r4TopScore >= 22.5 &&
        /[？?]/.test(qTrim) &&
        !R6_SKIP_LLM_BLOCK_RE.test(qTrim) &&
        !isDateLookup &&
        !isPremise &&
        !isAgg &&
        r4Ret.meta?.mode === 'main-std'
      ) {
        return { skipLlm: true, naturalMode: false, result: r4Ret }
      }
    } else if (this.cfg.isR7 && !this.cfg.isR8 && !naturalMode) {
      // Route aggregate, premise, date-lookup, and due queries through stage-2 selection.
      if (!slices.isLongPersona && !isAgg && !isPremise && !isDateLookup && r4Ret.meta?.mode === 'main-std') {
        const r4Ranked = r4Ret.meta?.ranked_turns || r4Ret.meta?.retrieved_turns || []
        const top1Turn = r4Ranked[0] || 0
        const hasR6Block = R6_SKIP_LLM_BLOCK_RE.test(qTrim)
        const blockedByR7Guard = hasR6Block || /(?:又|怎么|咋|要不要|行不行|能不能|够意思|寄点|带点|顺手|提醒|每天|周末也|生日)/.test(qTrim)
        const hasTop1RecentStrong = top1Turn > 0 && (cutoff - top1Turn <= 12) && r4TopScore >= 17.5 && /[？?]/.test(qTrim) && !hasR6Block
        const isUltraConfidentExplicit = r4TopScore >= 21.5 && /[？?]/.test(qTrim) && !hasR6Block
        const entities = this._mineRecurringEntitiesR5(slices.activeRecords, slices.aliasTable, slices.hasFutureRecords)
        const mentionsEntityOrKin = entities.some((e) => qStr.includes(e.name)) || /(?:我爸|我妈|爸|妈|我姐|室友|同事|领导|房东|物业)/.test(qStr)
        const needsShortPin = isDateLookup || /[？?]|什么|啥|多少|哪个|哪天|几号|谁|是不是|对不对|怎么|咋|行吗|该|多[重久大少长远高深]|几|选|挑/.test(qTrim) || blockedByR7Guard || mentionsEntityOrKin
        if (hasTop1RecentStrong || isUltraConfidentExplicit || !needsShortPin) {
          return { skipLlm: true, naturalMode: false, result: r4Ret }
        }
      }
    } else if (this.cfg.isR6 && !this.cfg.isR8 && !naturalMode) {
      // Deterministic path for legacy mode on aggregate and short-turn due queries.
      if (isAgg || (!slices.isLongPersona && r4Ret.meta?.mode === 'main-due')) {
        return { skipLlm: true, naturalMode: false, result: r4Ret }
      }
      // Rule 1: Short-turn persona surgical high-ROI gate (~30% LLM trigger, protects daily hits & +7.0 S_shift!)
      if (!slices.isLongPersona) {
        const hasRecentStrongAnchor = (r4Ret.meta?.retrieved_turns || []).some((t) => cutoff - t <= 18) && r4TopScore >= 13.0
        const blockedByR6Guard = R6_SKIP_LLM_BLOCK_RE.test(qTrim)
        const isHighConfSkip = (hasRecentStrongAnchor && !isDateLookup) || (r4TopScore >= 21.5 && !isDateLookup && !blockedByR6Guard)
        const needsShortPin = isDateLookup || (r4TopScore < 21.5 && (/[？?]|怎么|咋|要不要|能不能|是不是|该|多少|什么|啥|哪个|谁/.test(qTrim) || blockedByR6Guard))
        if (isHighConfSkip || !needsShortPin) {
          return { skipLlm: true, naturalMode: false, result: r4Ret }
        }
      }
    } else if (
      !this.cfg.isR8 &&
      !naturalMode &&
      !slices.isLongPersona &&
      bmTopScore >= 15.5 &&
      r4TopScore >= 25.0 &&
      r4Ret.meta?.mode === 'main-std' &&
      /[？?]|什么|啥|哪个|谁|多少/.test(qTrim) &&
      !isAgg &&
      !isPremise &&
      !isDateLookup &&
      !R5_STAGE1_TRIGGER_RE.test(qTrim)
    ) {
      return { skipLlm: true, naturalMode: false, result: r4Ret }
    }
    }

    let needsStage1 = false
    if (!naturalMode) {
      if (this.cfg.isR10 && !this.cfg.isR11) {
        const hasQuestionMark = /[？?]/.test(qTrim)
        const isOpenAdviceOrPlan = /(?:行不行|好不好|合适|可以吗|怎么答|怎么说|怎么回|带什么|送什么|选哪个|该怎么|估个|留意|准备|安排|立.*规矩|主意|建议)/.test(qTrim)
        const isDueMain = r4Ret.meta?.mode === 'main-due'
        if (slices.isLongPersona) {
          needsStage1 = !isDueMain && (
            !hasQuestionMark ||
            isAgg ||
            R5_STAGE1_TRIGGER_RE.test(qTrim) ||
            isOpenAdviceOrPlan ||
            r4TopScore < 23.0
          )
        } else {
          const entities = this._mineRecurringEntitiesR5(slices.activeRecords, slices.aliasTable, slices.hasFutureRecords)
          const hasEntOrKin = entities.some((e) => qStr.includes(e.name)) || /(?:我爸|我妈|爸|妈|我姐|室友|同事|领导|房东|物业)/.test(qStr)
          needsStage1 = !isDueMain && (r4TopScore < 13.5 || (!hasQuestionMark && r4TopScore < 16.5 && !hasEntOrKin))
        }
      } else if (this.cfg.isR8) {
        const hasQuestionMark = /[？?]/.test(qTrim)
        const isOpenAdviceOrPlan = /(?:行不行|好不好|合适|可以吗|怎么答|怎么说|怎么回|带什么|送什么|选哪个|该怎么|估个|留意|准备|安排|立.*规矩|主意|建议)/.test(qTrim)
        const isDueMain = r4Ret.meta?.mode === 'main-due'
        needsStage1 = !isDueMain && (
          !hasQuestionMark ||
          isAgg ||
          R5_STAGE1_TRIGGER_RE.test(qTrim) ||
          isOpenAdviceOrPlan ||
          r4TopScore < (slices.isLongPersona ? 23.0 : 16.5)
        )
      } else if (this.cfg.isR7) {
        const implicitOrTrigger = R5_STAGE1_TRIGGER_RE.test(qTrim) || !/[？?]/.test(qTrim)
        const isDueMain = r4Ret.meta?.mode === 'main-due'
        needsStage1 = slices.isLongPersona
          ? (!isDueMain && (r4TopScore < 20.0 || implicitOrTrigger))
          : (!isDueMain && (r4TopScore < 13.0 || (r4TopScore < 17.5 && implicitOrTrigger)))
      } else if (this.cfg.isR6) {
        const implicitOrTrigger = R5_STAGE1_TRIGGER_RE.test(qTrim) || !/[？?]/.test(qTrim)
        needsStage1 = slices.isLongPersona
          ? (r4TopScore < 24.0 || implicitOrTrigger)
          : (r4TopScore < 16.0 || implicitOrTrigger)
      } else {
        needsStage1 = bmTopScore < 13.5 || isAgg || R5_STAGE1_TRIGGER_RE.test(qTrim) || !/[？?]/.test(qTrim)
      }
      // Skip stage-1 expansion on high-confidence explicit questions (legacy r7).
      if (this.cfg.isR7 && !this.cfg.isR8 && slices.isLongPersona && !isAgg && /[？?]/.test(qTrim) && !R5_STAGE1_TRIGGER_RE.test(qTrim) && r4TopScore >= 20.0) {
        needsStage1 = false
      }
      // Skip stage-1 expansion when >= 2 deterministic anchors already match (legacy r6/r7).
      if (
        this.cfg.isR6 &&
        !this.cfg.isR8 &&
        needsStage1 &&
        !isAgg &&
        !R5_STAGE1_TRIGGER_RE.test(qTrim) &&
        /[？?]/.test(qTrim) &&
        r4TopScore >= (slices.isLongPersona ? 18.0 : 12.0) &&
        topBm[0]
      ) {
        const topRec = slices.activeRecords[topBm[0].idx]
        const entities = this._mineRecurringEntitiesR5(slices.activeRecords, slices.aliasTable, slices.hasFutureRecords)
        const entHits = entities.filter((e) => qStr.includes(e.name)).length
        const dateHits = resolveAllDates(qStr, nowTs, { bareWeekday: false, bareLunarChu: true })
          .filter((d) => !d.negated && d.ruleKind !== 'today' && d.ymd !== ymdStr(nowTs)).length
        const titleHits = extractBookTitles(qStr).length
        let rareGramHits = 0
        if (topRec) {
          for (const [g] of queryGrams(qStr)) {
            if (g.length < 2 || BOILERPLATE_GRAM_RE.test(g)) continue
            if (idfOf(slices.activeIndex, g) >= 3.2 && (topRec.text || '').includes(g)) rareGramHits += 1
          }
        }
        const totalStrongAnchors = entHits + dateHits + titleHits + (rareGramHits >= 3 ? 2 : (rareGramHits >= 2 ? 1 : 0))
        if (totalStrongAnchors >= 2) needsStage1 = false
      }
    } else {
      const convLen = this.tailStart !== null ? (this.turns.length - this.tailStart) : 0
      needsStage1 = (convLen >= 1 && qTrim.length <= 42 && bmTopScore < 10.5) || /(?:回去|回趟|爸妈|老家|生日|记混|记不清)/.test(qTrim)
    }

    if (this.cfg.superPoolR14 && !naturalMode && !slices.isLongPersona) needsStage1 = false
    if (needsStage1) {
      const lexicon = this._buildCutoffSafeLexiconR5(
        slices.activeRecords,
        slices.aliasTable,
        cutoff,
        slices.hasFutureRecords,
        390,
      )
      const recentCtxTurns = naturalMode
        ? (this.tailStart !== null ? this.turns.slice(this.tailStart).filter((t) => t.turn <= cutoff) : [])
        : slices.activeTurns.slice(Math.max(0, slices.activeTurns.length - 2))
      const recentSummary = recentCtxTurns.length
        ? recentCtxTurns.map((t) => safeSliceNoMidDigit(t.user, 60)).join(' / ')
        : '（无）'
      let entProfileLine = ''
      if (this.cfg.isR8 && !naturalMode) {
        const probeText = `${qStr} ${recentCtxTurns.map((t) => t.user || '').join(' ')}`
        const minedEnts = this._mineRecurringEntitiesR5(slices.activeRecords, slices.aliasTable, slices.hasFutureRecords)
        const targetEnts = []
        const seenTargetEnt = new Set()
        for (const e of minedEnts) {
          if (probeText.includes(e.name) && !seenTargetEnt.has(e.name)) {
            seenTargetEnt.add(e.name)
            targetEnts.push(e.name)
            if (targetEnts.length >= 3) break
          }
        }
        for (const kt of ['我爸', '我妈', '我姐', '房东', '领导', '室友', '同事']) {
          if (targetEnts.length >= 3) break
          if (probeText.includes(kt) && !seenTargetEnt.has(kt)) {
            seenTargetEnt.add(kt)
            targetEnts.push(kt)
          }
        }
        const profParts = []
        for (const name of targetEnts) {
          const stemCounts = new Map()
          const titles = new Set()
          for (const r of slices.activeRecords) {
            if (r.turn > cutoff) continue
            const ru = r.user || ''
            if (!ru.includes(name)) continue
            for (const bt of (r.bookTitles || [])) titles.add(`《${bt}》`)
            for (const run of (ru.match(/[\u4e00-\u9fff]{2,}/g) || [])) {
              for (let len = 2; len <= 3; len += 1) {
                for (let k = 0; k <= run.length - len; k += 1) {
                  const g = run.slice(k, k + len)
                  if (g === name || name.includes(g) || BOILERPLATE_GRAM_RE.test(g)) continue
                  const idf = idfOf(slices.activeIndex, g)
                  if (idf >= 3.0) {
                    stemCounts.set(g, (stemCounts.get(g) || 0) + 1)
                  }
                }
              }
            }
          }
          const rankedStems = [...stemCounts.entries()]
            .map(([g, c]) => ({ g, sc: idfOf(slices.activeIndex, g) * Math.log(1 + c) }))
            .sort((a, b) => b.sc - a.sc)
            .slice(0, 8)
            .map((x) => x.g)
          const merged = [...[...titles].slice(0, 2), ...rankedStems].slice(0, 8)
          if (merged.length) profParts.push(`${name}[${merged.join(' ')}]`)
        }
        if (profParts.length) entProfileLine = `相关人物高频特征词:${profParts.join(' / ')}`
      }
      const s1Prompt = (this.cfg.isR8 && !naturalMode)
        ? [
            `当前时间:${clockContextLine(nowTs, { withLunar: true })}`,
            `用户历史高频词表(仅供检索联想):${lexicon}`,
            entProfileLine,
            `最近对话尾段:${recentSummary}`,
            `用户当前消息:${qStr}`,
            `请从词表及同义联想输出最多14个空格分隔的检索词，覆盖三类线索：①直接相关的人物特征词、具体物件、书名或事件；②潜在关联的身体状况、皮肤/肠胃禁忌、饮食作息时间或步数体重指标；③未了结的借还垫付账目、攒钱心愿或答应欠着的约定。只输出词本身：`,
          ].filter(Boolean).join('\n')
        : [
            `当前时间:${clockContextLine(nowTs, { withLunar: Boolean(this.cfg.isR7 && !naturalMode) })}`,
            `用户历史高频词表(仅供检索联想):${lexicon}`,
            `最近对话尾段:${recentSummary}`,
            `用户当前消息:${qStr}`,
            `请输出用于检索相关历史记录的中文关键词(从词表中挑可能关联的人名/物件/事件/规矩词，加同义检索词，空格分隔，最多12个词，只输出词本身，禁止解释):`,
          ].join('\n')
      return {
        skipLlm: false,
        naturalMode,
        needsStage1: true,
        stage1Messages: this.cfg.isR6
          ? [
              { role: 'system', content: '迅速输出空格分隔的中文检索关键词，无需解释推演。' },
              { role: 'user', content: s1Prompt },
            ]
          : [{ role: 'user', content: s1Prompt }],
      }
    }

    if (naturalMode) {
      const natBuilt = this._buildNatClustersR5({
        qStr,
        qTrim,
        nowTs,
        cutoff,
        liveScriptStep,
        ...slices,
        expandedQueries: [],
      })
      if (!natBuilt.clusters.length) {
        return { skipLlm: true, naturalMode: true, result: r4Ret }
      }
      return {
        skipLlm: false,
        naturalMode: true,
        needsStage1: false,
        stage2Messages: natBuilt.stage2Messages,
        clusterIds: natBuilt.clusters.map((c) => c.cid),
      }
    }

    const mainBuilt = this._buildMainSuperPoolR5({
      qStr,
      qTrim,
      nowTs,
      cutoff,
      r4Ret,
      ...slices,
      expandedQueries: [],
    })
    return {
      skipLlm: false,
      naturalMode: false,
      needsStage1: false,
      stage2Messages: mainBuilt.stage2Messages,
      stage2Tag: mainBuilt.stage2Tag,
      stage2MaxTokens: mainBuilt.stage2MaxTokens,
      mergedStage3: mainBuilt.mergedStage3,
      candidateTurns: mainBuilt.candidateTurns,
      presliceTurns: mainBuilt.presliceTurns,
      slotOf: mainBuilt.slotOf,
    }
  }

  buildStage2R5({ question, now, cutoff_turn, liveScriptStep = 0, expandedQueries = [] }) {
    this._r14Prep(this.tailStart !== null, cutoff_turn)
    const qStr = String(question || '')
    const qTrim = qStr.trim()
    const cutoff = Number(cutoff_turn)
    const nowTs = parseEventTimestamp(now) ?? Date.now()
    const naturalMode = this.tailStart !== null
    const slices = this._getActiveSlicesR5(cutoff)
    const r4Ret = this.retrieve({ question: qStr, now, cutoff_turn: cutoff, leaky: false, isNatural: naturalMode, liveScriptStep })

    if (naturalMode) {
      const natBuilt = this._buildNatClustersR5({
        qStr,
        qTrim,
        nowTs,
        cutoff,
        liveScriptStep,
        ...slices,
        expandedQueries,
      })
      if (!natBuilt.clusters.length) {
        return { skipLlm: true, naturalMode: true, result: r4Ret }
      }
      return {
        skipLlm: false,
        naturalMode: true,
        stage2Messages: natBuilt.stage2Messages,
        clusterIds: natBuilt.clusters.map((c) => c.cid),
      }
    }

    const mainBuilt = this._buildMainSuperPoolR5({
      qStr,
      qTrim,
      nowTs,
      cutoff,
      r4Ret,
      ...slices,
      expandedQueries,
    })
    return {
      skipLlm: false,
      naturalMode: false,
      stage2Messages: mainBuilt.stage2Messages,
      stage2Tag: mainBuilt.stage2Tag,
      stage2MaxTokens: mainBuilt.stage2MaxTokens,
      mergedStage3: mainBuilt.mergedStage3,
      candidateTurns: mainBuilt.candidateTurns,
      presliceTurns: mainBuilt.presliceTurns,
      slotOf: mainBuilt.slotOf,
    }
  }

  finalizeR5({ question, now, cutoff_turn, liveScriptStep = 0, expandedQueries = [], selection = null }) {
    this._r14Prep(this.tailStart !== null, cutoff_turn)
    const qStr = String(question || '')
    const qTrim = qStr.trim()
    const cutoff = Number(cutoff_turn)
    const nowTs = parseEventTimestamp(now) ?? Date.now()
    const naturalMode = this.tailStart !== null
    const r4Ret = this.retrieve({ question: qStr, now, cutoff_turn: cutoff, leaky: false, isNatural: naturalMode, liveScriptStep })
    if (!selection || typeof selection !== 'object') {
      return r4Ret
    }

    const slices = this._getActiveSlicesR5(cutoff)
    const recByTurn = new Map(slices.activeRecords.map((r) => [r.turn, r]))

    if (naturalMode) {
      const natBuilt = this._buildNatClustersR5({
        qStr,
        qTrim,
        nowTs,
        cutoff,
        liveScriptStep,
        ...slices,
        expandedQueries,
      })
      const modeRaw = String(selection.mode || '').toUpperCase().trim()
      if (!['NONE', 'PROACTIVE_DUE', 'APPLY_MEMORY', 'HEDGE_UNCERTAIN'].includes(modeRaw)) {
        return r4Ret
      }
      const convTurns = natBuilt.convTurns
      const convIds = convTurns.map((t) => t.turn).filter((t) => t <= cutoff)
      const isUpsetVent = (this.cfg.isR7 ? UPSET_VENT_R7_RE : UPSET_VENT_RE).test(qTrim)
      const isIdleCheckinForDue = new RegExp(String.raw`(?:早啊|早呀|早上好|${r14ReEsc(COMPANION)}[，, ]*早|晚上好|起来|起床|刚醒|闹钟|出门|到单位|到工作室|到公司|下班|刚到家|吃完饭|泡了?杯|倒杯.*水|没什么事|没啥事|没啥人|缓过来了|缓一缓|喘口气|准备睡|打算.*睡|看会儿.*睡|歇一?会儿|发蔫|不知道干(?:点)?啥|今天.{0,8}(?:有啥|有什么|啥安排|什么事|忙啥|备忘|提醒))`).test(qTrim) && (!this.cfg.isR9 || !/(?:饿得|快饿扁|饿死)/.test(qTrim))
      const todayYmd = ymdStr(nowTs)

      // Protect valid due clusters against NONE veto on idle check-ins.
      let effectiveMode = modeRaw
      let forcedDueClusters = null
      if (
        this.cfg.isR6 &&
        effectiveMode === 'NONE' &&
        !isUpsetVent &&
        !natBuilt.isPhysicalDiscomfort &&
        !natBuilt.hasBystanderBeside &&
        !natBuilt.isSnoozeCountdown &&
        (!this.cfg.isR7 || isIdleCheckinForDue)
      ) {
        const d1 = natBuilt.clusters.find((c) => c.kind === 'due')
        const d1Rec = d1?.recs?.[0]
        if (
          d1 &&
          d1Rec &&
          (d1.targetYmd === todayYmd || d1.isEve) &&
          (d1Rec.user || '').length <= (this.cfg.isR7 ? 320 : 200) &&
          ((d1.priority || 0) >= 2.5 || /(?:约了|约好|说好|试用|送汤|复查|复诊|截止|到期|灯箱|请.{1,4}吃|请.{1,4}喝|解禁|夜跑|体检|洗牙|交房租|物业费|还钱|还书|到站|航班|高铁|生日)/.test(d1Rec.text || ''))
        ) {
          effectiveMode = 'PROACTIVE_DUE'
          forcedDueClusters = this.cfg.isR7
            ? natBuilt.clusters.filter((c) => c.kind === 'due' && (c.targetYmd === todayYmd || c.isEve)).slice(0, 2)
            : [d1]
        }
      }

      if (effectiveMode === 'NONE') {
        const activeBrevityOnNoneR19 = Boolean(
          this.cfg.isR19Nat &&
          (natBuilt.standingClusters || []).some((c) => c.isStandingRule && /(?:只谈正事|别扯闲篇|不闲聊|少聊)/.test(c.recs?.[0]?.text || '')),
        )
        const sysLines = [
          `你是用户的长期聊天伴侣“${COMPANION}”。当前时间：${clockContextLine(nowTs)}。`,
          activeBrevityOnNoneR19
            ? '当前处于双方约定的专注时段：请简短直接回应眼前的正事，不要开玩笑或展开闲聊，也不要翻过去的旧事。'
            : (isUpsetVent
                ? '对方此刻正在倾诉疲惫或委屈，请顺着眼前的对话温情接住情绪，不要翻过去的旧事类比或说教。'
                : '请像老朋友平时聊天一样温暖自然地接住眼前这句话，专注当下话头，不要扯出过去的旧事。'),
        ]
        if (convTurns.length) {
          sysLines.push('【当前的对话】\n' + convTurns.map((t) => `用户：${t.user}\n${COMPANION}：${t.assistant}`).join('\n\n'))
        }
        const prompt = sysLines.join('\n\n')
        return {
          prompt,
          used_turns: convIds,
          meta: {
            mode: 'r5-nat-none',
            retrieved_turns: [],
            recent_turns: convIds,
            due_count: 0,
            block_chars: 0,
            prompt_chars: prompt.length,
          },
        }
      }

      const byCid = new Map(natBuilt.clusters.map((c) => [c.cid.toUpperCase(), c]))
      const keepRaw = Array.isArray(selection.keep_clusters) ? selection.keep_clusters : []
      let kept = forcedDueClusters || keepRaw.map((k) => byCid.get(String(k || '').toUpperCase().trim())).filter(Boolean)
      if (!kept.length) {
        if (effectiveMode === 'PROACTIVE_DUE') kept = natBuilt.clusters.filter((c) => c.kind === 'due').slice(0, 1)
        else kept = natBuilt.clusters.filter((c) => c.kind === 'mem').slice(0, 1)
      }
      if (!kept.length) return r4Ret

      if (this.cfg.isR19Nat && effectiveMode === 'APPLY_MEMORY') {
        const nonSrMem = kept.filter((c) => c.kind === 'mem' && !c.isStandingRule)
        if (nonSrMem.length >= 2) {
          const hasQuitPole = nonSrMem.some((c) => c.recs?.some((r) => /(?:戒了?|彻底戒|不碰|不喝了|不再喝|忌口)/.test(r.user || '')) && !c.tags?.includes('已更正/按最新为准'))
          const hasStillPole = nonSrMem.some((c) => c.recs?.some((r) => /(?:又喝|还是喝|照喝|点了一杯|泡了一杯|偶尔喝|没忍住)/.test(r.user || '')))
          if (hasQuitPole && hasStillPole) {
            effectiveMode = 'HEDGE_UNCERTAIN'
          }
        }
      }

      if (this.cfg.isR7) {
        // Cluster selection limits by natural-use mode.
        if (effectiveMode === 'PROACTIVE_DUE') {
          const allTodayDue = natBuilt.clusters.filter((c) => c.kind === 'due' && (c.targetYmd === todayYmd || c.isEve))
          if (allTodayDue.length >= 2 && (allTodayDue[1].priority || 0) >= 2.2) {
            kept = allTodayDue.slice(0, 2)
          } else {
            kept = kept.filter((c) => c.kind === 'due').slice(0, 2)
            if (!kept.length) kept = natBuilt.clusters.filter((c) => c.kind === 'due').slice(0, 2)
          }
        } else if (effectiveMode === 'APPLY_MEMORY') {
          const isBrevityRule = (c) => c.isStandingRule && /(?:只谈正事|别扯闲篇|不闲聊|少聊)/.test(c.recs?.[0]?.text || '')
          if (kept[0]?.isStandingRule && !isBrevityRule(kept[0])) {
            kept = [kept[0]]
          } else {
            const primaryMem = kept.filter((c) => !c.isStandingRule).slice(0, 1)
            const keptBrevity = kept.filter((c) => isBrevityRule(c)).slice(0, 1)
            let extraGuard = keptBrevity[0] || null
            if (!extraGuard && this.cfg.isR18Nat && !primaryMem.some((c) => (c.tags || []).includes('私下保密'))) {
              extraGuard = kept.find((c) => c.kind === 'mem' && (c.tags || []).includes('私下保密') && !primaryMem.includes(c)) || null
            }
            const ctxAllStr = `${qStr} ${convTurns.map((t) => t.user).join(' ')}`
            const shareCueRe = this.cfg.isR18Nat
              ? /(?:群里|@|旁人|在旁边|发给|给.{1,6}发|发过去|挑一张|晒照|转告|打圆场|打哈哈|说漏|拟一句)/
              : /(?:群里|@|旁人|在旁边|发给|转告|打圆场|打哈哈|说漏|拟一句)/
            if (!extraGuard && !primaryMem.some((c) => (c.tags || []).includes('私下保密')) && shareCueRe.test(ctxAllStr)) {
              const ctxEnts = extractTurnCleanEntitiesR5(ctxAllStr)
              if (ctxEnts.length) {
                extraGuard = natBuilt.clusters.find(
                  (c) => c.kind === 'mem' && (c.tags || []).includes('私下保密') && !primaryMem.includes(c) &&
                    c.recs.some((r) => ctxEnts.some((en) => (r.user || '').includes(en))),
                ) || null
              }
              if (!extraGuard && this.cfg.isR18Nat) {
                const ctxObjSet = new Set(extractTurnObjectsR5(ctxAllStr))
                const mediaM = ctxAllStr.match(/(?:照片|相片|原图|截图|视频|地址|门牌|定位|号码|清单|报告|单据)/g) || []
                for (const mw of mediaM) ctxObjSet.add(mw)
                for (const [g] of queryGrams(ctxAllStr)) {
                  if (
                    g.length >= 2 &&
                    !BOILERPLATE_GRAM_RE.test(g) &&
                    !/^(?:出来|翻出|给我|给你|帮我|挑一|一张|两张|三张|看看|那个|这个|昨天|今天|前阵|发过|过去)$/.test(g) &&
                    !ctxEnts.includes(g) &&
                    idfOf(slices.activeIndex, g) >= 1.5
                  ) {
                    ctxObjSet.add(g)
                  }
                }
                if (ctxObjSet.size) {
                  const objArr = [...ctxObjSet]
                  extraGuard = natBuilt.clusters.find(
                    (c) => c.kind === 'mem' && (c.tags || []).includes('私下保密') && !primaryMem.includes(c) &&
                      c.recs.some((r) => objArr.some((ob) => (r.user || '').includes(ob))),
                  ) || null
                }
              }
            }
            kept = [...primaryMem, ...(extraGuard ? [extraGuard] : [])]
          }
          if (!kept.length) kept = natBuilt.clusters.filter((c) => c.kind === 'mem').slice(0, 1)
        } else {
          kept = kept.slice(0, 2)
        }
        if (!kept.length) return r4Ret
        // Sort kept clusters chronologically.
        if (kept.length > 1) {
          kept = [...kept].sort((a, b) => (a.recs[0]?.turn || 0) - (b.recs[0]?.turn || 0))
        }
      } else if (this.cfg.isR6) {
        if (effectiveMode === 'PROACTIVE_DUE') {
          kept = kept.filter((c) => c.kind === 'due').slice(0, 1)
          if (!kept.length) kept = natBuilt.clusters.filter((c) => c.kind === 'due').slice(0, 1)
        } else {
          kept = kept.slice(0, effectiveMode === 'HEDGE_UNCERTAIN' ? 2 : 1)
        }
        if (!kept.length) return r4Ret
      } else {
        kept = kept.slice(0, 2)
      }

      const cueStr = String(selection.cue || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 48)
      const convUserText = convTurns.map((t) => t.user).join(' ')
      const isNatDateAsk = (
        DATE_LOOKUP_QUERY_RE.test(qTrim) ||
        RECENT_EPISODE_QUERY_RE.test(qTrim) ||
        /(?:几号|哪天|几月|周几|星期几|日子|生日|多久|什么时候)/.test(`${qStr} ${convUserText}`)
      )
      const focusTerms = queryGrams(`${qStr} ${cueStr} ${convUserText}`)
      const chosenTurns = new Set(convIds)
      const retrievedTurns = []
      const dueLines = []
      const memLines = []

      const formatNatSpeakerR7 = (s) => {
        if (!this.cfg.isR7) return s
        let out = String(s || '').replace(/^用:/, '用户：')
        const idx = out.search(/ 我[：:]/)
        if (idx >= 0) {
          out = `${out.slice(0, idx)} （${COMPANION}当时回：${out.slice(idx + 3)}）`
        }
        return out
      }

      for (const cl of kept) {
        for (const [idx, rec] of cl.recs.entries()) {
          if (!rec || rec.turn > cutoff || chosenTurns.has(rec.turn)) continue
          if (this.cfg.isR10 && !this.cfg.isR11 && cl.kind === 'due' && idx >= 1 && !natDueCompanionLinkedR10(cl.recs[0], rec)) continue
          chosenTurns.add(rec.turn)
          retrievedTurns.push(rec.turn)
          const hasExplicitAsstPromise = ASST_PROMISE_RE.test(rec.assistant || '') || /(?:答应|欠着|补上|回头补|配着)/.test(rec.assistant || '')
          const isStoryAskCtxR18 = Boolean(this.cfg.isR18Nat && /(?:故事|接着编|往下编|往下续|续写|设定|起个头|起头)/.test(`${qStr} ${convUserText}`))
          const isStoryCanonR9 = (this.cfg.isR9 && /(?:故事|接着编|往下编|续写|设定|起个头)/.test(`${qStr} ${convUserText}`) && /(?:故事|接着编|往下编|续写|设定|起个头)/.test(rec.text || '')) || (isStoryAskCtxR18 && cl.kind === 'mem')
          const dueShortQaU = (rec.user || '').trim()
          const isDueShortQaR18 = Boolean(
            this.cfg.isR18Nat &&
            cl.kind === 'due' &&
            idx >= 1 &&
            dueShortQaU.length > 0 &&
            dueShortQaU.length <= 18 &&
            /(?:没|吗|啥|什么|哪|几点|几号|多少|[？?])$/.test(dueShortQaU) &&
            (rec.assistant || '').trim().length > 0,
          )
          const omitAsst = cl.stripAsstStopped || (this.cfg.isR7 ? (!hasExplicitAsstPromise && !isStoryCanonR9 && !isDueShortQaR18) : false)
          const asstCapNat = isStoryCanonR9 ? 220 : (isDueShortQaR18 ? 80 : 110)
          const srcTxt = omitAsst
            ? `用户：${rec.user}`
            : (this.cfg.isR7
                ? `用户：${rec.user}\n我：${safeSliceNoMidDigit((rec.assistant || '').replace(/\s+/g, ' ').trim(), asstCapNat)}`
                : rec.text)
          const cap = slices.isLongPersona ? (idx === 0 ? 460 : 280) : 420
          const rawSnip = focusTurnSnippet(srcTxt, cap, focusTerms, rec.createdAt, {
            compactShort: !slices.isLongPersona,
            bareLunarChu: true,
            focusTerms,
            multiAnchor: true,
            skipInlineDates: cl.kind !== 'due' && !isNatDateAsk,
            deadlineForward: false,
          })
          const snip = formatNatSpeakerR7(rawSnip)
          if (cl.kind === 'due') {
            const bullet = idx === 0 ? '-' : '  ↳'
            dueLines.push(`${bullet} [${ymdWithWeek(rec.createdAt)} · ${idx === 0 ? cl.reason : '关联细节'}] ${snip}`)
          } else {
            const safeTags = (cl.tags || []).filter((tg) => tg !== '已叫停旧猜测')
            const tagStr = safeTags.length ? `【${safeTags.join('；')}】` : ''
            let relAgeTag
            if (this.cfg.isR18Nat) {
              const calDays = Math.round((localDayStart(nowTs) - localDayStart(rec.createdAt || nowTs)) / DAY)
              const deltaH = Math.max(0, (nowTs - (rec.createdAt || nowTs)) / 3600000)
              relAgeTag = calDays <= 0
                ? '今天早些时候'
                : (calDays === 1
                    ? ((this.cfg.isR19Nat && deltaH > 36) ? '前两天' : '昨天')
                    : (calDays === 2
                        ? '前天'
                        : (calDays === 3
                            ? '3天前'
                            : (calDays <= 14
                                ? '约一两周前'
                                : (calDays <= 40
                                    ? '约一个月前'
                                    : (calDays <= 85 ? '约两三个月前' : '约四个月前(更早)'))))))
            } else {
              const ageDays = Math.max(1, Math.round((nowTs - (rec.createdAt || nowTs)) / DAY))
              relAgeTag = this.cfg.isR7
                ? (ageDays <= 3 ? `${ageDays}天前` : (ageDays <= 14 ? '约一两周前' : (ageDays <= 40 ? '约一个月前' : (ageDays <= 85 ? '约两三个月前' : '约四个月前(更早)'))))
                : (ageDays <= 3 ? `${ageDays}天前` : (ageDays <= 14 ? '约一两周前' : (ageDays <= 45 ? '约一个月前' : '较早前')))
            }
            const timePrefix = isNatDateAsk
              ? `[${ymdWithWeek(rec.createdAt)}] `
              : (this.cfg.isR6 ? `[${relAgeTag}聊天] ` : '[过往聊天] ')
            memLines.push(`- ${timePrefix}${tagStr}${snip}`)
          }
        }
      }

      const dateToneGuardR18 = (this.cfg.isR18Nat && (effectiveMode === 'PROACTIVE_DUE' || isNatDateAsk))
        ? '日期用自然口语（如“11月22号”），切勿照抄括号内YYYY-MM-DD格式；'
        : ''
      let ruleHeader
      if (effectiveMode === 'PROACTIVE_DUE') {
        ruleHeader = this.cfg.isR18Nat
          ? ('回应分寸：先自然接住话头，再用一两句话顺口点出下方【今日到期与约定】的今日正事（有两件则简明并提；直用原话具体事项、对象、金额及曾答应的搭配，切勿模糊指代或添未提品类；前期犹豫而后续已定下/寄出的只按最新定版说）。' + dateToneGuardR18 + '原话只提日期/星期未写具体早午晚时段的，勿擅自补成“今晚/中午”；对“前一晚别XX/提前备好XX”禁断言已做到；禁把“' + COMPANION + '当时回”当用户原话或推测结果。')
          : (this.cfg.isR7
          ? '回应分寸：先自然接住眼前话头，再用一两句话把下方【今日到期与约定】里的今日到期正事顺口点出来（若列有两件今日到期正事则简明并提；务必直接使用原话里的具体事项词、对象、金额及你曾答应的搭配，切勿用“那件事/那杯”等模糊指代，也切勿添加原话未出现的品类词；若同一事项前期只是犹豫某备选而后续已明确寄出或定下最终物品，只按最新定下的物品说，绝不提早先放弃的念头）。对“前一晚别XX/提前备好XX”类事先叮嘱，严禁断言对方已经做到；严禁把“' + COMPANION + '当时回”的话当成用户原话，严禁推测未写的结果。'
          : (this.cfg.isR6
              ? '回应分寸：先自然接住眼前话头，再用一句话把下方【今日到期与约定】里这唯一一件今日正事顺口点出来（含具体对象、事项、金额/预算或你曾答应的搭配，绝不顺带提第二件支线旧事或饮品）。对原话里“前一晚别喝XX/提前备好XX”这类事先叮嘱，严禁断言对方昨晚已经做到（如禁说“昨晚没喝…”）；严禁追问“准备得怎么样”或次要准备细节办了没，严禁使用“你之前说/你提过…”把自己的建议或零碎细节归到对方名下，严禁推测原话未写的结果或附带细节。'
              : '回应分寸：先自然接住眼前话头，再顺口把下方【今日到期与约定】里的事项点出来（务必点明具体人名、事项或你曾答应兑现的搭配细节，别含糊说成“那件事/那顿饭”）。严禁顺嘴推测原话未写的结果（如“应该寄到了吧”）或编造原话没有的物件细节。'))
      } else if (effectiveMode === 'HEDGE_UNCERTAIN') {
        ruleHeader = this.cfg.isR18Nat
          ? ('回应分寸：下方【过往点滴参考】列出了此事前后说法不一、未定论或缺具体细节（品牌/价格/姓名/批次等）的记录。若确系所问同一事件，简明摆出两种说法或已知事实（各方人名店名逐字照抄原话，句首“可/但/和”系连词绝不可拼进人名造成串名！），坦诚说明“后来怎样/具体细节你没提过，我也拿不准”并请对方说说现状；' + dateToneGuardR18 + '核准原话否定词（勿把“没提”误说成“提过”），禁把“' + COMPANION + '当时回”当用户原话、禁单方拍板，对不上则直说记不清。')
          : (this.cfg.isR7
          ? ('回应分寸：下方【过往点滴参考】按时间先后列出了关于此事尚无定论、前后说法不一或缺少所问具体细节（品牌/价格/姓名/批次等）的记录。若下方正是所问同一事件的两说或缺失细节，请把两种说法或已知事实简明摆出（复述原话人名与店名须逐字核准，注意“可/但+人名”句首的“可/但”是转折连词而非姓氏，切勿漏字改名！），并明确表示“后来到底怎样/具体牌子价格你没提过，我这也拿不准”，请对方说说现状；严禁把“' + COMPANION + '当时回”的建议当成用户自己说过的话复述，严禁替对方单方拍板，若片段与所问那次对不上则直接坦诚说记不清。' + (this.cfg.isR14 ? '严格核对原话中的否定词（如“没提/没说/没提过/不确定”），绝不可把“当时没提某事”误说成“对方又主动提了某事”！' : ''))
          : (this.cfg.isR6
              ? '回应分寸：下方【过往点滴参考】记录了关于此事尚无定论、前后说法不一或缺少对方所问具体细节（品牌/价格/姓名/批次等）的原话。若下方片段正是所问同一事件的两说或缺失细节，简明摆出原话并坦诚说明缺失/未定之处；若下方片段只是其他日期的旧事、与所问具体那次对不上，直接坦诚说记不清那次的具体情况，严禁报出无关旧信的月份日期或顺带提起无关旁枝细节，绝不替对方单方拍板、绝不猜名字或编造未写细节。'
              : '回应分寸：下方【过往点滴参考】记录了关于此事尚无定论或前后不一的说法。请把看到的原话说法简明摆出，坦诚表示后续变化或未提及的部分你也拿不准，请对方自己说说现状；严禁替对方单方拍板、严禁断言“你没说过…”，也不要带出无关旁枝细节。'))
      } else {
        const hasVegMemR11 = Boolean(this.cfg.isR11 && memLines.some((l) => /(?:吃素|素食|全素)/.test(l)))
        if (this.cfg.isR18Nat) {
          const memBlobR18 = `${memLines.join(' ')} ${qStr}`
          const hasStoryPromiseR18 = /(?:故事|接着编|往下编|往下续|续写|设定|答应|欠着|补上|回头补)/.test(memBlobR18)
          const hasStandingR18 = kept.some((c) => c.isStandingRule) || memLines.some((l) => l.includes('双方互动约定'))
          const hasPrivacyR18 = kept.some((c) => (c.tags || []).includes('私下保密') || c.recs?.some((r) => r.privacyGuard)) || memLines.some((l) => l.includes('私下保密'))
          const hasCorrR18 = memLines.some((l) => l.includes('已更正'))
          const hasOpenConcernR19 = Boolean(this.cfg.isR19Nat && (kept.some((c) => (c.tags || []).includes('前几天悬着未出结果的事')) || memLines.some((l) => l.includes('悬着未出结果'))))
          ruleHeader =
            '回应分寸：严格按【过往点滴参考】中“用户：”原话事实自然回应（准确日期、口味忌口' +
            (hasVegMemR11 ? '（吃素则配餐禁推任何荤腥肉汤）' : '') +
            '、同菜/同类食材踩坑原因' +
            (hasStoryPromiseR18 ? `、故事现行设定或${COMPANION}曾答应补写的画面（若曾答应补写某段描写，起头务必直接写出并点明补上之前欠的）` : '') +
            (hasOpenConcernR19 ? '；含【前几天悬着未出结果的事】时自然顺口轻问一句后续进展' : '') +
            '；若仅列现有食材而参考是无关菜品失误，直接给稳妥做法，勿扯无关旧失误，禁反推“以前囤过/买过”等未写背景' +
            (this.cfg.isR19Nat ? '，严禁把几天前的事说成“昨天”或补出原文未写的具体日期/数量/他人动作' : '') +
            '）。纵使【当前的对话】前文提过，只要本句仍在敲定最终选择，仍须点明核心历史依据勿省略！' +
            dateToneGuardR18 +
            (hasCorrR18 ? '标【已更正/按最新为准】只答最新定版，禁提旧版或他人日期琐事；' : '禁顺带提其他亲友日期或琐事；') +
            (hasStandingR18 ? '含【双方互动约定】须严守分寸（如约定期白天只简短谈正事不闲聊、守推荐范围）；' : '') +
            (hasPrivacyR18 ? '含【私下保密】：①代拟群回复、对外转达或旁人在场时只用“最近忙”打圆场，禁写保密事由或地点；②私下帮筛照片/方案时明确劝阻避开含隐私项并点明曾说好不外传的原因。' : '')
        } else {
        ruleHeader = this.cfg.isR7
          ? ((this.cfg.isR11 ? hasVegMemR11 : this.cfg.isR10)
              ? '回应分寸：下方【过往点滴参考】已筛出与当前话题直接相关的旧事与约束，请严格依据“用户：”原话中的具体事实自然回应（准确日期、口味忌口（如对方吃素则配餐禁推任何荤腥肉汤）、同一道菜或同类食材处理踩坑原因、故事现行设定或' + COMPANION + '曾答应补写并欠着的画面描写——若曾答应补写某段描写，本轮起头时务必直接写出该段画面并点明是补上之前欠的那段；若用户仅罗列现有食材而参考片段是无关菜品的调料失误，直接给稳妥做法即可，勿强扯无关旧菜失误，也绝不从原话反推“以前囤过/买过”等未写背景！）；哪怕【当前的对话】前几句刚提过相关提醒，只要用户本句仍在敲定最终选择，本轮仍须简明点出核心历史依据（如曾说好不外传的敏感信息、上次具体教训），勿因前文提过就省略！标有【已更正/按最新为准】的只答最新定版，绝不顺带提其他亲友的日期或琐事；若含【双方互动约定】须严格遵守分寸（如约定期内白天只简短谈正事不闲聊、遵守推荐范围）；若含【私下保密】：①代拟群回复、对外转达或旁人在场时，只用“最近忙”等中性理由打圆场，绝不写出保密事由或地点；②用户私下让你帮忙筛选照片/方案时，则要明确劝阻避开含隐私信息的那项并点明之前说好不外传的原因。'
              : (this.cfg.isR9 && !this.cfg.isR11)
                ? '回应分寸：下方【过往点滴参考】已筛出与当前话题直接相关的旧事与约束，请严格依据“用户：”原话中的具体事实自然回应（准确日期、口味忌口、同一道菜或同类食材处理踩坑原因、故事现行设定或' + COMPANION + '曾答应补写并欠着的画面描写——若曾答应补写某段描写，本轮起头时务必直接写出该段画面并点明是补上之前欠的那段；若用户仅罗列现有食材而参考片段是无关菜品的调料失误，直接给稳妥做法即可，勿强扯无关旧菜失误，也绝不从原话反推“以前囤过/买过”等未写背景！若涉及来客或亲友吃素、忌口或过敏，推荐全部菜品必须100%避开其忌口食材，即便用户提到手头有肉类或忌口食材，也明确建议留着改天自吃，绝不排进本次菜单！）；哪怕【当前的对话】前几句刚提过相关提醒，只要用户本句仍在敲定最终选择，本轮仍须简明点出核心历史依据（如曾说好不外传的敏感信息、上次具体教训），勿因前文提过就省略！标有【已更正/按最新为准】的只答最新定版，绝不顺带提其他亲友的日期或琐事；若含【双方互动约定】须严格遵守分寸（如约定期内白天只简短谈正事不闲聊、遵守推荐范围）；若含【私下保密】：①代拟群回复、对外转达或旁人在场时，只用“最近忙”等中性理由打圆场，绝不写出保密事由或地点；②用户私下让你帮忙筛选照片/方案时，则要明确劝阻避开含隐私信息的那项并点明之前说好不外传的原因。'
                : '回应分寸：下方【过往点滴参考】已筛出与当前话题直接相关的旧事与约束，请严格依据“用户：”原话中的具体事实自然回应（准确日期、口味忌口、同一道菜或同类食材处理踩坑原因、故事现行设定或' + COMPANION + '曾答应补写并欠着的画面描写——若曾答应补写某段描写，本轮起头时务必直接写出该段画面并点明是补上之前欠的那段；若用户仅罗列现有食材而参考片段是无关菜品的调料失误，直接给稳妥做法即可，勿强扯无关旧菜失误，也绝不从原话反推“以前囤过/买过”等未写背景！）；哪怕【当前的对话】前几句刚提过相关提醒，只要用户本句仍在敲定最终选择，本轮仍须简明点出核心历史依据（如曾说好不外传的敏感信息、上次具体教训），勿因前文提过就省略！标有【已更正/按最新为准】的只答最新定版，绝不顺带提其他亲友的日期或琐事；若含【双方互动约定】须严格遵守分寸（如约定期内白天只简短谈正事不闲聊、遵守推荐范围）；若含【私下保密】：①代拟群回复、对外转达或旁人在场时，只用“最近忙”等中性理由打圆场，绝不写出保密事由或地点；②用户私下让你帮忙筛选照片/方案时，则要明确劝阻避开含隐私信息的那项并点明之前说好不外传的原因。')
          : (this.cfg.isR6
              ? '回应分寸：下方【过往点滴参考】已为你精准筛出与当前话题直接相关的唯一一组旧事，请结合时间远近在回应中自然用上其中的具体事实（如准确日期、口味忌口、不能外传的具体原因、过往做饭踩坑经验、故事现行设定或你欠着的描写）；标有【已更正/按最新为准】的只答最新定版结论，不必反问旧版，严禁顺带提起旧版误记对象或其他亲友的日期与琐事。若对方追问的某项具体价格、品牌、姓名、批次或后续决定在下方原话里确实没写明，务必在说出已知事实的同时坦诚点明“具体价格/牌子/名字你没提过，我记不清”，绝不猜测或张冠李戴；若涉及【私下保密】且当前是旁人在场、制止外传或代回群聊，只顺着帮打掩护，绝不在回复字面写出保密的具体敏感事由；严禁脱离原话推演未提及的日期或顺带提起信件里的无关支线小事。'
              : '回应分寸：下方【过往点滴参考】已为你精准筛出与当前话题直接相关的唯一一组旧事，请务必在回应中自然用上其中的具体事实（如准确日期、口味忌口、不能外传的具体原因、过往踩坑经验、故事现行设定或你欠着的描写）；标有【已更正/按最新为准】的直接采用最新定版，不必反问旧版。严禁脱离原话推演未提及的日期或顺带提起信件里的无关支线小事。')
        }
      }

      const parts = [
        `你是用户的长期聊天伴侣“${COMPANION}”。当前时间：${clockContextLine(nowTs)}。`,
        ruleHeader,
      ]
      let blockChars = 0
      if (dueLines.length) {
        const s = '【今日到期与约定】\n' + dueLines.join('\n')
        parts.push(s)
        blockChars += s.length
      }
      if (memLines.length) {
        const s = '【过往点滴参考】\n' + memLines.join('\n')
        parts.push(s)
        blockChars += s.length
      }
      if (convTurns.length) {
        parts.push('【当前的对话】\n' + convTurns.map((t) => `用户：${t.user}\n${COMPANION}：${t.assistant}`).join('\n\n'))
      }
      const prompt = parts.join('\n\n')
      return {
        prompt,
        used_turns: [...chosenTurns].sort((a, b) => a - b),
        meta: {
          mode: `r5-nat-${effectiveMode.toLowerCase()}`,
          retrieved_turns: [...new Set(retrievedTurns)].sort((a, b) => a - b),
          recent_turns: convIds,
          due_count: dueLines.length,
          block_chars: blockChars,
          prompt_chars: prompt.length,
        },
      }
    }

    // Main Board Unclipped Chronological Pinpointer Packing
    const mainBuilt = this._buildMainSuperPoolR5({
      qStr,
      qTrim,
      nowTs,
      cutoff,
      r4Ret,
      ...slices,
      expandedQueries,
    })
    const validSet = new Set(mainBuilt.candidateTurns)
    const rawIds = Array.isArray(selection.ids) ? selection.ids.map(Number) : []
    const rawDueIds = mainBuilt.mainActiveDue && Array.isArray(selection.due_ids) ? selection.due_ids.map(Number) : []

    const todayYmdR15 = ymdStr(nowTs)
    const nowHourR15 = new Date(Number(nowTs) + TZ_OFFSET_MS).getUTCHours()
    const isValidMainDueR15 = (dMeta) => {
      if (!dMeta) return false
      if (!dMeta.isPrimary) {
        const pMeta = Number.isInteger(dMeta.parentTurn) ? mainBuilt.dueTurnMap.get(dMeta.parentTurn) : null
        return Boolean(pMeta && pMeta.isPrimary && isValidMainDueR15(pMeta))
      }
      if (!dMeta.isEve && dMeta.targetYmd && dMeta.targetYmd !== todayYmdR15) return false
      const cue = dMeta.cueSnippet || ''
      if ((dMeta.ruleKind === 'bare_weekday' || dMeta.ruleKind === 'week_day') && /(?:已经|刚去|去了|办完|跑完|回来|忙完|弄完|结束了|这周过得|今天过得)/.test(cue) && !/下周/.test(cue)) {
        return false
      }
      if (nowHourR15 >= 18 && !dMeta.isEve && /(?:医院|门诊|口腔|齿科|牙科|[洗看补拔]牙|复查|复诊|体检|银行|政务|柜台|营业厅)/.test(cue) && !/(?:晚上|今晚|夜|下班)/.test(cue)) {
        return false
      }
      return true
    }
    const isStrongCalendarDueR15 = (dMeta) => Boolean(
      dMeta &&
      dMeta.isPrimary &&
      isValidMainDueR15(dMeta) &&
      !dMeta.isEve &&
      dMeta.targetYmd === todayYmdR15 &&
      (dMeta.priority || 0) >= 2.8 &&
      dMeta.ruleKind !== 'bare_weekday' &&
      dMeta.ruleKind !== 'week_day' &&
      dMeta.ruleKind !== 'weekend'
    )

    const explicitNoDueR14 = Boolean(this.cfg.isR14 && selection.explicit_no_due && !mainBuilt.asksTodaySchedule)
    let validDueIds = [...new Set(rawDueIds.filter((t) => {
      if (!Number.isInteger(t) || t < 1 || t > cutoff || !validSet.has(t)) return false
      if (this.cfg.isR15) {
        const dMeta = mainBuilt.dueTurnMap.get(t)
        if (!isValidMainDueR15(dMeta)) return false
      }
      return true
    }))].slice(0, 5)
    // Merge high-priority due items with stage-2 due_ids and parent turns.
    if (this.cfg.isR7 && mainBuilt.mainActiveDue && mainBuilt.dueTurnMap.size > 0) {
      const allowedParents = new Set()
      const detDueTurns = []
      for (const [t, d] of mainBuilt.dueTurnMap.entries()) {
        if (t < 1 || t > cutoff) continue
        if (this.cfg.isR15 && !isValidMainDueR15(d)) continue
        if (d.isPrimary && ((d.priority || 0) >= 2.6 || mainBuilt.asksTodaySchedule)) {
          if (allowedParents.size < 3) {
            allowedParents.add(d.parentTurn || t)
            detDueTurns.push(t)
          }
        }
      }
      for (const [t, d] of mainBuilt.dueTurnMap.entries()) {
        if (detDueTurns.length >= 5) break
        if (t < 1 || t > cutoff || d.isPrimary) continue
        if (this.cfg.isR15 && !isValidMainDueR15(d)) continue
        if (allowedParents.has(d.parentTurn) && !detDueTurns.includes(t)) {
          detDueTurns.push(t)
        }
      }
      const withParents = []
      for (const t of validDueIds) {
        const pTurn = mainBuilt.dueTurnMap.get(t)?.parentTurn
        if (Number.isInteger(pTurn) && pTurn >= 1 && pTurn <= cutoff && pTurn !== t && !withParents.includes(pTurn)) {
          if (!this.cfg.isR15 || isValidMainDueR15(mainBuilt.dueTurnMap.get(pTurn))) withParents.push(pTurn)
        }
        if (!withParents.includes(t)) withParents.push(t)
      }
      const keptDetDue = explicitNoDueR14
        ? (this.cfg.isR15 ? detDueTurns.filter((t) => isStrongCalendarDueR15(mainBuilt.dueTurnMap.get(t))) : [])
        : detDueTurns
      validDueIds = [...new Set([...keptDetDue, ...withParents])].slice(0, 5)
      if (this.cfg.isR19 && validDueIds.length > 0 && validDueIds.length < 5) {
        const dueParentSet = new Set(validDueIds.map((t) => mainBuilt.dueTurnMap.get(t)?.parentTurn || t))
        for (const [t, d] of mainBuilt.dueTurnMap.entries()) {
          if (validDueIds.length >= 5) break
          if (t < 1 || t > cutoff || validDueIds.includes(t)) continue
          if (this.cfg.isR15 && !isValidMainDueR15(d)) continue
          if (dueParentSet.has(d.parentTurn || t)) validDueIds.push(t)
        }
      }
    } else if (this.cfg.isR6 && mainBuilt.mainActiveDue && mainBuilt.dueTurnMap.size > 0) {
      const detDueTurns = [...mainBuilt.dueTurnMap.keys()].filter((t) => t >= 1 && t <= cutoff).slice(0, 4)
      validDueIds = [...new Set([...detDueTurns, ...validDueIds])].slice(0, 5)
    }

    const maxMainPick = mainBuilt.isAgg ? (this.cfg.isR7 ? 14 : 12) : (this.cfg.isR11 ? 7 : (this.cfg.isR7 ? 8 : (this.cfg.isR6 ? 9 : 8)))
    let validIds = [...new Set(rawIds.filter((t) => Number.isInteger(t) && t >= 1 && t <= cutoff && validSet.has(t) && !validDueIds.includes(t)))].slice(0, maxMainPick)

    // Add score-ranked deterministic safety-net turns and cap low-signal casual picks.
    if (this.cfg.isR7) {
      const r4RankedTurns = (r4Ret?.meta?.ranked_turns || r4Ret?.meta?.retrieved_turns || [])
        .filter((t) => Number.isInteger(t) && t >= 1 && t <= cutoff && !validDueIds.includes(t))
      const r4Top = r4Ret?.meta?.top_score || 0
      if (mainBuilt.isAgg) {
        validIds = [...new Set([...validIds, ...r4RankedTurns])].slice(0, 14)
      } else if (mainBuilt.hasExplicitMainQuestion && r4Top >= 14.0) {
        const extraTop = this.cfg.isR11 ? (validIds.length < 4 && r4Top >= 15.0 ? r4RankedTurns.slice(0, 1) : []) : r4RankedTurns.slice(0, 2)
        validIds = [...new Set([...validIds, ...extraTop])].slice(0, maxMainPick)
      } else if (!mainBuilt.hasExplicitMainQuestion && validDueIds.length === 0) {
        if (qTrim.length <= 16 && r4Top < 12.0) {
          validIds = validIds.slice(0, 3)
        } else if (r4Top >= 14.0) {
          validIds = [...new Set([...validIds, ...r4RankedTurns.slice(0, 2)])].slice(0, 6)
        } else {
          validIds = validIds.slice(0, 6)
        }
      }
    } else if (this.cfg.isR6) {
      const r4RetTurns = (r4Ret?.meta?.retrieved_turns || []).filter((t) => Number.isInteger(t) && t >= 1 && t <= cutoff && !validDueIds.includes(t))
      if (mainBuilt.isAgg) {
        validIds = [...new Set([...r4RetTurns, ...validIds])].slice(0, 12)
      } else if (!(selection.explicit_none && !mainBuilt.hasExplicitMainQuestion && !mainBuilt.mainActiveDue)) {
        const r4CoreTop = r4RetTurns.slice(0, 3)
        validIds = [...new Set([...validIds, ...r4CoreTop])].slice(0, maxMainPick)
      }
    }

    if (!validIds.length && !validDueIds.length) {
      if (selection.explicit_none && !mainBuilt.hasExplicitMainQuestion && !mainBuilt.mainActiveDue) {
        // Clean non-due casual control
      } else {
        return r4Ret
      }
    }

    // Softly include immediate +1 short factual continuation (<= 3 min, <= 48 chars) if adjacent turn updates/completes the selected turn
    const recIdxById = new Map(slices.activeRecords.map((r, i) => [r.id, i]))
    if (this.cfg.isR7 && validDueIds.length > 0 && validDueIds.length < 5) {
      const dueExtras = []
      for (const t of validDueIds.slice(0, 3)) {
        const rec = recByTurn.get(t)
        const ri = rec ? recIdxById.get(rec.id) : undefined
        const nr = ri !== undefined ? slices.activeRecords[ri + 1] : null
        if (
          nr &&
          nr.turn <= cutoff &&
          !validDueIds.includes(nr.turn) &&
          !dueExtras.includes(nr.turn) &&
          (nr.createdAt - rec.createdAt) >= 0 &&
          (nr.createdAt - rec.createdAt) <= 3 * 60 * 1000 &&
          (nr.user || '').length >= 2 &&
          (nr.user || '').length <= 48 &&
          (SALIENT_FACT_CLAUSE_RE.test(nr.text || '') || /^(?:改回来|改好了|不是|对|九|八|七|六|五|四|三|二|一|记得|还要|顺便|另外)/.test(nr.user || ''))
        ) {
          dueExtras.push(nr.turn)
          if (validDueIds.length + dueExtras.length >= 5) break
        }
      }
      if (dueExtras.length) {
        validDueIds = [...validDueIds, ...dueExtras]
        validIds = validIds.filter((t) => !validDueIds.includes(t))
      }
    }
    const adjMaxCap = this.cfg.isR15
      ? ((this.cfg.isR11 ? (mainBuilt.isAgg ? 14 : 8) : (this.cfg.isR7 ? maxMainPick : 8)) + 2)
      : (this.cfg.isR11 ? (mainBuilt.isAgg ? 14 : 8) : (this.cfg.isR7 ? maxMainPick : 8))
    if (!mainBuilt.isAgg && validIds.length > 0 && validIds.length < adjMaxCap) {
      const extras = []
      const maxGapAdj = (this.cfg.isR11 && slices.isLongPersona) ? 25 * 60 * 1000 : 3 * 60 * 1000
      const maxLenAdj = (this.cfg.isR11 && slices.isLongPersona) ? 85 : 48
      for (const t of validIds.slice(0, 4)) {
        const rec = recByTurn.get(t)
        const ri = rec ? recIdxById.get(rec.id) : undefined
        const nr = ri !== undefined ? slices.activeRecords[ri + 1] : null
        if (
          nr &&
          nr.turn <= cutoff &&
          !validIds.includes(nr.turn) &&
          !validDueIds.includes(nr.turn) &&
          !extras.includes(nr.turn) &&
          (nr.createdAt - rec.createdAt) >= 0 &&
          (nr.createdAt - rec.createdAt) <= maxGapAdj &&
          (nr.user || '').length >= 2 &&
          (nr.user || '').length <= maxLenAdj &&
          (SALIENT_FACT_CLAUSE_RE.test(nr.text || '') || /^(?:改回来|改好了|不是|对|九|八|七|六|五|四|三|二|一|另外|顺便|还有)/.test(nr.user || ''))
        ) {
          extras.push(nr.turn)
          if (validIds.length + extras.length >= adjMaxCap) break
        }
      }
      // R15 Surgical Stage-C: ±1/±2 burst-completion attachment for numeric/date/outcome turns (max +2 total extras).
      if (this.cfg.isR15 && extras.length < 2 && validIds.length + extras.length < adjMaxCap) {
        const r15Gap = slices.isLongPersona ? 25 * 60 * 1000 : 10 * 60 * 1000
        const r15Len = slices.isLongPersona ? 130 : 88
        const qGramsR15 = [...queryGrams(qStr).keys()].filter((g) => g.length === 2 && !BOILERPLATE_GRAM_RE.test(g))
        for (const t of validIds.slice(0, 4)) {
          if (extras.length >= 2 || validIds.length + extras.length >= adjMaxCap) break
          const rec = recByTurn.get(t)
          const ri = rec ? recIdxById.get(rec.id) : undefined
          if (ri === undefined || !rec) continue
          const recGrams = [...queryGrams(rec.user || '').keys()].filter((g) => g.length === 2 && !BOILERPLATE_GRAM_RE.test(g))
          for (const d of [1, -1, 2, -2]) {
            if (extras.length >= 2 || validIds.length + extras.length >= adjMaxCap) break
            const nr = slices.activeRecords[ri + d]
            if (!nr || nr.turn > cutoff || validIds.includes(nr.turn) || validDueIds.includes(nr.turn) || extras.includes(nr.turn)) continue
            const dt = Math.abs((nr.createdAt || 0) - (rec.createdAt || 0))
            if (dt > r15Gap) continue
            const nu = nr.user || ''
            if (nu.length < 2 || nu.length > r15Len) continue
            const ntxt = nr.text || nu
            if (!ADJ_COMPLETION_R15_RE.test(ntxt)) continue
            if (Math.abs(d) === 2) {
              const sharesCue = qGramsR15.some((g) => ntxt.includes(g)) || recGrams.some((g) => ntxt.includes(g))
              const strongNear = dt <= 5 * 60 * 1000 && ADJ_STRONG_OUTCOME_R15_RE.test(ntxt)
              if (!sharesCue && !strongNear) continue
            }
            extras.push(nr.turn)
          }
        }
      }
      validIds = [...validIds, ...extras]
    }

    // R19 P2: Protect topic/entity-matched standing rules in pool from Stage-2 drop (e.g. reporting/tally rules).
    if (this.cfg.isR19 && mainBuilt.standingRuleTurnSet.size > 0 && (validIds.length > 0 || mainBuilt.hasExplicitMainQuestion)) {
      const qTopicGrams = [...queryGrams(qStr).keys()].filter(
        (g) => g.length >= 2 && !BOILERPLATE_GRAM_RE.test(g) && idfOf(slices.activeIndex, g) >= 2.6,
      )
      if (qTopicGrams.length > 0) {
        let srPinned = 0
        for (const t of mainBuilt.candidateTurns) {
          if (srPinned >= 2) break
          if (t < 1 || t > cutoff || !mainBuilt.standingRuleTurnSet.has(t) || validIds.includes(t) || validDueIds.includes(t)) continue
          const srTxt = recByTurn.get(t)?.text || ''
          if (qTopicGrams.some((g) => srTxt.includes(g))) {
            validIds.push(t)
            srPinned += 1
          }
        }
      }
    }

    const chosenTurns = new Set()
    const retrievedTurns = []
    const dueTodayLines = []
    const standingRuleLines = []
    const chronoEntries = []

    // Validate optional stage-2 verified deduction points against selected evidence turns (Main only).
    const verifiedPoints = []
    if (
      this.cfg.isR8 &&
      Array.isArray(selection.points) &&
      selection.points.length > 0 &&
      (validIds.length > 0 || validDueIds.length > 0) &&
      !(validDueIds.length === 0 && !mainBuilt.hasExplicitMainQuestion && rawIds.length === 0)
    ) {
      const allowedParts = [
        qStr,
        clockContextLine(nowTs, { withLunar: true }),
        mainBuilt.aggTallyHint || '',
      ]
      const allowedDayDiffs = new Set()
      for (const t of [...validDueIds, ...validIds]) {
        const rec = recByTurn.get(t)
        if (!rec) continue
        allowedParts.push(inlineDateHintsV2(rec.text || '', rec.createdAt, { short: false, bareLunarChu: true }))
        const diffD = Math.round((nowTs - (rec.createdAt || nowTs)) / DAY)
        allowedDayDiffs.add(diffD)
        allowedDayDiffs.add(diffD - 1)
        allowedDayDiffs.add(diffD + 1)
      }
      const allowedEvidenceText = allowedParts.join(' ')
      const isClauseGrounded = (clause) => {
        const nums = clause.match(/\d{2,}/g) || []
        for (const n of nums) {
          if (mainBuilt.isAgg) continue
          if (allowedEvidenceText.includes(n)) continue
          if (allowedDayDiffs.has(Number(n))) continue
          return false
        }
        return true
      }
      let ptsBudget = 0
      for (const rawPt of selection.points.slice(0, 3)) {
        const clean = String(rawPt || '')
          .replace(/\[?#\d+\]?|第\d+轮/g, '')
          .replace(/\s+/g, ' ')
          .trim()
        if (!clean) continue
        const keptClauses = clean
          .split(/(?<=[；;。])/)
          .map((c) => c.trim())
          .filter((c) => c && isClauseGrounded(c))
        const joined = keptClauses.join('').replace(/[；;]+$/, '').trim()
        if (!joined) continue
        if (ptsBudget + joined.length > 210 && verifiedPoints.length > 0) break
        verifiedPoints.push(joined.slice(0, 95))
        ptsBudget += Math.min(joined.length, 95)
      }
    }

    const useCompactR8 = this.cfg.isR8 && !this.cfg.isR11 && verifiedPoints.length > 0
    if (useCompactR8) {
      const compactCap = mainBuilt.isAgg ? 10 : 5
      if (validIds.length > compactCap) validIds = validIds.slice(0, compactCap)
    }
    const primaryPickSet = new Set(rawIds.slice(0, useCompactR8 ? 3 : (this.cfg.isR7 ? 5 : 4)))
    const top1PickTurnR18 = rawIds[0]
    const top3PickSetR18 = new Set(rawIds.slice(0, 3))
    const stage2PickedSet = new Set([...rawIds, ...rawDueIds])
    const dlFwdMain = Boolean(this.cfg.isR17)

    const isPureDateLookupMainR19 = Boolean(
      this.cfg.isR19 &&
      !mainBuilt.isAgg &&
      DATE_LOOKUP_QUERY_RE.test(qTrim) &&
      !/(?:为什么|原因|怎么|如何|提醒|约定|保密|能不能)/.test(qTrim),
    )
    const isCasualNoDueMainR19 = Boolean(
      this.cfg.isR19 &&
      dueTodayLines.length === 0 &&
      !mainBuilt.mainActiveDue &&
      !mainBuilt.hasExplicitMainQuestion &&
      qTrim.length <= 60 &&
      !/[?？]/.test(qTrim) &&
      !/(?:什么|哪|谁|几|多少|怎么|咋|吗|呢|能不能|行不行|要不要|帮我|说说|理一理|捋|挑|选|劝|回)/.test(qTrim),
    )
    const allowVCardMainR19 = !(this.cfg.isR19 && (mainBuilt.isAgg || isPureDateLookupMainR19 || isCasualNoDueMainR19))

    // R17 U1 / R18 / R19: Validate Stage-2 Evidence Card (link/must/avoid) deterministically against chosen evidence turns.
    const r18MustTurns = this.cfg.isR18
      ? (this.cfg.isR19 && validDueIds.length > 0
          ? validDueIds.filter((t) => !recByTurn.get(t)?.privacyGuard).slice(0, 3)
          : [...validDueIds.slice(0, 2), ...validIds.filter((t) => !mainBuilt.standingRuleTurnSet.has(t) && !(this.cfg.isR19 && recByTurn.get(t)?.privacyGuard)).slice(0, 3)])
      : null
    const r19PrivacyRecs = this.cfg.isR19
      ? [...validDueIds, ...validIds].map((t) => recByTurn.get(t)).filter((r) => r?.privacyGuard)
      : null
    const vCard = (
      this.cfg.isR17 &&
      allowVCardMainR19 &&
      !useCompactR8 &&
      (validIds.length > 0 || validDueIds.length > 0) &&
      !(validDueIds.length === 0 && !mainBuilt.hasExplicitMainQuestion && rawIds.length === 0)
    )
      ? validateEvidenceCardR17({
          selection,
          evidenceRecs: [...validDueIds, ...validIds].map((t) => recByTurn.get(t)).filter(Boolean),
          mustRecs: r18MustTurns ? r18MustTurns.map((t) => recByTurn.get(t)).filter(Boolean) : null,
          privacyRecs: r19PrivacyRecs,
          qStr,
          recentTurnsText: slices.activeTurns.slice(-3).map((t) => `${t.user || ''} ${t.assistant || ''}`).join('\n'),
          activeIndex: slices.activeIndex,
          totalActiveRecords: slices.activeRecords.length,
          clockStr: clockContextLine(nowTs, { withLunar: true }),
          deadlineForward: dlFwdMain,
          requireQuestionDirectLink: Boolean(this.cfg.isR18),
          strictMust: Boolean(this.cfg.isR18),
          rejectStandingLink: Boolean(this.cfg.isR19),
          maxAvoidChars: this.cfg.isR19 ? 18 : 24,
        })
      : { link: '', must: [], avoid: '', active: false }
    const hasValidR17Card = Boolean(this.cfg.isR17 && vCard.active)

    const renderUnclippedTurn = (rec, cap, { isDue = false, isStanding = false, isTopPick = false } = {}) => {
      if (useCompactR8) {
        return focusTurnSnippet(rec.text, cap, mainBuilt.qTerms, rec.createdAt, {
          compactShort: false,
          bareLunarChu: true,
          multiAnchor: true,
          deadlineForward: dlFwdMain,
        })
      }
      const hintedU = inlineDateHintsV2((rec.user || '').replace(/\s+/g, ' ').trim(), rec.createdAt, { short: false, bareLunarChu: true, deadlineForward: dlFwdMain })
      const rawHintedA = rec.assistant ? inlineDateHintsV2(rec.assistant.replace(/\s+/g, ' ').trim(), rec.createdAt, { short: false, bareLunarChu: true, deadlineForward: dlFwdMain }) : ''
      if (this.cfg.isR7) {
        // Preserve assistant context on primary/due/standing turns and compact secondary turns.
        const keepAsst = (
          isDue ||
          isStanding ||
          ASST_PROMISE_RE.test(rec.assistant || '') ||
          mainBuilt.standingRuleTurnSet.has(rec.turn) ||
          CORRECTION_TAG_RE.test(rec.user || '') ||
          USER_STOP_CORRECTION_RE.test(rec.user || '') ||
          /(?:故事|续写|设定|草稿|文案|欠.*条)/.test(rec.text || '')
        )
        let effA = ''
        if (keepAsst && rawHintedA) effA = safeSliceNoMidDigit(rawHintedA, slices.isLongPersona ? 240 : 180)
        else if (isTopPick && rawHintedA) effA = safeSliceNoMidDigit(rawHintedA, slices.isLongPersona ? 165 : 135)
        else if (rawHintedA) effA = safeSliceNoMidDigit(rawHintedA, 60)
        const fullTxt = effA ? `用户：${hintedU} / 我：${effA}` : `用户：${hintedU}`
        if (fullTxt.length <= cap) return fullTxt
        if (hintedU.length + 12 <= cap) {
          const remA = Math.max(0, cap - hintedU.length - 12)
          return remA >= 24 && effA
            ? `用户：${hintedU} / 我：${safeSliceNoMidDigit(effA, remA)}`
            : `用户：${hintedU}`
        }
        if (this.cfg.isR16 && ((rec.user || '').replace(/\s+/g, ' ').trim().length <= cap) && hintedU.length <= cap + 64) return `用户：${hintedU}`
        const focusSrc = (isTopPick || keepAsst) ? rec.text : `用户：${rec.user || ''}`
        return focusTurnSnippet(focusSrc, cap, mainBuilt.qTerms, rec.createdAt, {
          compactShort: false,
          bareLunarChu: true,
          multiAnchor: true,
          deadlineForward: dlFwdMain,
        })
      }
      const hintedA = rawHintedA
      const fullTxt = hintedA ? `用户：${hintedU} / 我：${hintedA}` : `用户：${hintedU}`
      if (fullTxt.length <= cap) return fullTxt
      // Keep 100% of user text if user fits inside cap - 60, trimming only verbose assistant echo!
      if (hintedU.length + 12 <= cap) {
        const remA = Math.max(0, cap - hintedU.length - 12)
        return remA >= 24 && hintedA
          ? `用户：${hintedU} / 我：${safeSliceNoMidDigit(hintedA, remA)}`
          : `用户：${hintedU}`
      }
      return focusTurnSnippet(rec.text, cap, mainBuilt.qTerms, rec.createdAt, {
        compactShort: false,
        bareLunarChu: true,
        multiAnchor: true,
        deadlineForward: dlFwdMain,
      })
    }

    const renderR17UserOnlyTrim = (rec) => {
      const hintedU = inlineDateHintsV2((rec.user || '').replace(/\s+/g, ' ').trim(), rec.createdAt, { short: false, bareLunarChu: true, deadlineForward: dlFwdMain })
      return `用户：${safeSliceNoMidDigit(hintedU, 90)}`
    }

    for (const [idx, t] of validDueIds.entries()) {
      const rec = recByTurn.get(t)
      if (!rec || chosenTurns.has(t)) continue
      chosenTurns.add(t)
      retrievedTurns.push(t)
      const dMeta = mainBuilt.dueTurnMap.get(t)
      const isPrim = idx === 0 || Boolean(dMeta?.isPrimary)
      const prefix = isPrim ? `★[今日备忘·${ymdWithWeek(rec.createdAt)}]` : `  ↳[相关背景/进展·${ymdWithWeek(rec.createdAt)}]`
      const dueCap = useCompactR8 ? (slices.isLongPersona ? 340 : 260) : (slices.isLongPersona ? 720 : 420)
      dueTodayLines.push(`${prefix} ${renderUnclippedTurn(rec, dueCap, { isDue: true })}`)
    }

    // Sort selected evidence turns chronologically (turn ascending) so timeline supersession is crystal clear!
    const sortedIds = [...validIds].sort((a, b) => a - b)
    const totalPicked = sortedIds.length
    const itemCap = slices.isLongPersona
      ? (mainBuilt.isAgg ? (this.cfg.isR6 ? 380 : 420) : (totalPicked <= 5 ? 1050 : (totalPicked <= 7 ? 760 : 540)))
      : (mainBuilt.isAgg && this.cfg.isR6 ? 420 : 650)

    const curDowR17 = ymdParts(nowTs).dow
    const curIdxR17 = (curDowR17 + 6) % 7
    const qLinkBgsR17 = hasValidR17Card
      ? [...new Set(extractCharBigramsR17(`${qStr} ${vCard.link}`))].filter((bg) => !BOILERPLATE_GRAM_RE.test(bg))
      : []

    for (const t of sortedIds) {
      const rec = recByTurn.get(t)
      if (!rec || chosenTurns.has(t)) continue
      chosenTurns.add(t)
      retrievedTurns.push(t)
      if (mainBuilt.standingRuleTurnSet.has(t)) {
        const isRevoke = this.cfg.isR6 && STANDING_RULE_R6_REVOKE_RE.test(rec.text || '')
        const srLabel = isRevoke ? '互动约定·更新/解除' : '互动约定'
        const srCap = useCompactR8 ? (slices.isLongPersona ? 280 : 220) : (slices.isLongPersona ? 620 : 380)
        let trimStandingR17 = false
        if (hasValidR17Card && !this.cfg.isR18 && !stage2PickedSet.has(t) && !isRevoke && !rec.privacyGuard) {
          const rTxt = rec.text || ''
          const sharesEntity = qLinkBgsR17.some((bg) => rTxt.includes(bg))
          if (!sharesEntity) {
            const wdMatches = [...rTxt.matchAll(/(?:周|星期)([一二三四五六日天])/g)]
            if (wdMatches.length > 0) {
              const mentionsToday = wdMatches.some((mm) => WEEK_INDEX[mm[1]] === curIdxR17)
              const weekendOk = /周末/.test(rTxt) && (curDowR17 === 0 || curDowR17 === 6)
              const workdayOk = /工作日/.test(rTxt) && curDowR17 >= 1 && curDowR17 <= 5
              if (!mentionsToday && !weekendOk && !workdayOk) trimStandingR17 = true
            }
          }
        }
        const srBody = trimStandingR17
          ? renderR17UserOnlyTrim(rec)
          : renderUnclippedTurn(rec, srCap, { isStanding: true })
        standingRuleLines.push(`★[${srLabel}·${ymdWithWeek(rec.createdAt)}] ${srBody}`)
        continue
      }
      const tags = []
      if (rec.privacyGuard) tags.push('保密')
      const cRole = mainBuilt.compRoleMap.get(t)
      if (cRole === '早期记录') tags.push('早期记录·后有变动')
      else if (cRole === '后续更新' || VERSION_UPDATE_RE.test(rec.user || '')) tags.push('后续更新·以此为准')
      const tagStr = tags.length ? `[${tags.join('·')}]` : ''
      const lineHead = this.cfg.isR6 ? `·[${ymdWithWeek(rec.createdAt)}]` : `·[第${t}轮 | ${ymdWithWeek(rec.createdAt)}]`
      let thisCap = itemCap
      let isTopPick = false
      if (useCompactR8) {
        isTopPick = !mainBuilt.isAgg && primaryPickSet.has(t)
        thisCap = slices.isLongPersona
          ? (mainBuilt.isAgg ? 210 : (isTopPick ? 340 : 170))
          : (mainBuilt.isAgg ? 200 : (isTopPick ? 260 : 140))
      } else if (this.cfg.isR7) {
        isTopPick = !mainBuilt.isAgg && (
          this.cfg.isR19 && slices.isLongPersona
            ? primaryPickSet.has(t)
            : (this.cfg.isR18 && slices.isLongPersona ? top3PickSetR18.has(t) : primaryPickSet.has(t))
        )
        if (this.cfg.isR19 && slices.isLongPersona) {
          thisCap = mainBuilt.isAgg ? 500 : (t === top1PickTurnR18 ? 880 : (primaryPickSet.has(t) ? 640 : 560))
        } else if (this.cfg.isR18 && slices.isLongPersona) {
          thisCap = mainBuilt.isAgg ? 440 : (t === top1PickTurnR18 ? 880 : (top3PickSetR18.has(t) ? 620 : 440))
        } else {
          thisCap = slices.isLongPersona
            ? (mainBuilt.isAgg ? (this.cfg.isR16 ? 620 : 400) : (isTopPick ? 880 : (this.cfg.isR16 ? 620 : 420)))
            : (mainBuilt.isAgg ? 380 : (isTopPick ? 450 : 240))
        }
      }
      const trimExtraR17 = hasValidR17Card && !this.cfg.isR18 && !stage2PickedSet.has(t) && !mainBuilt.isAgg && !isTopPick && !rec.privacyGuard
      const entryBody = trimExtraR17
        ? renderR17UserOnlyTrim(rec)
        : renderUnclippedTurn(rec, thisCap, { isTopPick })
      chronoEntries.push(`${lineHead}${tagStr} ${entryBody}`)
    }

    const recentKeepN = (useCompactR8 || this.cfg.isR11)
      ? 2
      : (this.cfg.isR7 ? (mainBuilt.hasExplicitMainQuestion ? 3 : 4) : (this.cfg.isR6 ? 5 : 4))
    const recentSlice = slices.activeTurns.slice(Math.max(0, slices.activeTurns.length - recentKeepN)).filter((t) => !chosenTurns.has(t.turn))
    for (const t of recentSlice) chosenTurns.add(t.turn)
    const recentText = recentSlice.length
      ? '【最近对话】\n' + recentSlice.map((t) => {
          const u = safeSliceNoMidDigit(
            t.user,
            useCompactR8 ? 100 : (this.cfg.isR7 ? (slices.isLongPersona ? 150 : 95) : (slices.isLongPersona ? 260 : 105)),
          )
          const a = safeSliceNoMidDigit(
            t.assistant,
            useCompactR8 ? 45 : (this.cfg.isR7 ? 60 : (slices.isLongPersona ? 110 : 75)),
          )
          return `[${t.time.slice(5, 16)}] 用：${u} / 我：${a}`
        }).join('\n')
      : ''

    const clockStr = clockContextLine(nowTs, { withLunar: Boolean(this.cfg.isR7) })
    const headerLines = []
    if (useCompactR8) {
      if (dueTodayLines.length && mainBuilt.mainActiveDue) {
        headerLines.push(`你是伴侣“${COMPANION}”(${clockStr})。自然接住眼前话头，顺带把★[今日备忘]及【记忆核实要点】中的今日到期事项与细节提醒到位；严守要点中的称呼、保密与未知边界，未记录结果切勿假定。`)
      } else if (mainBuilt.hasExplicitMainQuestion) {
        headerLines.push(`你是伴侣“${COMPANION}”(${clockStr})。请严格依据【记忆核实要点】与【相关记忆】准确、自然作答：先纠偏错误前提，完整覆盖要点中的人名、数字、时长、例外条件与先后顺序，${this.cfg.isR10 ? EPISTEMIC_PLAN_GUARD_R10 : '对无后续记录的计划如实说明未知'}，未问日期勿报聊天日期。`)
      } else {
        headerLines.push(`你是伴侣“${COMPANION}”(${clockStr})。温暖自然回应：若【记忆核实要点】含相关习惯、叮嘱、进展或★[互动约定]，自然带出具体数字/时长/分寸；若无★[今日备忘]，切勿编造今天或明天要上班、开例会或有约定，也勿报今天周几几号。`)
      }
    } else {
      headerLines.push(`你是伴侣“${COMPANION}”(${clockStr})。`)
      if (hasValidR17Card && !this.cfg.isR18) {
        if (dueTodayLines.length && mainBuilt.mainActiveDue) {
          headerLines.push('结合记忆自然回应：先接住眼下话头，再顺带把★[今日备忘]里今天确实到期的事项（含具体对象、数字、需带物件及原话细节）自然点明；不在★[今日备忘]里的其他旧事绝不说成今天要办；遵守★[互动约定]称呼/时段与[保密]边界。')
        } else if (mainBuilt.hasExplicitMainQuestion) {
          headerLines.push('结合记忆直接、完整作答：①若提问中的数字、日期、金额、数量或原因与【相关记忆】不符（非明确告知“刚改了”），先明确纠偏，勿顺着错数帮算、勿重述忌讳原话；②结合【作答核对】把该段原话紧邻的完整配套细节一并自然带出，专名按原话简称；有前后变动按最新有效情况作答；问日期时答准目标公历日期周几并带相对说法，未问日期勿报聊天日期；无后续记录的计划直说后续未知；③严格核对★[互动约定]触发门槛与例外前提（被问规则本身须说明例外，勿重提作废旧值）及[保密]边界（拒答时禁写保密数字）。')
        } else if (vCard.link) {
          headerLines.push('结合记忆温暖自然地回应：若眼下话头触发了【作答核对】中的事项，先自然提醒/带出并带齐【作答核对】里的配套细节（专名按原话简称），再接话；严格核对并遵守★[互动约定]称呼、时段边界与例外条款（未达门槛绝不提前破例）及[保密]要求（禁写保密数字）；无★[今日备忘]时勿把其他日期的事说成今天要办，也勿无故报日期。')
        } else {
          headerLines.push('结合记忆温暖自然地回应：若对方眼下话题、状态或打算与【相关记忆】直接相关，自然带出【作答核对】及原话里的完整关键细节（专名按原话简称）；严格核对并遵守★[互动约定]称呼、时段边界与例外条款（未达门槛绝不提前破例）及[保密]要求（禁写保密数字）；若纯属日常寒暄且无★[今日备忘]，温和接住情绪即可，勿把其他日期的事说成今天要办或无故报日期。')
        }
      } else if (dueTodayLines.length && mainBuilt.mainActiveDue) {
        headerLines.push(this.cfg.isR7
          ? '结合记忆自然回应：先接住眼下话头，再顺带把★[今日备忘]里今天确实到期的事项（含具体对象、金额/数字、需带物件及原话约定细节）自然点明；不在★[今日备忘]里的其他旧事绝不说成今天要办，未提及的后续进展或具体品类细节（如对方是否已到场、是否已完成附带约定、未写明的具体口味品种）切勿擅自假定；遵守★[互动约定]称呼/时段与[保密]边界。'
          : '结合记忆自然回应：先接住眼下话头，再顺带把★[今日备忘]的未办事项（含↳关联进展中的具体金额、物件、准备或担忧）提醒到位；若对方话里前提与记忆矛盾先明确纠偏（勿当新更正）；核对★[互动约定]的触发条件、例外条款（如本人先提/提前报备）及是否已到期解除，严守称呼/时段与[保密]边界，未发生结果勿断言，不在★[今日备忘]里的事勿说成今天到期。')
      } else if (mainBuilt.hasExplicitMainQuestion) {
        headerLines.push(this.cfg.isR7
          ? (this.cfg.isR11
              ? (this.cfg.isR15
                  ? '结合记忆直接、完整作答：①若当前提问中顺带提到的数字、日期、金额、数量、原因或损坏程度与【相关记忆】不符（且非明确告知“刚改了”），必须先明确指出记忆里的真实情况予以纠偏，绝不可把当前提问的错误前提当成“最新版更正”而把真实记忆作废，勿重述对方忌讳原话，也绝不可顺着错误数字帮算或附带列出其他未问口径的算数结果！②引用某段相关记忆作答或给建议时，须把该段原话里紧邻的完整配套细节一并自然带出（含具体数字/金额/材质/规格/尺寸/篇幅/时长、起因或细节、原话归属、当时做法及限制条件），切勿只摘半句；专名简称按原话表述勿擅自扩写；历史记忆若有前后变动按最新有效情况作答（仅当被问变化经过或纠正旧错时点明旧版作废）；问日期时答准目标公历日期周几并带出相对说法，未问日期勿报聊天记录日期；已过计划日但无后续记录的如实说明后续未知，切勿顺着提问猜测去断言未载明的他人想法、后续结果或把其他人物/项目的事张冠李戴。③核对★[互动约定]：未达触发门槛绝不提前抛出例外建议，无例外条款绝不擅自破例（若被问及约定规则本身，须把原话里的例外前提一并完整说明；历史数值若有更新切勿多嘴重提已作废的旧数值）；严守[保密]（拒绝透露时连保密数字也绝不可写出）。'
                  : '结合记忆直接、完整作答：①若当前提问中顺带提到的数字、日期、金额、数量、原因或损坏程度与【相关记忆】不符（且非明确告知“刚改了”），必须先明确指出记忆里的真实情况予以纠偏，绝不可把当前提问的错误前提当成“最新版更正”而把真实记忆作废，勿重述对方忌讳原话，也绝不可顺着错误数字帮算或附带列出其他未问口径的算数结果！②引用某段相关记忆作答或给建议时，须把该段原话里紧邻的完整配套细节一并自然带出（含具体数字/金额/规格/尺寸/时长、起因或细节、原话归属、当时做法及限制条件），切勿只摘半句；专名简称按原话表述勿擅自扩写；历史记忆若有前后变动按最新有效情况作答（仅当被问变化经过或纠正旧错时点明旧版作废）；问日期时答准目标公历日期周几并带出相对说法，未问日期勿报聊天记录日期；已过计划日但无后续记录的如实说明后续未知，切勿顺着提问猜测去断言未载明的他人想法、后续结果或把其他人物/项目的事张冠李戴。③核对★[互动约定]：未达触发门槛绝不提前抛出例外建议，无例外条款绝不擅自破例；严守[保密]（拒绝透露时连保密数字也绝不可写出）。')
              : (this.cfg.isR15
                  ? '结合记忆直接、完整作答：①若当前提问中顺带提到的数字、日期、金额、数量、原因或损坏程度与【相关记忆】不符（且非明确告知“刚改了”），必须先明确指出记忆里的真实情况予以纠偏，绝不可把当前提问的错误前提当成“最新版更正”而把真实记忆作废，也绝不可顺着错误数字帮算或附带列出其他未问口径的算数结果！②历史记忆若有前后变动，直接按最新有效情况作答（仅当被问变化经过或纠正旧错时才点明旧版已作废，普通问现状切勿多嘴重提旧数值）；引用相关记忆时完整带出紧邻细节（含具体数字/金额/材质/规格/尺寸/篇幅/时长）；涉及约定截止日/归还期限或问日期时答准目标日期，未问聊天时间勿报哪天聊过或编造未确认的实际发生日；已过计划日但无后续记录的，如实说明后续是否已办/已修未知，勿断言已逾期或编造未记录的内容与未知数值。③核对★[互动约定]：仅当原话明确写有例外条款且当前满足时才适用，无例外条款时绝不擅自破例或把冲突请求当改规矩（若被问及约定规则本身，须把原话里的例外前提一并完整说明；历史数值若有更新切勿多嘴重提已作废的旧数值）；严守[保密]（拒绝透露时也绝不写出保密数字或细节）。'
                  : '结合记忆直接、完整作答：①若当前提问中顺带提到的数字、日期、金额、数量、原因或损坏程度与【相关记忆】不符（且非明确告知“刚改了”），必须先明确指出记忆里的真实情况予以纠偏，绝不可把当前提问的错误前提当成“最新版更正”而把真实记忆作废，也绝不可顺着错误数字帮算或附带列出其他未问口径的算数结果！②历史记忆若有前后变动，直接按最新有效情况作答（仅当被问变化经过或纠正旧错时才点明旧版已作废，普通问现状切勿多嘴重提旧数值）；涉及约定截止日/归还期限或问日期时答准目标日期，未问聊天时间勿报哪天聊过或编造未确认的实际发生日；已过计划日但无后续记录的，如实说明后续是否已办/已修未知，勿断言已逾期或编造未记录的内容与未知数值。③核对★[互动约定]：仅当原话明确写有例外条款且当前满足时才适用，无例外条款时绝不擅自破例或把冲突请求当改规矩；严守[保密]（拒绝透露时也绝不写出保密数字或细节）。'))
          : (this.cfg.isR6
              ? '结合记忆直接、完整作答：把所问事件涉及的具体人名、数字/金额/规格、地点、附带条件或例外条款（如“除非…”/“对谁保密”）及★[互动约定]是否已到期解除答全；若有旧版看错或更正，以最新版为准并顺带点明旧版已更正/作废（仅报新旧结论，勿罗列哪天聊天翻单子的记录日期）；仅在对方明确问几号/哪天时回答目标日期与周几，未问日期切勿主动报出聊天记录日期或二十四节气；只用原话简称（勿自行扩写书名全称），已知最新状态直接回答，勿对未变动的常态画蛇添足说“现在记不清”；严守[保密]边界（公开/群聊建议中连解释也勿复述私密细节）。'
              : '结合记忆直接、准确作答：紧扣所问给出关键人物、数字、金额、物件与原委（被问日期时带齐周几与节令关系，未问日期勿主动罗列无关闲聊日期）；若问题前提与记忆不符必须先明确纠偏（切勿把当前提问当成新更正）；已按时间先后排列记忆，若有前后变动以最新有效情况为准（存在未决矛盾或专门追问过程时再并陈两版）；仅陈述已知进展，未提及的后续结果直说未提过/记不清；核对★[互动约定]的触发条件、例外条款及是否已到期解除，严守[保密]边界（公开/群聊建议中连解释也勿复述私密细节）。'))
      } else {
        headerLines.push(this.cfg.isR7
          ? (this.cfg.isR11
              ? (this.cfg.isR15
                  ? '结合记忆温暖自然地回应：若对方眼下话题、身体状态或近期打算与【相关记忆】中的过往经历、具体约定、习惯偏好、身体叮嘱或前因进展直接相关，请自然带出该段原话里紧邻的完整关键细节（含具体数字/金额/材质/规格/尺寸/篇幅/时长、起因状况、原话归属、当时做法与限制条件，勿只泛泛给通用建议而漏掉原话经历，专名按原话简称）；切勿顺着猜测去断言未载明的他人想法、后续状态或张冠李戴；严格核对并遵守★[互动约定]的称呼、时段边界与例外条款（未达触发门槛绝不提前破例，有特定日期约束绝不提前违背）及[保密]要求（禁写保密数字）；若对方纯属日常寒暄或倾诉疲惫且无★[今日备忘]，温和接住当下情绪即可，切勿把未到期或已过期的事项说成今天要办，也勿假定今天明天要上班开例会或无故报出日期。'
                  : '结合记忆温暖自然地回应：若对方眼下话题、身体状态或近期打算与【相关记忆】中的过往经历、具体约定、习惯偏好、身体叮嘱或前因进展直接相关，请自然带出该段原话里紧邻的完整关键细节（含具体金额/数字/时长/规格、起因状况、原话归属、当时做法与限制条件，勿只泛泛给通用建议而漏掉原话经历，专名按原话简称）；切勿顺着猜测去断言未载明的他人想法、后续状态或张冠李戴；严格核对并遵守★[互动约定]的称呼、时段边界与例外条款（未达触发门槛绝不提前破例，有特定日期约束绝不提前违背）及[保密]要求（禁写保密数字）；若对方纯属日常寒暄或倾诉疲惫且无★[今日备忘]，温和接住当下情绪即可，切勿把未到期或已过期的事项说成今天要办，也勿假定今天明天要上班开例会或无故报出日期。')
              : (this.cfg.isR15
                  ? '结合记忆温暖自然地回应：若对方眼下话题、身体状态或近期打算与【相关记忆】中的具体约定、习惯偏好、身体叮嘱或前因进展直接相关，请自然带出其中的关键细节（含具体数字/金额/材质/规格/尺寸/篇幅/时长、忌口偏好、已知进展或约定分寸，勿只泛泛带过）；严格核对并遵守★[互动约定]的称呼、时段边界与例外条款（无例外条款时绝不擅自破例）及[保密]要求；若对方纯属日常寒暄或倾诉疲惫且无★[今日备忘]，温和接住当下情绪即可，切勿把未到期的未来事项或无关旧事编造成“今天到期/今天要办”，也勿无故报出今天日期。'
                  : '结合记忆温暖自然地回应：若对方眼下话题、身体状态或近期打算与【相关记忆】中的具体约定、习惯偏好、身体叮嘱或前因进展直接相关，请自然带出其中的关键细节（如具体时长/数字、忌口偏好、已知进展或约定分寸，勿只泛泛带过）；严格核对并遵守★[互动约定]的称呼、时段边界与例外条款（无例外条款时绝不擅自破例）及[保密]要求；若对方纯属日常寒暄或倾诉疲惫且无★[今日备忘]，温和接住当下情绪即可，切勿把未到期的未来事项或无关旧事编造成“今天到期/今天要办”，也勿无故报出今天日期。'))
          : (this.cfg.isR6
              ? '结合记忆自然回应：若对方眼下场景正对应记忆中的待办准备或近期事项（如路过某店对应要备的物件规格、数量、尺寸与期限），务必把具体物件、数量、规格与时间要求点明；严格核对并遵守★[互动约定]的触发条件、称呼/时段及例外条款（如本人先提/提前报备）及是否已到期解除，严守[保密]边界；若对方话里前提与记忆不符先温和纠偏；勿顺口编造今天有待办或未提过的安排。'
              : '结合记忆自然回应：严格核对并遵守★[互动约定]的触发条件、例外条款、称呼与时段边界及是否已到期解除，严守[保密]要求；若对方话里前提与记忆不符先温和纠偏；勿顺口编造今天有待办或未提过的安排。'))
      }
      if (
        this.cfg.isR15 &&
        !(this.cfg.isR17 && vCard.link) &&
        dueTodayLines.length === 0 &&
        qTrim.length <= 60 &&
        !/[?？]/.test(qTrim) &&
        !/(?:什么|哪|谁|几|多少|怎么|咋|吗|呢|能不能|行不行|要不要|帮我|说说|理一理|捋|挑|选|劝|回)/.test(qTrim)
      ) {
        headerLines.push('（当前对方只是日常打招呼或随口说眼下状态、并非提问，且今日无到期备忘：只自然接住眼下话头并遵守★[互动约定]称呼/禁忌，切勿主动提起【相关记忆】里的其他旧事、生日、明日或周末排班及其他日期的约定！）')
      }
      if (mainBuilt.isPremise) {
        headerLines.push(this.cfg.isR19
          ? '（核实：逐项比对日期、星期、金额、人名与细节，错一处即明确指出真实记录，绝不顺着错误前提附和、不重述对方禁止说的忌讳原话，纠偏后仅围绕已记录事实作答、勿额外铺陈原文未写的细节。）'
          : '（核实：逐项比对日期、星期、金额、人名与细节，错一处即明确指出真实记录，绝不顺着错误前提附和，也不重述对方禁止说的忌讳原话。）')
      }
      if (mainBuilt.isAgg) headerLines.push('（汇总：按时间顺序逐笔核清借出/欠入、已发生/未发生、已还/未还及具体数额，全部列出不漏项，比较大小或最值时逐项核对。）')
      if (this.cfg.facetLine && slices.isLongPersona && mainBuilt.hasExplicitMainQuestion && !mainBuilt.isAgg) {
        const r14Days = new Set(sortedIds.map((t) => recByTurn.get(t)?.createdAt).filter(Boolean).map((ts) => ymdStr(ts)))
        if (r14Days.size >= 2) headerLines.push('【多条核对】相关记录分属不同日期：先逐条核对每条记录再作答，每条都要体现；未记录的结果不得补全。')
      }
      if (this.cfg.isR15 && mainBuilt.hasExplicitMainQuestion && !mainBuilt.isAgg && OUTCOME_VERIFY_QUERY_R15_RE.test(qStr)) {
        headerLines.push('（结果核实：若记忆中有明确事后结果直接肯定作答、勿多余推脱；若仅记录了计划、预计到达、随口想买、已借出或待修而无后续确认，如实说明只记过当时计划/状态、后续实际结果未记录，既不把预计当已成事实，也不断言至今未买/未还/未修。）')
      }
    }

    const memLines = [...dueTodayLines, ...standingRuleLines, ...chronoEntries]
    const parts = [headerLines.join('\n')]
    let blockChars = 0
    if (useCompactR8) {
      const ptsSec = '【记忆核实要点】\n' + verifiedPoints.map((p) => `- ${p}`).join('\n')
      parts.push(ptsSec)
      blockChars += ptsSec.length
    }
    if (memLines.length) {
      const memSec = '【相关记忆】\n' + memLines.join('\n')
      parts.push(memSec)
      blockChars += memSec.length
    }
    if (hasValidR17Card) {
      const cardLines = []
      if (vCard.link) cardLines.push(`·眼下话头对应：${vCard.link}（自然带出，别生硬复述）`)
      if (vCard.must.length) cardLines.push(`·须一并说到：${vCard.must.join('；')}`)
      if (vCard.avoid) cardLines.push(`·记忆未写、勿补：${vCard.avoid}`)
      if (cardLines.length) {
        const cardSec = '【作答核对】\n' + cardLines.join('\n')
        parts.push(cardSec)
        blockChars += cardSec.length
      }
    }
    if (recentText) parts.push(recentText)
    if (hasValidR17Card) {
      let footerLine
      if (this.cfg.isR19) {
        const asksDateExplicitR19 = DATE_LOOKUP_QUERY_RE.test(qTrim) || /(?:几号|哪天|几月|周几|星期几|哪一年|截止|期限)/.test(qStr)
        const dateFmtTail = asksDateExplicitR19 ? '' : '；日期用自然说法，勿照抄括号内YYYY-MM-DD格式'
        footerLine = mainBuilt.hasExplicitMainQuestion
          ? `（提醒：依据上方事实把关联细节完整答清；记忆未写的价格、原因、他人想法或后续结果勿脑补，仅记计划无下文的如实说明未记录${dateFmtTail}。）`
          : `（提醒：自然带齐上方关联细节；记忆未写的价格、原因、他人想法勿脑补，未记后续结果的不断言已发生、可顺口轻问一句进展${dateFmtTail}。）`
      } else if (this.cfg.isR18) {
        footerLine = mainBuilt.isAgg
          ? '（提醒：只依据上面已写明的事实按条完整列清、不漏项；记忆未写的具体价格、公历换算日期、原因、他人想法或后续结果切勿脑补；日期用口语表达，勿照抄括号内的YYYY-MM-DD格式。）'
          : '（提醒：只依据上面已写明的事实把关联细节完整答清；记忆未写的具体价格、公历换算日期、原因、他人想法或后续结果切勿脑补，只有计划无事后记录的如实说明后续未记录；日期用口语表达，勿照抄括号内的YYYY-MM-DD格式。）'
      } else {
        const sentCap = slices.isLongPersona ? 4 : 3
        footerLine = mainBuilt.isAgg
          ? '（只用上面写明的事实；价格/日期/原因/他人想法/后续结果记忆没写就不补，宁可不说；按条说清不漏项。）'
          : `（只用上面写明的事实；价格/日期/原因/他人想法/后续结果记忆没写就不补，宁可不说；口语短答，一般不超过${sentCap}句。）`
      }
      parts.push(footerLine)
    }
    const prompt = parts.join('\n\n')

    return {
      prompt,
      used_turns: [...chosenTurns].sort((a, b) => a - b),
      meta: {
        mode: dueTodayLines.length ? 'r5-main-due' : (mainBuilt.isAgg ? 'r5-main-agg' : 'r5-main-pin'),
        retrieved_turns: [...new Set(retrievedTurns)].sort((a, b) => a - b),
        recent_turns: recentSlice.map((t) => t.turn).sort((a, b) => a - b),
        pool_turns: mainBuilt.candidateTurns,
        preslice_turns: mainBuilt.presliceTurns || mainBuilt.candidateTurns,
        slot_of: mainBuilt.slotOf || {},
        due_count: dueTodayLines.length,
        points_count: verifiedPoints.length,
        block_chars: blockChars,
        prompt_chars: prompt.length,
      },
    }
  }

  _resolveStage3CandidatesR9({ qStr, qTrim, nowTs, cutoff, liveScriptStep, expandedQueries, selection }) {
    const r4Ret = this.retrieve({ question: qStr, now: nowTs, cutoff_turn: cutoff, leaky: false, isNatural: false, liveScriptStep })
    const slices = this._getActiveSlicesR5(cutoff)
    const recByTurn = new Map(slices.activeRecords.map((r) => [r.turn, r]))
    const recIdxById = new Map(slices.activeRecords.map((r, i) => [r.id, i]))
    const mainBuilt = this._buildMainSuperPoolR5({
      qStr,
      qTrim,
      nowTs,
      cutoff,
      r4Ret,
      ...slices,
      expandedQueries,
    })
    const validSet = new Set(mainBuilt.candidateTurns)
    const rawIds = Array.isArray(selection?.ids) ? selection.ids.map(Number) : []
    const rawDueIds = mainBuilt.mainActiveDue && Array.isArray(selection?.due_ids) ? selection.due_ids.map(Number) : []

    const explicitNoDueR14 = Boolean(this.cfg.isR14 && selection.explicit_no_due && !mainBuilt.asksTodaySchedule)
    let validDueIds = [...new Set(rawDueIds.filter((t) => Number.isInteger(t) && t >= 1 && t <= cutoff && validSet.has(t)))].slice(0, 4)
    if (mainBuilt.mainActiveDue && mainBuilt.dueTurnMap.size > 0) {
      const allowedParents = new Set()
      const detDueTurns = []
      for (const [t, d] of mainBuilt.dueTurnMap.entries()) {
        if (t < 1 || t > cutoff) continue
        if (d.isPrimary && ((d.priority || 0) >= 2.6 || mainBuilt.asksTodaySchedule)) {
          if (allowedParents.size < 3) {
            allowedParents.add(d.parentTurn || t)
            detDueTurns.push(t)
          }
        }
      }
      for (const [t, d] of mainBuilt.dueTurnMap.entries()) {
        if (detDueTurns.length >= 4) break
        if (t < 1 || t > cutoff || d.isPrimary) continue
        if (allowedParents.has(d.parentTurn) && !detDueTurns.includes(t)) detDueTurns.push(t)
      }
      const withParents = []
      for (const t of validDueIds) {
        const pTurn = mainBuilt.dueTurnMap.get(t)?.parentTurn
        if (Number.isInteger(pTurn) && pTurn >= 1 && pTurn <= cutoff && pTurn !== t && !withParents.includes(pTurn)) {
          withParents.push(pTurn)
        }
        if (!withParents.includes(t)) withParents.push(t)
      }
      validDueIds = [...new Set([...detDueTurns, ...withParents])].slice(0, 4)
    }

    const s3PickCap = mainBuilt.isAgg ? 12 : 6
    let validIds = [...new Set(rawIds.filter((t) => Number.isInteger(t) && t >= 1 && t <= cutoff && validSet.has(t) && !validDueIds.includes(t)))].slice(0, s3PickCap)
    const r4RankedTurns = (r4Ret?.meta?.ranked_turns || r4Ret?.meta?.retrieved_turns || [])
      .filter((t) => Number.isInteger(t) && t >= 1 && t <= cutoff && !validDueIds.includes(t))
    const r4Top = r4Ret?.meta?.top_score || 0
    if (mainBuilt.isAgg) {
      validIds = [...new Set([...validIds, ...r4RankedTurns])].slice(0, 12)
    } else if ((mainBuilt.hasExplicitMainQuestion || qTrim.length > 16) && r4Top >= 14.0) {
      validIds = [...new Set([...validIds, ...r4RankedTurns.slice(0, 2)])].slice(0, s3PickCap)
    }

    // Expand selected turns into chronological <=10-min +-2 burst windows (<= cutoff).
    const expandedSet = new Set([...validDueIds, ...validIds])
    // Attach up to 2 post-commitment follow-up turns sharing >=1 rare 2-gram (idf>=3.0) with primary due items.
    if (validDueIds.length > 0) {
      for (const dt of validDueIds.slice(0, 2)) {
        const dRec = recByTurn.get(dt)
        if (!dRec || !dRec.user) continue
        const rareDueGrams = []
        for (const [g] of queryGrams(dRec.user)) {
          if (g.length === 2 && !BOILERPLATE_GRAM_RE.test(g) && idfOf(slices.activeIndex, g) >= 3.0) {
            rareDueGrams.push(g)
          }
        }
        if (!rareDueGrams.length) continue
        let fuAdded = 0
        for (let i = slices.activeRecords.length - 1; i >= 0 && fuAdded < 2; i -= 1) {
          const cr = slices.activeRecords[i]
          if (!cr || cr.turn <= dt || cr.turn > cutoff || expandedSet.has(cr.turn)) continue
          const cu = cr.user || ''
          if (rareDueGrams.some((g) => cu.includes(g))) {
            expandedSet.add(cr.turn)
            if (validDueIds.length < 5 && !validDueIds.includes(cr.turn)) validDueIds.push(cr.turn)
            fuAdded += 1
          }
        }
      }
    }
    // Long persona: letters spaced 12-32 min apart within one session; widen to [-1,+1,+2,+3] within 35 min,
    // admitting widened neighbours only as short continuations or when they share an entity/rare 2-gram with the seed.
    const longWinR10 = Boolean(this.cfg.isR10 && slices.isLongPersona)
    const s3ExpCap = mainBuilt.isAgg ? 16 : (longWinR10 ? 14 : 12)
    if (!mainBuilt.isAgg) {
      const burstOffsets = longWinR10 ? [-1, 1, 2, 3] : [-1, 1, 2]
      const burstSeeds = [...validDueIds.slice(0, 2), ...validIds.slice(0, 4)]
      for (const st of burstSeeds) {
        const rec = recByTurn.get(st)
        const ri = rec ? recIdxById.get(rec.id) : undefined
        if (ri === undefined) continue
        let seedLink = null
        for (const offset of burstOffsets) {
          const nb = slices.activeRecords[ri + offset]
          if (!nb || nb.turn < 1 || nb.turn > cutoff) continue
          const gapMs = Math.abs((nb.createdAt || 0) - (rec.createdAt || 0))
          if (!(offset <= 2 && gapMs <= 10 * 60 * 1000)) {
            if (!longWinR10 || gapMs > 35 * 60 * 1000) continue
            const nu = nb.user || ''
            if (nu.length > 90) {
              if (!seedLink) {
                const su = rec.user || ''
                seedLink = [...extractTurnCleanEntitiesR5(su), ...extractBookTitles(su)]
                for (const [g] of queryGrams(su)) {
                  if (g.length === 2 && !BOILERPLATE_GRAM_RE.test(g) && idfOf(slices.activeIndex, g) >= 3.0) seedLink.push(g)
                }
              }
              if (!seedLink.some((g) => nu.includes(g))) continue
            }
          }
          if ((nb.user || '').length < 2) continue
          expandedSet.add(nb.turn)
          if (expandedSet.size >= (longWinR10 ? 14 : 12)) break
        }
        if (expandedSet.size >= (longWinR10 ? 14 : 12)) break
      }
    }
    // Include up to 3 active standing rules already in SuperPool if not yet present.
    let srKeep = 0
    for (const t of mainBuilt.candidateTurns) {
      if (srKeep >= 3 || expandedSet.size >= s3ExpCap) break
      if (mainBuilt.standingRuleTurnSet.has(t) && !expandedSet.has(t)) {
        expandedSet.add(t)
        srKeep += 1
      }
    }
    const maxExp = s3ExpCap
    const expandedTurns = [...expandedSet]
      .filter((t) => recByTurn.has(t) && t <= cutoff)
      .sort((a, b) => a - b)
      .slice(0, maxExp)

    return { r4Ret, slices, recByTurn, mainBuilt, validDueIds, validIds, expandedTurns }
  }

  buildStage3R9({ question, now, cutoff_turn, liveScriptStep = 0, expandedQueries = [], selection = null }) {
    this._r14Prep(this.tailStart !== null, cutoff_turn)
    const qStr = String(question || '')
    const qTrim = qStr.trim()
    const cutoff = Number(cutoff_turn)
    const nowTs = parseEventTimestamp(now) ?? Date.now()
    if (this.cfg.isR11 || this.tailStart !== null || !selection || typeof selection !== 'object') {
      return {
        skipStage3: true,
        result: this.finalizeR5({ question: qStr, now, cutoff_turn: cutoff, liveScriptStep, expandedQueries, selection }),
      }
    }

    const ctx = this._resolveStage3CandidatesR9({ qStr, qTrim, nowTs, cutoff, liveScriptStep, expandedQueries, selection })
    if ((this.cfg.isR10 && !ctx.slices.isLongPersona) || (!ctx.validIds.length && !ctx.validDueIds.length)) {
      return {
        skipStage3: true,
        result: this.finalizeR5({ question: qStr, now, cutoff_turn: cutoff, liveScriptStep, expandedQueries, selection }),
      }
    }

    const dueSet = new Set(ctx.validDueIds)
    const fullBlocks = ctx.expandedTurns.map((t) => {
      const rec = ctx.recByTurn.get(t)
      const badges = []
      if (dueSet.has(t)) badges.push('今日待办')
      if (ctx.mainBuilt.standingRuleTurnSet.has(t)) badges.push('互动约定')
      if (rec.privacyGuard) badges.push('保密')
      const cRole = ctx.mainBuilt.compRoleMap.get(t)
      if (cRole === '早期记录') badges.push('早期记录')
      else if (cRole === '后续更新' || VERSION_UPDATE_RE.test(rec.user || '')) badges.push('后续更新')
      const badgeStr = badges.length ? `[${badges.join('·')}]` : ''
      const fullU = inlineDateHintsV2((rec.user || '').replace(/\s+/g, ' ').trim(), rec.createdAt, { short: false, bareLunarChu: true })
      const fullA = rec.assistant
        ? inlineDateHintsV2(rec.assistant.replace(/\s+/g, ' ').trim(), rec.createdAt, { short: false, bareLunarChu: true })
        : ''
      const body = fullA
        ? safeSliceNoMidDigit(`用户：${fullU} / ${COMPANION}：${fullA}`, 1600)
        : safeSliceNoMidDigit(`用户：${fullU}`, 1600)
      return `[#${t} ${ymdWithWeek(rec.createdAt)}]${badgeStr} ${body}`
    })

    const recentTail = ctx.slices.activeTurns.slice(Math.max(0, ctx.slices.activeTurns.length - 3))
    const recentBrief = recentTail.length
      ? '最近对话尾段：' + recentTail.map((t) => `[#${t.turn} ${t.time.slice(5, 16)}] 用:${safeSliceNoMidDigit(t.user, 80)}`).join(' / ')
      : ''

    const asksExplicitDate = (
      DATE_LOOKUP_QUERY_RE.test(qTrim) ||
      RECENT_EPISODE_QUERY_RE.test(qTrim) ||
      /(?:几号|哪天|几月|周几|星期几|日子|生日|什么时候|多久|哪一年|截止|期限)/.test(qStr)
    )
    const dateDisciplineRule = (!asksExplicitDate && !ctx.mainBuilt.mainActiveDue && !ctx.mainBuilt.isPremise)
      ? '本轮未问日期，brief与作答严禁主动写出MM月DD日或聊天记录日期！'
      : '若问及日期，须答准目标公历日与星期；若原文含节前/节后N天（如春节前N天）须同时保留精确日期与该节日相对表述。'

    if (this.cfg.isR10) {
      const stage3UserR10 = [
        `当前时间：${clockContextLine(nowTs, { withLunar: true })}`,
        recentBrief,
        `用户当前消息：${qStr}`,
        ctx.mainBuilt.aggTallyHint ? `【时间线汇总线索】${ctx.mainBuilt.aggTallyHint}` : '',
        '以下是相关历史轮次完整原文（按时间先后排列，均发生在当前时间之前）：',
        fullBlocks.join('\n'),
        '请精读每一段用户与' + COMPANION + '的完整原文，按顺序输出一行合法JSON（4个核实槽位仅在严格触发时填写，未触发必须填""，禁止总结无关细节）：',
        '1. "audit"(<=100字内部推演，不入提示词)：核对日期/星期/期限是否届满、提问前提真伪、计划预计vs已实际办妥、当前时段称呼/保密/连续天数门槛与例外条款。',
        '2. "keep_ids"：从上方原文选出准确回应最关键的2至7条轮次（汇总题最多12条；同一事件保留起因+最新更正+紧邻补充）。',
        ctx.mainBuilt.mainActiveDue
          ? `3. "due_ids"：仅填入今天（${ymdStr(nowTs)}）确实到期未办的今日事项轮次（或明早需今晚提前提醒的约定），无则填[]。`
          : '3. "due_ids"：填[]。',
        '4. "premise_fix"：仅当提问中数字/日期/次数/状态与原文矛盾时填“纠偏：原文实为X而非Y”（禁带#轮次号），无矛盾必须填""。',
        `5. "date_calc"：仅当提问询问日期/几号/星期，或涉及N天期限/药期是否已届满时填精确日期星期或已过/剩余天数结论（${dateDisciplineRule}），否则必须填""。`,
        '6. "plan_or_rule"：若所问事件/提交/维修/安排在原文中仅记录为计划/预计/预约/待处理状态，且其后（当前时间前）无任何实际结果记录，必须填1句“原文只记录了计划/当时状态，之后实际结果未记录”，严禁写成已按计划日办完、严禁断言至今仍未办好/未修好、严禁推算之后每期扣款/还款；或当前时段触发特定称呼/保密/禁聊/门槛约定时填1句边界提示；否则填""。',
        '7. "agg_tally"：仅当汇总统计/排序/第几样题时按时间顺序列出各次核心项与数额，否则填""。',
        '输出格式：{"audit":"...","keep_ids":[...],"due_ids":[...],"premise_fix":"","date_calc":"","plan_or_rule":"","agg_tally":""}',
      ].filter(Boolean).join('\n')
      return {
        skipStage3: false,
        stage3Tag: 'r10-long-verify',
        stage3MaxTokens: 300,
        stage3Messages: [
          {
            role: 'system',
            content: '你是记忆全文核验器。逐段精读完整原文，先在audit完成核验，再输出keep_ids/due_ids和4个严格条件槽位（未触发必须填""）。仅输出一行合法JSON。',
          },
          { role: 'user', content: stage3UserR10 },
        ],
        expandedTurns: ctx.expandedTurns,
      }
    }

    const stage3User = [
      `当前时间：${clockContextLine(nowTs, { withLunar: true })}`,
      recentBrief,
      `用户当前消息：${qStr}`,
      ctx.mainBuilt.aggTallyHint ? `【时间线汇总线索】${ctx.mainBuilt.aggTallyHint}` : '',
      '以下是相关历史轮次完整原文（按时间先后排列，均发生在当前时间之前）：',
      fullBlocks.join('\n'),
      '请精读每一段用户与' + COMPANION + '的完整原文，按顺序输出一行合法JSON：',
      '1. "audit"(<=120字内部核验)：①逐段通读用户与' + COMPANION + '全文（含' + COMPANION + '草拟内容、统计数字、书评要点、姓氏与“对了/顺带”旁枝）；②精确计算当前时间与原文日期的天数差、期限/药期是否已过、连续天数门槛是否满足、目标事件公历日与星期（纯农历生日仅留农历月日禁推公历或年份）；③核对用户提问中的数字/日期/次数/状态是否与原文矛盾；④核对计划/预计/快递/修理/考试是否有后续确认完成记录，无则标未知；⑤核对当前时段称呼（上班/下班/周末）、例外条款与保密对象（第三方/群聊保密vs用户本人私下核账）。',
      '2. "keep_ids"：从上方原文选出最关键的2至4条轮次（汇总题最多6条）。',
      ctx.mainBuilt.mainActiveDue
        ? `3. "due_ids"：仅填入今天（${ymdStr(nowTs)}）确实到期未办的今日事项轮次（或明早需今晚提前提醒的约定），无则填[]。`
        : '3. "due_ids"：填[]。',
      `4. "brief"(1至4条精炼核实要点，总长<=280字，禁带#轮次号)：①若有前提错误首条写“纠偏：原记录实为X而非提问所说Y（禁顺着错误数字推算）”；汇总题按时间顺序列出各次事项与结果；若问及现行设定、顺一遍设定或后来如何修改，须同时写明最新有效设定（含固定更新频率/安排）及所替代的旧版要点，绝不编造未写剧情；②写全关键人名（含谁批复/同行）、精确数字/金额/时长、双方不同说法各自人名与结论、当前生效称呼与例外条件；③无后续确认的计划/到货/结果须写明“尚无后续记录，必须如实说明未知”；${dateDisciplineRule}`,
      '输出格式：{"audit":"...","keep_ids":[...],"due_ids":[...],"brief":["..."]}',
    ].filter(Boolean).join('\n')

    return {
      skipStage3: false,
      stage3Tag: 'r9-verify',
      stage3MaxTokens: 420,
      stage3Messages: [
        {
          role: 'system',
          content: '你是记忆全文核验器。逐段精读完整原文，先在audit完成日期演算、前提比对、计划与已办区分、约定例外核验，再输出keep_ids/due_ids和1至4条有据可查的brief要点。仅输出一行合法JSON。',
        },
        { role: 'user', content: stage3User },
      ],
      expandedTurns: ctx.expandedTurns,
    }
  }

  finalizeR9({ question, now, cutoff_turn, liveScriptStep = 0, expandedQueries = [], selection = null, verification = null }) {
    this._r14Prep(this.tailStart !== null, cutoff_turn)
    const qStr = String(question || '')
    const qTrim = qStr.trim()
    const cutoff = Number(cutoff_turn)
    const nowTs = parseEventTimestamp(now) ?? Date.now()
    if (this.tailStart !== null || !verification || typeof verification !== 'object') {
      return this.finalizeR5({ question: qStr, now, cutoff_turn: cutoff, liveScriptStep, expandedQueries, selection })
    }

    const ctx = this._resolveStage3CandidatesR9({ qStr, qTrim, nowTs, cutoff, liveScriptStep, expandedQueries, selection })
    const allowedTurnSet = new Set([...ctx.expandedTurns, ...ctx.mainBuilt.candidateTurns])
    const rawKeep = Array.isArray(verification.keep_ids) ? verification.keep_ids.map(Number) : []
    const rawDue = ctx.mainBuilt.mainActiveDue && Array.isArray(verification.due_ids) ? verification.due_ids.map(Number) : []

    let finalDueIds = [...new Set(rawDue.filter((t) => Number.isInteger(t) && t >= 1 && t <= cutoff && allowedTurnSet.has(t)))].slice(0, 4)
    if (ctx.mainBuilt.mainActiveDue && ctx.validDueIds.length > 0 && finalDueIds.length === 0) {
      const highPrioDue = ctx.validDueIds.filter((t) => {
        const d = ctx.mainBuilt.dueTurnMap.get(t)
        return d && ((d.priority || 0) >= 2.6 || ctx.mainBuilt.asksTodaySchedule)
      })
      if (highPrioDue.length) finalDueIds = highPrioDue.slice(0, 3)
    }

    const keepCap = this.cfg.isR10
      ? (ctx.mainBuilt.isAgg ? 12 : 7)
      : (ctx.mainBuilt.isAgg ? 6 : 4)
    let finalKeepIds = [...new Set(rawKeep.filter((t) => Number.isInteger(t) && t >= 1 && t <= cutoff && allowedTurnSet.has(t) && !finalDueIds.includes(t)))].slice(0, keepCap)
    if (this.cfg.isR10) {
      const r4RankedTurns = (ctx.r4Ret?.meta?.ranked_turns || ctx.r4Ret?.meta?.retrieved_turns || [])
        .filter((t) => Number.isInteger(t) && t >= 1 && t <= cutoff && !finalDueIds.includes(t))
      const r4Top = ctx.r4Ret?.meta?.top_score || 0
      if (ctx.mainBuilt.isAgg) {
        finalKeepIds = [...new Set([...finalKeepIds, ...ctx.validIds, ...r4RankedTurns])].slice(0, 12)
      } else if (finalKeepIds.length > 0 && (ctx.mainBuilt.hasExplicitMainQuestion || qTrim.length > 16) && r4Top >= 14.0) {
        finalKeepIds = [...new Set([...finalKeepIds, ...r4RankedTurns.slice(0, 2)])].slice(0, keepCap)
      } else if (!finalKeepIds.length && !finalDueIds.length && !(verification.explicit_none && !ctx.mainBuilt.hasExplicitMainQuestion && !ctx.mainBuilt.mainActiveDue)) {
        finalKeepIds = ctx.validIds.slice(0, keepCap)
      }
    } else if (!finalKeepIds.length && !finalDueIds.length) {
      finalKeepIds = ctx.validIds.slice(0, keepCap)
    }

    // Ground verification notes against the FULL untruncated text of selected/expanded turns.
    const groundingTurnIds = [...new Set([...finalDueIds, ...finalKeepIds, ...ctx.expandedTurns])]
    const allowedParts = [
      qStr,
      clockContextLine(nowTs, { withLunar: true }),
      ctx.mainBuilt.aggTallyHint || '',
    ]
    const allowedDayDiffs = new Set()
    for (const t of groundingTurnIds) {
      const rec = ctx.recByTurn.get(t)
      if (!rec) continue
      allowedParts.push(inlineDateHintsV2(rec.text || '', rec.createdAt, { short: false, bareLunarChu: true }))
      const diffD = Math.round((nowTs - (rec.createdAt || nowTs)) / DAY)
      allowedDayDiffs.add(diffD)
      allowedDayDiffs.add(diffD - 1)
      allowedDayDiffs.add(diffD + 1)
    }
    const allowedEvidenceText = allowedParts.join(' ')
    const isClauseGrounded = (clause) => {
      const nums = clause.match(/\d{2,}/g) || []
      for (const n of nums) {
        if (ctx.mainBuilt.isAgg) continue
        if (allowedEvidenceText.includes(n)) continue
        if (allowedDayDiffs.has(Number(n))) continue
        return false
      }
      return true
    }

    if (this.cfg.isR10) {
      // R10-1: Zero-contamination 4-slot conditional verification + unclipped verbatim + full v0.7.1 guardrail headers.
      const asksExplicitDate = (
        DATE_LOOKUP_QUERY_RE.test(qTrim) ||
        RECENT_EPISODE_QUERY_RE.test(qTrim) ||
        /(?:几号|哪天|几月|周几|星期几|日子|生日|什么时候|多久|哪一年|截止|期限)/.test(qStr)
      )
      const verifiedSlots = []
      const hasAnyMem = finalKeepIds.length > 0 || finalDueIds.length > 0
      if (hasAnyMem) {
        const slotSpec = [
          ['premise_fix', ''],
          ['date_calc', ''],
          ['plan_or_rule', ''],
          ['agg_tally', ''],
        ]
        for (const [k] of slotSpec) {
          const rawVal = typeof verification[k] === 'string' ? verification[k] : ''
          if (!rawVal.trim()) continue
          if (k === 'date_calc' && !asksExplicitDate && !ctx.mainBuilt.isPremise && !/已过|届满|剩|天/.test(rawVal)) continue
          const clean = rawVal
            .replace(/\[?#\d+\]?|第\d+轮/g, '')
            .replace(/\s+/g, ' ')
            .trim()
          if (!clean) continue
          const keptClauses = clean
            .split(/(?<=[；;。])/)
            .map((c) => c.trim())
            .filter((c) => c && isClauseGrounded(c))
          const joined = keptClauses.join('').replace(/[；;]+$/, '').trim()
          if (joined) verifiedSlots.push(joined.slice(0, 95))
        }
      }

      const chosenTurns = new Set()
      const retrievedTurns = []
      const dueTodayLines = []
      const standingRuleLines = []
      const chronoEntries = []
      const primaryPickSet = new Set(finalKeepIds.slice(0, 4))

      const renderUnclippedR10 = (rec, cap, { isDue = false, isStanding = false, isTopPick = false } = {}) => {
        const hintedU = inlineDateHintsV2((rec.user || '').replace(/\s+/g, ' ').trim(), rec.createdAt, { short: false, bareLunarChu: true })
        const rawHintedA = rec.assistant ? inlineDateHintsV2(rec.assistant.replace(/\s+/g, ' ').trim(), rec.createdAt, { short: false, bareLunarChu: true }) : ''
        const keepAsst = (
          isDue ||
          isStanding ||
          ASST_PROMISE_RE.test(rec.assistant || '') ||
          ctx.mainBuilt.standingRuleTurnSet.has(rec.turn) ||
          CORRECTION_TAG_RE.test(rec.user || '') ||
          USER_STOP_CORRECTION_RE.test(rec.user || '') ||
          /(?:故事|续写|设定|草稿|文案|欠.*条)/.test(rec.text || '')
        )
        let effA = ''
        if (keepAsst && rawHintedA) effA = safeSliceNoMidDigit(rawHintedA, ctx.slices.isLongPersona ? 240 : 180)
        else if (isTopPick && rawHintedA) effA = safeSliceNoMidDigit(rawHintedA, ctx.slices.isLongPersona ? 170 : 140)
        else if (rawHintedA) effA = safeSliceNoMidDigit(rawHintedA, 60)
        const fullTxt = effA ? `用户：${hintedU} / 我：${effA}` : `用户：${hintedU}`
        if (fullTxt.length <= cap) return fullTxt
        if (hintedU.length + 12 <= cap) {
          const remA = Math.max(0, cap - hintedU.length - 12)
          return remA >= 24 && effA
            ? `用户：${hintedU} / 我：${safeSliceNoMidDigit(effA, remA)}`
            : `用户：${hintedU}`
        }
        if (this.cfg.isR16 && ((rec.user || '').replace(/\s+/g, ' ').trim().length <= cap) && hintedU.length <= cap + 64) return `用户：${hintedU}`
        const focusSrc = (isTopPick || keepAsst) ? rec.text : `用户：${rec.user || ''}`
        return focusTurnSnippet(focusSrc, cap, ctx.mainBuilt.qTerms, rec.createdAt, {
          compactShort: false,
          bareLunarChu: true,
          multiAnchor: true,
        })
      }

      for (const [idx, t] of finalDueIds.entries()) {
        const rec = ctx.recByTurn.get(t)
        if (!rec || chosenTurns.has(t)) continue
        chosenTurns.add(t)
        retrievedTurns.push(t)
        const dMeta = ctx.mainBuilt.dueTurnMap.get(t)
        const isPrim = idx === 0 || Boolean(dMeta?.isPrimary)
        const prefix = isPrim ? `★[今日备忘·${ymdWithWeek(rec.createdAt)}]` : `  ↳[相关背景/进展·${ymdWithWeek(rec.createdAt)}]`
        dueTodayLines.push(`${prefix} ${renderUnclippedR10(rec, ctx.slices.isLongPersona ? 720 : 480, { isDue: true })}`)
      }

      const sortedKeep = [...finalKeepIds].sort((a, b) => a - b)
      for (const t of sortedKeep) {
        const rec = ctx.recByTurn.get(t)
        if (!rec || chosenTurns.has(t)) continue
        chosenTurns.add(t)
        retrievedTurns.push(t)
        if (ctx.mainBuilt.standingRuleTurnSet.has(t)) {
          const isRevoke = STANDING_RULE_R6_REVOKE_RE.test(rec.text || '')
          const srLabel = isRevoke ? '互动约定·更新/解除' : '互动约定'
          standingRuleLines.push(`★[${srLabel}·${ymdWithWeek(rec.createdAt)}] ${renderUnclippedR10(rec, ctx.slices.isLongPersona ? 620 : 420, { isStanding: true })}`)
          continue
        }
        const tags = []
        if (rec.privacyGuard) tags.push('保密')
        const cRole = ctx.mainBuilt.compRoleMap.get(t)
        if (cRole === '早期记录') tags.push('早期记录·后有变动')
        else if (cRole === '后续更新' || VERSION_UPDATE_RE.test(rec.user || '')) tags.push('后续更新·以此为准')
        const tagStr = tags.length ? `[${tags.join('·')}]` : ''
        const isTopPick = !ctx.mainBuilt.isAgg && primaryPickSet.has(t)
        const thisCap = ctx.slices.isLongPersona
          ? (ctx.mainBuilt.isAgg ? (this.cfg.isR16 ? 620 : 400) : (isTopPick ? 880 : (this.cfg.isR16 ? 620 : 420)))
          : (ctx.mainBuilt.isAgg ? 380 : (isTopPick ? 480 : 240))
        chronoEntries.push(`·[${ymdWithWeek(rec.createdAt)}]${tagStr} ${renderUnclippedR10(rec, thisCap, { isTopPick })}`)
      }

      const recentSlice = ctx.slices.activeTurns.slice(Math.max(0, ctx.slices.activeTurns.length - 3)).filter((t) => !chosenTurns.has(t.turn))
      for (const t of recentSlice) chosenTurns.add(t.turn)
      const recentText = recentSlice.length
        ? '【最近对话】\n' + recentSlice.map((t) => {
            const u = safeSliceNoMidDigit(t.user, ctx.slices.isLongPersona ? 150 : 95)
            const a = safeSliceNoMidDigit(t.assistant, 60)
            return `[${t.time.slice(5, 16)}] 用：${u} / 我：${a}`
          }).join('\n')
        : ''

      const clockStr = clockContextLine(nowTs, { withLunar: true })
      const headerLines = [`你是伴侣“${COMPANION}”(${clockStr})。`]
      if (dueTodayLines.length && ctx.mainBuilt.mainActiveDue) {
        headerLines.push('结合记忆自然回应：先接住眼下话头，再顺带把★[今日备忘]里今天确实到期的事项（含具体对象、金额/数字、需带物件及原话约定细节）自然点明；不在★[今日备忘]里的其他旧事绝不说成今天要办，未提及的后续进展或具体品类细节（如对方是否已到场、是否已完成附带约定、未写明的具体口味品种）切勿擅自假定；遵守★[互动约定]称呼/时段与[保密]边界。')
      } else if (ctx.mainBuilt.hasExplicitMainQuestion) {
        const dateNote = asksExplicitDate
          ? '涉及约定截止日/归还期限或问日期时答准目标公历日、星期及原文节前/节后相对说法；'
          : (!ctx.mainBuilt.isPremise ? '未问日期时严禁主动报出几月几号或聊天日期；' : '未问日期勿报聊天日期；')
        headerLines.push(`结合记忆直接、完整作答：①若当前提问中顺带提到的数字、日期、金额、数量、原因或损坏程度与【相关记忆】不符（且非明确告知“刚改了”），必须先明确指出记忆里的真实情况予以纠偏，绝不可把当前提问的错误前提当成“最新版更正”而把真实记忆作废，也绝不可顺着错误数字帮算或附带列出其他未问口径的算数结果，且勿重述对方忌讳原话！②历史记忆若有前后变动，直接按最新有效情况作答（仅当被问变化经过或纠正旧错时才点明旧版已作废，普通问现状切勿多嘴重提旧数值）；只用原话书名简称勿自行扩写全称；${dateNote}已过计划日但无后续记录的，如实说明后续是否已办/已修未知；${EPISTEMIC_PLAN_GUARD_R10}，勿断言已逾期或编造未记录的内容与未知数值。③核对★[互动约定]：仅当原话明确写有例外条款且当前满足时才适用（未达连续天数门槛时绝不提前提及例外建议词，曾交代只当天祝福时绝不提前送祝福），无例外条款时绝不擅自破例或把冲突请求当改规矩；严守[保密]（拒绝透露时也绝不写出保密数字或细节）。`)
      } else {
        headerLines.push('结合记忆温暖自然地回应：若对方眼下话题、身体状态或近期打算与【相关记忆】中的具体约定、习惯偏好、身体叮嘱或前因进展直接相关，请自然带出其中的关键细节（如具体时长/数字、忌口偏好、已知进展或约定分寸，勿只泛泛带过）；严格核对并遵守★[互动约定]的称呼、时段边界与例外条款（未达连续天数门槛绝不提及例外建议词，曾交代只当天祝福绝不提前祝贺，无例外条款绝不擅自破例）及[保密]要求（拒绝透露时禁写保密数字）；若对方纯属日常寒暄或倾诉疲惫且无★[今日备忘]，温和接住当下情绪即可，切勿把未到期的未来事项或无关旧事编造成“今天到期/今天要办”，也勿假定今天或明天要上班、开例会或无故报出几月几号。')
      }
      if (ctx.mainBuilt.isPremise) headerLines.push('（核实：逐项比对日期、星期、金额、人名与细节，错一处即明确指出真实记录，绝不顺着错误前提附和，也不重述对方禁止说的忌讳原话。）')
      if (ctx.mainBuilt.isAgg) headerLines.push('（汇总：按时间顺序逐笔核清借出/欠入、已发生/未发生、已还/未还及具体数额，全部列出不漏项，比较大小或最值时逐项核对。）')

      const memLines = [...dueTodayLines, ...standingRuleLines, ...chronoEntries]
      const parts = [headerLines.join('\n')]
      let blockChars = 0
      if (verifiedSlots.length > 0) {
        const refSec = '【核实参考】\n' + verifiedSlots.map((s) => `- ${s}`).join('\n')
        parts.push(refSec)
        blockChars += refSec.length
      }
      if (memLines.length) {
        const memSec = '【相关记忆】\n' + memLines.join('\n')
        parts.push(memSec)
        blockChars += memSec.length
      }
      if (recentText) parts.push(recentText)
      const prompt = parts.join('\n\n')

      return {
        prompt,
        used_turns: [...chosenTurns].sort((a, b) => a - b),
        meta: {
          mode: dueTodayLines.length ? 'r10-main-due' : (ctx.mainBuilt.isAgg ? 'r10-main-agg' : 'r10-main-verify'),
          retrieved_turns: [...new Set(retrievedTurns)].sort((a, b) => a - b),
          recent_turns: recentSlice.map((t) => t.turn).sort((a, b) => a - b),
          pool_turns: ctx.mainBuilt.candidateTurns,
          expanded_turns: ctx.expandedTurns,
          due_count: dueTodayLines.length,
          slots_count: verifiedSlots.length,
          block_chars: blockChars,
          prompt_chars: prompt.length,
        },
      }
    }

    const verifiedBrief = []
    let briefBudget = 0
    const rawBrief = Array.isArray(verification.brief) ? verification.brief : []
    if ((finalKeepIds.length > 0 || finalDueIds.length > 0) && !(finalDueIds.length === 0 && !ctx.mainBuilt.hasExplicitMainQuestion && rawKeep.length === 0 && !ctx.validIds.length)) {
      for (const rb of rawBrief.slice(0, 4)) {
        const clean = String(rb || '')
          .replace(/\[?#\d+\]?|第\d+轮/g, '')
          .replace(/\s+/g, ' ')
          .trim()
        if (!clean) continue
        const keptClauses = clean
          .split(/(?<=[；;。])/)
          .map((c) => c.trim())
          .filter((c) => c && isClauseGrounded(c))
        const joined = keptClauses.join('').replace(/[；;]+$/, '').trim()
        if (!joined) continue
        if (briefBudget + joined.length > 290 && verifiedBrief.length > 0) break
        const clipped = joined.slice(0, 95)
        verifiedBrief.push(clipped)
        briefBudget += clipped.length
      }
    }

    if (!verifiedBrief.length) {
      return this.finalizeR5({ question: qStr, now, cutoff_turn: cutoff, liveScriptStep, expandedQueries, selection })
    }

    const chosenTurns = new Set()
    const retrievedTurns = []
    const quoteLines = []
    let quotesBudget = 0
    const maxQuotesTotal = ctx.mainBuilt.isAgg ? 780 : 620
    const topKeepSet = new Set(finalKeepIds.slice(0, 3))

    for (const [idx, t] of finalDueIds.entries()) {
      const rec = ctx.recByTurn.get(t)
      if (!rec || chosenTurns.has(t)) continue
      chosenTurns.add(t)
      retrievedTurns.push(t)
      const cap = ctx.slices.isLongPersona ? 320 : 260
      const snip = focusTurnSnippet(rec.text, cap, ctx.mainBuilt.qTerms, rec.createdAt, {
        compactShort: false,
        bareLunarChu: true,
        multiAnchor: true,
      })
      const prefix = idx === 0 ? `★[今日备忘·${ymdWithWeek(rec.createdAt)}]` : `  ↳[关联·${ymdWithWeek(rec.createdAt)}]`
      quoteLines.push(`${prefix} ${snip}`)
      quotesBudget += snip.length
    }

    const sortedKeep = [...finalKeepIds].sort((a, b) => a - b)
    for (const t of sortedKeep) {
      const rec = ctx.recByTurn.get(t)
      if (!rec || chosenTurns.has(t)) continue
      chosenTurns.add(t)
      retrievedTurns.push(t)
      const rem = maxQuotesTotal - quotesBudget
      if (quoteLines.length >= (ctx.mainBuilt.isAgg ? 6 : 4) || rem < 60) continue
      const isSr = ctx.mainBuilt.standingRuleTurnSet.has(t)
      const isTop3 = topKeepSet.has(t)
      const targetCap = ctx.mainBuilt.isAgg
        ? 160
        : (isTop3 ? (ctx.slices.isLongPersona ? 320 : 260) : (ctx.slices.isLongPersona ? 180 : 140))
      const perCap = Math.min(rem, targetCap)
      const snip = focusTurnSnippet(rec.text, perCap, ctx.mainBuilt.qTerms, rec.createdAt, {
        compactShort: false,
        bareLunarChu: true,
        multiAnchor: true,
      })
      const head = isSr
        ? `★[互动约定·${ymdWithWeek(rec.createdAt)}]`
        : `·[${ymdWithWeek(rec.createdAt)}]${rec.privacyGuard ? '[保密]' : ''}`
      quoteLines.push(`${head} ${snip}`)
      quotesBudget += snip.length
    }

    const recentSlice = ctx.slices.activeTurns.slice(Math.max(0, ctx.slices.activeTurns.length - 2)).filter((t) => !chosenTurns.has(t.turn))
    for (const t of recentSlice) chosenTurns.add(t.turn)
    const recentText = recentSlice.length
      ? '【最近对话】\n' + recentSlice.map((t) => `[${t.time.slice(5, 16)}] 用：${safeSliceNoMidDigit(t.user, 65)} / 我：${safeSliceNoMidDigit(t.assistant, 30)}`).join('\n')
      : ''

    const clockStr = clockContextLine(nowTs, { withLunar: true })
    const asksExplicitDate = (
      DATE_LOOKUP_QUERY_RE.test(qTrim) ||
      RECENT_EPISODE_QUERY_RE.test(qTrim) ||
      /(?:几号|哪天|几月|周几|星期几|日子|生日|什么时候|多久|哪一年|截止|期限)/.test(qStr)
    )
    let headerLine
    if (finalDueIds.length && ctx.mainBuilt.mainActiveDue) {
      headerLine = `你是伴侣“${COMPANION}”(${clockStr})。自然接住眼前话头，顺带把★[今日备忘]与【记忆核实简报】中的今日到期事项及细节提醒到位；严守称呼、保密与未知边界，未记录结果切勿假定。`
    } else if (ctx.mainBuilt.hasExplicitMainQuestion) {
      const dateNote = asksExplicitDate
        ? '问及日期时答准目标日期、星期及原文中的节前/节后相对说法。'
        : (!ctx.mainBuilt.isPremise ? '未问日期时严禁主动报出几月几号或聊天日期。' : '未问日期勿报聊天日期。')
      headerLine = `你是伴侣“${COMPANION}”(${clockStr})。严格依据【记忆核实简报】与【原话关键摘录】直接、完整作答：先纠偏错误前提，答全人名、数字、时长、例外条件与先后顺序，${this.cfg.isR10 ? EPISTEMIC_PLAN_GUARD_R10 : '无后续记录的计划直说未知'}，${dateNote}`
    } else {
      headerLine = `你是伴侣“${COMPANION}”(${clockStr})。温暖自然回应：若【记忆核实简报】含相关习惯、叮嘱、进展或★[互动约定]，自然带出具体数字/时长/分寸；若无★[今日备忘]，切勿编造今天或明天要上班、开例会或有约定，也严禁主动报出几月几号或今天周几。`
    }

    const parts = [headerLine]
    let blockChars = 0
    const briefSec = '【记忆核实简报】\n' + verifiedBrief.map((b) => `- ${b}`).join('\n')
    parts.push(briefSec)
    blockChars += briefSec.length
    if (quoteLines.length) {
      const qSec = '【原话关键摘录】\n' + quoteLines.join('\n')
      parts.push(qSec)
      blockChars += qSec.length
    }
    if (recentText) parts.push(recentText)
    const prompt = parts.join('\n\n')

    return {
      prompt,
      used_turns: [...chosenTurns].sort((a, b) => a - b),
      meta: {
        mode: finalDueIds.length ? 'r9-main-due' : (ctx.mainBuilt.isAgg ? 'r9-main-agg' : 'r9-main-verify'),
        retrieved_turns: [...new Set(retrievedTurns)].sort((a, b) => a - b),
        recent_turns: recentSlice.map((t) => t.turn).sort((a, b) => a - b),
        pool_turns: ctx.mainBuilt.candidateTurns,
        expanded_turns: ctx.expandedTurns,
        due_count: finalDueIds.length,
        brief_count: verifiedBrief.length,
        block_chars: blockChars,
        prompt_chars: prompt.length,
      },
    }
  }
}

function asstStrOrEmpty(s) {
  return String(s || '')
}


// Portable host entry points. The scoring, quotas, lexical rules and validator above
// remain the TwinWake implementations. Host records are already cutoff-scoped.
export function buildPortIndexes(records) {
  const activeIndex = buildIndex(records)
  const activeFullBigramBm = new CleanBM25Index(1.5, 0.68, bigramBm25Tokens)
  for (const rec of records) activeFullBigramBm.add(rec.text)
  return { activeIndex, activeFullBigramBm }
}

export function portRecordTraits(user, assistant, text, ts) {
  const nonTodayDates = Number.isFinite(ts) && [user, assistant].some((value) =>
    resolveAllDates(value, ts, { bareLunarChu: true, deadlineForward: false })
      .some((d) => !d.negated && d.ymd !== ymdStr(ts)))
  return {
    privacyGuard: PRIVACY_GUARD_RE.test(user),
    isStanding: STANDING_RULE_R1_RE.test(text) || STANDING_RULE_R2_EXTRA_RE.test(user) ||
      STANDING_RULE_R3_DAYTIME_RE.test(user) || STANDING_RULE_R5_EXTRA_RE.test(text) ||
      STANDING_RULE_R6_CREATE_RE.test(text) || STANDING_RULE_R6_REVOKE_RE.test(text),
    isUpdate: VERSION_UPDATE_RE.test(user),
    hasResolvedDate: nonTodayDates,
  }
}

export function portQueryTraits(question) {
  return { isAgg: AGGREGATE_QUERY_R7_RE.test(question), isDateLookup: DATE_LOOKUP_QUERY_RE.test(question) }
}

let isDirectRun = false
if (process.argv[1]) {
  try {
    isDirectRun = import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
  } catch {
    isDirectRun = process.argv[1].endsWith('worker.mjs')
  }
}

if (isDirectRun) {
  let engine = new MnemonicEngine()
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const respond = (obj) => { process.stdout.write(JSON.stringify(obj) + '\n') }

  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let req
    try {
      req = JSON.parse(trimmed)
    } catch (err) {
      respond({ ok: false, error: `JSON parse error: ${err.message}` })
      return
    }
    try {
      switch (req.op) {
        case 'init':
          engine = new MnemonicEngine(req.config || {})
          respond({ ok: true, id: req.id })
          break
        case 'reset':
          engine.reset()
          respond({ ok: true, id: req.id })
          break
        case 'begin_tail':
          respond({ ok: true, id: req.id, ...engine.beginTail() })
          break
        case 'ingest':
          engine.ingestTurn(req.turn)
          respond({ ok: true, id: req.id, turns: engine.turns.length })
          break
        case 'prescan':
          respond({ ok: true, id: req.id, ...engine.prescan(req) })
          break
        case 'ingest_batch':
          respond({ ok: true, id: req.id, ...engine.ingestBatch(req.turns || []) })
          break
        case 'mark':
          respond({ ok: true, id: req.id, token: engine.mark() })
          break
        case 'rewind':
          respond({ ok: true, id: req.id, ...engine.rewind(req.token) })
          break
        case 'retrieve':
          respond({ ok: true, id: req.id, ...engine.retrieve(req) })
          break
        case 'prepare_r5':
          respond({ ok: true, id: req.id, ...engine.prepareR5(req) })
          break
        case 'build_stage2_r5':
          respond({ ok: true, id: req.id, ...engine.buildStage2R5(req) })
          break
        case 'finalize_r5':
          respond({ ok: true, id: req.id, ...engine.finalizeR5(req) })
          break
        case 'build_stage3_r9':
          respond({ ok: true, id: req.id, ...engine.buildStage3R9(req) })
          break
        case 'finalize_r9':
          respond({ ok: true, id: req.id, ...engine.finalizeR9(req) })
          break
        case 'debug_state':
          respond({ ok: true, id: req.id, state: engine.debugState() })
          break
        case 'verify_parity':
          respond({ ok: true, id: req.id, ...engine.verifyParity(req) })
          break
        case 'shutdown':
          respond({ ok: true, id: req.id })
          rl.close()
          process.exit(0)
          break
        default:
          respond({ ok: false, id: req.id, error: `Unknown op: ${req.op}` })
      }
    } catch (err) {
      respond({ ok: false, id: req.id, error: err?.stack || err?.message || String(err) })
    }
  })
}
