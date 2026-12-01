/**
 * dream-activity —— 宿主活跃度识别（做梦调度器的 activity 源）。
 *
 * 只读：本模块不写任何文件、不创建会话、不调用模型，只订阅宿主公开事件、
 * 只读 ctx.get() 拿到的公开服务、只按 mtime 缓存读一份互联账本。
 *
 * 契约（SCHED-CONTRACT.md）：
 *   activity.snapshot(now) => { known: boolean, busy: boolean, idleSince: number|null }
 *   - known=false 表示「此刻不能证明空闲」，调度器必须不动作（fail-closed）。
 *   - idleSince 是「最后一次观察到所有 busy 源都空闲」的时刻，不是最近用户消息时间；
 *     它在 idle 期间保持不变，只有再次观察到 busy 才清空。这样 3 min / 15–30 min
 *     的计时是连续空闲时长，而不是「距上次说话多久」。
 *
 * 覆盖的 busy 源（任一成立即 busy）：
 *   1. 宿主 Agent 注册表：ctx.get('agents').list() 里 status === 'running' 的 Agent，
 *      含子代理（子代理就是普通 Agent，日落同一张表）。
 *   2. 回合/步骤：agent/pre-step、session/event 的 turn/start、step/start、
 *      user/message、tool/call、assistant/message；由 turn/end、step/end、
 *      agent/disposed 或「宿主证明无 running Agent」后的宽限回收释放。
 *   3. 模型在途：llm/stream 是 cordis waterfall，包裹返回的流，流结束（含异常/中断）
 *      即释放。纯模型聊天室这类没有 Agent 的调用也在这里被覆盖。
 *   4. 互联在途：按 mtime 缓存解析 dsh-chatroom 的账本
 *      <profile>/dsh-chatroom/interlink.json，取未终态且窗口内活跃的任务。
 *   5. 收尾：manager.sessions.states 里 ending/closed 的会话（卸载/收尾中不动作）。
 *
 * 自我排除：做梦自身的 A′ 模型调用同样走 ctx.get('llm').stream()，会被 llm/stream
 * 看见。集成方必须把 runner 的调用包进 activity.exclude(fn)（基于 AsyncLocalStorage），
 * 否则 dreams 会在 assertLease 里把自己判成「前台恢复活动」而自杀。
 *
 * @module dream-activity
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const MINUTE = 60_000

/** 未终态的互联任务状态；未知状态按「非终态」处理，宁可当作在途。 */
const TERMINAL_INTERLINK = new Set([
  'completed', 'failed', 'interrupted', 'cancelled', 'canceled',
  'rejected', 'done', 'error', 'aborted', 'timeout', 'expired',
])

export const ACTIVITY_DEFAULTS = Object.freeze({
  /** 事件型 hold（回合/工具/用户消息/模型流）的硬上限，防漏事件永久 busy。 */
  holdTtlMs: 45 * MINUTE,
  /** 宿主证明「没有任何 running Agent」后，滞留回合 hold 的宽限。 */
  turnProbeGraceMs: 60_000,
  /** 互联活任务按 lastActivity/updatedAt 判新的窗口，超出视为滞留、不再阻塞。 */
  interlinkWindowMs: 60 * MINUTE,
  /** 账本 stat/读取的最小间隔，避免每 tick 读 13 MB。 */
  interlinkMinIntervalMs: 5_000,
  /** 账本体积上限，超过则 known=false（无法证明空闲）。 */
  interlinkMaxBytes: 64 * 1024 * 1024,
  /**
   * 只要注册了 hook 就认为「已知」的逃生阀，默认关。
   * 关着的时候：既拿不到 agents 服务、又从未观察到任何宿主事件 → known:false。
   * 光注册 hook 不构成证据——监听可能挂在了收不到事件的 scope 上。
   */
  trustHooksOnly: false,
  /**
   * 做梦自身请求的 message.source.kind 标记。命中即不计入前台活动——
   * 这是 exclude() 之外的兜底：即便集成方忘了包 exclude，A′ 调用也不会把自己判忙。
   */
  selfSourceKinds: Object.freeze(['harnmem-dream', 'dsh-harnmem', 'harnmem']),
})

