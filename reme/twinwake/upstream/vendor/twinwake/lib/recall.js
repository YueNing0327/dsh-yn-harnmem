// 检索：倒排索引（支持 O(1) 增量写入）+ BM25 + 关键词/标签 + 时间窗加权 + 重要度/新鲜度。
import { docExpandBase, docExpandDuals, expandLocal, extractTimeWindow, queryGrams } from './text.js'

const K1 = 1.2
const B = 0.75
const DAY = 86400000
const STOP_CHARS = new Set('的了是在有和就都而及与着或一个我你他她它们这那什么怎么哪里为以对把被让给从到向上下里外前后中时'.split(''))
const CJK = /[\u4e00-\u9fff]/

function addPosting(map, key, idx) {
  const arr = map.get(key)
  if (arr) {
    if (arr[arr.length - 1] !== idx) arr.push(idx)
  } else {
    map.set(key, [idx])
  }
}

/** O(1) 增量向现有倒排索引追加单条记录，避免每轮 autoArchive 触发全库 O(N) 重建。 */
export function indexRecord(index, rec, idx) {
  const kwList = [...(rec.keywords || []), ...(rec.tags || [])]
    .map((k) => String(k || '').trim().toLowerCase())
    .filter(Boolean)
  const body = rec.text + ' ' + kwList.join(' ') + ' ' + docExpandBase(rec.text)
  const baseG = queryGrams(body)
  const baseLen = baseG.size
  const dualExtra = docExpandDuals(rec.text)
  let g = baseG
  if (dualExtra) {
    g = new Map(baseG)
    for (const [t, tf] of queryGrams(dualExtra)) {
      if (!g.has(t)) g.set(t, tf)
    }
  }
  const kwSet = new Set(kwList)
  index.grams.set(rec.id, g)
  if (!index.baseGrams) index.baseGrams = new Map()
  index.baseGrams.set(rec.id, baseG)
  if (!index.docLen) index.docLen = new Map()
  index.docLen.set(rec.id, baseLen)
  index.keywords.set(rec.id, kwSet)
  index.totalLen += baseLen
  index.docCount += 1
  index.n = index.docCount || 1
  index.avgLen = index.totalLen / index.n || 1
  for (const t of g.keys()) {
    index.df.set(t, (index.df.get(t) || 0) + 1)
    addPosting(index.postings, t, idx)
  }
  for (const k of kwSet) {
    addPosting(index.kwPost, k, idx)
    if (k.length > 2) {
      for (const sub of queryGrams(k).keys()) addPosting(index.kwPost, sub, idx)
    }
  }
  return index
}

export function buildIndex(records) {
  const index = {
    df: new Map(),
    grams: new Map(),
    baseGrams: new Map(),
    docLen: new Map(),
    keywords: new Map(),
    postings: new Map(),
    kwPost: new Map(),
    totalLen: 0,
    docCount: 0,
    avgLen: 1,
    n: 1,
  }
  for (let i = 0; i < records.length; i += 1) {
    indexRecord(index, records[i], i)
  }
  return index
}

/**
 * 邻轮分组：命中卡后面那一轮常是同一件事的补充说明（问「冰袋咋存」→ 下一轮「多备两个轮着冻」）。
 * 只并同 scope、且时间差在 gapMs 内的下一条；最多 maxNeighbors 张，注入预算由渲染层截断，
 * 所以并进来的邻轮挤掉的是最末那张弱相关卡，不是白加 token。
 */
// 2026-11-26：同一件事的补充说明常常隔天甚至隔两天才来（「师傅来量尺寸」→「师傅发来报价了」）。
// 10 分钟窗口只能并到「接着说」的下一句；48 小时 + 仍限 2 条，在 714 题上覆盖率 +8。
export function groupAdjacent(hits, records, { gapMs = 48 * 60 * 60 * 1000, maxNeighbors = 2, radius = 1, skipIds = null } = {}) {
  if (!hits.length || !records.length) return hits
  const pos = new Map()
  for (let i = 0; i < records.length; i += 1) pos.set(records[i].id, i)
  const taken = new Set(hits.map((h) => h.rec.id))
  const out = []
  let added = 0
  for (const h of hits) {
    out.push(h)
    if (added >= maxNeighbors) continue
    const i = pos.get(h.rec.id)
    if (i === undefined) continue
    for (let step = 1; step <= radius && added < maxNeighbors; step += 1) {
      const next = records[i + step]
      if (!next || taken.has(next.id) || skipIds?.has(next.id)) continue
      if ((next.scope || '') !== (h.rec.scope || '')) continue
      if (!next.createdAt || !h.rec.createdAt) continue
      if (Math.abs(next.createdAt - h.rec.createdAt) > gapMs) continue
      taken.add(next.id)
      added += 1
      out.push({ rec: next, score: h.score, hits: 0, why: ['adjacent'] })
    }
  }
  return out
}

