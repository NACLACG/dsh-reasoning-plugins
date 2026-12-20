'use strict'

const { classify, selectEffort, isTaskMessage } = require('./policy.js')
const {
  PROBE_PURPOSE, PROBE_PROMPT, PROBE_MAX_TOKENS, MAX_PROBE_EFFORTS, HISTORY_LIMIT,
  errorCode, finishOf, reasoningTokensOf, wireEffort, wireEvidence, compareSelection,
  localVerdict, BACKEND_CHECK,
} = require('./audit.js')

const endpoint = '/api/auto-reasoning-effort/status'
const checkEndpoint = '/api/auto-reasoning-effort/check'
const probeEndpoint = '/api/auto-reasoning-effort/probe'
const defaultRelayStatusUrl = 'http://127.0.0.1:18765/_dsh/reasoning-relay/status'
const sameRoute = (a, b) => a?.provider === b?.provider && a?.model === b?.model
const sameSelection = (a, b) => sameRoute(a, b) && a?.reasoningEffort === b?.reasoningEffort
const routeKey = selection => JSON.stringify([selection.provider, selection.model])
const isIdentifier = value => typeof value === 'string' && value.length > 0 && value.length <= 128 && !/\s|[\x00-\x1f]/.test(value)

exports.name = 'auto-reasoning-effort'
exports.inject = ['agents', 'sessions', 'llm', 'connection']

