'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { apply } = require('../index')
const {
  PROBE_PROMPT, PROBE_PURPOSE, PROBE_MAX_TOKENS, wireEffort, normalizeObservation,
  wireEvidence, compareSelection, localVerdict, BACKEND_CHECK,
} = require('../audit')

const STATUS = '/api/auto-reasoning-effort/status'
const CHECK = '/api/auto-reasoning-effort/check'
const PROBE = '/api/auto-reasoning-effort/probe'
const RELAY = 'http://127.0.0.1:18765/status'
const efforts = (...ids) => ids.map(id => ({ id, name: id }))

test('effort evidence is conservative: match only one observed request, never infer from tokens or last-request races', () => {
  assert.equal(wireEffort('off'), 'none')
  assert.equal(wireEffort('HIGH'), 'high')
  assert.equal(wireEffort('custom-ultra'), undefined)
  const at = '2026-12-20T05:00:00.000Z'
  const raw = {
    seq: 2, at, path: '/v1/responses', model: 'gpt-6.3-astra', before: 'low', after: 'low',
    reasoningPresent: true, removed: 0, status: 200, upstreamAt: at, requestId: 'req-2',
    prompt: 'PRIVATE', authorization: 'Bearer PRIVATE',
  }
  const one = normalizeObservation(raw)
  assert.equal(one.after, 'low')
  assert.doesNotMatch(JSON.stringify(one), /PRIVATE|authorization|prompt/)
  assert.equal(normalizeObservation({ ...raw, path: '/v1/messages' }), null)
  const before = { available: true, responsesCount: 1 }
  const after = entries => ({ available: true, responsesCount: entries.at(-1)?.seq ?? 1, recentResponses: entries })
  const evidence = wireEvidence({ before, after: after([raw]), model: raw.model, dispatchedEffort: 'low' })
  assert.equal(evidence.status, 'matched')
  assert.equal(evidence.actual, 'low')
  assert.equal(evidence.requestId, 'req-2')
  assert.equal(wireEvidence({ before, after: after([raw]), model: raw.model, dispatchedEffort: 'high' }).status, 'mismatch')
  const absent = { ...raw, before: null, after: null, reasoningPresent: false }
  const missing = wireEvidence({ before, after: after([absent]), model: raw.model, dispatchedEffort: 'low' })
  assert.equal(missing.status, 'mismatch')
  assert.equal(missing.reason, 'wire-effort-absent')
  assert.equal(missing.actual, null)
  // Requests for other models, old requests, unavailable relays and still-pending headers are not evidence.
  assert.equal(wireEvidence({ before, after: after([{ ...raw, model: 'gpt-other' }]), model: raw.model, dispatchedEffort: 'low' }).status, 'unobserved')
  assert.equal(wireEvidence({ before: { available: true, responsesCount: 2 }, after: after([raw]), model: raw.model, dispatchedEffort: 'low' }).status, 'unobserved')
  assert.equal(wireEvidence({ before, after: { available: false }, model: raw.model, dispatchedEffort: 'low' }).reason, 'relay-unavailable')
  assert.equal(wireEvidence({ before, after: after([{ ...raw, status: null }]), model: raw.model, dispatchedEffort: 'low' }).status, 'unobserved')
  // Two concurrent same-model requests cannot be attributed merely because one has the desired effort.
  const two = wireEvidence({ before, after: after([raw, { ...raw, seq: 3, before: 'high', after: 'high', requestId: 'req-3' }]), model: raw.model, dispatchedEffort: 'low' })
  assert.equal(two.status, 'ambiguous')
  assert.equal(two.candidates, 2)
  assert.equal(wireEvidence({ before, after: after([raw]), model: raw.model, dispatchedEffort: 'custom' }).status, 'not-comparable')
  assert.equal(wireEvidence({ before, after: { available: true, responsesCount: 90, recentResponses: [raw] }, model: raw.model, dispatchedEffort: 'low' }).reason, 'relay-history-overflow')
})

