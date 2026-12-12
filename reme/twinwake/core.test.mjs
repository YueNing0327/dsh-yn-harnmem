import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { corpusFromParsed, createIndexCursor, parseSingleSource, prepareCorpus, retrieve } from './core.mjs'

const now = '2026-12-11T18:00:00+08:00'
const source = (source_id, turn, time, text, speaker = 'user') => ({
  source_id, turn, time, path: 'notes/fixture.md', start_line: 12, end_line: 12,
  utterances: [{ speaker, text }],
})
const topic = '琥珀书签'
const fixtures = [
  source('old', 3, '2026-09-11T16:00:00+08:00', '琥珀书签边缘压着一片银杏叶。'),
  source('old-other', 21, '2026-09-12T16:00:00+08:00', '把图纸叠好放在写字台抽屉。'),
  ...Array.from({ length: 24 }, (_, i) => source('noise-' + i, i + 32, '2026-11-01T08:00:00+08:00', '用闲置绳索绑住快递纸箱，往楼下走。')),
  source('seed', 70, '2026-12-10T09:00:00+08:00', '小林问过琥珀书签要不要装盒。'),
  source('sibling', 71, '2026-12-10T09:04:00+08:00', '顺便说，盒底记得放一张薄棉纸。'),
  source('ledger', 89, '2026-12-10T10:30:00+08:00', '答应周五给小林带12张卡片。'),
  source('recent', 93, '2026-12-11T17:35:00+08:00', '对了，盒角卡了一颗木珠。'),
  source('no-date', 94, null, '琥珀书签放在茶柜里。', null),
  source('future-clock', 95, '2026-12-12T17:35:00+08:00', '禁止出现在模型的时点标记。'),
  source('future-turn', 98, '2026-12-11T17:36:00+08:00', '禁止出现在模型的轮次标记。'),
]
const request = {
  schema_version: 1, now, cutoff_turn: 95, question: '我的' + topic + '，拿盒子时要一起看看什么？',
  sources: fixtures, base_candidate_ids: ['seed', 'future-turn', 'seed', 'old-other', 'future-clock'],
}

test('R18 retains host rankings and recovers recent, session, ledger and rare evidence', async () => {
  const out = await retrieve(request)
  assert.deepEqual(out.candidate_source_ids.slice(0, 2), ['seed', 'old-other'])
  for (const id of ['recent', 'sibling', 'ledger', 'old']) assert.ok(out.appended_source_ids.includes(id), id)
  assert.equal(out.trace.rejected_source_count, 2)
  assert.equal(out.trace.fallback_reason, 'model_unavailable')
  assert.equal(out.rendered_card, '')
  const clipped = await retrieve({ ...request, limits: { max_candidates: 3, max_append: 12, max_selected: 1 } })
  assert.equal(clipped.appended_source_ids.length, 1)
  assert.deepEqual(clipped.selected_source_ids, ['seed'])
  const off = await retrieve({ ...request, limits: { max_append: 0 } })
  assert.deepEqual(off.candidate_source_ids, ['seed', 'old-other'])
})

test('pin and card retain only shown IDs, provenance and literal original utterances', async () => {
  const audits = []
  const out = await retrieve({ ...request, request_id: 'test-pin' }, {
    select(call) {
      assert.equal(call.stage, 'r11-pin')
      assert.ok(!JSON.stringify(call).includes('禁止出现在模型'))
      const find = (source_id) => call.candidates.find((entry) => entry.source_ids.includes(source_id)).id
      return {
        ids: [999999, find('old'), find('seed'), find('sibling'), find('old')],
        due_ids: [999999], link: '琥珀书签装盒', must: ['银杏叶', '薄棉纸', '987张'], avoid: '具体价格',
      }
    }, audit(event) { audits.push(event) },
  })
  assert.equal(out.trace.selection_path, 'model')
  assert.equal(out.trace.model_called, true)
  assert.equal(out.trace.ignored_model_id_count, 1)
  assert.deepEqual(audits, [out.trace])
  assert.deepEqual(out.selected_source_ids, ['old', 'seed', 'sibling'])
  assert.deepEqual(out.selected_sources[0], fixtures[0])
  assert.deepEqual(out.card.must, ['银杏叶', '薄棉纸'])
  assert.deepEqual(out.card.sources.must, [['old'], ['sibling']])
  assert.ok(out.card.sources.link.includes('seed'))
  assert.deepEqual(out.card.sources.avoid, out.selected_source_ids)
  assert.match(out.rendered_card, /【作答核对】\n·眼下话头对应：琥珀书签装盒/)
  assert.match(out.rendered_card, /·须一并说到：银杏叶；薄棉纸/)
  assert.match(out.rendered_card, /·记忆未写、勿补：具体价格/)
})

test('same-turn clipping prevents a card from citing a discarded chunk', async () => {
  const sources = [
    source('a', 10, now, '这一周打算整理陶瓷杯。'),
    source('b', 10, now, '留着乌木托盘。', 'assistant'),
    source('opaque', null, null, '乌木托盘放在小柜。', null),
  ]
  let call
  const out = await retrieve({ ...request, sources, base_candidate_ids: ['a', 'b', 'opaque'], limits: { max_selected: 1 } }, {
    select(input) {
      call = input
      return { ids: [input.candidates[0].id], must: ['乌木托盘'], avoid: '42元' }
    },
  })
  assert.deepEqual(call.candidates[0].source_ids, ['a', 'b'])
  assert.deepEqual(out.selected_sources, [sources[0]])
  assert.equal(out.card.active, false)
  const opaque = await retrieve({ ...request, sources, base_candidate_ids: ['opaque'], limits: { max_append: 0 } })
  assert.deepEqual(opaque.selected_sources, [sources[2]])
})