exports.apply = function apply(ctx, config = {}) {
  const stateBySession = new WeakMap()
  const cache = new Map()
  const lifetime = new AbortController()
  let refreshTimer
  ctx.on('dispose', () => {
    clearTimeout(refreshTimer)
    lifetime.abort()
  })

  let relayStatusUrl
  if (config?.relayStatusUrl !== false) {
    const value = config?.relayStatusUrl ?? defaultRelayStatusUrl
    let parsed
    try { parsed = new URL(value) } catch { throw new TypeError('relayStatusUrl must be an http(s) URL or false') }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new TypeError('relayStatusUrl must be an http(s) URL or false')
    relayStatusUrl = parsed.href
  }
  const fetchImpl = typeof config?.fetch === 'function' ? config.fetch : globalThis.fetch
  const wireProvider = config?.wireProvider ?? 'openai'
  let auditSeq = 0
  const history = []

  function stateFor(session) {
    if (!stateBySession.has(session)) stateBySession.set(session, { enabled: true })
    return stateBySession.get(session)
  }

  function warm(selection) {
    if (!selection || lifetime.signal.aborted) return
    const key = routeKey(selection)
    const existing = cache.get(key)
    if (existing) return existing.pending
    const entry = { provider: selection.provider, ready: false }
    // Bound model I/O so a slow adapter cannot indefinitely delay creation.
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(1000)])
    cache.set(key, entry)
    if (cache.size > 256) cache.delete(cache.keys().next().value)
    const lookup = Promise.resolve().then(() => ctx.llm.resolveModelInfo(selection.provider, selection.model, signal))
    let onAbort
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason)
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    })
    entry.pending = Promise.race([lookup, aborted]).then(info => {
      entry.reasoning = info?.reasoning
      entry.ready = true
    }, () => {
      if (cache.get(key) === entry) cache.delete(key)
    }).finally(() => signal.removeEventListener('abort', onAbort))
    return entry.pending
  }

  function clearAndWarm(provider) {
    for (const [key, entry] of cache) if (!provider || entry.provider === provider) cache.delete(key)
    for (const agent of ctx.agents.list()) {
      const selection = agent.model.current()
      if (selection && (!provider || selection.provider === provider)) void warm(selection)
    }
  }

  function restore(agent, state) {
    if (state.manual && state.auto && sameSelection(agent.model.current(), state.auto)) {
      // The last automatic pick may already coincide with the manual baseline
      // (for example a child task that escalated back to the inherited level).
      if (!sameSelection(agent.model.current(), state.manual)) agent.model.select(state.manual)
    }
    state.manual = undefined
    state.auto = undefined
    state.expected = undefined
  }

  // Relay snapshots are a local observation channel only. The relay receives
  // no session identifier or probe token, so concurrent same-model requests
  // are deliberately reported as ambiguous rather than attributed by guess.
  async function relaySnapshot(signal) {
    if (!relayStatusUrl || typeof fetchImpl !== 'function') return { available: false }
    const timeout = AbortSignal.timeout(1500)
    try {
      const response = await fetchImpl(relayStatusUrl, {
        method: 'GET', headers: { accept: 'application/json' }, cache: 'no-store',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      })
      if (!response?.ok) return { available: false }
      const text = await response.text()
      if (text.length > 262144) return { available: false }
      const status = JSON.parse(text)
      if (status?.listening !== true) return { available: false }
      return {
        available: true,
        responsesCount: Number.isSafeInteger(status.responsesCount) ? status.responsesCount : null,
        recentResponses: Array.isArray(status.recentResponses) ? status.recentResponses.slice(-HISTORY_LIMIT) : [],
      }
    } catch {
      return { available: false }
    }
  }

  function remember(record, session) {
    history.push(record)
    if (history.length > HISTORY_LIMIT) history.shift()
    if (!session) return
    const state = stateFor(session)
    state.verification = record
    state.audits = [...(state.audits ?? []), record].slice(-8)
  }

  // One collector is shared by passive instrumentation and explicit probes.
  // It keeps token counts and whitelisted finish/error codes, never response
  // text, reasoning text, prompts, headers, or arbitrary upstream fields.
  function beginCollection(plan) {
    const startedAt = new Date().toISOString()
    const startedMs = Date.now()
    const baseline = plan.observeWire ? relaySnapshot() : Promise.resolve({ available: false })
    let usage
    let finish
    let thrown
    let completed

    function chunk(value) {
      if (value?.type === 'usage') {
        const reasoningTokens = reasoningTokensOf(value.usage)
        if (reasoningTokens !== undefined) usage = { reasoningTokens }
      } else {
        const observedFinish = finishOf(value)
        if (observedFinish) finish = observedFinish
      }
    }

    function exception(error) {
      thrown = errorCode(error)
      if (!finish) finish = { kind: 'error', ...thrown }
    }

    async function finishRecord() {
      completed ??= (async () => {
        const before = await baseline
        const after = plan.observeWire ? await relaySnapshot() : { available: false }
        const dispatchedEffort = typeof plan.dispatchedEffort === 'string' ? plan.dispatchedEffort : null
        const selection = compareSelection(plan.selectedEffort, dispatchedEffort)
        const wire = plan.observeWire
          ? wireEvidence({ before, after, model: plan.model, dispatchedEffort })
          : { status: 'not-comparable', expected: wireEffort(dispatchedEffort) ?? null, reason: 'provider-not-observed' }
        const failed = !finish || finish.kind === 'error' || finish.kind === 'aborted' || thrown !== undefined
        const record = {
          id: ++auditSeq, at: startedAt, finishedAt: new Date().toISOString(), durationMs: Math.max(0, Date.now() - startedMs),
          source: plan.source, ...(plan.sessionId ? { sessionId: plan.sessionId } : {}),
          provider: plan.provider, model: plan.model,
          selectedEffort: plan.selectedEffort ?? null, dispatchedEffort,
          selection, wire, finish: finish ?? null, ...(usage ? { usage } : {}), ...(thrown ? { error: thrown } : {}),
          verdict: { overall: localVerdict({ selection, wire, failed }), backend: BACKEND_CHECK.status },
          backend: BACKEND_CHECK,
        }
        remember(record, plan.session)
        return record
      })()
      return completed
    }

    return { baseline, chunk, exception, finish: finishRecord }
  }

  function planFor(options) {
    if (!options || options.purpose !== undefined) return undefined
    if (typeof options.sessionId !== 'string') return undefined
    let agent
    try { agent = ctx.agents.get(options.sessionId) } catch { return undefined }
    if (!agent) return undefined
    const state = stateBySession.get(agent.session)
    if (!state) return undefined
    const current = agent.model.current()
    if (!sameRoute(current, options)) return undefined
    let selectedEffort
    let source
    if (state.enabled && state.expected && sameSelection(current, state.expected) && sameRoute(state.expected, options)) {
      selectedEffort = state.expected.reasoningEffort
      source = 'auto'
    } else if (typeof current?.reasoningEffort === 'string' && current.reasoningEffort) {
      selectedEffort = current.reasoningEffort
      source = 'configured'
    } else {
      return undefined
    }
    return {
      provider: options.provider, model: options.model, selectedEffort, dispatchedEffort: options.reasoningEffort,
      source, sessionId: options.sessionId, session: agent.session, observeWire: options.provider === wireProvider,
    }
  }

  // Passive audit around real agent-loop calls (main agents and actual
  // subagents). Utility calls such as session-title and compaction carry a
  // purpose and are not compared with the conversation's effort selection.
  ctx.on('llm/stream', (options, next) => {
    if (options?.purpose === PROBE_PURPOSE) return next()
    const plan = planFor(options)
    if (!plan) return next()
    const collection = beginCollection(plan)
    return (async function* observed() {
      try {
        await collection.baseline
        for await (const value of next()) {
          collection.chunk(value)
          yield value
        }
      } catch (error) {
        collection.exception(error)
        throw error
      } finally {
        // Never add relay I/O to the model stream's completion latency.
        void collection.finish()
      }
    })()
  })

  ctx.on('agent/created', async ({ agent, signal }) => {
    if (signal?.aborted || !stateFor(agent.session).enabled) return
    await warm(agent.model.current())
  })
  ctx.on('session/event', (_session, event) => {
    if (event.type === 'model/selection') void warm(event.data)
  })
  ctx.on('llm/adapters-updated', () => clearAndWarm())
  ctx.on('llm/models-updated', provider => clearAndWarm(provider))
  // Model capabilities are volatile settings: pi-ai can update reasoningEfforts
  // in place without replacing the adapter or emitting llm/models-updated.
  // Volatile updates are normally visible only on the changed plugin's own
  // context, so listen globally. Drop old facts at once, then warm active
  // routes on the next turn of the event loop (after the owning plugin commits).
  const invalidateCapabilities = () => {
    cache.clear()
    clearTimeout(refreshTimer)
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined
      if (lifetime.signal.aborted) return
      for (const agent of ctx.agents.list()) {
        const selection = agent.model.current()
        if (selection) void warm(selection)
      }
    }, 50)
  }
  ctx.on('internal/commit', invalidateCapabilities)
  ctx.on('loader/volatile-update', invalidateCapabilities, { global: true })
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (isTaskMessage(message) && stateFor(agent.session).enabled) void warm(agent.model.current())
  })
  ctx.on('agent/inbox/claimed', ({ agent, message }) => {
    const category = classify(message)
    if (!category) return
    const state = stateFor(agent.session)
    if (!state.enabled) return
    const current = agent.model.current()
    if (!current) return
    const entry = cache.get(routeKey(current))
    if (!entry?.ready) {
      void warm(current)
      state.expected = undefined
      state.last = { reason: 'unavailable' }
      return
    }
    const effort = selectEffort(entry.reasoning, category.target)
    if (!effort) {
      state.expected = undefined
      state.last = { reason: entry.reasoning ? 'unranked' : 'unsupported' }
      return
    }
    const selected = { ...current, reasoningEffort: effort.id }
    if (!sameSelection(current, state.auto)) {
      state.manual = current
      state.auto = undefined
    }
    if (!sameSelection(current, selected)) {
      try { agent.model.select(selected) } catch {
        state.expected = undefined
        state.last = { reason: 'unavailable' }
        return
      }
      state.auto = selected
    }
    state.expected = selected
    state.last = { effort: effort.name || effort.id, reason: category.reason }
  })

  async function handleStatus(payload, request) {
    if (typeof payload.sessionId !== 'string' || !payload.sessionId || payload.sessionId.length > 256 ||
      (payload.enabled !== undefined && typeof payload.enabled !== 'boolean')) return { status: 400, body: {} }
    if (request.signal.aborted) return { status: 408, body: {} }
    const agent = ctx.agents.get(payload.sessionId)
    const session = agent?.session ?? ctx.sessions.get(payload.sessionId)
    if (!session) return { status: 404, body: {} }
    const state = stateFor(session)
    if (payload.enabled !== undefined) {
      try { if (!payload.enabled && agent) restore(agent, state) } catch { return { status: 409, body: {} } }
      state.enabled = payload.enabled
      if (state.enabled && agent) void warm(agent.model.current())
    }
    return {
      status: 200,
      body: {
        enabled: state.enabled, last: state.last,
        ...(state.verification ? { verification: state.verification } : {}),
        ...(state.audits ? { audits: state.audits } : {}),
      },
    }
  }

  function plannedFor(payload) {
    if (!isIdentifier(payload.provider) || !isIdentifier(payload.model)) return { error: 400 }
    const kind = payload.kind ?? 'model'
    if (kind !== 'model' && kind !== 'subagent') return { error: 400 }
    const hasEffort = payload.effort !== undefined
    const hasTask = payload.task !== undefined
    if (hasEffort && hasTask) return { error: 400 }
    if (hasEffort && (typeof payload.effort !== 'string' || !payload.effort || payload.effort.length > 64)) return { error: 400 }
    if (hasTask && (typeof payload.task !== 'string' || !payload.task.trim() || payload.task.length > 20000)) return { error: 400 }
    if (kind === 'subagent' && !hasEffort && !hasTask) return { error: 400 }
    return { kind, hasEffort, hasTask }
  }

  // Preflight for a model route or a prospective subagent task. This never
  // sends a model request and never mutates a live agent or subagent session.
  async function handleCheck(payload, request) {
    if (request.signal.aborted) return { status: 408, body: {} }
    const parsed = plannedFor(payload)
    if (parsed.error) return { status: parsed.error, body: {} }
    const { provider, model, kind, hasEffort, hasTask } = { ...payload, ...parsed }
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)])
    let info
    try {
      info = await ctx.llm.resolveModelInfo(provider, model, signal)
    } catch (error) {
      if (request.signal.aborted) return { status: 408, body: {} }
      return { status: 200, body: { ok: false, kind, ready: false, provider, model, reason: 'capabilities-unavailable', error: errorCode(error) } }
    }
    const options = Array.isArray(info?.reasoning?.efforts)
      ? info.reasoning.efforts.filter(option => typeof option?.id === 'string').map(option => option.id) : []
    const capabilities = {
      reasoningSupported: options.length > 0, efforts: options,
      defaultEffort: typeof info?.reasoning?.defaultEffort === 'string' ? info.reasoning.defaultEffort : null,
    }
    let planned = null
    let source = 'none'
    let classification
    let reason
    if (hasEffort) {
      source = 'explicit'
      if (options.includes(payload.effort)) planned = payload.effort
      else reason = options.length ? 'unsupported-effort' : 'reasoning-unsupported'
    } else if (hasTask) {
      source = 'task'
      classification = classify({ source: { kind: 'user' }, content: [{ type: 'text', text: payload.task }] })
      const choice = selectEffort(info?.reasoning, classification?.target)
      if (choice) planned = choice.id
      else reason = options.length ? 'unranked' : 'reasoning-unsupported'
    }
    if (planned && !reason) {
      try {
        const resolved = await ctx.llm.resolveCallConfig({ provider, model, reasoningEffort: planned }, signal)
        if (typeof resolved?.reasoningEffort === 'string') planned = resolved.reasoningEffort
      } catch (error) {
        if (request.signal.aborted) return { status: 408, body: {} }
        reason = 'call-config-rejected'
        return {
          status: 200,
          body: {
            ok: false, kind, ready: false, provider, model, capabilities,
            ...(classification ? { classification } : {}), planned: { effort: null, source },
            reason, error: errorCode(error),
          },
        }
      }
    }
    return {
      status: 200,
      body: {
        ok: !reason, ready: !reason, kind, provider, model, capabilities,
        ...(classification ? { classification } : {}),
        planned: { effort: planned, source }, ...(reason ? { reason } : {}),
      },
    }
  }

  async function probeOne(provider, model, effort, signal) {
    const collection = beginCollection({
      provider, model, selectedEffort: effort, dispatchedEffort: effort,
      source: 'probe', observeWire: provider === wireProvider,
    })
    try {
      await collection.baseline
      const stream = ctx.llm.stream({
        provider, model, reasoningEffort: effort,
        messages: [{ role: 'user', content: [{ type: 'text', text: PROBE_PROMPT }] }],
        maxTokens: PROBE_MAX_TOKENS, purpose: PROBE_PURPOSE, signal,
      })
      for await (const value of stream) collection.chunk(value)
    } catch (error) {
      collection.exception(error)
    }
    return collection.finish()
  }

  // Explicit, bounded effort test. Every entry sends one real, tiny request
  // through the same DSH LLM runtime used by agents. The caller receives
  // local evidence and a requestId, but never model output or reasoning text.
  async function handleProbe(payload, request) {
    if (request.signal.aborted) return { status: 408, body: {} }
    if (!isIdentifier(payload.provider) || !isIdentifier(payload.model)) return { status: 400, body: {} }
    let requested
    if (payload.efforts !== undefined && payload.effort !== undefined) return { status: 400, body: {} }
    if (payload.effort !== undefined) requested = [payload.effort]
    else if (Array.isArray(payload.efforts)) requested = payload.efforts
    else return { status: 400, body: {} }
    if (!requested.length || requested.length > MAX_PROBE_EFFORTS ||
      requested.some(effort => typeof effort !== 'string' || !effort || effort.length > 64)) return { status: 400, body: {} }
    requested = [...new Set(requested)]
    const provider = payload.provider
    const model = payload.model
    let info
    try {
      info = await ctx.llm.resolveModelInfo(provider, model, AbortSignal.any([request.signal, AbortSignal.timeout(5000)]))
    } catch (error) {
      if (request.signal.aborted) return { status: 408, body: {} }
      return { status: 200, body: { ok: false, sent: 0, provider, model, reason: 'capabilities-unavailable', error: errorCode(error), backend: BACKEND_CHECK } }
    }
    const supported = Array.isArray(info?.reasoning?.efforts)
      ? info.reasoning.efforts.filter(option => typeof option?.id === 'string').map(option => option.id) : []
    const unsupported = requested.filter(effort => !supported.includes(effort))
    if (unsupported.length) {
      return {
        status: 200,
        body: {
          ok: false, sent: 0, provider, model, reason: supported.length ? 'unsupported-effort' : 'reasoning-unsupported',
          requested, supported, backend: BACKEND_CHECK,
        },
      }
    }
    const probes = []
    for (const effort of requested) {
      if (request.signal.aborted) break
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(120000)])
      probes.push(await probeOne(provider, model, effort, signal))
    }
    const overall = probes.some(record => record.verdict.overall === 'mismatch') ? 'mismatch'
      : probes.length === requested.length && probes.every(record => record.verdict.overall === 'matched-locally') ? 'matched-locally'
        : probes.some(record => record.verdict.overall === 'matched-locally' || record.verdict.overall === 'dispatch-only') ? 'partial'
          : 'inconclusive'
    return {
      status: 200,
      body: {
        ok: probes.length === requested.length && overall === 'matched-locally',
        provider, model, requested, sent: probes.length, overall, probes, backend: BACKEND_CHECK,
        notice: 'These are real model requests. Local evidence proves DSH dispatch and, when observed, the wire effort. It does not prove the provider dashboard or applied reasoning level. Check each requestId in the upstream dashboard manually.',
      },
    }
  }

  function register(path, handler) {
    // Connection's exact-route registry enforces authentication and owner-only access.
    ctx.connection.fetch.register({
      path, methods: ['POST'], requestBody: 'buffered',
      async fetch(request) {
        const headers = { 'Cache-Control': 'no-store' }
        const reply = (body, status = 200) => Response.json(body, { status, headers })
        if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') return reply({}, 415)
        let payload
        try { payload = JSON.parse(await request.text()) } catch { return reply({}, 400) }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return reply({}, 400)
        try {
          const result = await handler(payload, request)
          return reply(result.body, result.status)
        } catch {
          // Never reflect arbitrary errors: they may include upstream content.
          return reply({}, 500)
        }
      },
    })
  }

  register(endpoint, handleStatus)
  register(checkEndpoint, handleCheck)
  register(probeEndpoint, handleProbe)
  clearAndWarm()
}
