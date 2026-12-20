'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const plugin = require('../index.js')
const { DEFAULTS, MARKER, compressBlocks, resolveConfig, measureText } = plugin._internals

function makeContext(options = {}) {
  const handlers = {}
  let route
  const saved = []
  const services = new Map()
  if (options.spill !== false) {
    services.set('spillStore', {
      async saveText(input) {
        saved.push(input)
        if (options.spillFails) throw new Error('disk full')
        return { locator: 'C:/spill/tool.txt', bytes: input.content.length, retrievalHint: 'Read this path to inspect the full output.' }
      },
    })
  }
  const ctx = {
    on(name, fn) { handlers[name] = fn },
    get(name) { return services.get(name) },
    logger: { warn() {} },
    agents: options.agents ?? new Map(),
    sessions: new Map(),
    connection: { fetch: { register(value) { route = value } } },
    effect() {},
    emit() {},
  }
  plugin.apply(ctx, options.config)
  return { ctx, handlers, route: () => route, saved }
}

function execFor(session, name = 'pwsh') {
  return { name, callId: 'call_test', agent: { session } }
}

test('defaults keep head and tail and add marker within budget', () => {
  const head = 'H'.repeat(DEFAULTS.headChars)
  const middle = 'M'.repeat(20000)
  const tail = 'T'.repeat(DEFAULTS.tailChars)
  const original = head + middle + tail
  const blocks = [{ type: 'text', text: original }]
  assert.equal(measureText(blocks), original.length)
  const out = compressBlocks(blocks, DEFAULTS)
  assert.ok(out)
  const text = out[0].text
  assert.ok(text.startsWith(head))
  assert.ok(text.endsWith(tail))
  assert.ok(text.includes(MARKER.trim()))
  assert.ok(!text.includes('M'))
  assert.ok(Array.from(text).length < original.length)
  assert.equal(compressBlocks([{ type: 'text', text: 'short' }], DEFAULTS), null)
})

test('respects non-text block order and unicode code points', () => {
  const emoji = '😀'.repeat(9000)
  const blocks = [{ type: 'text', text: emoji }, { type: 'text', text: 'X'.repeat(100) }, { type: 'image', attachment: { mediaType: 'image/png' } }, { type: 'text', text: 'Y'.repeat(100) }]
  const out = compressBlocks(blocks, { ...DEFAULTS, thresholdChars: 9000 })
  assert.ok(out)
  assert.ok(out.some(block => block.type === 'image'))
  assert.ok(out.every(block => block.type !== 'text' || block.text.isWellFormed()))
  assert.ok(out.filter(block => block.type === 'text').every(block => !/[\uD800-\uDFFF]/.test(block.text.replaceAll('😀', ''))))
  assert.ok(out.some(block => block.type === 'text' && block.text.includes('Y'.repeat(100))))
})

test('post-execute compresses oversized results, saves original, and honors per-session switch', async () => {
  const session = { header: { id: 'session-1' } }
  const agents = new Map([['session-1', { session }]])
  const { handlers, saved } = makeContext({ agents })
  const originalText = 'A'.repeat(4000) + 'MIDDLE'.repeat(1000) + 'Z'.repeat(1200)
  const result = { isError: false, content: [{ type: 'text', text: originalText }], value: { stdout: originalText } }
  const exec = execFor(session)
  const handler = handlers['tools/post-execute']
  assert.equal(typeof handler, 'function')

  let decision = await handler(exec, result, async () => ({ kind: 'accept' }))
  assert.equal(decision.kind, 'accept')
  assert.equal(decision.value, undefined)
  const text = decision.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
  assert.ok(text.startsWith('A'.repeat(4000)))
  assert.ok(text.includes('Z'.repeat(1200)))
  assert.ok(!text.includes('MIDDLE'))
  assert.ok(text.includes('C:/spill/tool.txt'))
  assert.ok(text.length < originalText.length)
  assert.equal(saved.length, 1)
  assert.equal(saved[0].content, originalText)
  assert.equal(saved[0].owner.sessionId, 'session-1')
  assert.equal(saved[0].source.toolName, 'pwsh')

  // A second, small result is left untouched.
  decision = await handler(exec, { isError: false, content: [{ type: 'text', text: 'ok' }] }, async () => ({ kind: 'accept' }))
  assert.deepEqual(decision, { kind: 'accept' })

  // Block / value replacements are left to other policies.
  decision = await handler(exec, result, async () => ({ kind: 'block', feedback: [{ type: 'text', text: 'no' }] }))
  assert.equal(decision.kind, 'block')
  decision = await handler(exec, result, async () => ({ kind: 'accept', value: { stdout: 'replaced' } }))
  assert.ok(Object.hasOwn(decision, 'value'))
})