// 高信噪比通用话语修正/改口线索（不含业务领域名词，且排除高频口语填充词「其实」），用于余量通道捕获紧随其后的更正轮。
export const SLACK_CORRECTION_RE = /(?:记岔|记混|说错|搞混|作废|更正|改叫|只叫|别叫|改成|改到|取消|不算数)/

/**
 * 收敛版预算余量微会话续写：不改动主列表 groupedBase，只在渲染层装完主列表仍有空闲预算时作为高信噪比补充队列。
 * - 弱/稀薄召回（topScore < weakTopScore 或 hits.length <= weakMaxHits）：围绕前 weakAnchors 个命中，
 *   按锚点优先补 ±1（再 +2）的同场紧邻轮（<= sessionMs，默认 12min，含 -1 补前因）。
 * - 高精度信号（全量启用，仅限前排锚点）：
 *   · 前 scoredAnchors 个命中的 +1/+2 邻轮在 48h 内且命中高置信检索池（scoredIds）；
 *   · 前 cueAnchors 个命中的紧邻下一轮（+1）在 48h 内且含明确自纠/改口线索（SLACK_CORRECTION_RE）。
 */
export function buildSlackContinuations(
  hits,
  groupedBase,
  records,
  {
    scoredIds = null,
    excludeIds = null,
    weakTopScore = 9.6,
    weakMaxHits = 7,
    weakAnchors = 8,
    scoredAnchors = 4,
    cueAnchors = 4,
    sessionMs = 12 * 60 * 1000,
    gapMs = 48 * 60 * 60 * 1000,
    maxSlack = 6,
  } = {},
) {
  if (!hits?.length || !records?.length || maxSlack <= 0) return []
  const pos = new Map()
  for (let i = 0; i < records.length; i += 1) pos.set(records[i].id, i)
  const taken = new Set((groupedBase || hits).map((h) => h?.rec?.id).filter(Boolean))
  const isExcluded = (id) => {
    if (!excludeIds) return false
    return excludeIds.has(id) || excludeIds.has(String(id).split('#')[0])
  }

  const topScore = Number(hits[0]?.score) || 0
  const isVeryWeak = topScore < Math.min(weakTopScore, 5.5) || hits.length <= Math.min(weakMaxHits, 6)
  const isMildWeak = !isVeryWeak && topScore < weakTopScore && hits.length < 14
  const cands = []

  if (isVeryWeak || isMildWeak) {
    const anchors = hits.slice(0, weakAnchors)
    const winMs = isVeryWeak ? sessionMs : Math.min(sessionMs, 3 * 60 * 1000)
    for (const h of anchors) {
      const i = pos.get(h?.rec?.id)
      if (i === undefined || !h.rec.createdAt) continue
      const hScope = h.rec.scope || ''
      for (const step of [-1, 1]) {
        const cand = records[i + step]
        if (!cand || taken.has(cand.id) || isExcluded(cand.id)) continue
        if ((cand.scope || '') !== hScope || !cand.createdAt) continue
        if (Math.abs(cand.createdAt - h.rec.createdAt) <= winMs) {
          cands.push({ rec: cand, score: h.score * 0.99, hits: 0, why: ['slack-session'] })
        }
      }
    }
    if (isVeryWeak) {
      for (const h of anchors) {
        const i = pos.get(h?.rec?.id)
        if (i === undefined || !h.rec.createdAt) continue
        const hScope = h.rec.scope || ''
        const cand = records[i + 2]
        if (!cand || taken.has(cand.id) || isExcluded(cand.id)) continue
        if ((cand.scope || '') !== hScope || !cand.createdAt) continue
        if (Math.abs(cand.createdAt - h.rec.createdAt) <= winMs) {
          cands.push({ rec: cand, score: h.score * 0.985, hits: 0, why: ['slack-session'] })
        }
      }
    }
  }

  const tightGapMs = Math.min(gapMs, 12 * 60 * 60 * 1000)
  if (scoredIds && scoredIds.size > 0) {
    for (const h of hits.slice(0, scoredAnchors)) {
      const i = pos.get(h?.rec?.id)
      if (i === undefined || !h.rec.createdAt) continue
      const hScope = h.rec.scope || ''
      for (const step of [1, 2]) {
        const cand = records[i + step]
        if (!cand || taken.has(cand.id) || isExcluded(cand.id)) continue
        if ((cand.scope || '') !== hScope || !cand.createdAt) continue
        if (Math.abs(cand.createdAt - h.rec.createdAt) <= tightGapMs && scoredIds.has(cand.id)) {
          cands.push({ rec: cand, score: h.score * 0.98, hits: 0, why: ['slack-scored'] })
        }
      }
    }
  }

  for (const h of hits.slice(0, cueAnchors)) {
    const i = pos.get(h?.rec?.id)
    if (i === undefined || !h.rec.createdAt) continue
    const hScope = h.rec.scope || ''
    const cand = records[i + 1]
    if (!cand || taken.has(cand.id) || isExcluded(cand.id)) continue
    if ((cand.scope || '') !== hScope || !cand.createdAt) continue
    if (Math.abs(cand.createdAt - h.rec.createdAt) <= tightGapMs && SLACK_CORRECTION_RE.test(String(cand.text || ''))) {
      cands.push({ rec: cand, score: h.score * 0.97, hits: 0, why: ['slack-cue'] })
      const cand2 = records[i + 2]
      if (
        cand2 &&
        !taken.has(cand2.id) &&
        !isExcluded(cand2.id) &&
        (cand2.scope || '') === hScope &&
        cand2.createdAt &&
        Math.abs(cand2.createdAt - cand.createdAt) <= 5 * 60 * 1000
      ) {
        cands.push({ rec: cand2, score: h.score * 0.965, hits: 0, why: ['slack-cue'] })
      }
    }
  }

  const out = []
  for (const item of cands) {
    if (out.length >= maxSlack) break
    if (taken.has(item.rec.id)) continue
    taken.add(item.rec.id)
    out.push(item)
  }
  return out
}