test('empty and failed model paths preserve deterministic results', async () => {
  const forbidden = () => { assert.fail('callback should not be called') }
  const empty = await retrieve({ ...request, sources: [], base_candidate_ids: [] }, { select: forbidden })
  assert.equal(empty.trace.fallback_reason, 'empty_candidates')
  const off = await retrieve({ ...request, limits: { max_model_tokens: 0 } }, { select: forbidden })
  assert.equal(off.trace.fallback_reason, 'model_budget_zero')
  const disabled = await retrieve({ ...request, limits: { max_selected: 0 } }, { select: forbidden })
  assert.deepEqual(disabled.selected_sources, [])
  for (const [select, reason] of [
    [() => { throw new Error('SECRET_FIXTURE') }, 'model_error'],
    [() => 'malformed', 'invalid_model_response'],
    [() => ({ ids: [999999] }), 'no_valid_model_ids'],
  ]) {
    const out = await retrieve(request, { select })
    assert.equal(out.trace.fallback_reason, reason)
    assert.deepEqual(out.selected_source_ids, off.selected_source_ids)
    assert.equal(out.card.active, false)
    assert.ok(!JSON.stringify(out).includes('SECRET_FIXTURE'))
  }
})

test('strict card excludes standing must, invented digits and fabricated date hints', async () => {
  const sources = [source('standing', 1, now, '上班时间叫我宋老师。'), source('plan', 2, now, '明天去取琥珀书签。')]
  const out = await retrieve({ ...request, sources, base_candidate_ids: ['standing', 'plan'] }, {
    select: () => ({ ids: [1, 2], link: '完全无关的炸酱面', must: ['宋老师', '12号', '琥珀书签', '如果明天去取'], avoid: '999后续' }),
  })
  assert.equal(out.card.link, '')
  assert.deepEqual(out.card.must, ['琥珀书签'])
  assert.equal(out.card.avoid, '')
})

test('prepareCorpus caches slice and port indexes across repeated queries and cutoffs', async () => {
  const corpus = prepareCorpus(fixtures)
  const metrics1 = {}
  const lightReq = { ...request }
  delete lightReq.sources
  const out1 = await retrieve(lightReq, { corpus, metrics: metrics1 })
  assert.equal(metrics1.corpus_cache_hit, true)
  assert.equal(metrics1.slice_cache_hit, false)
  assert.equal(metrics1.index_cache_hit, false)

  const metrics2 = {}
  const out2 = await retrieve(lightReq, { corpus, metrics: metrics2 })
  assert.equal(metrics2.corpus_cache_hit, true)
  assert.equal(metrics2.slice_cache_hit, true)
  assert.equal(metrics2.index_cache_hit, true)
  assert.deepEqual(out2.candidate_source_ids, out1.candidate_source_ids)
  assert.deepEqual(out2.appended_source_ids, out1.appended_source_ids)

  // Different cutoff still reuses per-group record cache and produces exact slice
  const metrics3 = {}
  const out3 = await retrieve({ ...lightReq, cutoff_turn: 90 }, { corpus, metrics: metrics3 })
  assert.equal(metrics3.slice_cache_hit, false)
  assert.ok(!out3.candidate_source_ids.includes('recent'))
  assert.ok(!out3.appended_source_ids.includes('recent'))
})

test('selector error code propagates model_timeout without leaking message', async () => {
  const err = new Error('SECRET_TIMEOUT_DETAIL')
  err.code = 'model_timeout'
  const out = await retrieve(request, { select: () => { throw err } })
  assert.equal(out.trace.fallback_reason, 'model_timeout')
  assert.ok(!JSON.stringify(out).includes('SECRET_TIMEOUT_DETAIL'))
})

