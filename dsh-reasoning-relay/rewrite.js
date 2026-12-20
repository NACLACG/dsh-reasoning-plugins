'use strict'

const efforts = new Set(['low', 'medium', 'high', 'xhigh', 'max'])
const managedBetas = new Set([
  'mid-conversation-output-config-2026-07-01',
  'thinking-binding-controls-2026-08-01',
])
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const effortOf = config => isRecord(config) && efforts.has(config.effort) ? config.effort : null

function isMarker(message) {
  if (!isRecord(message) || message.role !== 'system' || !effortOf(message.output_config)) return false
  if (message.content !== '' && !(Array.isArray(message.content) && message.content.length === 0)) return false
  // Only discard the pi-ai synthetic shape, not genuine system messages that may carry other fields.
  return Object.keys(message).length === 3 && Object.keys(message.output_config).length === 1
}

function rewritePayload(payload) {
  const before = effortOf(payload.output_config)
  let after = before
  let removed = 0
  const messages = Array.isArray(payload.messages) ? payload.messages.filter(message => {
    if (!isMarker(message)) return true
    after = message.output_config.effort
    removed++
    return false
  }) : payload.messages
  if (!removed) return { payload, before, after, removed }

  const patched = { ...payload, messages, output_config: { ...payload.output_config, effort: after } }
  if (isRecord(patched.thinking) && Object.hasOwn(patched.thinking, 'block_binding')) {
    const { block_binding: _ignored, ...thinking } = patched.thinking
    patched.thinking = thinking
  }
  if (Array.isArray(patched.betas)) {
    const betas = patched.betas.filter(beta => !managedBetas.has(beta))
    if (betas.length) patched.betas = betas
    else delete patched.betas
  }
  return { payload: patched, before, after, removed }
}

function filterBetaHeader(value) {
  if (value === undefined) return undefined
  const tokens = value.split(',').map(token => token.trim())
  const remaining = tokens.filter(token => !managedBetas.has(token))
  if (remaining.length === tokens.length) return value
  return remaining.filter(Boolean).join(',') || undefined
}

module.exports = { rewritePayload, filterBetaHeader, isRecord }