/**
 * 装块后微会话原序缝合：对已装入预算的条目做并查集聚类（同 scope && |Δpos| <= maxTurnGap && |Δt| <= maxTimeGapMs）。
 * 簇间锚定在最高分（最早出现）下标，绝不做全局时间正序；簇内按时间与原序升序排列，还原连贯对话。
 */
export function stitchRenderedEpisodes(items, records, { maxTurnGap = 2, maxTimeGapMs = 2 * 60 * 60 * 1000 } = {}) {
  if (!Array.isArray(items) || items.length <= 1 || !Array.isArray(records) || !records.length) return items
  const pos = new Map()
  for (let i = 0; i < records.length; i += 1) pos.set(records[i].id, i)

  const n = items.length
  const parent = Array.from({ length: n }, (_, k) => k)
  const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])))
  const unite = (a, b) => {
    const ra = find(a)
    const rb = find(b)
    if (ra === rb) return
    if (ra < rb) parent[rb] = ra
    else parent[ra] = rb
  }

  for (let a = 0; a < n; a += 1) {
    const ra = items[a]?.rec
    if (!ra || !ra.createdAt) continue
    const pa = pos.get(ra.id)
    if (pa === undefined) continue
    const sa = ra.scope || ''
    for (let b = a + 1; b < n; b += 1) {
      const rb = items[b]?.rec
      if (!rb || !rb.createdAt) continue
      if ((rb.scope || '') !== sa) continue
      const pb = pos.get(rb.id)
      if (pb === undefined) continue
      if (Math.abs(pa - pb) > maxTurnGap) continue
      if (Math.abs(ra.createdAt - rb.createdAt) > maxTimeGapMs) continue
      unite(a, b)
    }
  }

  const groups = new Map()
  for (let k = 0; k < n; k += 1) {
    const r = find(k)
    if (!groups.has(r)) groups.set(r, [])
    groups.get(r).push(k)
  }

  const out = []
  for (const idxs of groups.values()) {
    idxs.sort((a, b) => {
      const ta = items[a]?.rec?.createdAt || 0
      const tb = items[b]?.rec?.createdAt || 0
      if (ta !== tb) return ta - tb
      return (pos.get(items[a]?.rec?.id) ?? a) - (pos.get(items[b]?.rec?.id) ?? b)
    })
    for (const k of idxs) out.push(items[k])
  }
  return out
}

