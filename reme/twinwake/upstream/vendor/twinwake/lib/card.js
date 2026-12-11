// 两块渲染：状态卡（常驻 system prompt）和回忆块（每轮最多一次注入）。
// 两者都有硬上限——记忆再大也不能把提示词撑爆。
// 时间统一按北京时间（UTC+8）渲染，避免 Linux UTC 宿主机把深夜记忆偏移到前一天。
import { clip } from './text.js'
import { inlineDateHints, resolveRelativeDates } from './dates.js'
import { stitchRenderedEpisodes, hasSeparatedImmediatePair } from './recall.js'

const DAY = 86400000
const DEFAULT_TZ_OFFSET_MS = 8 * 3600000

// 裁剪时不让相对日期词被切成半截（「昨天」变成「昨」，括号就成了无主装饰）。
// 截断点落进词内就退到词首，宁可整词丢，也不留半截。
function clipKeepTerms(text, n, anchor, tzOffsetMs) {
  // 与 lib/text.js 的 clip 保持同一套空白规范化：自动归档是「你：…\n我：…」，
  // 不折行会把一条记忆渲染成两行、第二行还丢了编号。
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

function shiftedDate(ts, tzOffsetMs = DEFAULT_TZ_OFFSET_MS) {
  return new Date(Number(ts) + tzOffsetMs)
}

function mmdd(ts, tzOffsetMs = DEFAULT_TZ_OFFSET_MS) {
  if (!Number.isFinite(ts)) return ''
  const d = shiftedDate(ts, tzOffsetMs)
  return String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0')
}

/** 统一输出 YYYY-MM-DD（默认北京时间），避免跨年或 UTC 宿主机偏移日期。 */
export function ymd(ts, tzOffsetMs = DEFAULT_TZ_OFFSET_MS) {
  if (!Number.isFinite(ts)) return ''
  const d = shiftedDate(ts, tzOffsetMs)
  return d.getUTCFullYear() + '-' + mmdd(ts, tzOffsetMs)
}

export function ymdWeekday(ts = Date.now(), tzOffsetMs = DEFAULT_TZ_OFFSET_MS) {
  if (!Number.isFinite(ts)) return ''
  const d = shiftedDate(ts, tzOffsetMs)
  return `${ymd(ts, tzOffsetMs)} 周${'日一二三四五六'[d.getUTCDay()]}`
}

/** 「现在」的文字形式：给模型锚点做相对日期换算（「上周三」「三天前」）。 */
export function clockText(now = Date.now(), tzOffsetMs = DEFAULT_TZ_OFFSET_MS) {
  const d = shiftedDate(now, tzOffsetMs)
  const hh = String(d.getUTCHours()).padStart(2, '0')
  const mi = String(d.getUTCMinutes()).padStart(2, '0')
  return `${d.getUTCFullYear()}-${mmdd(now, tzOffsetMs)} ${hh}:${mi} 周${'日一二三四五六'[d.getUTCDay()]}`
}

export function renderClock(now = Date.now(), tzOffsetMs = DEFAULT_TZ_OFFSET_MS) {
  return `【现在】${clockText(now, tzOffsetMs)}`
}

/** 系统提示词只挂日期与星期（24h 不变），保住 Prompt Prefix KV Cache；分钟级时间由用户侧回忆块按需提供。 */
export function renderClockDate(now = Date.now(), tzOffsetMs = DEFAULT_TZ_OFFSET_MS) {
  return `【今天】${ymdWeekday(now, tzOffsetMs)}`
}

// 常驻卡只放「像事实」的条目：显式存下的、或重要度高的。
// 历史里混进来的提问、招呼、纯英文系统话，放上去既占字又误导。
function sourceKind(rec) {
  const s = rec.source
  if (!s) return ''
  if (typeof s === 'string') return s
  return s.kind || ''
}

function cardWorthy(rec) {
  const t = String(rec.text || '').trim()
  if (t.length < 6) return false
  if (!/[\u4e00-\u9fff]/.test(t)) return false          // 没有中文的多半是系统话/英文寒暄
  if (/[?？]\s*$/.test(t) || /(吗|呢|对吧|是不是)\s*$/.test(t)) return false // 提问不是事实
  if (/^(早安|早呀|早啊|晚安|在吗|在不在|哈喽|你好|hi\b|hello\b)/i.test(t)) return false
  return true
}

export function renderCard(records, { maxChars = 300, now = Date.now() } = {}) {
  if (!records.length) return ''
  const today = records.filter((r) => now - (r.createdAt || 0) < DAY).length
  const facts = records
    .filter((r) => cardWorthy(r) && (sourceKind(r).startsWith('tool') || (r.importance || 0) >= 0.65))
    .sort((a, b) => (b.importance || 0) - (a.importance || 0) || (b.createdAt || 0) - (a.createdAt || 0))
  const recent = records
    .filter(cardWorthy)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))

  const parts = [`【记忆】存 ${records.length} 条 · 24h 内 +${today}`]
  let used = parts[0].length
  const budget = Math.max(0, maxChars - used)

  if (facts.length) {
    let block = '\n记得的事：'
    for (const r of facts.slice(0, 6)) {
      const line = `\n· (${mmdd(r.eventAt || r.createdAt)}) ${clip(r.text, 48)}`
      if (block.length + line.length > budget * 0.75) break
      block += line
    }
    if (block.includes('\n·')) {
      parts.push(block)
      used += block.length
    }
  }

  if (recent.length) {
    const titles = recent.slice(0, 2).map((r) => clip(r.text, 18)).join('｜')
    const tail = `\n最近聊：${titles}`
    if (used + tail.length <= maxChars) {
      parts.push(tail)
    }
  }
  return clip(parts.join(''), maxChars)
}

