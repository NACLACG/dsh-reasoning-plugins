'use strict'

const http = require('node:http')
const https = require('node:https')
const { TextDecoder } = require('node:util')
const { rewritePayload, filterBetaHeader, isRecord } = require('./rewrite.js')

const host = '127.0.0.1'
const statusPath = '/_dsh/reasoning-relay/status'
const messagePath = '/v1/messages'
const responsesPath = '/v1/responses'
const openAIEfforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const decoder = new TextDecoder('utf-8', { fatal: true })
const hopByHop = ['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate',
  'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']

const configError = text => Object.assign(new Error(text), { code: 'RELAY_CONFIG' })

function validateOptions(config = {}, allowLoopbackHttp = false) {
  const { port = 18765, upstream = 'https://gateway.example', upstreamTimeoutMs = 180_000,
    maxBodyBytes = 32 * 1024 * 1024 } = config
  if (!Number.isInteger(port) || port < (allowLoopbackHttp ? 0 : 1) || port > 65535) {
    throw configError('port must be an integer between 1 and 65535')
  }
  if (!Number.isInteger(upstreamTimeoutMs) || upstreamTimeoutMs < 1 || upstreamTimeoutMs > 3_600_000) {
    throw configError('upstreamTimeoutMs must be between 1 and 3600000')
  }
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1 || maxBodyBytes > 128 * 1024 * 1024) {
    throw configError('maxBodyBytes must be between 1 and 134217728')
  }
  let target
  try { target = new URL(upstream) } catch { throw configError('upstream must be an HTTPS URL') }
  if ((target.protocol !== 'https:' && !(allowLoopbackHttp && target.protocol === 'http:' && target.hostname === host)) ||
      target.username || target.password || target.search || target.hash ||
      (target.hostname === host && Number(target.port) === port)) {
    throw configError('upstream must be an HTTPS URL without credentials, query, fragment or a self-reference')
  }
  return { port, target, upstreamTimeoutMs, maxBodyBytes }
}

function endJson(res, status, payload, close = false) {
  const body = Buffer.from(JSON.stringify(payload))
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8', 'content-length': body.length,
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    ...(close ? { connection: 'close' } : {}),
  })
  res.end(body)
}

function fail(res, status, type, message) {
  if (!res.destroyed && !res.headersSent) endJson(res, status, { type: 'error', error: { type, message } }, true)
  else if (!res.writableEnded) res.destroy()
}

function filteredHeaders(input) {
  const headers = { ...input }
  for (const key of [...hopByHop, ...String(input.connection ?? '').split(',').map(value => value.trim().toLowerCase())]) {
    delete headers[key]
  }
  return headers
}

// Observe only the reasoning controls DSH/pi-ai puts on the OpenAI Responses
// request. The payload is never rewritten on this route, and no prompt, input,
// tool definition, header token, or arbitrary effort string enters diagnostics.
function responsesSummary(payload, seq) {
  const reasoning = isRecord(payload.reasoning) ? payload.reasoning : undefined
  const effort = typeof reasoning?.effort === 'string' && openAIEfforts.has(reasoning.effort)
    ? reasoning.effort : null
  return {
    seq, at: new Date().toISOString(), path: responsesPath,
    model: typeof payload.model === 'string' && /^(?:gpt|o[1-9])[A-Za-z0-9._-]{0,80}$/.test(payload.model) ? payload.model : null,
    before: effort, after: effort, reasoningPresent: reasoning !== undefined, removed: 0, status: null,
    upstreamAt: null, requestId: null,
  }
}

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length']) > maxBytes) return reject({ status: 413 })
    let length = 0
    const chunks = []
    const cleanup = () => {
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('close', onClose)
    }
    const onData = chunk => {
      length += chunk.length
      if (length <= maxBytes) return void chunks.push(chunk)
      req.pause()
      cleanup()
      reject({ status: 413 })
    }
    const onEnd = () => {
      cleanup()
      resolve(Buffer.concat(chunks, length))
    }
    const onClose = () => { cleanup(); reject({ status: 400 }) }
    req.on('data', onData)
    req.once('end', onEnd)
    req.once('close', onClose)
  })
}

function forward(req, res, options, body, headers, onStatus) {
  const { target, upstreamTimeoutMs } = options
  const transport = target.protocol === 'https:' ? https : http
  const path = target.pathname.replace(/\/$/, '') + req.url
  let incoming
  const upstream = transport.request(target, { path, headers, method: req.method, agent: false }, response => {
    clearTimeout(headersTimer)
    incoming = response
    if (res.destroyed || res.writableEnded) {
      response.destroy()
      return
    }
    response.on('error', () => res.destroy())
    response.on('close', () => { if (!response.complete) res.destroy() })
    onStatus(response.statusCode, response.headers)
    res.writeHead(response.statusCode, filteredHeaders(response.headers))
    res.flushHeaders()
    response.pipe(res)
  })
  function timeout() {
    onStatus(504)
    fail(res, 504, 'api_error', 'Upstream timed out')
    upstream.destroy()
  }
  const headersTimer = setTimeout(timeout, upstreamTimeoutMs)
  headersTimer.unref()
  // After response headers this is an inactivity limit, not a fixed deadline for active SSE.
  upstream.setTimeout(upstreamTimeoutMs, timeout)
  upstream.on('upgrade', (_response, socket) => {
    socket.destroy()
    onStatus(502)
    fail(res, 502, 'api_error', 'Upstream protocol upgrade is not supported')
  })
  upstream.on('error', () => {
    if (res.writableEnded || res.destroyed) return
    onStatus(502)
    fail(res, 502, 'api_error', 'Upstream connection failed')
  })
  upstream.once('close', () => clearTimeout(headersTimer))
  res.once('close', () => {
    if (!res.writableFinished) {
      upstream.destroy()
      incoming?.destroy()
    }
  })
  if (body !== undefined) upstream.end(body)
  else req.pipe(upstream)
}