function isObject(value) {
  return value !== null && typeof value === 'object'
}

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

/** 从宿主事件载荷里取 sessionId（与 dsh-harnmem 的 extractSessionId 同义）。 */
export function sessionIdOf(payload) {
  if (!isObject(payload)) return undefined
  const direct = payload.session
  if (isObject(direct) && typeof direct.id === 'string' && direct.id !== '') return direct.id
  if (typeof payload.id === 'string' && payload.id !== '') return payload.id
  const agent = payload.agent
  if (isObject(agent) && isObject(agent.session) && typeof agent.session.id === 'string') return agent.session.id
  return undefined
}

/** 任务的最近活动时间：lastActivity > updatedAt > createdAt。 */
export function interlinkLastActivity(task) {
  for (const key of ['lastActivity', 'updatedAt', 'createdAt']) {
    const value = task?.[key]
    if (finite(value) && value > 0) return value
  }
  return undefined
}

/** 一条互联任务此刻是否算「在途且新鲜」。 */
export function isLiveInterlinkTask(task, now, windowMs) {
  if (!isObject(task)) return false
  const status = task.status
  if (typeof status !== 'string' || status === '') return false
  if (TERMINAL_INTERLINK.has(status)) return false
  const at = interlinkLastActivity(task)
  if (at === undefined) return true // 无时间戳的未终态任务：保守当作在途
  return now - at <= windowMs
}

/**
 * 活跃度识别器。installDreamActivity 会在它之上接宿主事件；测试可直接构造。
 */
export class DreamActivity {
  constructor(options = {}) {
    if (!isObject(options)) throw new Error('dream activity requires an options object')
    this.options = { ...ACTIVITY_DEFAULTS, ...options }
    if (!finite(this.options.holdTtlMs) || this.options.holdTtlMs < MINUTE) throw new Error('invalid holdTtlMs')
    if (!finite(this.options.turnProbeGraceMs) || this.options.turnProbeGraceMs < 0) throw new Error('invalid turnProbeGraceMs')
    if (!finite(this.options.interlinkWindowMs) || this.options.interlinkWindowMs < MINUTE) throw new Error('invalid interlinkWindowMs')
    if (!finite(this.options.interlinkMaxBytes) || this.options.interlinkMaxBytes < 1024) throw new Error('invalid interlinkMaxBytes')
    this.clock = typeof this.options.now === 'function' ? this.options.now : Date.now
    this.ledgerPath = this.options.interlinkLedger ?? null
    this.log = typeof this.options.log === 'function' ? this.options.log : () => {}
    this.selfWork = new AsyncLocalStorage()

    /** key -> { kind, ts, key } */
    this.holds = new Map()
    this.llmSeq = 0
    /** 最近一次「确认 busy」的事实时间，仅用于诊断。 */
    this.lastBusyAt = null
    /** 所有 busy 源都为空的观察点；idle 期间不变。 */
    this.idleSince = null

    this.closed = false
    this.disposers = []
    this.hooksRegistered = 0
    this.eventsSeen = 0
    this.agentsAvailable = false
    this.agentsError = null
    this.agentsRunning = 0
    this.lastAgentsPollAt = null

    this.ledger = { state: 'unresolved', mtimeMs: -1, size: -1, live: [], stale: 0, error: null, at: null }
    this.ledgerReads = 0
    this.ledgerParses = 0
    this.unknownReasons = []
    this.lastSnapshot = null
  }

  // ---- 事件入口（installDreamActivity 只是把宿主事件接到这里）----------------

  /** agent/pre-step：一步开始，回合必然在跑。 */
  onPreStep(payload) {
    if (this.closed) return
    const sid = sessionIdOf(payload) ?? 'unknown'
    this.eventsSeen += 1
    this.hold('turn:' + sid, 'turn')
  }