/**
 * 回忆纪律：常驻 system 段，不占每轮证据预算。
 * 2026-11-27：原来挂在回忆块尾部，1200 字预算里被吃掉约 300 字（25% 证据容量），
 * 而且块每次都是新消息、规则也跟着重发。搬到常量段后，规则走固定前缀缓存，块只放原文。
 * 训条取自长程对话错例归纳：多数失误是答对了主点、又顺带补了一句没被问到的细节。
 */
export const RECALL_RULES = `【记忆纪律】读到记忆摘录时按这些规则回答：
1. 问「隔了几天」「多久」这种本来就要算的，必须算出来给出数字，不许说记不清；其余情况只用摘录里的原话作答，摘录里没有的数字、日期、人名、地点一个字都不写，问具体哪天也只写摘录里出现过的日期（括号里给的可以直接用），自己从「上周五」推出某月某日这种不要写。
2. 先给结论：只答被问到的点，每个问号一句结论；不解释原因、不叙述经过、不补充没被问到的细节，哪怕是真的。但摘录里确实没有这条信息时，除了说记不清，再补一句该找谁核实或去哪查（一句话，20 字内）。如果是请求建议（比如问该准备什么、怎么办），要基于摘录里已知的事实给建议，不能只答记不清。
3. 摘录里有就必须照原话说，措辞不同也算同一条（「做包装设计」=「做设计这一行」），不要用「没提过」否认。
4. 同一件事有多个版本时，两个都列出来，别替对方选一个；说「这两个说法对不上，我记不清哪个是最后的」。只有对方明确说过「改成」「现在是」这种确认过的更新，才按新说法算。
5. 过去的状态、计划、猜测、假设不等于现在，别当成已经发生；没收到或没发生的事，说「我这边没看到」，不要断言「没有」。
6. 先看问题问的是时间、地点、数量、人名、还是原因，再去摘录里找对应的那句话；那种信息在摘录里找不到，就直说记不清，不猜不补。`

/**
 * 短尾注：回忆块插在用户提问之后，模型最后读到的是块本身，所以末位放一句最短的约束。
 * 完整纪律在 system 常驻段（RECALL_RULES），这里只做位置提示，控制在 80 字内。
 */
export const RECALL_TAIL = '（只答问到的点，一句结论；不补摘录里没有的数字、日期、人名。问相隔多久要算出来，问具体哪天只写摘录里有的日期；没有就说记不清。）'

/**
 * 回忆块：只放过去存档原文。
 * `tail` 默认是短尾注，传 '' 可完全留空（实验臂用）。
 * 先按整条预算装入主列表；主列表全部装下且有预算余量时，才装入 slackHits，最后做簇内微会话缝合。
 */
let warnedTinyBudget = false

