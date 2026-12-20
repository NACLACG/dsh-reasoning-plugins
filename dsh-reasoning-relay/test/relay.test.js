'use strict'

const assert = require('node:assert/strict')
const { once } = require('node:events')
const http = require('node:http')
const { test } = require('node:test')
const { rewritePayload } = require('../rewrite.js')
const { startRelay, statusPath } = require('../relay.js')

const model = 'claude-opus-5-5'
const binding = 'thinking-binding-controls-2026-08-01'
const managed = 'mid-conversation-output-config-2026-07-01'
const other = 'interleaved-thinking-2025-05-14'
const first = 'event: message_start\ndata: {"type":"message_start"}\n\n'
const last = 'event: message_stop\ndata: {"type":"message_stop"}\n\n'
const marker = (effort, content = []) => ({ role: 'system', content, output_config: { effort } })
const user = { role: 'user', content: 'hello' }
const payload = {
  model, messages: [user, marker('medium'), { role: 'assistant', content: 'hi' }, user, marker('xhigh', '')],
  output_config: { effort: 'low', format: { type: 'text' } },
  thinking: { type: 'adaptive', display: 'summarized', block_binding: { prefix_mismatch_behavior: 'drop_block' } },
  betas: [managed, binding, other], stream: true,
}

test('last valid marker wins; normal messages, format and other beta survive', () => {
  const unexpected = { ...marker('max'), tools: [] }
  const real = { ...marker('high'), content: 'Instruction' }
  const result = rewritePayload({ ...payload, messages: [...payload.messages, unexpected, real, marker('other')] })
  assert.equal(result.removed, 2)
  assert.equal(result.before, 'low')
  assert.equal(result.after, 'xhigh')
  assert.deepEqual(result.payload.messages, [user, payload.messages[2], user, unexpected, real, marker('other')])
  assert.deepEqual(result.payload.output_config, { effort: 'xhigh', format: { type: 'text' } })
  assert.deepEqual(result.payload.thinking, { type: 'adaptive', display: 'summarized' })
  assert.deepEqual(result.payload.betas, [other])
  assert.equal(payload.output_config.effort, 'low')
})

test('all supported efforts are promoted, without inventing config for unmarked requests', () => {
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
    assert.deepEqual(rewritePayload({ messages: [user, marker(effort)] }).payload.output_config, { effort })
  }
  for (const original of [ { messages: [user] }, { ...payload, messages: [marker('unsupported')] } ]) {
    const result = rewritePayload(original)
    assert.equal(result.payload, original)
    assert.equal(result.removed, 0)
  }
})

const text = async readable => {
  let result = ''
  for await (const chunk of readable) result += chunk
  return result
}

async function fixture(t, listener, config = {}) {
  const upstream = http.createServer((req, res) => {
    Promise.resolve(listener(req, res)).catch(error => res.destroy(error))
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => new Promise(resolve => { upstream.close(resolve); upstream.closeAllConnections() }))
  const relay = startRelay({ port: 0, upstream: `http://127.0.0.1:${upstream.address().port}`, ...config }, { allowLoopbackHttp: true })
  t.after(() => relay.close())
  const { port } = await relay.ready
  return { port, url: `http://127.0.0.1:${port}` }
}

const jsonPost = (body, extra = {}) => ({
  method: 'POST', headers: { 'content-type': 'application/json', ...extra }, body,
})

test('SSE is live, headers/query remain, and diagnostics are redacted', { timeout: 5000 }, async t => {
  const allowLast = Promise.withResolvers()
  t.after(() => allowLast.resolve())
  let got
  const { url } = await fixture(t, async (req, res) => {
    got = { url: req.url, headers: req.headers, body: await text(req) }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'local-test' })
    res.write(first)
    await allowLast.promise
    res.end(last)
  })
  const response = await fetch(`${url}/v1/messages?beta=true&private=do-not-show`, jsonPost(JSON.stringify(payload), {
    'x-api-key': 'fake-fixture-only', authorization: 'Bearer fixture-only', 'anthropic-version': '2023-06-01',
    'anthropic-beta': [managed, other, binding].join(', '),
  }))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('request-id'), 'local-test')
  assert.equal(response.headers.get('content-type'), 'text/event-stream')
  const reader = response.body.getReader()
  const beforeLast = await reader.read()
  assert.equal(Buffer.from(beforeLast.value).toString(), first)
  allowLast.resolve()
  assert.equal(Buffer.from((await reader.read()).value).toString(), last)
  assert.equal((await reader.read()).done, true)
  assert.equal(got.url, '/v1/messages?beta=true&private=do-not-show')
  assert.equal(got.headers['x-api-key'], 'fake-fixture-only')
  assert.equal(got.headers.authorization, 'Bearer fixture-only')
  assert.equal(got.headers['anthropic-version'], '2023-06-01')
  assert.equal(got.headers['anthropic-beta'], other)
  assert.equal(Number(got.headers['content-length']), Buffer.byteLength(got.body))
  assert.deepEqual(JSON.parse(got.body), rewritePayload(payload).payload)
  const statusText = await (await fetch(url + statusPath)).text()
  assert.doesNotMatch(statusText, /fixture-only|do-not-show|hello/)
  const { lastRequest, lastRewrite } = JSON.parse(statusText)
  assert.equal(lastRewrite.before, 'low')
  assert.equal(lastRewrite.after, 'xhigh')
  assert.deepEqual(lastRequest, lastRewrite)
  assert.equal(lastRewrite.status, 200)
  assert.equal(lastRewrite.requestId, 'local-test')
  assert.equal(typeof lastRewrite.upstreamAt, 'string')
  assert.ok(!Number.isNaN(Date.parse(lastRewrite.upstreamAt)))
})