test('persistent bridge supports sync_sources, concurrent retrieve, corpus_missing, and legacy mode', async () => {
  const bridgePath = fileURLToPath(new URL('./bridge.mjs', import.meta.url))
  const proc = spawn(process.execPath, [bridgePath], { stdio: ['pipe', 'pipe', 'pipe'] })
  const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity })
  const pending = new Map()
  const selectCalls = []
  rl.on('line', (line) => {
    const msg = JSON.parse(line)
    if (msg.type === 'select') {
      selectCalls.push(msg)
      // Simulate async model delay so multiple requests overlap in flight
      setTimeout(() => {
        if (msg.req_id === 'r-timeout') {
          proc.stdin.write(JSON.stringify({ type: 'selector_error', req_id: msg.req_id, reason: 'model_timeout' }) + '\n')
        } else {
          const firstId = msg.call.candidates[0].id
          proc.stdin.write(JSON.stringify({
            type: 'selection', req_id: msg.req_id,
            value: { ids: [firstId], link: '', must: [], avoid: '' },
          }) + '\n')
        }
      }, 25)
      return
    }
    const waiter = pending.get(msg.req_id)
    if (waiter) {
      pending.delete(msg.req_id)
      waiter(msg)
    }
  })
  const rpc = (msg) => new Promise((resolve) => {
    pending.set(msg.req_id, resolve)
    proc.stdin.write(JSON.stringify(msg) + '\n')
  })

  try {
    const pong = await rpc({ type: 'ping', req_id: 'p1' })
    assert.equal(pong.type, 'pong')

    const lightReq = { ...request }
    delete lightReq.sources
    const missing = await rpc({ type: 'retrieve', req_id: 'm1', corpus_fingerprint: 'fp-1', request: lightReq, has_selector: false })
    assert.equal(missing.type, 'corpus_missing')

    const synced = await rpc({ type: 'sync_sources', req_id: 's1', corpus_fingerprint: 'fp-1', sources: fixtures })
    assert.equal(synced.type, 'synced')
    assert.equal(synced.cached, false)
    assert.equal(synced.source_count, fixtures.length)

    const syncedAgain = await rpc({ type: 'sync_sources', req_id: 's2', corpus_fingerprint: 'fp-1', sources: fixtures })
    assert.equal(syncedAgain.cached, true)

    // Concurrent retrieve with selector overlap + timeout reason propagation
    const [r1, r2, rTimeout] = await Promise.all([
      rpc({ type: 'retrieve', req_id: 'r1', corpus_fingerprint: 'fp-1', request: lightReq, has_selector: true }),
      rpc({ type: 'retrieve', req_id: 'r2', corpus_fingerprint: 'fp-1', request: lightReq, has_selector: true }),
      rpc({ type: 'retrieve', req_id: 'r-timeout', corpus_fingerprint: 'fp-1', request: lightReq, has_selector: true }),
    ])
    assert.equal(r1.type, 'result')
    assert.equal(r1.result.trace.selection_path, 'model')
    assert.equal(r1.timing.corpus_cache_hit, true)
    assert.equal(r2.type, 'result')
    assert.equal(r2.result.trace.selection_path, 'model')
    assert.equal(r2.timing.index_cache_hit, true)
    assert.equal(rTimeout.type, 'result')
    assert.equal(rTimeout.result.trace.selection_path, 'fallback')
    assert.equal(rTimeout.result.trace.fallback_reason, 'model_timeout')
    assert.equal(selectCalls.length, 3)

    proc.stdin.write(JSON.stringify({ type: 'shutdown' }) + '\n')
    proc.stdin.end()
    const exitCode = await new Promise((resolve) => proc.once('exit', resolve))
    assert.equal(exitCode, 0)
  } finally {
    rl.close()
    if (proc.exitCode === null) proc.kill()
  }

  // Verify legacy single-shot protocol still works
  const legacy = spawn(process.execPath, [bridgePath], { stdio: ['pipe', 'pipe', 'pipe'] })
  const legacyOut = await new Promise((resolve, reject) => {
    let buf = ''
    legacy.stdout.on('data', (chunk) => { buf += chunk })
    legacy.once('error', reject)
    legacy.once('exit', () => resolve(buf))
    legacy.stdin.write(JSON.stringify({ request, has_selector: false }) + '\n')
    legacy.stdin.end()
  })
  const legacyMsg = JSON.parse(legacyOut.trim())
  assert.equal(legacyMsg.type, 'result')
  assert.equal(legacyMsg.result.trace.fallback_reason, 'model_unavailable')
})

test('selector prompt annotates relative dates and includes anti-self-sabotage card rules', async () => {
  const sources = [
    source('d1', 1, '2026-09-07T19:25:31+08:00', '昨天拼车去汉中站送朋友，来回一共四十六，一人二十三。'),
    source('d2', 2, '2026-11-18T06:22:40+08:00', '下周五前把沉降观测报告交出去。'),
  ]
  let capturedCall
  const out = await retrieve({
    schema_version: 1,
    now: '2026-11-22T17:39:57+08:00',
    question: '沉降观测报告最迟哪天交？',
    sources,
    base_candidate_ids: ['d1', 'd2'],
  }, {
    select(call) {
      capturedCall = call
      return {
        ids: [2],
        link: '沉降观测报告2026-11-27周五前交',
        must: ['下周五(2026-11-27 周五)前把沉降观测报告交出去', '2026-11-27 周五', '2026-11-29'],
        avoid: '具体日期、后续结果',
      }
    },
  })
  const userMsg = capturedCall.messages[1].content
  assert.match(userMsg, /昨天\(2026-09-06 周日\)/)
  assert.match(userMsg, /下周五\(2026-11-27 周五\)/)
  assert.match(userMsg, /严禁将「可由记录日期\+相对时间词推算出的公历日期\/星期」/)
  assert.match(userMsg, /优先保留原文紧邻的关键数字、金额、规格、对象关系/)
  // Zero Ornn persona literals in selector prompt
  for (const forbidden of ['伴侣', '小满', '宋老师', '远舟']) {
    assert.ok(!userMsg.includes(forbidden), 'persona literal leaked: ' + forbidden)
  }
  // Computable Gregorian date passes validation while invented date (2026-11-29) is rejected
  assert.equal(out.card.link, '沉降观测报告2026-11-27周五前交')
  assert.deepEqual(out.card.must, ['下周五(2026-11-27 周五)前把沉降观测报告交出去', '2026-11-27 周五'])
  // Computable-date self-sabotage stripped from avoid while legitimate avoid clause preserved
  assert.equal(out.card.avoid, '后续结果')
})

test('avoid strips compound computable-date clause while preserving non-date avoid', async () => {
  const sources = [
    source('m1', 1, '2026-10-01T02:43:07+08:00', '一直以为会议是下周四，翻出来一看，其实会议是下周五。'),
  ]
  const cases = [
    ['具体会议日期与参会人', '参会人'],
    ['具体开始日期与周几', ''],
    ['具体公历日期、展会后续结果', '展会后续结果'],
    ['具体星期几、快递结果', '快递结果'],
    ['具体星期几、价格、签约结果', '价格、签约结果'],
  ]
  for (const [rawAvoid, expectedAvoid] of cases) {
    const out = await retrieve({
      schema_version: 1,
      now: '2026-10-12T13:59:52+08:00',
      question: '这周碰头会安排在哪天？',
      sources,
      base_candidate_ids: ['m1'],
    }, {
      select: () => ({
        ids: [1],
        link: '',
        must: ['2026-10-09 周五'],
        avoid: rawAvoid,
      }),
    })
    assert.deepEqual(out.card.must, ['2026-10-09 周五'])
    assert.equal(out.card.avoid, expectedAvoid, rawAvoid)
  }
})

