'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const vm = require('node:vm')
const fs = require('node:fs')
const { classify, selectEffort, isTaskMessage } = require('../policy')
const { apply } = require('../index')

const input = (text, kind = 'user') => ({ source: { kind }, content: [{ type: 'text', text }] })
const GUIDANCE = 'Your final answer is delivered automatically if your '
  + 'parent is still online. Include the result and relevant evidence in that answer; the parent does not '
  + 'receive your full transcript, tool output, or reasoning. If your last action is a message to your '
  + 'parent, the completion notice omits your final answer; include the result and relevant evidence in that message.'
const delegated = (text, withGuidance = true) => ({
  source: { kind: 'agent-message', form: 'relay', senderSessionId: 'parent' },
  content: [
    { type: 'text', text: 'Agent lead sent a message: ' },
    { type: 'text', text },
    ...(withGuidance ? [{ type: 'text', text: GUIDANCE }] : []),
  ],
})
const efforts = (...ids) => ids.map(id => ({ id, name: id }))

test('classifies the latest human text and attachments, not retries or tool messages', () => {
  assert.equal(classify(input('你好！')).reason, 'simple')
  assert.equal(classify(input('What is an acronym?')).target, 2)
  assert.equal(classify(input('请排查部署失败，并给出迁移的回滚步骤')).reason, 'complex')
  assert.equal(classify(input('请帮我写一封邀请同事吃饭的邮件')).target, 3)
  assert.equal(classify({ source: { kind: 'user' }, content: [{ type: 'image' }] }).reason, 'attachment')
  assert.equal(classify(input('Hello', 'retry')), undefined)
  assert.equal(classify(input('Hello', 'tool')), undefined)
  assert.equal(classify(input('  ')), undefined)
})

test('classifies delegated agent tasks, ignores orchestration wrappers, and skips runtime notices', () => {
  assert.equal(isTaskMessage(delegated('你好')), true)
  assert.equal(isTaskMessage(input('你好')), true)
  assert.equal(isTaskMessage(input('Background subagent worker finished.', 'subagent-settled')), false)
  assert.equal(classify(delegated('你好')).target, 2)
  assert.equal(classify(delegated('你好', false)).reason, 'simple')
  assert.equal(classify(delegated('请帮我写一封邀请同事吃饭的邮件')).target, 3)
  assert.equal(classify(delegated('请排查部署失败，并给出迁移的回滚步骤')).target, 4)
  assert.equal(classify(delegated('')), undefined)
  assert.equal(classify({ source: { kind: 'agent-message', form: 'relay' }, content: [{ type: 'image' }] }).reason, 'attachment')
  assert.equal(classify(input('Background subagent worker finished.', 'subagent-settled')), undefined)
  assert.equal(classify(input('Hello', 'runtime-context')), undefined)
  // Only the exact runtime guidance is removed; real task text is preserved.
  assert.equal(classify(delegated('翻译：hello')).reason, 'simple')
  assert.equal(classify(delegated('Hello ' + GUIDANCE + ' plus more')).target, 3)
})

test('chooses a real effort ID from sparse or custom model metadata', () => {
  assert.equal(selectEffort({ efforts: efforts('HIGH', 'low') }, 3).id, 'low')
  assert.equal(selectEffort({ efforts: efforts('none', 'max') }, 4).id, 'max')
  assert.equal(selectEffort({ efforts: efforts('full', 'compact'), defaultEffort: 'compact' }, 4).id, 'compact')
  assert.equal(selectEffort({ efforts: efforts('sole') }, 2).id, 'sole')
  assert.equal(selectEffort({ efforts: efforts('custom', 'other') }, 2), undefined)
  assert.equal(selectEffort(undefined, 4), undefined)
})