export function renderRecallBlock(
  hits,
  {
    maxChars = 900,
    itemChars = 200,
    now,
    tzOffsetMs = DEFAULT_TZ_OFFSET_MS,
    tail = RECALL_TAIL,
    hint = '',
    slackHits = [],
    records = null,
    stitchEpisodes = true,
  } = {},
) {
  if (!hits?.length) return ''
  // 同一句话常被自动归档重复写入（同一轮存两遍、或邻轮扩展把已命中的又并进来一次）。
  // 重复行占满预算却不多给一条证据，先按正文去重，预算留给真正的新内容。
  // 日期必须进 key：同一句话在不同天被说起是两条证据，「上次什么时候讲的」全靠这个日期。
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
  // hint 和首尾行都占真实预算；少算 hint 会让带问题类型提示的块超过 maxChars。
  const reserve = head.length + hint.length + tail.length + 6
  const bodyBudget = Math.max(0, maxChars - reserve)
  if (bodyBudget < 20) {
    // 只可能是配置错（injectChars/itemChars 调得太小），不是运行期噪音，报一次就够。
    if (!warnedTinyBudget) {
      warnedTinyBudget = true
      console.error(`[mnemonic] 回忆块预算过小（maxChars=${maxChars}, tail=${tail.length}），整块停用；检查 injectChars/itemChars`)
    }
    return ''
  }

  const chosen = []
  const chosenKeys = new Set()
  let used = 0
  const hitKey = (hit) => hit?.rec?.id ?? hit?.rec ?? hit
  for (const [i, hit] of list.entries()) {
    const when = ymd(hit.rec.eventAt || hit.rec.createdAt, tzOffsetMs)
    const prefix = `${i + 1}. (${when}) `
    const anchor = hit.rec.spokenAt ?? hit.rec.eventAt ?? hit.rec.createdAt
    // 就地标注：换算括号贴着「上周五」这类词，行尾括号模型会当装饰跳过。
    // 先裁原文（且不切断时间词）再插括号，反过来会把「昨天」和日期一起裁成半截。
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
    // 第一条一定要装下；后续条目只有剩余预算够放有效正文（>=40字）时才裁短塞入，否则宁可留完整条。
    if (!chosen.length || avail >= 40) {
      const stubRaw = clipKeepTerms(hit.rec.text, Math.max(0, avail), anchor, tzOffsetMs)
      const stub = stubRaw ? inlineDateHints(stubRaw, anchor, tzOffsetMs) : ''
      // inline 会变长，塞不下就放弃，绝不让整块超预算。
      if (stub && used + sep + prefix.length + stub.length <= bodyBudget) {
        chosen.push({ hit, when, body: stub, stub: true, key: hitKey(hit) })
        chosenKeys.add(hitKey(hit))
        used += sep + prefix.length + stub.length
      }
    }
    break
  }
  if (!chosen.length) return ''

  const blockText = (bodyLines, notice = '') => [
    head,
    hint,
    bodyLines.join('\n'),
    notice,
    tail,
  ].filter(Boolean).join('\n')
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
  // 只有当主列表 100% 装入且预算仍有空闲余量时，才往尾部追加高置信微会话邻轮（主列表零淘汰）。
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
      // 预留 2 字符安全余量，避免重排/编号 9→10 增宽把整块推过预算。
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
  // 少量遗漏值得提醒；漏得多时写成「另有 7 条」只会变成每题都有的噪音。仅按主列表统计。
  if (primaryMissing > 0 && primaryMissing <= 3) {
    const text = noticeText(primaryMissing)
    if (fits(formatLines(chosen), text)) notice = text
    else if (chosen.length > 1 && chosen[chosen.length - 1].stub) {
      // 只允许用已经截断的 stub 换提示行：拿一条完整证据换「还有 N 条你看不到」是纯亏。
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

  let finalLines = formatLines(chosen)
  // 装块后簇内微会话缝合：
  // 1) 若补入了余量邻轮（slackAppended > 0），将尾部补进的 -1/+1/+2 贴回锚点（|Δpos|<=2 && |Δt|<=2h）；
  // 2) 即使 slackAppended === 0，若块内存在被隔开（|idxA - idxB| > 1）的紧邻同场对（|Δpos|===1 && |Δt|<=30min），
  //    仅对紧邻同场对触发局部缝合（如代词续轮归位），对本已相邻的普通块保持 0 扰动。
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
        if (fits(stitchedLines, notice)) finalLines = stitchedLines
      }
    }
  }

  return blockText(finalLines, notice)
}