  /** session/event：turn/step/tool/用户消息的权威来源。 */
  onSessionEvent(session, event) {
    if (this.closed) return
    const sid = sessionIdOf(session) ?? 'unknown'
    const type = isObject(event) ? event.type : undefined
    if (typeof type !== 'string') return
    this.eventsSeen += 1
    switch (type) {
      case 'user/message': {
        // 只有真正的用户输入算数；工具结果和系统提醒不算。
        const source = event.data?.source
        if (isObject(source) && source.kind !== undefined && source.kind !== 'user') return
        this.hold('user:' + sid, 'user')
        return
      }
      case 'turn/start':
        this.hold('turn:' + sid, 'turn')
        return
      case 'step/start':
        this.hold('step:' + sid, 'turn')
        return
      case 'tool/call':
        this.hold('tool:' + sid, 'tool')
        return
      case 'assistant/message':
        // 模型已经产出内容，但回合还没结束：刷新 turn hold 的时间。
        this.hold('turn:' + sid, 'turn')
        return
      case 'step/end':
        this.release('step:' + sid)
        return
      case 'turn/end':
        this.releaseSession(sid)
        return
      default:
        return
    }
  }

  /** 上下文事件 turn/end（与 session/event 的 turn/end 同义，幂等）。 */
  onTurnEnd(payload) {
    if (this.closed) return
    const sid = sessionIdOf(payload)
    this.eventsSeen += 1
    if (sid !== undefined) this.releaseSession(sid)
  }

  /** agent/disposed：Agent 已经不在，它的 hold 一律回收。 */
  onAgentDisposed(payload) {
    if (this.closed) return
    const sid = sessionIdOf(payload)
    if (sid !== undefined) this.releaseSession(sid)
  }

  /**
   * llm/stream 的 waterfall 包装：只在真正拉流期间算在途，异常/中断/return 都释放。
   * @returns 原始可迭代对象，语义与不包装时一致。
   */
  wrapStream(next, request) {
    const iterable = next()
    if (this.closed || this.selfWork.getStore() === true) return iterable
    if (this.isSelfRequest(request)) return iterable
    if (!iterable || typeof iterable[Symbol.asyncIterator] !== 'function') return iterable
    const self = this
    const key = 'llm:' + (++self.llmSeq)
    let released = false
    const release = () => {
      if (released) return
      released = true
      self.release(key)
    }
    return (async function* wrapper() {
      self.hold(key, 'llm')
      try {
        for await (const chunk of iterable) yield chunk
      } finally {
        release()
      }
    })()
  }

  /**
   * 把做梦自身的模型/工具调用包在这里，使其不被认作前台活动。
   * AsyncLocalStorage 会跨 await 传递，包装粒度可以是一条请求，也可以是整轮。
   */
  exclude(fn) {
    return this.selfWork.run(true, fn)
  }

  /** 请求本身是否带做梦标记（source.kind），用于 exclude() 之外的兜底识别。 */
  isSelfRequest(request) {
    const kinds = this.options.selfSourceKinds
    if (!Array.isArray(kinds) || kinds.length === 0 || !isObject(request)) return false
    const messages = request.messages
    if (!Array.isArray(messages)) return false
    for (const message of messages) {
      const kind = message?.source?.kind
      if (typeof kind === 'string' && kinds.includes(kind)) return true
    }
    return false
  }

  // ---- hold 维护 -----------------------------------------------------------

  hold(key, kind) {
    const now = this.clock()
    this.holds.set(key, { key, kind, ts: now })
    this.lastBusyAt = now
    // 新建 busy 事实：清空 idle 计时。
    this.idleSince = null
  }

  release(key) {
    if (!this.holds.delete(key)) return
    if (this.holds.size === 0) this.idleSince = null // 由下一次 snapshot 重新定起点
  }

  releaseSession(sid) {
    for (const key of ['turn:', 'step:', 'tool:', 'user:']) this.holds.delete(key + sid)
    if (this.holds.size === 0) this.idleSince = null
  }