test('joint: persistent bridge with corpus/slice/index cache hit still emits inline date hints, fresh clock, and cleaned avoid card', async () => {
  const bridgePath = fileURLToPath(new URL('./bridge.mjs', import.meta.url))
  const proc = spawn(process.execPath, [bridgePath], { stdio: ['pipe', 'pipe', 'pipe'] })
  const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity })
  const pending = new Map()
  const capturedCalls = new Map()

  const jointSources = [
    source('j1', 1, '2026-09-07T19:25:31+08:00', '昨天拼车去汉中站送朋友，来回一共四十六，一人二十三。'),
    source('j2', 2, '2026-11-18T06:22:40+08:00', '下周五前把沉降观测报告交付出去。'),
  ]

  rl.on('line', (line) => {
    const msg = JSON.parse(line)
    if (msg.type === 'select') {
      capturedCalls.set(msg.req_id, msg.call)
      proc.stdin.write(JSON.stringify({
        type: 'selection',
        req_id: msg.req_id,
        value: {
          ids: [2],
          link: '沉降观测报告2026-11-27周五前交',
          must: ['下周五(2026-11-27 周五)前把沉降观测报告交付出去', '2026-11-27 周五', '2026-11-29'],
          avoid: '具体交付日期与验收结论',
        },
      }) + '\n')
      return
    }
    const waiter = pending.get(msg.req_id)
    if (waiter) {
      pending.delete(msg.req_id)
      waiter(msg)
    }
  })

  const rpc = (msg) => new Promise((resolve) => {
    pending.set(msg.req_id, resolve)
    proc.stdin.write(JSON.stringify(msg) + '\n')
  })

  try {
    const synced = await rpc({ type: 'sync_sources', req_id: 'js1', corpus_fingerprint: 'fp-joint', sources: jointSources })
    assert.equal(synced.type, 'synced')
    assert.equal(synced.cached, false)

    // First retrieve warms slice + index cache with now = 2026-11-22
    const r1 = await rpc({
      type: 'retrieve',
      req_id: 'jr1',
      corpus_fingerprint: 'fp-joint',
      has_selector: true,
      request: {
        schema_version: 1,
        now: '2026-11-22T17:39:57+08:00',
        question: '沉降观测报告最迟哪天交？',
        base_candidate_ids: ['j1', 'j2'],
      },
    })
    assert.equal(r1.type, 'result')
    assert.equal(r1.timing.corpus_cache_hit, true)
    assert.equal(r1.timing.slice_cache_hit, false)

    // Second retrieve hits corpus + slice + index cache with a DIFFERENT now (2026-11-24)
    const r2 = await rpc({
      type: 'retrieve',
      req_id: 'jr2',
      corpus_fingerprint: 'fp-joint',
      has_selector: true,
      request: {
        schema_version: 1,
        now: '2026-11-24T09:15:00+08:00',
        question: '沉降观测报告最迟哪天交？',
        base_candidate_ids: ['j1', 'j2'],
      },
    })
    assert.equal(r2.type, 'result')
    assert.equal(r2.timing.corpus_cache_hit, true)
    assert.equal(r2.timing.slice_cache_hit, true)
    assert.equal(r2.timing.index_cache_hit, true)

    // Verify prompt on cache hit has inline date hints AND updated clockContextLine for 2026-11-24
    const call1Prompt = capturedCalls.get('jr1').messages[1].content
    const call2Prompt = capturedCalls.get('jr2').messages[1].content
    assert.match(call1Prompt, /2026-11-22/)
    assert.match(call2Prompt, /2026-11-24/)
    assert.match(call2Prompt, /昨天\(2026-09-06 周日\)/)
    assert.match(call2Prompt, /下周五\(2026-11-27 周五\)/)

    // Verify full validated card with computable dates kept, fabricated date dropped, avoid cleaned
    assert.equal(r2.result.trace.selection_path, 'model')
    assert.equal(r2.result.card.link, '沉降观测报告2026-11-27周五前交')
    assert.deepEqual(r2.result.card.must, ['下周五(2026-11-27 周五)前把沉降观测报告交付出去', '2026-11-27 周五'])
    assert.equal(r2.result.card.avoid, '验收结论')
    assert.match(r2.result.rendered_card, /·记忆未写、勿补：验收结论/)

    proc.stdin.write(JSON.stringify({ type: 'shutdown' }) + '\n')
    proc.stdin.end()
    const exitCode = await new Promise((resolve) => proc.once('exit', resolve))
    assert.equal(exitCode, 0)
  } finally {
    rl.close()
    if (proc.exitCode === null) proc.kill()
  }
})