test('unmarked bytes, unrelated endpoints, and upstream errors pass through', { timeout: 5000 }, async t => {
  const seen = []
  const { url } = await fixture(t, async (req, res) => {
    seen.push({ path: req.url, body: await text(req), beta: req.headers['anthropic-beta'] })
    res.writeHead(429, { 'retry-after': '5', 'content-type': 'application/json' })
    res.end('{"type":"error","error":{"type":"rate_limit_error"}}')
  })
  const raw = ' { "output_config": {"effort":"medium"}, "messages": [] }\n'
  const res = await fetch(`${url}/v1/messages`, jsonPost(raw, { 'anthropic-beta': binding }))
  assert.equal(res.status, 429)
  assert.equal(res.headers.get('retry-after'), '5')
  assert.equal(await res.text(), '{"type":"error","error":{"type":"rate_limit_error"}}')
  assert.deepEqual(seen[0], { path: '/v1/messages', body: raw, beta: binding })
  const count = await fetch(`${url}/v1/messages/count_tokens?beta=true`, jsonPost(raw))
  await count.text()
  assert.deepEqual(seen[1], { path: '/v1/messages/count_tokens?beta=true', body: raw, beta: undefined })
  const report = await (await fetch(url + statusPath)).json()
  assert.equal(report.lastRequest.before, 'medium')
  assert.equal(report.lastRequest.after, 'medium')
  assert.equal(report.lastRewrite, null)
})

test('wrong content type, invalid or oversized JSON, and cross-origin fail locally', { timeout: 5000 }, async t => {
  let hits = 0
  const { url } = await fixture(t, (_req, res) => { hits++; res.end() }, { maxBodyBytes: 64 })
  const endpoint = `${url}/v1/messages`
  for (const [options, expected] of [
    [{ method: 'POST', body: 'not JSON' }, 415],
    [jsonPost('{invalid'), 400],
    [jsonPost('[]'), 400],
    [jsonPost(Buffer.from([0x22, 0xff, 0x22])), 400],
    [jsonPost('x'.repeat(65)), 413],
    [jsonPost('{}', { origin: 'https://other.invalid' }), 403],
  ]) {
    const res = await fetch(endpoint, options)
    assert.equal(res.status, expected)
    assert.equal((await res.json()).type, 'error')
  }
  assert.equal(hits, 0)
})

test('timeout before headers and upstream socket reset return 504 and 502', { timeout: 5000 }, async t => {
  const { url } = await fixture(t, async (req, res) => {
    await text(req)
    if (req.url.endsWith('reset')) res.destroy()
  }, { upstreamTimeoutMs: 200 })
  for (const [path, status] of [['wait', 504], ['reset', 502]]) {
    const response = await fetch(`${url}/v1/${path}`, { method: 'POST', body: '{}' })
    assert.equal(response.status, status)
    assert.equal((await response.json()).type, 'error')
  }
})

test('client disconnect cancels live upstream stream; occupied port fails without crashing', { timeout: 5000 }, async t => {
  const upstreamClosed = Promise.withResolvers()
  const { url, port } = await fixture(t, async (req, res) => {
    await text(req)
    res.once('close', upstreamClosed.resolve)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(first)
  })
  const controller = new AbortController()
  const stream = await fetch(`${url}/v1/messages`, { ...jsonPost('{}'), signal: controller.signal })
  await stream.body.getReader().read()
  controller.abort()
  await upstreamClosed.promise
  const duplicate = startRelay({ port })
  t.after(() => duplicate.close())
  await assert.rejects(duplicate.ready, { code: 'EADDRINUSE' })
})