  pruneHolds(now) {
    const ttl = this.options.holdTtlMs
    for (const [key, entry] of this.holds) {
      if (now - entry.ts > ttl) this.holds.delete(key)
    }
    // 宿主已经证明没有任何 running Agent、也没有模型在途：滞留的回合类 hold 是漏事件，
    // 过了宽限就回收（模型流 hold 单独按 TTL 处理，见上）。
    const hostProvesIdle = this.agentsAvailable && this.agentsRunning === 0 && !this.hasKind('llm')
    if (!hostProvesIdle) return
    const grace = this.options.turnProbeGraceMs
    for (const [key, entry] of this.holds) {
      if (entry.kind === 'llm') continue
      if (now - entry.ts > grace) this.holds.delete(key)
    }
  }

  hasKind(kind) {
    for (const entry of this.holds.values()) if (entry.kind === kind) return true
    return false
  }

  // ---- 宿主探测 ------------------------------------------------------------

  pollAgents() {
    const agents = this.service('agents')
    if (agents === undefined || agents === null || typeof agents.list !== 'function') {
      this.agentsAvailable = false
      return
    }
    try {
      const list = agents.list()
      if (!Array.isArray(list)) {
        this.agentsAvailable = false
        this.agentsError = 'agents.list did not return an array'
        return
      }
      this.agentsAvailable = true
      this.agentsError = null
      this.lastAgentsPollAt = this.clock()
      this.agentsRunning = list.filter((agent) => isObject(agent) && agent.status === 'running').length
    } catch (error) {
      this.agentsAvailable = false
      this.agentsError = String(error?.message ?? error)
      this.agentsRunning = 0
    }
  }

  service(name) {
    try {
      if (typeof this.ctx?.get === 'function') return this.ctx.get(name)
    } catch {
      return undefined
    }
    return undefined
  }

  /** 结束中的会话（卸载/收尾）不动作，与调度器 active() 的 ending/closed 判定同源。 */
  endingSessions() {
    // dream-service 把 SessionManager 本身当 manager 传进来（它的 states 是自有字段），
    // 也兼容外层再包一层 sessions 的调用方。
    const states = this.options.manager?.states ?? this.options.manager?.sessions?.states ?? this.options.sessionStates
    if (!(states instanceof Map)) return 0
    let count = 0
    for (const state of states.values()) {
      if (isObject(state) && (state.ending === true || state.closed === true)) count += 1
    }
    return count
  }

  // ---- 互联账本 ------------------------------------------------------------

  readInterlink(now) {
    const path = this.ledgerPath
    if (typeof path !== 'string' || path === '') {
      this.ledger = { ...this.ledger, state: 'absent', live: [], stale: 0, error: null }
      return
    }
    const at = this.lastLedgerTouch()
    const previous = this.ledger
    if (at !== null && previous.at !== null && at - previous.at < this.options.interlinkMinIntervalMs && previous.state !== 'unresolved') return
    let stat
    try {
      stat = statSync(path)
    } catch (error) {
      if (error?.code === 'ENOENT') {
        this.ledger = { state: 'absent', mtimeMs: -1, size: -1, live: [], stale: 0, error: null, at: now }
        return
      }
      this.ledger = { state: 'error', mtimeMs: -1, size: -1, live: [], stale: 0, error: String(error?.message ?? error), at: now }
      return
    }
    if (stat.size > this.options.interlinkMaxBytes) {
      this.ledger = { state: 'too-large', mtimeMs: stat.mtimeMs, size: stat.size, live: [], stale: 0, error: null, at: now }
      return
    }
    if (previous.state === 'ok' && previous.mtimeMs === stat.mtimeMs && previous.size === stat.size) {
      // 账本没变：只按时间窗重算「新鲜度」，不重读文件。
      const live = previous.tasks.filter((task) => isLiveInterlinkTask(task, now, this.options.interlinkWindowMs))
      this.ledger = { ...previous, live, stale: previous.tasks.length - live.length, at: now }
      return
    }
    let raw
    try {
      raw = readFileSync(path, 'utf8')
      this.ledgerReads += 1
    } catch (error) {
      this.ledger = { state: 'error', mtimeMs: stat.mtimeMs, size: stat.size, live: [], stale: 0, error: String(error?.message ?? error), at: now }
      return
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
      this.ledgerParses += 1
    } catch (error) {
      this.ledger = { state: 'error', mtimeMs: stat.mtimeMs, size: stat.size, live: [], stale: 0, error: 'invalid interlink ledger JSON: ' + String(error?.message ?? error), at: now }
      return
    }
    const tasks = Array.isArray(parsed?.tasks) ? parsed.tasks : null
    if (tasks === null) {
      this.ledger = { state: 'error', mtimeMs: stat.mtimeMs, size: stat.size, live: [], stale: 0, error: 'interlink ledger has no tasks array', at: now }
      return
    }
    const live = tasks.filter((task) => isLiveInterlinkTask(task, now, this.options.interlinkWindowMs))
    this.ledger = { state: 'ok', mtimeMs: stat.mtimeMs, size: stat.size, tasks, live, stale: tasks.length - live.length, error: null, at: now }
  }

