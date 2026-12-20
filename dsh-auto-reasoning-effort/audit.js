'use strict'

// Local verification only. This module deliberately knows nothing about a
// gateway's private admin API: a matching local dispatch is evidence about what
// DSH sent, never proof of what the provider displayed or actually computed.
const PROBE_PURPOSE = 'auto-reasoning-effort-probe'
const PROBE_PROMPT = 'Reply with exactly: OK'
const PROBE_MAX_TOKENS = 512
const MAX_PROBE_EFFORTS = 7
const HISTORY_LIMIT = 64

const WIRE = new Map([
  ['off', 'none'], ['none', 'none'], ['minimal', 'minimal'], ['low', 'low'],
  ['medium', 'medium'], ['high', 'high'], ['xhigh', 'xhigh'], ['max', 'max'],
])
const WIRE_VALUES = new Set(WIRE.values())
const TOKEN = /^[A-Za-z0-9._:-]{1,128}$/
const CODE = /^[A-Za-z0-9_.:-]{1,96}$/

function wireEffort(effort) {
  return typeof effort === 'string' ? WIRE.get(effort.toLowerCase()) : undefined
}

function errorCode(error) {
  const code = error && typeof error.code === 'string' && CODE.test(error.code) ? error.code : undefined
  const status = error && Number.isInteger(error.status) && error.status >= 100 && error.status <= 599 ? error.status : undefined
  return { ...(code ? { code } : {}), ...(status ? { status } : {}) }
}

function finishOf(chunk) {
  if (chunk?.type !== 'finish' || !chunk.reason || typeof chunk.reason !== 'object') return undefined
  const kind = ['stop', 'tool-calls', 'max-tokens', 'aborted', 'error'].includes(chunk.reason.kind) ? chunk.reason.kind : 'unknown'
  return { kind, ...(chunk.reason.failure ? errorCode(chunk.reason.failure) : {}) }
}

function reasoningTokensOf(usage) {
  const value = usage?.reasoningTokens
  return Number.isInteger(value) && value >= 0 ? value : undefined
}

// The relay exposes only a whitelist. Re-project that whitelist here so a
// changed or unrelated local service cannot inject prompt text into reports.
function normalizeObservation(raw) {
  if (!raw || typeof raw !== 'object' || raw.path !== '/v1/responses') return null
  const seq = Number.isSafeInteger(raw.seq) && raw.seq > 0 ? raw.seq : null
  const at = typeof raw.at === 'string' && !Number.isNaN(Date.parse(raw.at)) && raw.at.length <= 40 ? raw.at : null
  if (!seq || !at) return null
  const effort = value => typeof value === 'string' && WIRE_VALUES.has(value) ? value : null
  return {
    seq, at, path: '/v1/responses',
    model: typeof raw.model === 'string' && raw.model.length <= 96 ? raw.model : null,
    before: effort(raw.before), after: effort(raw.after),
    reasoningPresent: raw.reasoningPresent === true,
    removed: raw.removed === 0 ? 0 : null,
    status: Number.isInteger(raw.status) && raw.status >= 100 && raw.status <= 599 ? raw.status : null,
    upstreamAt: typeof raw.upstreamAt === 'string' && !Number.isNaN(Date.parse(raw.upstreamAt)) && raw.upstreamAt.length <= 40 ? raw.upstreamAt : null,
    requestId: typeof raw.requestId === 'string' && TOKEN.test(raw.requestId) ? raw.requestId : null,
  }
}

// `before` and `after` are relay status snapshots. Matching uses the relay's
// monotonic request sequence, not timestamps or whichever request happens to
// be last when the stream finishes. A concurrent request for the same model
// makes the wire observation ambiguous; it is never reported as a mismatch.
function wireEvidence({ before, after, model, dispatchedEffort }) {
  const expected = wireEffort(dispatchedEffort)
  if (!expected) return { status: 'not-comparable', expected: null, reason: 'unknown-effort-id' }
  if (!before?.available || !after?.available) return { status: 'unobserved', expected, reason: 'relay-unavailable' }
  if (!Number.isSafeInteger(before.responsesCount) || !Number.isSafeInteger(after.responsesCount)) {
    return { status: 'unobserved', expected, reason: 'relay-history-unavailable' }
  }
  if (after.responsesCount < before.responsesCount) return { status: 'unobserved', expected, reason: 'relay-restarted' }
  const observed = Array.isArray(after.recentResponses) ? after.recentResponses.map(normalizeObservation).filter(Boolean) : []
  const advanced = after.responsesCount - before.responsesCount
  // If part of the new interval was evicted from the bounded relay history,
  // a surviving look-alike cannot be attributed to this call with confidence.
  if (advanced > observed.length) return { status: 'unobserved', expected, reason: 'relay-history-overflow' }
  const candidates = observed.filter(item => item.seq > before.responsesCount && item.seq <= after.responsesCount && item.model === model)
  if (candidates.length > 1) return { status: 'ambiguous', expected, reason: 'multiple-matching-requests', candidates: candidates.length }
  if (candidates.length === 0) {
    return { status: 'unobserved', expected, reason: 'no-matching-request' }
  }
  const item = candidates[0]
  if (item.status === null) return { status: 'unobserved', expected, reason: 'response-headers-missing' }
  const base = {
    expected, actual: item.after, requestId: item.requestId, httpStatus: item.status,
    observedAt: item.at, upstreamAt: item.upstreamAt, seq: item.seq,
  }
  if (item.after !== expected) {
    return { ...base, status: 'mismatch', reason: item.reasoningPresent ? 'different-wire-effort' : 'wire-effort-absent' }
  }
  return { ...base, status: 'matched' }
}

function compareSelection(expectedEffort, dispatchedEffort) {
  if (typeof expectedEffort !== 'string' || !expectedEffort) return { status: 'not-checked' }
  if (typeof dispatchedEffort !== 'string' || !dispatchedEffort) {
    return { status: 'mismatch', expected: expectedEffort, actual: null, reason: 'effort-omitted' }
  }
  if (expectedEffort.toLowerCase() === dispatchedEffort.toLowerCase()) {
    return { status: 'matched', expected: expectedEffort, actual: dispatchedEffort }
  }
  return { status: 'mismatch', expected: expectedEffort, actual: dispatchedEffort, reason: 'different-dispatch-effort' }
}

function localVerdict({ selection, wire, failed = false }) {
  if (selection.status === 'mismatch' || wire.status === 'mismatch') return 'mismatch'
  if (failed) return 'inconclusive'
  if (selection.status === 'matched' && wire.status === 'matched') return 'matched-locally'
  if (selection.status === 'matched') return 'dispatch-only'
  if (wire.status === 'matched') return 'wire-only'
  return 'unobserved'
}

const BACKEND_CHECK = Object.freeze({
  status: 'not-checked',
  reason: 'gateway-not-integrated',
  action: 'Compare the requestId and effort in the upstream provider dashboard. reasoningTokens is supporting usage only, not proof of the applied effort.',
})

module.exports = {
  PROBE_PURPOSE, PROBE_PROMPT, PROBE_MAX_TOKENS, MAX_PROBE_EFFORTS, HISTORY_LIMIT,
  wireEffort, errorCode, finishOf, reasoningTokensOf, normalizeObservation,
  wireEvidence, compareSelection, localVerdict, BACKEND_CHECK,
}