test('host synchronously selects effort before capture, restores fallback on disable, and bounds the scope', async () => {
  const listeners = new Map()
  const session = {}
  const selected = []
  let current = { provider: 'p', model: 'm', reasoningEffort: 'medium' }
  const agent = { session, model: { current: () => current, select: next => { selected.push(next); current = next } } }
  const resolutions = []
  const agents = []
  const routes = new Map()
  apply({
    agents: { list: () => agents, get: id => id === 's' ? agent : undefined },
    sessions: { get: id => id === 'cold' ? {} : undefined },
    llm: { resolveModelInfo: async (provider, model) => {
      resolutions.push([provider, model])
      return { reasoning: model === 'm' ? { efforts: efforts('low', 'medium', 'high') } : undefined }
    } },
    on: (event, listener) => listeners.set(event, listener),
    connection: { fetch: { register: route => { routes.set(route.path, route) } } },
  })
  const rpc = async payload => {
    const route = routes.get('/api/auto-reasoning-effort/status')
    assert.deepEqual(route.methods, ['POST'])
    const response = await route.fetch(new Request(`http://localhost${route.path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    }))
    return { ok: response.ok, value: await response.json() }
  }
  const claim = message => listeners.get('agent/inbox/claimed')({ agent, message })
  assert.equal((await rpc({ sessionId: 's' })).value.enabled, true)
  await listeners.get('agent/created')({ agent })
  assert.deepEqual(resolutions, [['p', 'm']])
  claim(input('你好'))
  assert.deepEqual(current, { provider: 'p', model: 'm', reasoningEffort: 'low' })
  assert.deepEqual((await rpc({ sessionId: 's' })).value.last, { reason: 'simple', effort: 'low' })
  claim(input('排查系统并发和竞态'))
  assert.equal(current.reasoningEffort, 'high')
  assert.equal((await rpc({ sessionId: 's', enabled: false })).value.enabled, false)
  assert.equal(current.reasoningEffort, 'medium')
  claim(input('Hello'))
  assert.equal(selected.length, 3)
  assert.equal((await rpc({ sessionId: 's', enabled: 'true' })).ok, false)
  assert.equal((await rpc({ sessionId: 'cold' })).value.enabled, true)
  await rpc({ sessionId: 's', enabled: true })
  current = { provider: 'p', model: 'text-only' }
  claim(input('Hello'))
  assert.equal((await rpc({ sessionId: 's' })).value.last.reason, 'unavailable')
  await listeners.get('agent/created')({ agent })
  claim(input('Hello'))
  assert.equal((await rpc({ sessionId: 's' })).value.last.reason, 'unsupported')
  assert.equal(selected.length, 3)
  listeners.get('dispose')()
})

test('host refreshes cached model capabilities after an in-place settings commit', async () => {
  const listeners = new Map()
  let current = { provider: 'openai', model: 'gpt-6.3-astra', reasoningEffort: 'high' }
  const selected = []
  const agent = { session: {}, model: { current: () => current, select: next => { selected.push(next); current = next } } }
  let reasoning
  let lookups = 0
  const routes = new Map()
  apply({
    agents: { list: () => [agent], get: () => agent },
    sessions: { get: () => undefined },
    llm: { resolveModelInfo: async () => {
      lookups++
      return { reasoning }
    } },
    on: (event, listener, options) => {
      if (event === 'loader/volatile-update') assert.deepEqual(options, { global: true })
      listeners.set(event, listener)
    },
    connection: { fetch: { register: route => { routes.set(route.path, route) } } },
  })
  const rpc = async payload => {
    const route = routes.get('/api/auto-reasoning-effort/status')
      const response = await route.fetch(new Request(`http://localhost${route.path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      }))
      return response.json()
  }
  const claim = message => listeners.get('agent/inbox/claimed')({ agent, message })
  await listeners.get('agent/created')({ agent })
  assert.equal(lookups, 1)
  // Initially the route has no reasoning metadata, as a catalog-unknown model did.
  claim(input('你好'))
  assert.equal((await rpc({ sessionId: 'child' })).last.reason, 'unsupported')
  assert.equal(selected.length, 0)
  // The profile gains reasoningEfforts in place: same adapter, no adapters-updated.
  reasoning = { efforts: efforts('off', 'low', 'medium', 'high', 'xhigh', 'max') }
  assert.equal(typeof listeners.get('loader/volatile-update'), 'function')
  listeners.get('loader/volatile-update')([['providers', 'openai', 'models']])
  // Active agents are re-queried after commit; a cached negative answer must not stick.
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(lookups, 2)
  claim(input('请用一句话解释为什么海水是咸的'))
  assert.equal(current.reasoningEffort, 'medium')
  assert.equal((await rpc({ sessionId: 'child' })).last.effort, 'medium')
  // Warming an already refreshed route does not duplicate the capability query.
  await listeners.get('agent/created')({ agent })
  assert.equal(lookups, 2)
  listeners.get('dispose')()
})

test('client loads through ModuleLoader and registers the model menu option', () => {
  let descriptor
  vm.runInNewContext(fs.readFileSync(require.resolve('../client'), 'utf8'), {
    window: { __ModuleLoader__: { load: value => { descriptor = value } } },
  })
  assert.equal(descriptor.id, 'dsh-auto-reasoning-effort')
  const factory = descriptor.factory(id => { assert.equal(id, 'react'); return {} })
  const locales = []
  factory.apply({ effect: fn => fn(), slots: {
    inject: (slot, fn) => { assert.equal(slot, 'conversation.input.model.options'); fn() },
    register: (options, component) => {
      assert.equal(options.id, 'auto-reasoning-effort')
      assert.equal(typeof component, 'function')
    },
  }, locale: { register: (_ns, id) => locales.push(id), bind: () => {} } })
  assert.deepEqual(locales, ['en', 'zh', 'zh-CN'])
})

test('host independently tunes delegated subagent effort and restores its inherited value on disable', async () => {
  const listeners = new Map()
  const selected = []
  let current = { provider: 'openai', model: 'gpt-6.2-sol', reasoningEffort: 'high' }
  const agent = { session: {}, model: { current: () => current, select: next => { selected.push(next); current = next } } }
  const routes = new Map()
  apply({
    agents: { list: () => [agent], get: id => id === 'child' ? agent : undefined },
    sessions: { get: () => undefined },
    llm: { resolveModelInfo: async () => ({ reasoning: { efforts: efforts('low', 'medium', 'high') } }) },
    on: (event, listener) => listeners.set(event, listener),
    connection: { fetch: { register: route => { routes.set(route.path, route) } } },
  })
  const rpc = async payload => {
    const route = routes.get('/api/auto-reasoning-effort/status')
      const response = await route.fetch(new Request(`http://localhost${route.path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      }))
      return { ok: response.ok, value: await response.json() }
  }
  const inserted = message => listeners.get('agent/inbox/inserted')({ agent, message })
  const claim = message => listeners.get('agent/inbox/claimed')({ agent, message })
  await listeners.get('agent/created')({ agent })
  // A trivial delegated task arrives with the parent's high effort inherited:
  // warm it on insertion, then downgrade before the child's first model call.
  inserted(delegated('你好'))
  claim(delegated('你好'))
  assert.equal(current.reasoningEffort, 'low')
  assert.equal((await rpc({ sessionId: 'child' })).value.last.effort, 'low')
  assert.equal((await rpc({ sessionId: 'child' })).value.last.reason, 'simple')
  // A complex follow-up upgrades it independently.
  claim(delegated('排查系统并发和竞态，并重构迁移方案'))
  assert.equal(current.reasoningEffort, 'high')
  // Runtime notices are neither classified nor allowed to change the selection.
  claim(input('Background subagent worker finished.', 'subagent-settled'))
  assert.equal(current.reasoningEffort, 'high')
  // Disabling restores the inherited baseline (high), not the last automatic pick.
  await rpc({ sessionId: 'child', enabled: false })
  assert.equal(current.reasoningEffort, 'high')
  assert.equal(selected.length, 2)
  listeners.get('dispose')()
})