  lastLedgerTouch() {
    return finite(this.ledger?.at) ? this.ledger.at : null
  }

  // ---- 快照 ---------------------------------------------------------------

  /**
   * @param {number} [now] 调度器传入的时钟；缺省用注入时钟。
   * @returns {{known:boolean, busy:boolean, idleSince:number|null, reasons:string[], sources:object}}
   */
  snapshot(now = this.clock()) {
    const at = finite(now) ? now : this.clock()
    try {
      return this.snapshotUnsafe(at)
    } catch (error) {
      // 任何内部异常都按「未知」处理：调度器不会动作。
      this.lastSnapshot = { known: false, busy: true, idleSince: null, reasons: ['error:' + String(error?.message ?? error)], sources: {} }
      this.log('warn', 'dream.activity.snapshotFailed', { error: String(error?.message ?? error) })
      return this.lastSnapshot
    }
  }

  snapshotUnsafe(now) {
    if (this.closed) {
      const result = { known: false, busy: true, idleSince: null, reasons: ['closed'], sources: {} }
      this.lastSnapshot = result
      return result
    }
    this.pollAgents()
    this.pruneHolds(now)
    this.readInterlink(now)

    const reasons = []
    for (const entry of this.holds.values()) reasons.push(entry.kind)
    if (this.agentsRunning > 0) reasons.push('agents')
    if (this.ledger.live.length > 0) reasons.push('interlink')
    const ending = this.endingSessions()
    if (ending > 0) reasons.push('ending')
    const busy = reasons.length > 0

    const unknown = []
    if (this.agentsError !== null) unknown.push('agents:' + this.agentsError)
    if (this.ledger.state === 'error') unknown.push('interlink:' + this.ledger.error)
    if (this.ledger.state === 'too-large') unknown.push('interlink:too-large')
    // 没有任何一条证据链（agents 服务 / 已观察到的宿主事件）证明我们还看得见宿主，
    // 就不能声称空闲：监听可能挂在收不到事件的 scope 上。
    if (!this.agentsAvailable && !this.eventsSeen && !this.options.trustHooksOnly) unknown.push('no-activity-source')
    this.unknownReasons = unknown

    const known = unknown.length === 0
    if (busy) {
      this.idleSince = null
      this.lastBusyAt = now
    } else if (this.idleSince === null) {
      // 第一次观察到「所有源都空闲」：起点就是现在，宁晚不早。
      this.idleSince = now
    }

    const result = {
      known,
      busy,
      idleSince: busy ? null : this.idleSince,
      reasons: [...new Set(reasons)],
      sources: {
        agents: this.agentsAvailable ? this.agentsRunning : null,
        holds: this.holds.size,
        interlink: this.ledger.state === 'ok' ? this.ledger.live.length : null,
        interlinkStale: this.ledger.state === 'ok' ? this.ledger.stale : null,
        ending,
        unknown,
      },
    }
    this.lastSnapshot = result
    return result
  }