test('status route toggles compression per session and validates input', async () => {
  const session = { header: { id: 'session-2' } }
  const agents = new Map([['session-2', { session }]])
  const { handlers, route } = makeContext({ agents })
  const exec = execFor(session)
  const result = { isError: false, content: [{ type: 'text', text: 'Q'.repeat(9000) }] }
  const handler = handlers['tools/post-execute']
  const post = (body, contentType = 'application/json') => route().fetch(new Request('http://localhost' + route().path, {
    method: 'POST', headers: { 'content-type': contentType }, body: JSON.stringify(body),
  }))

  let response = await post({ sessionId: 'session-2' })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { enabled: true, thresholdChars: 8000, headChars: 4000, tailChars: 1200 })

  response = await post({ sessionId: 'session-2', enabled: false })
  assert.deepEqual(await response.json(), { enabled: false, thresholdChars: 8000, headChars: 4000, tailChars: 1200 })
  let decision = await handler(exec, result, async () => ({ kind: 'accept' }))
  assert.deepEqual(decision, { kind: 'accept' })

  response = await post({ sessionId: 'session-2', enabled: true })
  assert.equal((await response.json()).enabled, true)
  decision = await handler(exec, result, async () => ({ kind: 'accept' }))
  assert.ok(decision.content && decision.content.length > 1)

  assert.equal((await post({ sessionId: 'missing' })).status, 404)
  assert.equal((await post({ sessionId: 'session-2' }, 'text/plain')).status, 415)
  assert.equal((await post({ sessionId: 'session-2', enabled: 'yes' })).status, 400)
})

test('compression still works and stays honest when spill storage is unavailable or fails', async () => {
  for (const options of [{ spill: false }, { spill: true, spillFails: true }]) {
    const session = { header: { id: 'session-3' } }
    const { handlers } = makeContext({ agents: new Map([['session-3', { session }]]), ...options })
    const original = 'B'.repeat(8500)
    const decision = await handlers['tools/post-execute'](execFor(session), { isError: false, content: [{ type: 'text', text: original }] }, async () => ({ kind: 'accept' }))
    const text = decision.content.map(b => b.text).join('')
    assert.ok(!text.includes('B'.repeat(8500)))
    assert.ok(text.includes('full original is not available'))
    assert.ok(text.length < original.length)
  }
})

test('manifest, locales and client module are valid', () => {
  const base = path.join(__dirname, '..')
  const manifest = JSON.parse(fs.readFileSync(path.join(base, 'package.json'), 'utf8'))
  assert.equal(manifest.name, 'dsh-context-compressor')
  assert.ok(manifest.dsh.client && manifest.dsh.bundle)
  for (const file of ['locale/zh.json', 'locale/en.json']) {
    const json = JSON.parse(fs.readFileSync(path.join(base, file), 'utf8'))
    assert.equal(typeof json.meta.title, 'string')
    assert.equal(typeof json.meta.description, 'string')
  }
  assert.equal(JSON.parse(fs.readFileSync(path.join(base, 'locale/zh.json'), 'utf8')).meta.title, '压缩工具输出')
  new Function(fs.readFileSync(path.join(base, 'client.js'), 'utf8'))
})