test('OpenAI Responses passes through byte-for-byte while recording only the reasoning controls', { timeout: 5000 }, async t => {
  let got
  const { url } = await fixture(t, async (req, res) => {
    got = { url: req.url, headers: req.headers, body: await text(req) }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-request-id': 'responses-local-test' })
    res.write('event: response.created\ndata: {"type":"response.created"}\n\n')
    res.end('event: response.completed\ndata: {"type":"response.completed"}\n\n')
  })
  // Keep a recognizable non-ASCII input and spacing to catch needless reserialization.
  const raw = '{ "model": "gpt-6.3-astra", "input": [ { "role": "user", "content": "只用于测试的私有文本🙂" } ],\n'
    + '  "reasoning": { "effort": "high", "summary": "auto" }, "store": false, "stream": true }'
  const response = await fetch(`${url}/v1/responses?private=do-not-show-responses`, jsonPost(raw, {
    authorization: 'Bearer fixture-only-responses', 'content-type': 'application/json',
  }))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('x-request-id'), 'responses-local-test')
  assert.match(await response.text(), /response\.completed/)
  assert.equal(got.url, '/v1/responses?private=do-not-show-responses')
  assert.equal(got.headers.authorization, 'Bearer fixture-only-responses')
  assert.equal(Number(got.headers['content-length']), Buffer.byteLength(raw))
  assert.equal(got.body, raw)

  const reportText = await (await fetch(url + statusPath)).text()
  assert.doesNotMatch(reportText, /fixture-only|do-not-show|私有|🙂|private text/)
  const report = JSON.parse(reportText)
  assert.equal(report.lastRequest, null)
  assert.equal(report.lastRewrite, null)
  assert.deepEqual(report.lastResponsesRequest, {
    seq: 1, at: report.lastResponsesRequest.at, path: '/v1/responses', model: 'gpt-6.3-astra',
    before: 'high', after: 'high', reasoningPresent: true, removed: 0, status: 200,
    upstreamAt: report.lastResponsesRequest.upstreamAt, requestId: 'responses-local-test',
  })
  assert.equal(report.responsesCount, 1)
  assert.deepEqual(report.recentResponses, [report.lastResponsesRequest])
  assert.ok(!Number.isNaN(Date.parse(report.lastResponsesRequest.at)))
  assert.ok(!Number.isNaN(Date.parse(report.lastResponsesRequest.upstreamAt)))
})

test('OpenAI Responses diagnostics distinguish a missing reasoning control and never quote arbitrary values', { timeout: 5000 }, async t => {
  const seen = []
  const { url } = await fixture(t, async (req, res) => {
    seen.push(await text(req))
    res.writeHead(200, { 'content-type': 'application/json', 'request-id': 'resp-second' })
    res.end('{"id":"resp_local"}')
  })
  const missing = '{"model":"gpt-6.3-astra","input":"private input","store":false}'
  let response = await fetch(`${url}/v1/responses`, jsonPost(missing))
  assert.equal(response.status, 200)
  assert.equal(await response.text(), '{"id":"resp_local"}')
  let report = await (await fetch(url + statusPath)).json()
  assert.deepEqual({ ...report.lastResponsesRequest, at: undefined, upstreamAt: undefined }, {
    seq: 1, at: undefined, upstreamAt: undefined, path: '/v1/responses', model: 'gpt-6.3-astra',
    before: null, after: null, reasoningPresent: false, removed: 0, status: 200, requestId: 'resp-second',
  })
  const arbitrary = '{"model":"private-model-name","input":"private input","reasoning":{"effort":"private-arbitrary-value"}}'
  response = await fetch(`${url}/v1/responses/`, jsonPost(arbitrary))
  await response.text()
  assert.deepEqual(seen, [missing, arbitrary])
  const reportText = await (await fetch(url + statusPath)).text()
  assert.doesNotMatch(reportText, /private-model-name|private-arbitrary-value|private input/)
  report = JSON.parse(reportText)
  assert.equal(report.responsesCount, 2)
  assert.deepEqual(report.recentResponses.map(item => [item.seq, item.model]), [[1, 'gpt-6.3-astra'], [2, null]])
  assert.equal(report.lastResponsesRequest.model, null)
  assert.equal(report.lastResponsesRequest.before, null)
  assert.equal(report.lastResponsesRequest.reasoningPresent, true)
})

test('OpenAI Responses correlation history is ordered and bounded without changing last-response diagnostics', { timeout: 10000 }, async t => {
  let requests = 0
  const { url } = await fixture(t, (req, res) => {
    req.resume()
    req.once('end', () => {
      requests++
      res.writeHead(200, { 'content-type': 'application/json', 'request-id': `batch-${requests}` })
      res.end('{"ok":true}')
    })
  })
  for (let index = 0; index < 66; index++) {
    const response = await fetch(`${url}/v1/responses`, jsonPost('{"model":"gpt-6.3-astra","input":"private","reasoning":{"effort":"medium"}}'))
    assert.equal(response.status, 200)
    await response.text()
  }
  const report = await (await fetch(url + statusPath)).json()
  assert.equal(report.responsesCount, 66)
  assert.equal(report.recentResponses.length, 64)
  assert.deepEqual(report.recentResponses.map(item => item.seq).slice(0, 2), [3, 4])
  assert.deepEqual(report.recentResponses.map(item => item.seq).slice(-2), [65, 66])
  assert.deepEqual(report.lastResponsesRequest, report.recentResponses.at(-1))
  assert.equal(report.lastResponsesRequest.requestId, 'batch-66')
  assert.equal(report.lastResponsesRequest.before, 'medium')
  assert.equal(report.lastResponsesRequest.after, 'medium')
  assert.doesNotMatch(JSON.stringify(report), /private/)
  assert.equal(requests, 66)
})
