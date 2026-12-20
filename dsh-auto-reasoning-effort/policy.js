'use strict'

const LOW = /^(?:你好|您好|嗨|哈喽|谢谢(?:你)?|多谢|再见|hi|hello|hey|thanks|thank you|bye)[\p{P}\p{Z}\s]*$/iu
const HARD = /调试|排查|定位.{0,8}(?:问题|原因)|根因|架构|重构|迁移|权衡|证明|并发|竞态|推导|设计方案|多步|优化.{0,8}(?:性能|内存)|debug|root cause|refactor|migration|architect|trade[- ]?offs?|race condition|prove|concurren|multi[- ]?step|stack trace/iu
const SIMPLE = /^(?:翻译(?:一下|成.{1,12})?[：:\s]|总结(?:一下)?[：:\s]|改写[：:\s]|什么是.{1,22}[？?]?$|translate[:\s]|summari[sz]e[:\s]|what (?:is|does) .{1,56}[?]?$)/iu
const effortRank = new Map(Object.entries({ none: 0, minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, max: 6 }))
// Both human prompts and Agent-authored delegated tasks are inputs that deserve
// an effort decision. Runtime notices (subagent-settled, tool results, etc.) are not.
const TASK_SOURCES = new Set(['user', 'agent-message'])
// createAgentMessage wraps the sender's blocks in this attribution prefix, and
// parent-delivered children get this fixed operational guidance appended. Strip
// both before classifying so the wrapper cannot turn a greeting into a "long"
// request or change its complexity category.
const RELAY_PREFIX = /^Agent [^\n]{1,200}? sent a message: /
const DELIVERY_GUIDANCE = 'Your final answer is delivered automatically if your '
  + 'parent is still online. Include the result and relevant evidence in that answer; the parent does not '
  + 'receive your full transcript, tool output, or reasoning. If your last action is a message to your '
  + 'parent, the completion notice omits your final answer; include the result and relevant evidence in that message.'

function isTaskMessage(message) {
  return TASK_SOURCES.has(message?.source?.kind)
}

function classify(message) {
  if (!isTaskMessage(message)) return undefined
  const content = message.content ?? []
  let text = content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
  if (content.some(block => block.type === 'file' || block.type === 'image')) return { target: 4, reason: 'attachment' }
  if (message.source.kind === 'agent-message') {
    text = text.replace(RELAY_PREFIX, '')
    if (text.endsWith(DELIVERY_GUIDANCE)) text = text.slice(0, -DELIVERY_GUIDANCE.length)
    text = text.trim()
  }
  if (!text) return undefined
  if (HARD.test(text) || /```/.test(text) || text.length > 1000 || text.split('\n').filter(line => /^\s*(?:[-*]|\d+[.)、])\s/.test(line)).length >= 3) {
    return { target: 4, reason: 'complex' }
  }
  if (LOW.test(text) || (text.length <= 140 && SIMPLE.test(text))) return { target: 2, reason: 'simple' }
  return { target: 3, reason: 'ordinary' }
}

function selectEffort(reasoning, target) {
  if (!reasoning?.efforts?.length) return undefined
  const ranked = reasoning.efforts.map(option => ({ option, rank: effortRank.get(option.id.toLowerCase()) }))
    .filter(value => value.rank !== undefined)
    .sort((a, b) => Math.abs(a.rank - target) - Math.abs(b.rank - target) || a.rank - b.rank)
  if (ranked.length) return ranked[0].option
  return reasoning.efforts.find(option => option.id === reasoning.defaultEffort)
    ?? (reasoning.efforts.length === 1 ? reasoning.efforts[0] : undefined)
}

module.exports = { classify, selectEffort, isTaskMessage }