test('strict card rejects fabricated date/digits borrowed from clock or date hints and preserves meeting time in avoid', async () => {
  const sources = [
    source('ins1', 1, '2026-11-22T10:00:00+08:00', '明天交付巡检报告。'),
  ]
  const baseReq = {
    schema_version: 1,
    now: '2026-11-22T18:00:00+08:00',
    question: '巡检报告什么时候交付？',
    sources,
    base_candidate_ids: ['ins1'],
  }

  // Must reject fabricated date 2026-11-11 (even though "2026" and "11" appear in 2026-11-23 / clock)
  const badDate = await retrieve(baseReq, {
    select: () => ({
      ids: [1],
      link: '巡检报告2026-11-11交付',
      must: ['巡检报告2026-11-11交付', '巡检报告预算23元'],
      avoid: '会议时间、具体时间、后续结果',
    }),
  })
  assert.equal(badDate.card.link, '')
  assert.deepEqual(badDate.card.must, [])
  // Meeting time & specific clock time MUST NOT be stripped by computable-date avoid cleaner
  assert.equal(badDate.card.avoid, '会议时间、具体时间、后续结果')

  // Must reject fabricated budget digit 23 borrowed from derived date 2026-11-23
  const badBudget = await retrieve(baseReq, {
    select: () => ({
      ids: [1],
      link: '巡检报告预算23元',
      must: ['预算23元'],
      avoid: '具体日期、会议时间',
    }),
  })
  assert.equal(badBudget.card.link, '')
  assert.deepEqual(badBudget.card.must, [])
  assert.equal(badBudget.card.avoid, '会议时间')

  // Exact derived date 2026-11-23 is accepted
  const good = await retrieve(baseReq, {
    select: () => ({
      ids: [1],
      link: '巡检报告2026-11-23交付',
      must: ['明天(2026-11-23 周一)交付巡检报告'],
      avoid: '具体交付日期、会议时间',
    }),
  })
  assert.equal(good.card.link, '巡检报告2026-11-23交付')
  assert.deepEqual(good.card.must, ['明天(2026-11-23 周一)交付巡检报告'])
  assert.equal(good.card.avoid, '会议时间')
})

test('civil timezone unification: cross-midnight UTC, explicit tz_offset_minutes, negative offset, and null timestamp', async () => {
  // 1) Cross-midnight UTC (2026-11-22T23:30:00Z) with UTC clock -> tomorrow is 2026-11-23 (matches Python)
  let promptUtc = ''
  const utcOut = await retrieve({
    schema_version: 1,
    now: '2026-11-25T10:00:00Z',
    question: '巡检报告哪天交？',
    sources: [source('u1', 1, '2026-11-22T23:30:00Z', '明天交巡检报告。')],
    base_candidate_ids: ['u1'],
  }, {
    select(call) {
      promptUtc = call.messages[1].content
      return { ids: [1], link: '巡检报告2026-11-23交', must: ['明天(2026-11-23 周一)交巡检报告'], avoid: '' }
    },
  })
  assert.match(promptUtc, /明天\(2026-11-23 周一\)/)
  assert.equal(utcOut.card.link, '巡检报告2026-11-23交')
  assert.deepEqual(utcOut.card.must, ['明天(2026-11-23 周一)交巡检报告'])

  // 2) Same 2026-11-22T23:30:00Z with explicit +08:00 civil timezone (480 min) -> local date is 11/23, tomorrow is 2026-11-24
  let promptPlus8 = ''
  const plus8Out = await retrieve({
    schema_version: 1,
    now: '2026-11-25T10:00:00Z',
    tz_offset_minutes: 480,
    question: '巡检报告哪天交？',
    sources: [source('u2', 1, '2026-11-22T23:30:00Z', '明天交巡检报告。')],
    base_candidate_ids: ['u2'],
  }, {
    select(call) {
      promptPlus8 = call.messages[1].content
      return { ids: [1], link: '巡检报告2026-11-24交', must: ['明天(2026-11-24 周二)交巡检报告'], avoid: '' }
    },
  })
  assert.match(promptPlus8, /明天\(2026-11-24 周二\)/)
  assert.equal(plus8Out.card.link, '巡检报告2026-11-24交')

  // 3) Negative offset -05:00 (2026-11-22T23:30:00-05:00) -> local date is 11/22, tomorrow is 2026-11-23
  let promptNeg5 = ''
  await retrieve({
    schema_version: 1,
    now: '2026-11-25T10:00:00-05:00',
    question: '巡检报告哪天交？',
    sources: [source('u3', 1, '2026-11-22T23:30:00-05:00', '明天交巡检报告。')],
    base_candidate_ids: ['u3'],
  }, {
    select(call) {
      promptNeg5 = call.messages[1].content
      return { ids: [1], link: '', must: [], avoid: '' }
    },
  })
  assert.match(promptNeg5, /明天\(2026-11-23 周一\)/)

  // 4) Null timestamp anchor -> no relative date annotation
  let promptNull = ''
  await retrieve({
    schema_version: 1,
    now: '2026-11-25T10:00:00+08:00',
    question: '巡检报告哪天交？',
    sources: [source('u4', 1, null, '明天交巡检报告。')],
    base_candidate_ids: ['u4'],
  }, {
    select(call) {
      promptNull = call.messages[1].content
      return { ids: [1], link: '', must: [], avoid: '' }
    },
  })
  assert.ok(!promptNull.includes('明天(2026-'))
})

