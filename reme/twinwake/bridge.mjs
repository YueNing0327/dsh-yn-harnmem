import { performance } from 'node:perf_hooks'
import { createInterface } from 'node:readline'
import { corpusFromParsed, createIndexCursor, parseSingleSource, prepareCorpus, retrieve } from './core.mjs'

const CORPUS_CACHE_LIMIT = 8
const VISIBLE_CORPUS_CACHE_LIMIT = 8
const SOURCE_STORE_LIMIT = 65536
const CANCELLED_CACHE_LIMIT = 512
const DEFAULT_SELECTOR_SWEEP_MS = (() => {
  const raw = Number(process.env.TWINWAKE_BRIDGE_SELECTOR_MAX_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : 120_000
})()

const corpusCache = new Map()
const visibleCorpusCache = new Map()
const bridgeIndexCursor = createIndexCursor()
const sourceStore = new Map()
const pendingSelections = new Map()
const cancelledRequests = new Set()

const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n')

function markCancelled(reqId) {
  if (typeof reqId !== 'string' || !reqId) return
  if (cancelledRequests.has(reqId)) cancelledRequests.delete(reqId)
  cancelledRequests.add(reqId)
  if (cancelledRequests.size > CANCELLED_CACHE_LIMIT) {
    const oldest = cancelledRequests.values().next().value
    cancelledRequests.delete(oldest)
  }
}

function upsertSourceEntry(raw, hash = null) {
  const entry = parseSingleSource(raw)
  entry.contentHash = typeof hash === 'string' && hash ? hash : null
  const id = entry.source.source_id
  const existed = sourceStore.has(id)
  if (existed) {
    sourceStore.delete(id)
    visibleCorpusCache.clear()
  }
  sourceStore.set(id, entry)
  if (sourceStore.size > SOURCE_STORE_LIMIT) {
    const oldest = sourceStore.keys().next().value
    sourceStore.delete(oldest)
    visibleCorpusCache.clear()
  }
  return entry
}

function resolveVisibleCorpus(visibleSourceIds, expectedHashes = null) {
  const parsed = []
  const missing = []
  const seen = new Set()
  const checkHashes = Array.isArray(expectedHashes) && expectedHashes.length === visibleSourceIds.length
  for (let i = 0; i < visibleSourceIds.length; i += 1) {
    const id = visibleSourceIds[i]
    if (typeof id !== 'string' || !id || seen.has(id)) {
      throw new TypeError('Expected a unique, nonempty source_id')
    }
    seen.add(id)
    const entry = sourceStore.get(id)
    const expectedHash = checkHashes && typeof expectedHashes[i] === 'string' && expectedHashes[i] ? expectedHashes[i] : null
    if (!entry || (expectedHash && entry.contentHash !== expectedHash)) {
      missing.push(id)
    } else {
      parsed.push(entry)
    }
  }
  if (missing.length) return { missing, corpus: null }
  if (process.env.REME_TWINWAKE_R1_OPT === '0') {
    return { missing: null, corpus: corpusFromParsed(parsed) }
  }
  const visibleKey = JSON.stringify(visibleSourceIds)
  const cached = visibleCorpusCache.get(visibleKey)
  if (cached) {
    visibleCorpusCache.delete(visibleKey)
    visibleCorpusCache.set(visibleKey, cached)
    return { missing: null, corpus: cached }
  }
  const corpus = corpusFromParsed(parsed, { indexCursor: bridgeIndexCursor })
  visibleCorpusCache.set(visibleKey, corpus)
  if (visibleCorpusCache.size > VISIBLE_CORPUS_CACHE_LIMIT) {
    const oldest = visibleCorpusCache.keys().next().value
    visibleCorpusCache.delete(oldest)
  }
  return { missing: null, corpus }
}

function getCachedCorpus(fingerprint) {
  if (typeof fingerprint !== 'string' || !fingerprint) return null
  const entry = corpusCache.get(fingerprint)
  if (!entry) return null
  corpusCache.delete(fingerprint)
  corpusCache.set(fingerprint, entry)
  return entry
}

function setCachedCorpus(fingerprint, corpus) {
  if (typeof fingerprint !== 'string' || !fingerprint) return
  if (corpusCache.has(fingerprint)) corpusCache.delete(fingerprint)
  corpusCache.set(fingerprint, corpus)
  if (corpusCache.size > CORPUS_CACHE_LIMIT) {
    const oldest = corpusCache.keys().next().value
    corpusCache.delete(oldest)
  }
}

function clearPending(reqId) {
  const pending = pendingSelections.get(reqId)
  if (!pending) return null
  pendingSelections.delete(reqId)
  if (pending.timer) clearTimeout(pending.timer)
  return pending
}

function cancelRequest(reqId, reason = 'model_cancelled') {
  markCancelled(reqId)
  const pending = clearPending(reqId)
  if (pending) {
    const err = new Error('Request cancelled')
    err.code = reason
    err.bridgeCancelled = true
    pending.reject(err)
  }
}

async function handleRetrieve(msg) {
  const { req_id, request, has_selector, corpus_fingerprint, visible_source_ids, expected_source_hashes } = msg
  const t0 = performance.now()
  let selectSentAt = null
  let selectReturnedAt = null
  let requestCancelled = cancelledRequests.has(req_id)
  const metrics = { corpus_cache_hit: false, slice_cache_hit: false, index_cache_hit: false }

  if (requestCancelled) {
    cancelledRequests.delete(req_id)
    return
  }

  try {
    let corpus = null
    if (Array.isArray(visible_source_ids)) {
      const { missing, corpus: built } = resolveVisibleCorpus(visible_source_ids, expected_source_hashes)
      if (missing) {
        if (!cancelledRequests.has(req_id)) {
          send({ type: 'sources_missing', req_id, missing_ids: missing })
        }
        return
      }
      corpus = built
    } else {
      corpus = getCachedCorpus(corpus_fingerprint)
      if (!corpus && typeof corpus_fingerprint === 'string' && corpus_fingerprint) {
        if (Array.isArray(request?.sources)) {
          corpus = prepareCorpus(request.sources)
          setCachedCorpus(corpus_fingerprint, corpus)
        } else {
          if (!cancelledRequests.has(req_id)) {
            send({ type: 'corpus_missing', req_id, corpus_fingerprint })
          }
          return
        }
      }
    }

    const select = has_selector === true ? async (call) => {
      if (cancelledRequests.has(req_id)) {
        requestCancelled = true
        const err = new Error('Request cancelled before select')
        err.code = 'model_cancelled'
        err.bridgeCancelled = true
        throw err
      }
      selectSentAt = performance.now()
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const dangling = clearPending(req_id)
          if (dangling) {
            markCancelled(req_id)
            requestCancelled = true
            process.stderr.write(`[twinwake-bridge] swept dangling selector promise req_id=${req_id}\n`)
            const err = new Error('Selector promise expired')
            err.code = 'model_timeout'
            err.bridgeCancelled = true
            dangling.reject(err)
          }
        }, DEFAULT_SELECTOR_SWEEP_MS)
        timer.unref?.()

        pendingSelections.set(req_id, {
          timer,
          resolve: (value) => {
            selectReturnedAt = performance.now()
            resolve(value)
          },
          reject: (error) => {
            selectReturnedAt = performance.now()
            if (error?.bridgeCancelled) requestCancelled = true
            reject(error)
          },
        })
        send({ type: 'select', req_id, call })
      })
    } : undefined

    const result = await retrieve(request, { select, corpus, metrics })
    if (requestCancelled || cancelledRequests.has(req_id)) {
      return
    }
    const tEnd = performance.now()
    const bridgePrepareMs = selectSentAt !== null ? selectSentAt - t0 : tEnd - t0
    const bridgeFinalizeMs = selectReturnedAt !== null ? tEnd - selectReturnedAt : 0
    send({
      type: 'result',
      req_id,
      result,
      timing: {
        bridge_prepare_ms: Math.round(bridgePrepareMs * 100) / 100,
        bridge_finalize_ms: Math.round(bridgeFinalizeMs * 100) / 100,
        bridge_ms: Math.round((bridgePrepareMs + bridgeFinalizeMs) * 100) / 100,
        ...metrics,
      },
    })
  } catch (error) {
    if (requestCancelled || error?.bridgeCancelled || cancelledRequests.has(req_id)) {
      return
    }
    const isTypeError = error instanceof TypeError
    const reason = isTypeError ? error.message : 'Core bridge failed'
    if (!isTypeError) {
      process.stderr.write(`[twinwake-bridge] retrieve req_id=${req_id} error=${error?.name || 'Error'}: ${error?.message || String(error)}\n`)
    }
    send({ type: 'error', req_id, reason, error_type: error?.name || 'Error' })
  } finally {
    clearPending(req_id)
    cancelledRequests.delete(req_id)
  }
}

