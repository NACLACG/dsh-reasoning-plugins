'use strict'

const endpoint = '/api/context-compressor/status'

/** Default character budgets, matching DSH's own tool-result pruning scale. */
const DEFAULTS = Object.freeze({
  thresholdChars: 8000,
  headChars: 4000,
  tailChars: 1200,
  defaultEnabled: true,
})

const MARKER = '\n\n[... middle of tool output omitted by context-compressor ...]\n\n'

function codePointLength(text) {
  return Array.from(text).length
}

function measureText(blocks) {
  let count = 0
  for (const block of blocks) {
    if (block && block.type === 'text' && typeof block.text === 'string') count += codePointLength(block.text)
  }
  return count
}

function resolveConfig(input) {
  const config = { ...DEFAULTS, ...(input && typeof input === 'object' ? input : {}) }
  for (const key of ['thresholdChars', 'headChars', 'tailChars']) {
    if (!Number.isInteger(config[key]) || config[key] < (key === 'thresholdChars' ? 1 : 0)) {
      throw new Error(`context-compressor: ${key} must be ${key === 'thresholdChars' ? 'a positive' : 'a non-negative'} integer`)
    }
  }
  if (typeof config.defaultEnabled !== 'boolean') throw new Error('context-compressor: defaultEnabled must be boolean')
  if (config.headChars + codePointLength(MARKER) + config.tailChars + 512 > config.thresholdChars) {
    throw new Error('context-compressor: headChars + tailChars leave no room for the omission notice within thresholdChars')
  }
  return config
}

/**
 * Keep the first headChars and last tailChars Unicode code points of all text
 * blocks, in block order, and replace the middle with MARKER. Non-text blocks
 * (for example images) stay untouched and in order. Returns null when the
 * combined text is already within thresholdChars.
 */
function compressBlocks(blocks, config) {
  const total = measureText(blocks)
  if (total <= config.thresholdChars) return null
  const removedStart = config.headChars
  const removedEnd = total - config.tailChars
  const out = []
  let consumed = 0
  let markerInserted = false

  for (const block of blocks) {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') {
      out.push(block)
      continue
    }
    const points = Array.from(block.text)
    const blockStart = consumed
    const blockEnd = blockStart + points.length
    const headEnd = Math.min(points.length, Math.max(0, removedStart - blockStart))
    const tailStart = Math.min(points.length, Math.max(0, removedEnd - blockStart))
    const intersectsRemoved = blockStart < removedEnd && blockEnd > removedStart
    const marker = intersectsRemoved && !markerInserted ? MARKER : ''
    if (marker.length > 0) markerInserted = true
    const text = points.slice(0, headEnd).join('') + marker + points.slice(tailStart).join('')
    if (text.length > 0) out.push({ ...block, text })
    consumed = blockEnd
  }
  if (!markerInserted) return null
  if (measureText(out) >= total) return null
  return out
}

/** Plain-text copy of the original content for the spill artifact. */
function fullText(blocks) {
  return blocks.map((block) => {
    if (block && block.type === 'text' && typeof block.text === 'string') return block.text
    if (block && block.type === 'image') return `\n[image: ${block.attachment?.mediaType ?? 'unknown'}]\n`
    return `\n[${block?.type ?? 'unknown'} block]\n`
  }).join('')
}

function footerFor(charsBefore, ref) {
  if (ref && typeof ref.locator === 'string' && ref.locator.length > 0) {
    const hint = typeof ref.retrievalHint === 'string' && ref.retrievalHint.length > 0 ? ` ${ref.retrievalHint}` : ''
    return `\n\n[context-compressor] ${charsBefore} characters of original tool output were compressed to head and tail. Full original stored at: ${ref.locator}.${hint} Read it only if the omitted middle is needed.\n`
  }
  return `\n\n[context-compressor] ${charsBefore} characters of original tool output were compressed to head and tail. The full original is not available here; re-run a narrower tool call to inspect the omitted middle.\n`
}

exports.name = 'context-compressor'
exports.inject = ['agents', 'sessions', 'connection']
exports._internals = { DEFAULTS, MARKER, codePointLength, measureText, resolveConfig, compressBlocks, fullText }

exports.apply = function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  const stateBySession = new WeakMap()
  const lifetime = new AbortController()
  ctx.on('dispose', () => lifetime.abort())

  function stateFor(session) {
    if (!stateBySession.has(session)) stateBySession.set(session, { enabled: config.defaultEnabled })
    return stateBySession.get(session)
  }

  async function saveOriginal(exec, session, content, charsBefore) {
    const store = typeof ctx.get === 'function' ? ctx.get('spillStore') : undefined
    const sessionId = session?.header?.id ?? session?.id
    if (store === undefined || store === null || typeof store.saveText !== 'function' || sessionId === undefined) return undefined
    try {
      return await store.saveText({
        owner: { sessionId },
        source: {
          kind: 'tool',
          toolName: typeof exec.name === 'string' ? exec.name : 'tool',
          callId: exec.callId,
          label: 'result',
        },
        suggestedName: `${typeof exec.name === 'string' ? exec.name : 'tool'}.txt`,
        content: fullText(content),
      })
    } catch (error) {
      try { ctx.logger?.warn?.(`context-compressor: could not save full tool output (${charsBefore} chars): ${String(error)}`) } catch {}
      return undefined
    }
  }

  // Run after inner post-execute policies so we compress the effective model-facing
  // content. Replacing only `content` on an accept decision is the documented
  // policy-transform slot; canonical tool values and additionalContexts are preserved.
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (!decision || decision.kind !== 'accept' || Object.hasOwn(decision, 'value')) return decision
    if (lifetime.signal.aborted) return decision
    const session = exec?.agent?.session
    if (!session || !stateFor(session).enabled) return decision
    const content = decision.content ?? result?.content
    if (!Array.isArray(content)) return decision
    const charsBefore = measureText(content)
    if (charsBefore <= config.thresholdChars) return decision
    const compressed = compressBlocks(content, config)
    if (compressed === null) return decision
    const ref = await saveOriginal(exec, session, content, charsBefore)
    return {
      ...decision,
      kind: 'accept',
      content: [...compressed, { type: 'text', text: footerFor(charsBefore, ref) }],
    }
  })

  // Connection's exact-route registry enforces authentication and owner-only access.
  ctx.connection.fetch.register({
    path: endpoint,
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const headers = { 'Cache-Control': 'no-store' }
      const reply = (body, status = 200) => Response.json(body, { status, headers })
      if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') return reply({}, 415)
      let payload
      try { payload = JSON.parse(await request.text()) } catch { return reply({}, 400) }
      if (!payload || typeof payload.sessionId !== 'string' || !payload.sessionId || payload.sessionId.length > 256 ||
        (payload.enabled !== undefined && typeof payload.enabled !== 'boolean')) return reply({}, 400)
      if (request.signal.aborted) return reply({}, 408)
      const agent = ctx.agents.get(payload.sessionId)
      const session = agent?.session ?? ctx.sessions.get(payload.sessionId)
      if (!session) return reply({}, 404)
      const state = stateFor(session)
      if (payload.enabled !== undefined) state.enabled = payload.enabled
      return reply({
        enabled: state.enabled,
        thresholdChars: config.thresholdChars,
        headChars: config.headChars,
        tailChars: config.tailChars,
      })
    },
  })
}