function startRelay(config, { allowLoopbackHttp = false } = {}) {
  const options = validateOptions(config, allowLoopbackHttp)
  const { port, maxBodyBytes } = options
  const sockets = new Set()
  let lastRewrite = null
  let lastRequest = null
  let lastResponsesRequest = null
  let responsesCount = 0
  // A bounded, in-memory trail lets a local verifier match a completed call
  // without racing a newer request for the single "last" slot. Entries contain
  // only the same whitelisted diagnostic fields as lastResponsesRequest.
  const recentResponses = []
  let routing = config?.autoRoute === true ? 'pending' : 'manual'
  let buffered = 0
  const server = http.createServer({ headersTimeout: 15_000, requestTimeout: 60_000 }, (req, res) => {
    // Do not accept browser cross-origin proxy calls or requests with DNS-rebound Host headers.
    if (req.headers.host !== `${host}:${server.address()?.port}` || req.headers.origin !== undefined || req.headers['sec-fetch-site'] === 'cross-site') {
      return fail(res, 403, 'permission_error', 'Loopback requests only')
    }
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) {
      return fail(res, 400, 'invalid_request_error', 'Only origin-form request targets are supported')
    }
    const path = req.url.split('?', 1)[0]
    if (path === statusPath) {
      if (req.method !== 'GET') return fail(res, 405, 'invalid_request_error', 'Status endpoint is GET only')
      return endJson(res, 200, {
        listening: true, routing, lastRequest, lastRewrite, lastResponsesRequest,
        responsesCount, recentResponses: recentResponses.slice(),
      })
    }
    req.on('error', () => { if (!res.writableEnded) res.destroy() })
    res.on('error', () => req.destroy())
    void handle(req, res, path).catch(() => fail(res, 500, 'api_error', 'Local relay failed'))
  })

  async function handle(req, res, path) {
    const headers = filteredHeaders(req.headers)
    delete headers.host
    delete headers.expect
    let body
    let summary
    const isMessages = req.method === 'POST' && (path === messagePath || path === `${messagePath}/`)
    const isResponses = req.method === 'POST' && (path === responsesPath || path === `${responsesPath}/`)
    if (isMessages || isResponses) {
      const type = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase()
      if (type !== 'application/json' || (req.headers['content-encoding'] && req.headers['content-encoding'].toLowerCase() !== 'identity')) {
        return fail(res, 415, 'invalid_request_error', 'Expected uncompressed application/json')
      }
      if (buffered >= 8) return fail(res, 503, 'overloaded_error', 'Too many JSON requests being received')
      buffered++
      try {
        body = await readBody(req, maxBodyBytes)
      } catch (error) {
        if (error.status === 413) return fail(res, 413, 'invalid_request_error', 'JSON request exceeds the relay limit')
        return fail(res, 400, 'invalid_request_error', 'Incomplete JSON request')
      } finally {
        buffered--
      }
      if (res.destroyed) return
      let payload
      try { payload = JSON.parse(decoder.decode(body)) } catch { /* Reply without quoting input. */ }
      if (!isRecord(payload)) return fail(res, 400, 'invalid_request_error', 'Expected a valid JSON object')
      if (isMessages) {
        const rewrite = rewritePayload(payload)
        summary = {
          at: new Date().toISOString(), path: messagePath,
          model: typeof payload.model === 'string' && /^claude-(?:opus|sonnet|haiku|fable)-\d{1,2}(?:-\d{1,2})?(?:-\d{8})?$/.test(payload.model) ? payload.model : null,
          before: rewrite.before, after: rewrite.after, removed: rewrite.removed, status: null,
          upstreamAt: null, requestId: null,
        }
        if (rewrite.removed) {
          body = Buffer.from(JSON.stringify(rewrite.payload))
          const beta = filterBetaHeader(headers['anthropic-beta'])
          if (beta === undefined) delete headers['anthropic-beta']
          else headers['anthropic-beta'] = beta
          lastRewrite = summary
        }
        lastRequest = summary
      } else {
        // OpenAI Responses is observation-only: forward the original bytes.
        summary = responsesSummary(payload, ++responsesCount)
        lastResponsesRequest = summary
        recentResponses.push(summary)
        if (recentResponses.length > 64) recentResponses.shift()
      }
      headers['content-length'] = body.length
    }
    forward(req, res, options, body, headers, (status, responseHeaders) => {
      if (!summary) return
      summary.status = status
      if (!responseHeaders) return
      summary.upstreamAt = new Date().toISOString()
      // Whitelist a single correlation token so a local rewrite can be matched
      // to the gateway's own request log. Never copy arbitrary upstream headers.
      const raw = responseHeaders['request-id'] ?? responseHeaders['x-request-id'] ?? responseHeaders['anthropic-request-id']
      const value = Array.isArray(raw) ? raw[0] : raw
      summary.requestId = typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value) ? value : null
    })
  }

  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  server.on('connect', (_req, socket) => socket.destroy())
  server.on('upgrade', (_req, socket) => socket.destroy())
  const ready = new Promise((resolve, reject) => {
    server.on('error', reject)
    server.listen(port, host, () => resolve(server.address()))
  })
  let closing
  return {
    port,
    ready,
    setRouting(outcome) { routing = outcome },
    close() {
      closing ??= new Promise(resolve => {
        // The listen callback can still be pending if DSH disposes immediately after apply.
        ready.then(() => {
          server.close(() => resolve())
          for (const socket of sockets) socket.destroy()
        }, () => resolve())
      })
      return closing
    },
  }
}

module.exports = { startRelay, statusPath }