  /** 只读诊断，给日志和测试用；不进调度判定。 */
  diagnostics() {
    return {
      closed: this.closed,
      hooksRegistered: this.hooksRegistered,
      eventsSeen: this.eventsSeen,
      holds: [...this.holds.values()].map((entry) => ({ key: entry.key, kind: entry.kind, ts: entry.ts })),
      agentsAvailable: this.agentsAvailable,
      agentsRunning: this.agentsRunning,
      agentsError: this.agentsError,
      ledger: { state: this.ledger.state, live: this.ledger.live.length, stale: this.ledger.stale, error: this.ledger.error },
      ledgerReads: this.ledgerReads,
      ledgerParses: this.ledgerParses,
      idleSince: this.idleSince,
      lastBusyAt: this.lastBusyAt,
      unknownReasons: [...this.unknownReasons],
      lastSnapshot: this.lastSnapshot,
    }
  }

  /** 卸载：注销监听并让后续事件静默。 */
  close() {
    if (this.closed) return
    this.closed = true
    for (const dispose of this.disposers) {
      try {
        if (typeof dispose === 'function') dispose()
      } catch {
        /* 卸载失败不影响关闭 */
      }
    }
    this.disposers = []
    this.holds.clear()
    this.idleSince = null
  }
}

/**
 * 把活跃度识别接进宿主：同步注册监听，返回 { snapshot(now), close(), diagnostics(), exclude(fn) }。
 *
 * @param ctx cordis 上下文（只用 ctx.on 与 ctx.get）。
 * @param manager 可选；只用 manager.settings / manager.log / manager.sessions.states。
 * @param options 见 ACTIVITY_DEFAULTS，另可传 interlinkLedger 覆盖账本路径、now 覆盖时钟。
 */
export function installDreamActivity(ctx, manager, options = {}) {
  const settings = isObject(manager?.settings) ? manager.settings : undefined
  const logger = manager?.log
  const log = (level, message, meta) => {
    try {
      const fn = logger?.[level]
      if (typeof fn === 'function') fn.call(logger, message, meta)
    } catch {
      /* 日志失败不影响识别 */
    }
  }
  const activity = new DreamActivity({
    ...options,
    log,
    manager,
    // 显式传入（含 null = 关闭互联探测）优先；只有完全没给才自动解析账本路径。
    interlinkLedger: 'interlinkLedger' in options ? options.interlinkLedger : resolveInterlinkLedger(ctx, settings),
  })
  activity.ctx = ctx

  const register = (event, handler) => {
    try {
      if (typeof ctx?.on !== 'function') return false
      const dispose = ctx.on(event, handler)
      if (typeof dispose === 'function') activity.disposers.push(dispose)
      activity.hooksRegistered += 1
      return true
    } catch (error) {
      log('warn', 'dream.activity.registerFailed', { event, error: String(error?.message ?? error) })
      return false
    }
  }

  register('agent/pre-step', (payload, next) => {
    activity.onPreStep(payload)
    return typeof next === 'function' ? next() : undefined
  })
  register('session/event', (session, event) => {
    activity.onSessionEvent(session, event)
  })
  register('turn/end', (payload) => {
    activity.onTurnEnd(payload)
  })
  register('agent/disposed', (payload) => {
    activity.onAgentDisposed(payload)
  })
  // waterfall：必须自己调 next() 并把结果原样交回去。
  register('llm/stream', (request, next) => {
    return activity.wrapStream(typeof next === 'function' ? next : () => undefined, request)
  })

  log('debug', 'dream.activity.installed', {
    hooks: activity.hooksRegistered,
    interlinkLedger: activity.ledgerPath,
    agents: typeof ctx?.get === 'function',
  })
  return activity
}

/** 账本路径：显式配置 > profileContext.dir > DSH_PROFILE_DIR；取不到就返回 null。 */
export function resolveInterlinkLedger(ctx, settings) {
  const explicit = settings?.interlinkLedger
  if (typeof explicit === 'string' && explicit !== '') return explicit
  let dir
  try {
    if (typeof ctx?.get === 'function') dir = ctx.get('profileContext')?.dir
  } catch {
    dir = undefined
  }
  if (typeof dir !== 'string' || dir === '') {
    const fromEnv = typeof process.env.DSH_PROFILE_DIR === 'string' ? process.env.DSH_PROFILE_DIR : undefined
    dir = fromEnv
  }
  if (typeof dir !== 'string' || dir === '') return null
  return join(dir, 'dsh-chatroom', 'interlink.json')
}