async function handleLegacySingleShot(firstMsg, lines) {
  try {
    const { request, has_selector } = firstMsg
    const select = has_selector === true ? async (call) => {
      send({ type: 'select', call })
      const incoming = await lines.next()
      if (incoming.done) throw new Error('Missing selector response')
      const reply = JSON.parse(incoming.value)
      if (reply.type !== 'selection') {
        const err = new Error('Selector failed')
        if (typeof reply.reason === 'string') err.code = reply.reason
        throw err
      }
      return reply.value
    } : undefined
    send({ type: 'result', result: await retrieve(request, { select }) })
  } catch (error) {
    const isTypeError = error instanceof TypeError
    const reason = isTypeError ? error.message : 'Core bridge failed'
    if (!isTypeError) {
      process.stderr.write(`[twinwake-bridge] legacy error=${error?.name || 'Error'}: ${error?.message || String(error)}\n`)
    }
    send({ type: 'error', reason, error_type: error?.name || 'Error' })
  }
}

async function main() {
  const lines = input[Symbol.asyncIterator]()
  try {
    while (true) {
      const next = await lines.next()
      if (next.done) break
      const raw = next.value
      if (!raw || !raw.trim()) continue

      let msg
      try {
        msg = JSON.parse(raw)
      } catch (error) {
        process.stderr.write(`[twinwake-bridge] invalid JSON line: ${error?.message || String(error)}\n`)
        send({ type: 'error', reason: 'Invalid JSON message', error_type: 'SyntaxError' })
        continue
      }

      // Backward compatibility: legacy single-shot protocol without `type`.
      if (!msg.type && msg.request) {
        await handleLegacySingleShot(msg, lines)
        break
      }

      if (msg.type === 'ping') {
        send({ type: 'pong', req_id: msg.req_id, pending_selections: pendingSelections.size, source_store_size: sourceStore.size })
      } else if (msg.type === 'cancel') {
        cancelRequest(msg.req_id, typeof msg.reason === 'string' && msg.reason ? msg.reason : 'model_cancelled')
      } else if (msg.type === 'upsert_sources') {
        const { req_id, sources, source_hashes } = msg
        const t0 = performance.now()
        try {
          if (!Array.isArray(sources)) throw new TypeError('Expected sources array')
          const hashes = Array.isArray(source_hashes) && source_hashes.length === sources.length ? source_hashes : null
          for (let i = 0; i < sources.length; i += 1) {
            upsertSourceEntry(sources[i], hashes ? hashes[i] : null)
          }
          send({
            type: 'upserted',
            req_id,
            upserted_count: sources.length,
            store_size: sourceStore.size,
            prepare_ms: Math.round((performance.now() - t0) * 100) / 100,
          })
        } catch (error) {
          const isTypeError = error instanceof TypeError
          const reason = isTypeError ? error.message : 'Core bridge failed'
          if (!isTypeError) {
            process.stderr.write(`[twinwake-bridge] upsert_sources req_id=${req_id} error=${error?.name || 'Error'}: ${error?.message || String(error)}\n`)
          }
          send({ type: 'error', req_id, reason, error_type: error?.name || 'Error' })
        }
      } else if (msg.type === 'sync_sources') {
        const { req_id, corpus_fingerprint, sources } = msg
        const t0 = performance.now()
        try {
          const existing = getCachedCorpus(corpus_fingerprint)
          if (existing) {
            send({
              type: 'synced',
              req_id,
              corpus_fingerprint,
              source_count: existing.sourceCount,
              cached: true,
              prepare_ms: 0,
            })
          } else {
            const corpus = prepareCorpus(sources)
            setCachedCorpus(corpus_fingerprint, corpus)
            send({
              type: 'synced',
              req_id,
              corpus_fingerprint,
              source_count: corpus.sourceCount,
              cached: false,
              prepare_ms: Math.round((performance.now() - t0) * 100) / 100,
            })
          }
        } catch (error) {
          const isTypeError = error instanceof TypeError
          const reason = isTypeError ? error.message : 'Core bridge failed'
          if (!isTypeError) {
            process.stderr.write(`[twinwake-bridge] sync_sources req_id=${req_id} error=${error?.name || 'Error'}: ${error?.message || String(error)}\n`)
          }
          send({ type: 'error', req_id, reason, error_type: error?.name || 'Error' })
        }
      } else if (msg.type === 'retrieve') {
        // Dispatch concurrently so multiple in-flight selector callbacks never block each other.
        void handleRetrieve(msg)
      } else if (msg.type === 'selection') {
        const pending = clearPending(msg.req_id)
        if (pending) {
          pending.resolve(msg.value)
        }
      } else if (msg.type === 'selector_error') {
        const pending = clearPending(msg.req_id)
        if (pending) {
          const err = new Error('Selector failed')
          err.code = typeof msg.reason === 'string' && msg.reason ? msg.reason : 'model_error'
          pending.reject(err)
        }
      } else if (msg.type === 'shutdown') {
        break
      } else {
        send({ type: 'error', req_id: msg.req_id, reason: 'Unknown bridge message type', error_type: 'TypeError' })
      }
    }
  } finally {
    for (const [reqId] of [...pendingSelections]) {
      const pending = clearPending(reqId)
      if (pending) {
        const err = new Error('Bridge stdin closed')
        err.code = 'model_error'
        err.bridgeCancelled = true
        pending.reject(err)
      }
    }
    cancelledRequests.clear()
    input.close()
    process.stdin.pause()
  }
}

await main()