test('verdict distinguishes selection mismatch, wire mismatch, partial evidence and failures', () => {
  const matched = compareSelection('high', 'high')
  const omitted = compareSelection('high', undefined)
  assert.equal(omitted.status, 'mismatch')
  assert.equal(omitted.reason, 'effort-omitted')
  assert.equal(compareSelection('high', 'low').status, 'mismatch')
  assert.equal(compareSelection(undefined, 'high').status, 'not-checked')
  const wireMatched = { status: 'matched' }
  const wireUnknown = { status: 'unobserved' }
  assert.equal(localVerdict({ selection: matched, wire: wireMatched }), 'matched-locally')
  assert.equal(localVerdict({ selection: matched, wire: wireUnknown }), 'dispatch-only')
  assert.equal(localVerdict({ selection: omitted, wire: wireMatched, failed: false }), 'mismatch')
  assert.equal(localVerdict({ selection: matched, wire: { status: 'mismatch' }, failed: false }), 'mismatch')
  assert.equal(localVerdict({ selection: matched, wire: wireMatched, failed: true }), 'inconclusive')
  assert.equal(localVerdict({ selection: matched, wire: { status: 'ambiguous' } }), 'dispatch-only')
  assert.equal(BACKEND_CHECK.status, 'not-checked')
})

