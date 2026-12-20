'use strict'

const { readFile, writeFile } = require('node:fs/promises')
const { join } = require('node:path')
const { randomUUID } = require('node:crypto')

const entryId = 'llm-pi-ai'
const entryName = '@deepseek-ai/dsh-llm-pi-ai'

function normalized(value) {
  if (typeof value !== 'string') return undefined
  try { return new URL(value).href.replace(/\/$/, '') } catch { return undefined }
}

function editFailure(error) {
  const message = String(error?.message ?? '')
  if (message === 'HMR transactions cannot be nested') return 'awaiting-next-model-call'
  if (/overridden by a home patch/.test(message)) return 'config-edit-overridden'
  if (/configuration entry.*(changed|no longer)/i.test(message)) return 'config-entry-changed'
  if (/configuration plugin is no longer active/i.test(message)) return 'config-plugin-inactive'
  if (/Anthropic route changed during setup/.test(message)) return 'provider-changed'
  if (/could not be cloned|cannot clone/i.test(message) || error?.name === 'DataCloneError') return 'config-edit-clone-failed'
  if (/did not activate|failed to apply/i.test(message)) return 'config-edit-activation-failed'
  if (/lock/i.test(message)) return 'config-edit-lock-failed'
  if (['EPERM', 'EACCES'].includes(error?.code)) return 'config-edit-access-denied'
  if (error?.name === 'ValidationError' || /Invalid configuration|Expected.*but got/i.test(message)) return 'config-edit-invalid'
  return 'config-edit-failed'
}

async function backup(path, suffix, optional = false) {
  let data
  try { data = await readFile(path) } catch (error) {
    if (optional && error.code === 'ENOENT') return undefined
    throw error
  }
  // Auto-route only when this is a non-secret patch. Never inspect .env or credentials stores.
  if (/^[\t ]*["']?(?:api[-_]?key|x-api-key|authorization|(?:access|auth)[-_]?token|password)["']?[\t ]*:[\t ]*[^\s#\r\n]|\b(?:sk-[\w-]{10,}|Bearer[\t ]+[\w.-]{10,})/im.test(data.toString('utf8'))) {
    throw new Error('Possible inline credentials in patch')
  }
  const destination = `${path}.bak-reasoning-relay-${suffix}`
  await writeFile(destination, data, { flag: 'wx', mode: 0o600 })
  return destination
}

async function connectProvider(ctx, { port, upstream = 'https://gateway.example', active }, logger) {
  const editor = ctx.get('configEditor')
  const home = ctx.get('profileContext')?.home
  const entry = editor?.entries().find(row => row.options?.id === entryId && row.options?.name === entryName)
  if (!editor) return 'config-editor-unavailable'
  if (!home || !editor.documentPath) return 'profile-path-unavailable'
  if (!entry) return 'provider-row-unavailable'
  const local = `http://127.0.0.1:${port}`
  const original = normalized(upstream)
  const provider = entry.options.config?.providers?.anthropic
  if (normalized(provider?.baseURL) === local) return 'already-local'
  if (!original || normalized(provider?.baseURL) !== original ||
      (provider.api !== undefined && provider.api !== 'anthropic-messages')) return 'provider-not-matched'

  if (!active()) return 'inactive'
  const suffix = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`
  // ConfigEditor may choose the home patch if it owns the effective override.
  const homePatch = join(home, 'cordis.patch.yml')
  try {
    if (homePatch !== editor.documentPath) {
      const homeBackup = await backup(homePatch, suffix, true)
      if (homeBackup) logger.info('Backed up DSH home patch: %s', homeBackup)
    }
    const profileBackup = await backup(editor.documentPath, suffix)
    logger.info('Backed up DSH profile patch: %s', profileBackup)
  } catch (error) {
    error.routingStage = 'backup-failed'
    throw error
  }
  if (!active()) return 'inactive'
  try {
    await editor.edit(entry, current => {
      const anth = current.providers?.anthropic
      if (!active() || normalized(anth?.baseURL) !== original ||
          (anth.api !== undefined && anth.api !== 'anthropic-messages')) throw new Error('Anthropic route changed during setup')
      return { ...current, providers: { ...current.providers, anthropic: { ...anth, baseURL: local } } }
    })
  } catch (error) {
    error.routingStage = editFailure(error)
    throw error
  }
  logger.info('Anthropic provider now uses %s', local)
  return 'updated'
}

module.exports = { connectProvider }