/**
 * 判断已装块条目中是否存在被隔开（|idxA - idxB| > 1）的同 scope 紧邻代词续轮对
 * （前排锚点 a < maxAnchorIdx、posB === posA + 1、|Δt| <= maxTimeGapMs，且续轮用户发言含第三人称代词）。
 * 用于在 slackAppended === 0 时精准兜底拆散的代词孤儿（如 t237 与紧邻续轮 t238「看她端着杯子…」隔开多条），
 * 同时对本已相邻或无代词孤儿的普通强命中块保持 0 扰动。
 */
export function hasSeparatedImmediatePair(
  items,
  records,
  { maxTimeGapMs = 30 * 60 * 1000, maxAnchorIdx = 1, requirePronoun = true } = {},
) {
  if (!Array.isArray(items) || items.length <= 2 || !Array.isArray(records) || !records.length) return false
  const pos = new Map()
  for (let i = 0; i < records.length; i += 1) pos.set(records[i].id, i)
  const userTextOf = (t) => {
    const lines = String(t || '').split('\n')
    const u = lines.filter((l) => /^(?:用户|你)[:：]/.test(l)).map((l) => l.replace(/^(?:用户|你)[:：]\s*/, ''))
    return u.length ? u.join(' ') : String(t || '')
  }
  const anchorCap = Math.min(items.length, maxAnchorIdx)
  for (let a = 0; a < anchorCap; a += 1) {
    const ra = items[a]?.rec
    if (!ra || !ra.createdAt) continue
    const pa = pos.get(ra.id)
    if (pa === undefined) continue
    const sa = ra.scope || ''
    for (let b = a + 2; b < items.length; b += 1) {
      const rb = items[b]?.rec
      if (!rb || !rb.createdAt || (rb.scope || '') !== sa) continue
      const pb = pos.get(rb.id)
      if (pb === undefined) continue
      if (pb === pa + 1 && Math.abs(rb.createdAt - ra.createdAt) <= maxTimeGapMs) {
        if (!requirePronoun || /[他她它]/.test(userTextOf(rb.text))) return true
      }
    }
  }
  return false
}

function idf(index, term) {
  const df = index.df.get(term) || 0
  return Math.max(0.5, Math.log(1 + (index.n - df + 0.5) / (df + 0.5)))
}

/**
 * @returns {{rec, score, hits, why}[]} 按分数降序；分数没过闸门的直接不返回。
 */