function fixture(t, { options = {}, fetchImpl, actualWire, reasoning = { efforts: efforts('off', 'low', 'medium', 'high'), defaultEffort: 'medium' }, onInfo, streamImpl, rejectConfig = false } = {}) {
  const listeners = new Map()
  const routes = new Map()
  const calls = []
  let current = { provider: 'openai', model: 'gpt-test', reasoningEffort: 'high' }
  const agent = { session: {}, model: { current: () => current, select: next => { current = next } } }
  const relay = { responsesCount: 0, recentResponses: [] }
  const relayFetch = async url => {
    assert.equal(url, RELAY)
    return Response.json({ listening: true, ...relay })
  }
  function defaultWire(effort) {
    return wireEffort(effort) ?? null
  }
  function* defaultStream(streamOptions) {
    const at = new Date().toISOString()
    const seq = ++relay.responsesCount
    const after = (actualWire ?? defaultWire)(streamOptions.reasoningEffort)
    relay.recentResponses.push({
      seq, at, path: '/v1/responses', model: streamOptions.model, before: after, after,
      reasoningPresent: after !== null, removed: 0, status: 200, upstreamAt: at, requestId: `req-${seq}`,
    })
    yield { type: 'reasoning-delta', text: 'PRIVATE_REASONING_OUTPUT' }
    yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 3, reasoningTokens: 17 } }
    yield { type: 'text-delta', text: 'PRIVATE_MODEL_OUTPUT' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const stream = streamOptions => {
    calls.push(streamOptions)
    return streamImpl ? streamImpl(streamOptions, relay) : defaultStream(streamOptions)
  }
  const llm = {
    async resolveModelInfo(provider, model, signal) {
      onInfo?.(provider, model, signal)
      return { reasoning }
    },
    async resolveCallConfig(config) {
      if (rejectConfig) throw Object.assign(new Error('PRIVATE_CONFIG_DETAIL'), { code: 'INVALID_CALL_CONFIG' })
      if (config.reasoningEffort !== undefined && !reasoning?.efforts?.some(effort => effort.id === config.reasoningEffort)) {
        throw Object.assign(new Error('PRIVATE_CONFIG_DETAIL'), { code: 'INVALID_CALL_CONFIG' })
      }
      return { ...config, reasoningEffort: config.reasoningEffort ?? reasoning?.defaultEffort }
    },
    stream,
  }
  apply({
    agents: { list: () => [agent], get: id => id === 's' ? agent : undefined },
    sessions: { get: () => undefined },
    llm,
    on: (event, listener) => listeners.set(event, listener),
    connection: { fetch: { register: route => routes.set(route.path, route) } },
  }, { relayStatusUrl: RELAY, fetch: fetchImpl ?? relayFetch, ...options })
  t.after(() => listeners.get('dispose')())
  async function post(path, body, requestOptions = {}) {
    const route = routes.get(path)
    assert.ok(route)
    assert.deepEqual(route.methods, ['POST'])
    assert.equal(route.requestBody, 'buffered')
    const response = await route.fetch(new Request(`http://localhost${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body), ...requestOptions,
    }))
    return { status: response.status, headers: response.headers, body: await response.json() }
  }
  return { listeners, routes, calls, agent, relay, post, _stream: stream, setCurrent: next => { current = next } }
}

const tick = () => new Promise(resolve => setTimeout(resolve, 10))

async function consume(host, streamOptions) {
  const listener = host.listeners.get('llm/stream')
  const iterable = listener(streamOptions, () => host._stream(streamOptions))
  for await (const _ of iterable) { /* consume */ }
}

test('passive audit checks the selected level against dispatch and the observed wire, with no prompt or output retained', async t => {
  const host = fixture(t, { actualWire: effort => effort === 'high' ? 'low' : wireEffort(effort) })
  await host.listeners.get('agent/created')({ agent: host.agent })
  const input = text => ({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
  host.listeners.get('agent/inbox/claimed')({ agent: host.agent, message: input('请排查系统并发、竞态和迁移根因') })
  await consume(host, {
    sessionId: 's', provider: 'openai', model: 'gpt-test', reasoningEffort: 'high',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'PRIVATE_PROMPT_BODY' }] }],
  })
  await tick()
  const { body } = await host.post(STATUS, { sessionId: 's' })
  const record = body.verification
  assert.equal(record.source, 'auto')
  assert.equal(record.selectedEffort, 'high')
  assert.equal(record.dispatchedEffort, 'high')
  assert.equal(record.selection.status, 'matched')
  assert.equal(record.wire.status, 'mismatch')
  assert.equal(record.wire.expected, 'high')
  assert.equal(record.wire.actual, 'low')
  assert.equal(record.wire.requestId, 'req-1')
  assert.equal(record.verdict.overall, 'mismatch')
  assert.equal(record.verdict.backend, 'not-checked')
  assert.equal(record.backend.action, BACKEND_CHECK.action)
  assert.deepEqual(record.usage, { reasoningTokens: 17 })
  assert.deepEqual(record.finish, { kind: 'stop' })
  assert.doesNotMatch(JSON.stringify(body), /PRIVATE_|PRIVATE /)
  assert.equal(JSON.stringify(record).includes('messages'), false)
  assert.equal(JSON.stringify(record).includes('text-delta'), false)
})

test('passive audit covers manually configured effort, ignores utility calls, and bounds per-session history', async t => {
  const host = fixture(t)
  await host.post(STATUS, { sessionId: 's', enabled: false })
  const options = purpose => ({ sessionId: 's', provider: 'openai', model: 'gpt-test', reasoningEffort: 'high', ...(purpose ? { purpose } : {}) })
  for (const purpose of ['session-title', 'compaction', PROBE_PURPOSE]) await consume(host, options(purpose))
  await tick()
  assert.equal((await host.post(STATUS, { sessionId: 's' })).body.verification, undefined)
  // Utility calls still reach the provider; they are simply not attributed to a conversation selection.
  assert.equal(host.relay.responsesCount, 3)
  for (let index = 0; index < 10; index++) await consume(host, options())
  await tick()
  const { body } = await host.post(STATUS, { sessionId: 's' })
  assert.equal(body.verification.source, 'configured')
  assert.equal(body.verification.selection.status, 'matched')
  assert.equal(body.verification.wire.status, 'matched')
  assert.equal(body.verification.verdict.overall, 'matched-locally')
  assert.equal(body.verification.verdict.backend, 'not-checked')
  assert.equal(body.verification.wire.requestId, 'req-13')
  assert.deepEqual(body.audits.map(record => record.id), [3, 4, 5, 6, 7, 8, 9, 10])
  assert.equal(body.verification.wire.actual, 'high')
})

test('probe sends fixed, bounded real requests through llm.stream and reports local evidence awaiting backend review', async t => {
  const host = fixture(t)
  const { status, body } = await host.post(PROBE, { provider: 'openai', model: 'gpt-test', efforts: ['low', 'high'] })
  assert.equal(status, 200)
  assert.equal(body.ok, true)
  assert.equal(body.overall, 'matched-locally')
  assert.equal(body.sent, 2)
  assert.equal(body.backend.status, 'not-checked')
  assert.match(body.notice, /real model requests.*does not prove.*manually/i)
  assert.deepEqual(host.calls.map(call => call.reasoningEffort), ['low', 'high'])
  for (const call of host.calls) {
    assert.equal(call.purpose, PROBE_PURPOSE)
    assert.equal(call.maxTokens, PROBE_MAX_TOKENS)
    assert.deepEqual(call.messages, [{ role: 'user', content: [{ type: 'text', text: PROBE_PROMPT }] }])
    assert.equal('tools' in call, false)
    assert.equal('system' in call, false)
    assert.equal('sessionId' in call, false)
    assert.equal(call.signal instanceof AbortSignal, true)
  }
  assert.deepEqual(body.probes.map(record => record.wire.requestId), ['req-1', 'req-2'])
  for (const record of body.probes) {
    assert.equal(record.source, 'probe')
    assert.equal(record.selection.status, 'matched')
    assert.equal(record.wire.status, 'matched')
    assert.equal(record.verdict.overall, 'matched-locally')
    assert.equal(record.verdict.backend, 'not-checked')
    assert.deepEqual(record.usage, { reasoningTokens: 17 })
  }
  const serialized = JSON.stringify(body)
  assert.doesNotMatch(serialized, /PRIVATE_MODEL_OUTPUT|PRIVATE_REASONING_OUTPUT|messages|system|authorization/i)
})

test('probe reports an observed wire mismatch and never turns missing evidence into success', async t => {
  const wrong = fixture(t, { actualWire: effort => effort === 'high' ? 'low' : wireEffort(effort) })
  const mismatch = await wrong.post(PROBE, { provider: 'openai', model: 'gpt-test', effort: 'high' })
  assert.equal(mismatch.body.ok, false)
  assert.equal(mismatch.body.overall, 'mismatch')
  assert.equal(mismatch.body.probes[0].selection.status, 'matched')
  assert.equal(mismatch.body.probes[0].wire.status, 'mismatch')
  assert.equal(mismatch.body.probes[0].wire.actual, 'low')
  assert.equal(mismatch.body.probes[0].verdict.overall, 'mismatch')
  const unavailable = fixture(t, { fetchImpl: async () => { throw new Error('PRIVATE_RELAY_FAILURE') } })
  const partial = await unavailable.post(PROBE, { provider: 'openai', model: 'gpt-test', effort: 'low' })
  assert.equal(partial.body.ok, false)
  assert.equal(partial.body.overall, 'partial')
  assert.equal(partial.body.sent, 1)
  assert.equal(partial.body.probes[0].selection.status, 'matched')
  assert.equal(partial.body.probes[0].wire.status, 'unobserved')
  assert.equal(partial.body.probes[0].wire.reason, 'relay-unavailable')
  assert.equal(partial.body.probes[0].verdict.overall, 'dispatch-only')
  assert.equal(partial.body.backend.action, BACKEND_CHECK.action)
  assert.doesNotMatch(JSON.stringify(partial.body), /PRIVATE_RELAY_FAILURE/)
})

test('probe validates support before spending tokens and sanitizes failures while preserving cancellation', async t => {
  const unsupported = fixture(t, { reasoning: { efforts: efforts('low', 'medium') } })
  const refused = await unsupported.post(PROBE, { provider: 'openai', model: 'gpt-test', efforts: ['low', 'extreme'] })
  assert.equal(refused.body.ok, false)
  assert.equal(refused.body.sent, 0)
  assert.equal(refused.body.reason, 'unsupported-effort')
  assert.deepEqual(refused.body.supported, ['low', 'medium'])
  assert.equal(unsupported.calls.length, 0)
  const noReasoning = fixture(t, { reasoning: null })
  assert.equal((await noReasoning.post(PROBE, { provider: 'openai', model: 'gpt-test', effort: 'low' })).body.reason, 'reasoning-unsupported')
  assert.equal(noReasoning.calls.length, 0)

  const failed = fixture(t, { streamImpl: () => (async function* () {
    throw Object.assign(new Error('PRIVATE_UPSTREAM_PROMPT_ECHO'), { code: 'UPSTREAM_FAILED', status: 502 })
  })() })
  const failure = await failed.post(PROBE, { provider: 'openai', model: 'gpt-test', effort: 'low' })
  assert.equal(failure.body.ok, false)
  assert.equal(failure.body.overall, 'inconclusive')
  assert.deepEqual(failure.body.probes[0].finish, { kind: 'error', code: 'UPSTREAM_FAILED', status: 502 })
  assert.deepEqual(failure.body.probes[0].error, { code: 'UPSTREAM_FAILED', status: 502 })
  assert.equal(failure.body.probes[0].verdict.overall, 'inconclusive')
  assert.doesNotMatch(JSON.stringify(failure.body), /PRIVATE_UPSTREAM/)

  const controller = new AbortController()
  const cancelled = fixture(t, {
    reasoning: { efforts: efforts('low', 'high', 'max') },
    streamImpl: async function* (streamOptions, relay) {
      const seq = ++relay.responsesCount
      const at = new Date().toISOString()
      relay.recentResponses.push({ seq, at, path: '/v1/responses', model: streamOptions.model, before: wireEffort(streamOptions.reasoningEffort), after: wireEffort(streamOptions.reasoningEffort), reasoningPresent: true, removed: 0, status: 200, upstreamAt: at, requestId: `cancel-${seq}` })
      if (streamOptions.reasoningEffort === 'high') {
        controller.abort()
        assert.equal(streamOptions.signal.aborted, true)
        throw Object.assign(new Error('PRIVATE_ABORT_DETAIL'), { code: 'ABORT_ERR' })
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  const stopped = await cancelled.post(PROBE, { provider: 'openai', model: 'gpt-test', efforts: ['low', 'high', 'max'] }, { signal: controller.signal })
  assert.equal(stopped.body.ok, false)
  assert.equal(stopped.body.sent, 2)
  assert.equal(stopped.body.overall, 'partial')
  assert.deepEqual(cancelled.calls.map(call => call.reasoningEffort), ['low', 'high'])
  assert.equal(stopped.body.probes[1].finish.kind, 'error')
  assert.equal(stopped.body.probes[1].finish.code, 'ABORT_ERR')
  assert.equal(stopped.body.probes[1].verdict.overall, 'inconclusive')
  assert.doesNotMatch(JSON.stringify(stopped.body), /PRIVATE_ABORT/)
})

test('preflight plans model and subagent effort without sending or mutating anything', async t => {
  const host = fixture(t)
  const explicit = await host.post(CHECK, { provider: 'openai', model: 'gpt-test', effort: 'low' })
  assert.equal(explicit.body.ok, true)
  assert.equal(explicit.body.ready, true)
  assert.deepEqual(explicit.body.planned, { effort: 'low', source: 'explicit' })
  assert.deepEqual(explicit.body.capabilities, { reasoningSupported: true, efforts: ['off', 'low', 'medium', 'high'], defaultEffort: 'medium' })
  const simple = await host.post(CHECK, { kind: 'subagent', provider: 'openai', model: 'gpt-test', task: '你好' })
  assert.equal(simple.body.ready, true)
  assert.equal(simple.body.classification.reason, 'simple')
  assert.deepEqual(simple.body.planned, { effort: 'low', source: 'task' })
  const complex = await host.post(CHECK, { kind: 'subagent', provider: 'openai', model: 'gpt-test', task: '请排查部署失败，并给出迁移和回滚的方案' })
  assert.equal(complex.body.classification.reason, 'complex')
  assert.equal(complex.body.planned.effort, 'high')
  const unsupported = await host.post(CHECK, { provider: 'openai', model: 'gpt-test', effort: 'extreme' })
  assert.equal(unsupported.body.ok, false)
  assert.equal(unsupported.body.ready, false)
  assert.equal(unsupported.body.reason, 'unsupported-effort')
  assert.equal(unsupported.body.planned.effort, null)
  const noReasoning = fixture(t, { reasoning: null })
  const plain = await noReasoning.post(CHECK, { provider: 'openai', model: 'gpt-test' })
  assert.equal(plain.body.ready, true)
  assert.equal(plain.body.capabilities.reasoningSupported, false)
  assert.deepEqual(plain.body.planned, { effort: null, source: 'none' })
  assert.equal((await noReasoning.post(CHECK, { kind: 'subagent', provider: 'openai', model: 'gpt-test', task: '你好' })).body.reason, 'reasoning-unsupported')
  assert.equal(host.calls.length + noReasoning.calls.length, 0)
  assert.deepEqual(host.agent.model.current(), { provider: 'openai', model: 'gpt-test', reasoningEffort: 'high' })
})

test('preflight surfaces rejected call configs by safe code and validates API input', async t => {
  const host = fixture(t, { rejectConfig: true })
  const rejected = await host.post(CHECK, { provider: 'openai', model: 'gpt-test', effort: 'low' })
  assert.equal(rejected.status, 200)
  assert.equal(rejected.body.ready, false)
  assert.equal(rejected.body.reason, 'call-config-rejected')
  assert.deepEqual(rejected.body.error, { code: 'INVALID_CALL_CONFIG' })
  assert.equal(rejected.body.planned.effort, null)
  assert.doesNotMatch(JSON.stringify(rejected.body), /PRIVATE_CONFIG/)
  for (const body of [
    {}, { provider: 'openai', model: 'gpt-test', effort: 'low', task: 'x' },
    { kind: 'subagent', provider: 'openai', model: 'gpt-test' },
    { provider: 'openai', model: 'gpt-test', effort: '' },
    { provider: 'bad provider', model: 'gpt-test' },
  ]) assert.equal((await host.post(CHECK, body)).status, 400)
  for (const body of [
    {}, { provider: 'openai', model: 'gpt-test' }, { provider: 'openai', model: 'gpt-test', efforts: [] },
    { provider: 'openai', model: 'gpt-test', effort: 'low', efforts: ['low'] },
    { provider: 'openai', model: 'gpt-test', efforts: Array.from({ length: 8 }, (_, i) => `e${i}`) },
  ]) assert.equal((await host.post(PROBE, body)).status, 400)
  assert.equal(host.calls.length, 0)
  const route = host.routes.get(PROBE)
  const wrongType = await route.fetch(new Request(`http://localhost${PROBE}`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' }))
  assert.equal(wrongType.status, 415)
  assert.equal(wrongType.headers.get('cache-control'), 'no-store')
  const badJson = await host.post(PROBE, '{not json')
  assert.equal(badJson.status, 400)
  const array = await host.post(CHECK, '[]')
  assert.equal(array.status, 400)
  const alreadyAborted = new AbortController()
  alreadyAborted.abort()
  assert.equal((await host.post(CHECK, { provider: 'openai', model: 'gpt-test' }, { signal: alreadyAborted.signal })).status, 408)
  assert.equal((await host.post(PROBE, { provider: 'openai', model: 'gpt-test', effort: 'low' }, { signal: alreadyAborted.signal })).status, 408)
  assert.equal(host.calls.length, 0)
})