test('whole-number exact matching rejects partial/reordered numbers and event-bound avoid preserves unscheduled event dates', async () => {
  // 1) Whole-number matching: 123 -> 23 rejected; 12.35 -> 35.12 rejected; exact 123 / 12.35 accepted
  const numSources = [
    source('n1', 1, '2026-11-22T10:00:00+08:00', '巡检材料预算123元，配件单价12.35元。'),
  ]
  const numReq = {
    schema_version: 1,
    now: '2026-11-22T18:00:00+08:00',
    question: '巡检材料预算和配件单价是多少？',
    sources: numSources,
    base_candidate_ids: ['n1'],
  }
  const badSubInt = await retrieve(numReq, {
    select: () => ({ ids: [1], link: '巡检材料预算23元', must: ['预算23元', '配件单价35.12元'], avoid: '' }),
  })
  assert.equal(badSubInt.card.link, '')
  assert.deepEqual(badSubInt.card.must, [])

  const badSwapDec = await retrieve(numReq, {
    select: () => ({ ids: [1], link: '配件单价35.12元', must: ['预算123元', '配件单价12.35元'], avoid: '' }),
  })
  assert.equal(badSwapDec.card.link, '')
  assert.deepEqual(badSwapDec.card.must, ['预算123元', '配件单价12.35元'])

  // 2) Event-bound avoid: "明天交付巡检报告，会议尚未排期" MUST keep 具体会议日期 & 会议时间, while stripping 具体交付日期
  const evSources = [
    source('e1', 1, '2026-11-22T10:00:00+08:00', '明天交付巡检报告，会议尚未排期。'),
  ]
  const evOut = await retrieve({
    schema_version: 1,
    now: '2026-11-22T18:00:00+08:00',
    question: '巡检报告和会议怎么安排？',
    sources: evSources,
    base_candidate_ids: ['e1'],
  }, {
    select: () => ({
      ids: [1],
      link: '巡检报告2026-11-23交付',
      must: ['明天(2026-11-23 周一)交付巡检报告'],
      avoid: '具体交付日期、具体会议日期、会议时间',
    }),
  })
  assert.equal(evOut.card.avoid, '具体会议日期、会议时间')
})

test('incremental index cursor across growing, exact, and rewinding cutoffs matches full rebuild byte-for-byte with zero leakage', async () => {
  const cursor = createIndexCursor()
  const parsedAll = fixtures.map((s) => parseSingleSource(s))
  const turnById = new Map(fixtures.map((s) => [s.source_id, s.turn]))

  const steps = [
    { cutoff: 45, expectedHit: false, expectedMode: 'full', base: ['old', 'old-other'] },
    { cutoff: 72, expectedHit: true, expectedMode: 'append', base: ['seed', 'old-other'] },
    { cutoff: 94, expectedHit: true, expectedMode: 'append', base: ['seed', 'old-other'] },
    { cutoff: 94, expectedHit: true, expectedMode: 'exact', base: ['seed', 'old-other'] },
    { cutoff: 72, expectedHit: true, expectedMode: 'rewind', base: ['seed', 'old-other'] },
    { cutoff: 90, expectedHit: true, expectedMode: 'append', base: ['seed', 'old-other'] },
  ]

  for (const step of steps) {
    const slicedRaw = fixtures.filter((s) => s.turn <= step.cutoff)
    const slicedParsed = parsedAll.filter((p) => p.source.turn <= step.cutoff)
    const reqBase = {
      schema_version: 1,
      now,
      cutoff_turn: step.cutoff,
      question: '我的' + topic + '，拿盒子时要一起看看什么？',
      base_candidate_ids: step.base,
    }

    let fullPrompt = null
    let fullCandidates = null
    const fullOut = await retrieve(
      { ...reqBase, sources: slicedRaw },
      {
        disableIncrementalIndex: true,
        select(call) {
          fullPrompt = JSON.stringify(call.messages)
          fullCandidates = JSON.stringify(call.candidates)
          return {
            ids: call.candidates.slice(0, 3).map((c) => c.id),
            due_ids: [],
            link: '琥珀书签装盒',
            must: ['银杏叶', '薄棉纸'],
            avoid: '具体价格',
          }
        },
      },
    )

    let incPrompt = null
    let incCandidates = null
    const metrics = {}
    const incCorpus = corpusFromParsed(slicedParsed, { indexCursor: cursor })
    const incOut = await retrieve(
      reqBase,
      {
        corpus: incCorpus,
        metrics,
        select(call) {
          incPrompt = JSON.stringify(call.messages)
          incCandidates = JSON.stringify(call.candidates)
          return {
            ids: call.candidates.slice(0, 3).map((c) => c.id),
            due_ids: [],
            link: '琥珀书签装盒',
            must: ['银杏叶', '薄棉纸'],
            avoid: '具体价格',
          }
        },
      },
    )

    assert.equal(metrics.index_cache_hit, step.expectedHit, `cutoff=${step.cutoff}`)
    assert.equal(metrics.index_mode, step.expectedMode, `cutoff=${step.cutoff}`)
    assert.deepEqual(incOut.candidate_source_ids, fullOut.candidate_source_ids, `candidates cutoff=${step.cutoff}`)
    assert.deepEqual(incOut.appended_source_ids, fullOut.appended_source_ids, `appended cutoff=${step.cutoff}`)
    assert.deepEqual(incOut.selected_source_ids, fullOut.selected_source_ids, `selected cutoff=${step.cutoff}`)
    assert.equal(incPrompt, fullPrompt, `prompt byte-equality cutoff=${step.cutoff}`)
    assert.equal(incCandidates, fullCandidates, `call.candidates byte-equality cutoff=${step.cutoff}`)
    assert.deepEqual(incOut.card, fullOut.card, `card byte-equality cutoff=${step.cutoff}`)
    assert.equal(incOut.rendered_card, fullOut.rendered_card, `rendered_card cutoff=${step.cutoff}`)

    // Strict zero-leakage check across cutoffs
    for (const sid of [...incOut.candidate_source_ids, ...incOut.appended_source_ids, ...incOut.selected_source_ids]) {
      const t = turnById.get(sid)
      assert.ok(t <= step.cutoff, `Leakage: source ${sid} (turn ${t}) > cutoff ${step.cutoff}`)
    }
    assert.ok(!incPrompt.includes('禁止出现在模型'), `Future marker leaked into prompt at cutoff=${step.cutoff}`)
  }

  // Concurrent isolation test: reqA pauses in select() while reqB advances cursor to a larger cutoff.
  const cursorConc = createIndexCursor()
  const sliceA = parsedAll.filter((p) => p.source.turn <= 72)
  const sliceB = parsedAll.filter((p) => p.source.turn <= 94)
  let releaseA
  let pA
  const gateA = new Promise((resolve) => { releaseA = resolve })
  const startedA = new Promise((resolve) => {
    pA = retrieve(
      { schema_version: 1, now, cutoff_turn: 72, question: request.question, base_candidate_ids: ['seed', 'old-other'] },
      {
        corpus: corpusFromParsed(sliceA, { indexCursor: cursorConc }),
        async select(call) {
          resolve()
          await gateA
          return { ids: call.candidates.slice(0, 3).map((c) => c.id), link: '琥珀书签装盒', must: ['银杏叶'], avoid: '具体价格' }
        },
      },
    )
  })
  await startedA
  // Advance shared cursor while reqA is suspended in select()
  await retrieve(
    { schema_version: 1, now, cutoff_turn: 94, question: request.question, base_candidate_ids: ['seed', 'old-other'] },
    { corpus: corpusFromParsed(sliceB, { indexCursor: cursorConc }) },
  )
  releaseA()
  const outA = await pA
  const refA = await retrieve(
    { schema_version: 1, now, cutoff_turn: 72, question: request.question, sources: fixtures.filter((s) => s.turn <= 72), base_candidate_ids: ['seed', 'old-other'] },
    {
      disableIncrementalIndex: true,
      select: (call) => ({ ids: call.candidates.slice(0, 3).map((c) => c.id), link: '琥珀书签装盒', must: ['银杏叶'], avoid: '具体价格' }),
    },
  )
  assert.deepEqual(outA.card, refA.card)
  assert.deepEqual(outA.candidate_source_ids, refA.candidate_source_ids)
})

