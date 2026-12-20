'use strict'

const assert = require('node:assert/strict')
const { AsyncLocalStorage } = require('node:async_hooks')
const { mkdtemp, mkdir, writeFile, readFile, readdir, rm } = require('node:fs/promises')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { test } = require('node:test')
const { connectProvider } = require('../routing.js')

const upstream = 'https://gateway.example'
async function setup(t, baseURL = upstream, check = () => {}) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-relay-routing-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const profile = join(home, 'desktop')
  await mkdir(profile)
  const documentPath = join(profile, 'cordis.patch.yml')
  const homePath = join(home, 'cordis.patch.yml')
  await writeFile(documentPath, '# original profile patch\n')
  await writeFile(homePath, '# original home patch\n')
  const config = { providers: { anthropic: { baseURL, api: 'anthropic-messages', models: ['claude-opus-5-5'] }, other: { baseURL: 'https://other.invalid' } } }
  const entry = { options: { id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config } }
  const edits = []
  const logger = { info() {} }
  const ctx = { get: key => ({ configEditor: {
    entries: () => [entry], documentPath,
    async edit(row, change) {
      check()
      assert.equal(row, entry)
      for (const [dir, content] of [[profile, '# original profile patch\n'], [home, '# original home patch\n']]) {
        const [bak] = (await readdir(dir)).filter(name => name.startsWith('cordis.patch.yml.bak-reasoning-relay-'))
        assert.ok(bak)
        assert.equal(await readFile(join(dir, bak), 'utf8'), content)
      }
      entry.options.config = change(entry.options.config)
      edits.push(entry.options.config)
    },
  }, profileContext: { home } })[key] }
  const run = () => connectProvider(ctx, { port: 18765, upstream, active: () => true }, logger)
  return { home, profile, documentPath, edits, config, run }
}

test('backs up both potential config targets first; changes only matching provider URL once', async t => {
  const { config, edits, run } = await setup(t)
  assert.equal(await run(), 'updated')
  assert.equal(await run(), 'already-local')
  assert.deepEqual(edits, [{ providers: { ...config.providers, anthropic: { ...config.providers.anthropic, baseURL: 'http://127.0.0.1:18765' } } }])
})

test('leaves a different upstream alone and refuses to back up inline credentials', async t => {
  const ignored = await setup(t, 'https://other.invalid')
  assert.equal(await ignored.run(), 'provider-not-matched')
  assert.equal(ignored.edits.length, 0)
  assert.equal((await readdir(ignored.profile)).length, 1)
  const inline = await setup(t)
  await writeFile(inline.documentPath, 'authorization: fixture-only\n')
  await assert.rejects(inline.run(), /Possible inline credentials/)
  assert.equal(inline.edits.length, 0)
  assert.equal((await readdir(inline.profile)).length, 1)
})

test('an HMR-nested edit reports an awaiting state and succeeds in an independent invocation', async t => {
  const transaction = new AsyncLocalStorage()
  const { run } = await setup(t, upstream, () => {
    if (transaction.getStore()) throw new Error('HMR transactions cannot be nested')
  })
  await assert.rejects(transaction.run(true, run), { routingStage: 'awaiting-next-model-call' })
  assert.equal(await run(), 'updated')
})