export function search(
  index,
  records,
  query,
  {
    limit = 3,
    minScore = 2.4,
    minHits = 1,
    localExpand = true,
    expandedTerms = '',
    aliasTerms = '',
    excludeIds = null,
    scope = '',
    now = Date.now(),
  } = {},
) {
  const baseQ = queryGrams(query)
  const timeWin = extractTimeWindow(query, now)
  if (!baseQ.size && !String(expandedTerms || '').trim() && !String(aliasTerms || '').trim() && !timeWin) return []

  const q = new Map(baseQ)
  // 实体别名给 0.65 权重（高于本地泛化 0.55，低于原句显式词 1.0），避免动态推导出的高 IDF 三字人名反客为主挤掉显式主题锚点。
  if (aliasTerms) {
    for (const [term] of queryGrams(aliasTerms)) {
      if (!q.has(term)) q.set(term, 0.65)
    }
  }
  if (expandedTerms) {
    for (const [term] of queryGrams(expandedTerms)) {
      if (!q.has(term)) q.set(term, 0.65)
    }
  }
  if (localExpand) {
    const extra = expandLocal(query)
    if (extra) {
      for (const [term] of queryGrams(extra)) {
        if (!q.has(term)) q.set(term, 0.55)
      }
    }
  }

  const candidates = new Set()
  // 主题词会出现在大多数记录里，被 50% 通用词规则整类挡掉后候选集为空，
  // 「上次喝咖啡是什么时候」这种问题就永远 0 命中。记住被挡掉的最高频查询词兜底。
  let widestBlocked = null
  for (const [term] of q) {
    if (term.length < 2) continue
    const df = index.df.get(term) || 0
    // 小库（<8 条）不做 50% 通用词截断，避免 1 条记录时 df*2 <= n 恒为假导致无法召回
    if (df > 0 && (index.n < 8 || df * 2 <= index.n)) {
      const p = index.postings.get(term)
      if (p) for (const i of p) candidates.add(i)
    } else if (df > 0 && (!widestBlocked || df > widestBlocked.df)) {
      widestBlocked = { df, p: index.postings.get(term) }
    }
    const kp = index.kwPost.get(term)
    if (kp) for (const i of kp) candidates.add(i)
  }

  const lowerQuery = `${String(query || '')} ${String(aliasTerms || '')} ${String(expandedTerms || '')}`.toLowerCase()
  for (const ch of lowerQuery) {
    if (!CJK.test(ch) || STOP_CHARS.has(ch)) continue
    const p = index.kwPost.get(ch)
    if (p) for (const i of p) candidates.add(i)
  }

  // 若查询含明确时间表达（如「昨天聊了啥」「上周约定」），把时间窗内的近期记录也纳入候选
  if (timeWin) {
    let added = 0
    for (let i = records.length - 1; i >= 0 && added < 64; i -= 1) {
      const r = records[i]
      if (scope && r.scope && r.scope !== scope) continue
      const ts = r.eventAt || r.createdAt || 0
      if (ts >= timeWin.start && ts <= timeWin.end) {
        candidates.add(i)
        added += 1
      }
    }
  }

  let widestFallbackUsed = false
  if (!candidates.size && widestBlocked?.p) {
    for (const i of widestBlocked.p) candidates.add(i)
    widestFallbackUsed = true
  }
  if (!candidates.size) return []

  const out = []
  for (const idx of candidates) {
    const rec = records[idx]
    if (!rec || (excludeIds && excludeIds.has(rec.id))) continue
    // 作用域隔离：带 scope 的记录只在本会话召回；旧记录没有 scope 时才全局可见。
    if (scope && rec.scope && rec.scope !== scope) continue
    const g = index.grams.get(rec.id)
    if (!g) continue
    const len = index.docLen?.get(rec.id) || g.size || 1
    let score = 0
    let hits = 0
    const why = []
    for (const [term, qtf] of q) {
      const tf = g.get(term) || 0
      if (!tf) continue
      if (term.length === 1) { score += 0.15 * qtf; continue }
      hits += 1
      const part = idf(index, term) * ((tf * (K1 + 1)) / (tf + K1 * (1 - B + B * (len / index.avgLen))))
      score += part * qtf
      why.push(term)
    }
    const recKw = index.keywords.get(rec.id)
    if (recKw) {
      for (const k of recKw) {
        const inQuery = k.length === 1
          ? !STOP_CHARS.has(k) && lowerQuery.includes(k)
          : (q.has(k) || lowerQuery.includes(k))
        if (!inQuery) continue
        score += k.length === 1 ? 2.2 : 1.4
        hits += 1
        why.push('kw:' + k)
      }
    }

    const recTs = rec.eventAt || rec.createdAt || now
    const inTimeWin = Boolean(timeWin && recTs >= timeWin.start && recTs <= timeWin.end)
    let timeFallbackUsed = false
    if (inTimeWin) {
      const hasRecallIntent = /聊|说|干|做|去|提|约|记得|发生|什么|啥|哪|谁/.test(String(query || ''))
      if (hits > 0) {
        const allowFallback = hasRecallIntent && timeWin.label !== '今天'
        score = allowFallback ? Math.max(score * 1.35, 1.8) : score * 1.35
        why.push('time:' + timeWin.label)
        if (allowFallback) timeFallbackUsed = true
      } else if (hasRecallIntent && timeWin.label !== '今天') {
        score = Math.max(score, 1.8)
        hits = 1
        why.push('time:' + timeWin.label)
        timeFallbackUsed = true
      }
    }

    if (hits < minHits) continue
    const importance = Number(rec.importance) || 0.5
    const age = Math.max(0, now - recTs) / DAY
    const fresh = age <= 1 ? 1.12 : age <= 7 ? 1.06 : age <= 30 ? 1.0 : age <= 180 ? 0.94 : 0.88
    const used = 1 + Math.min(0.12, (rec.uses || 1) * 0.01)
    const final = score * (0.85 + 0.3 * importance) * fresh * used
    // 走兜底时查询词在全库都高频，idf 天然接近 0；纯时间窗兜底同理不让 minScore 误杀大库记录
    if (!timeFallbackUsed && final < (widestFallbackUsed ? minScore * 0.4 : minScore)) continue
    out.push({ rec, score: Math.round(final * 100) / 100, hits, why })
  }
  out.sort((a, b) => b.score - a.score || (b.rec.importance || 0) - (a.rec.importance || 0))
  return out.slice(0, Math.max(1, limit))
}