test('persistent bridge reuses incremental index across visible_source_ids cutoffs with byte-identical output', async () => {
  const bridgePath = fileURLToPath(new URL('./bridge.mjs', import.meta.url))
  const proc = spawn(process.execPath, [bridgePath], { stdio: ['pipe', 'pipe', 'pipe'] })
  const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity })
  const pending = new Map()
  const promptsByReq = new Map()
  rl.on('line', (line) => {
    const msg = JSON.parse(line)
    if (msg.type === 'select') {
      promptsByReq.set(msg.req_id, JSON.stringify(msg.call.messages))
      const ids = msg.call.candidates.slice(0, 3).map((c) => c.id)
      proc.stdin.write(JSON.stringify({
        type: 'selection',
        req_id: msg.req_id,
        value: { ids, link: '琥珀书签装盒', must: ['银杏叶'], avoid: '' },
      }) + '\n')
      return
    }
    const waiter = pending.get(msg.req_id)
    if (waiter) {
      pending.delete(msg.req_id)
      waiter(msg)
    }
  })
  const rpc = (msg) => new Promise((resolve) => {
    pending.set(msg.req_id, resolve)
    proc.stdin.write(JSON.stringify(msg) + '\n')
  })

  try {
    const up = await rpc({ type: 'upsert_sources', req_id: 'u1', sources: fixtures.filter((s) => s.turn <= 94) })
    assert.equal(up.type, 'upserted')

    const plan = [
      { req_id: 'q1', cutoff: 45, hit: false, mode: 'full' },
      { req_id: 'q2', cutoff: 72, hit: true, mode: 'append' },
      { req_id: 'q3', cutoff: 94, hit: true, mode: 'append' },
      { req_id: 'q4', cutoff: 94, hit: true, mode: 'exact' },
      { req_id: 'q5', cutoff: 72, hit: true, mode: 'rewind' },
    ]
    for (const step of plan) {
      const visibleSources = fixtures.filter((s) => s.turn <= step.cutoff)
      const visibleIds = visibleSources.map((s) => s.source_id)
      const wireReq = {
        schema_version: 1,
        now,
        cutoff_turn: step.cutoff,
        question: request.question,
        base_candidate_ids: ['seed', 'old', 'old-other'].filter((id) => visibleIds.includes(id)),
      }
      const res = await rpc({
        type: 'retrieve',
        req_id: step.req_id,
        request: wireReq,
        visible_source_ids: visibleIds,
        has_selector: true,
      })
      assert.equal(res.type, 'result')
      assert.equal(res.timing.index_cache_hit, step.hit, step.req_id)
      assert.equal(res.timing.index_mode, step.mode, step.req_id)

      let refPrompt = null
      const ref = await retrieve(
        { ...wireReq, sources: visibleSources },
        {
          disableIncrementalIndex: true,
          select(call) {
            refPrompt = JSON.stringify(call.messages)
            return { ids: call.candidates.slice(0, 3).map((c) => c.id), link: '琥珀书签装盒', must: ['银杏叶'], avoid: '' }
          },
        },
      )
      assert.deepEqual(res.result.candidate_source_ids, ref.candidate_source_ids, step.req_id)
      assert.equal(promptsByReq.get(step.req_id), refPrompt, `prompt ${step.req_id}`)
    }
  } finally {
    proc.stdin.write(JSON.stringify({ type: 'shutdown' }) + '\n')
    rl.close()
    await new Promise((resolve) => proc.once('exit', resolve))
  }
})

test('globalTurnRecordCache invalidates on same-length middle text edit (陶瓷茶杯 -> 琥珀书签) and speaker edit', async () => {
  const prefix = '平时整理书房木柜的时候顺便把旧铁盒翻出来擦干净，里面放着一只'
  const suffix = '，准备过一阵子带到楼下工作室给朋友看看成色怎么样再决定怎么摆。'
  assert.ok(prefix.length > 24 && suffix.length > 24)

  const v1 = source('mid-edit', 3, '2026-09-11T16:00:00+08:00', prefix + '陶瓷茶杯' + suffix, 'user')
  const v2 = source('mid-edit', 3, '2026-09-11T16:00:00+08:00', prefix + '琥珀书签' + suffix, 'user')
  const v3 = source('mid-edit', 3, '2026-09-11T16:00:00+08:00', prefix + '琥珀书签' + suffix, 'assistant')
  assert.equal(v1.utterances[0].text.length, v2.utterances[0].text.length)

  const fillers = Array.from({ length: 24 }, (_, i) =>
    source('pad-' + i, i + 10, '2026-11-01T08:00:00+08:00', '用闲置绳索绑住快递纸箱，往楼下走。'))
  const anchor = source('anchor', 70, '2026-12-10T09:00:00+08:00', '小林问过琥珀书签要不要装盒。')
  const cursor = createIndexCursor()

  // Warm cache with v1 ("陶瓷茶杯")
  const out1 = await retrieve(
    {
      schema_version: 1, now, cutoff_turn: 90,
      question: '我的琥珀书签现在怎么样了？',
      base_candidate_ids: ['anchor'],
    },
    { corpus: corpusFromParsed([v1, ...fillers, anchor].map(parseSingleSource), { indexCursor: cursor }) },
  )
  assert.ok(!out1.appended_source_ids.includes('mid-edit'), 'v1 without 琥珀书签 should not be appended')

  // Same-length middle edit to v2 ("琥珀书签") MUST bypass stale globalTurnRecordCache and recall mid-edit
  const out2 = await retrieve(
    {
      schema_version: 1, now, cutoff_turn: 90,
      question: '我的琥珀书签现在怎么样了？',
      base_candidate_ids: ['anchor'],
    },
    { corpus: corpusFromParsed([v2, ...fillers, anchor].map(parseSingleSource), { indexCursor: cursor }) },
  )
  assert.ok(out2.appended_source_ids.includes('mid-edit'), 'v2 with 琥珀书签 must be recalled after middle edit')

  // Speaker change (user -> assistant) with identical text MUST also produce distinct record (verified via card/prompt)
  let promptV2 = ''
  let promptV3 = ''
  await retrieve(
    { schema_version: 1, now, cutoff_turn: 90, question: '琥珀书签怎么样了？', sources: [v2, anchor], base_candidate_ids: ['mid-edit', 'anchor'] },
    { select(call) { promptV2 = call.messages[1].content; return { ids: [1], link: '', must: [], avoid: '' } } },
  )
  await retrieve(
    { schema_version: 1, now, cutoff_turn: 90, question: '琥珀书签怎么样了？', sources: [v3, anchor], base_candidate_ids: ['mid-edit', 'anchor'] },
    { select(call) { promptV3 = call.messages[1].content; return { ids: [1], link: '', must: [], avoid: '' } } },
  )
  assert.notEqual(promptV2, promptV3)
  assert.match(promptV3, /"speaker":"assistant"/)
})

test('persistent bridge rejects stale source_id version via expected_source_hashes with sources_missing', async () => {
  const bridgePath = fileURLToPath(new URL('./bridge.mjs', import.meta.url))
  const proc = spawn(process.execPath, [bridgePath], { stdio: ['pipe', 'pipe', 'pipe'] })
  const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity })
  const pending = new Map()
  rl.on('line', (line) => {
    const msg = JSON.parse(line)
    const waiter = pending.get(msg.req_id)
    if (waiter) {
      pending.delete(msg.req_id)
      waiter(msg)
    }
  })
  const rpc = (msg) => new Promise((resolve) => {
    pending.set(msg.req_id, resolve)
    proc.stdin.write(JSON.stringify(msg) + '\n')
  })

  try {
    const sV1 = source('same-id', 1, '2026-12-10T09:00:00+08:00', '旧版本正文内容')
    const sV2 = source('same-id', 1, '2026-12-10T09:00:00+08:00', '新版本正文内容')
    const up1 = await rpc({ type: 'upsert_sources', req_id: 'u1', sources: [sV1], source_hashes: ['hash-v1'] })
    assert.equal(up1.type, 'upserted')
    // Concurrent writer overwrites same-id with v2 before v1 retrieve arrives
    const up2 = await rpc({ type: 'upsert_sources', req_id: 'u2', sources: [sV2], source_hashes: ['hash-v2'] })
    assert.equal(up2.type, 'upserted')

    const wireReq = {
      schema_version: 1,
      now,
      cutoff_turn: null,
      question: '旧版本正文',
      base_candidate_ids: ['same-id'],
    }
    const staleRes = await rpc({
      type: 'retrieve',
      req_id: 'r-stale',
      request: wireReq,
      visible_source_ids: ['same-id'],
      expected_source_hashes: ['hash-v1'],
      has_selector: false,
    })
    assert.equal(staleRes.type, 'sources_missing')
    assert.deepEqual(staleRes.missing_ids, ['same-id'])

    const freshRes = await rpc({
      type: 'retrieve',
      req_id: 'r-fresh',
      request: wireReq,
      visible_source_ids: ['same-id'],
      expected_source_hashes: ['hash-v2'],
      has_selector: false,
    })
    assert.equal(freshRes.type, 'result')
    assert.equal(freshRes.result.selected_sources[0].utterances[0].text, '新版本正文内容')
  } finally {
    proc.stdin.write(JSON.stringify({ type: 'shutdown' }) + '\n')
    rl.close()
    await new Promise((resolve) => proc.once('exit', resolve))
  }
})
