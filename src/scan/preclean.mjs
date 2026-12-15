/**
 * Deterministic pre-clean of folded human user messages (Stage 2A).
 *
 * Hard lock: only `source.kind === 'user'` messages (already filtered by fold,
 * asserted again here). No model, no heuristics beyond the documented drops.
 */
import { toFiniteInt } from '../host/contract.mjs'

const SYSTEM_REMINDER_RE = /^<system-reminder(?=[\s>/])/i

function normalizeText(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/\r\n?/g, '\n').trim()
}

/**
 * @param {{userMessages?: Array<{seq:number,time:number,text:string,sourceKind:string}>}} folded
 * @param {{maxMessageChars?:number, maxSessionChars?:number}} [options]
 * @returns {{text:string, messages:Array<object>, stats:object}}
 */
export function preclean(folded, options = {}) {
  const maxMessageChars = toFiniteInt(options.maxMessageChars, 2000, { min: 1 })
  const maxSessionChars = toFiniteInt(options.maxSessionChars, 8000, { min: 1 })
  const source = folded && Array.isArray(folded.userMessages) ? folded.userMessages : []

  const stats = {
    rawUserMessages: source.length,
    kept: 0,
    droppedBySource: 0,
    droppedEmpty: 0,
    droppedDuplicate: 0,
    droppedSystemReminder: 0,
    truncatedMessages: 0,
  }
  const messages = []
  let used = 0
  let lastAcceptedText = null

  for (const raw of source) {
    // Hard lock: never let non-human content through (double assertion).
    if (!raw || raw.sourceKind !== 'user') {
      stats.droppedBySource += 1
      continue
    }
    const normalized = normalizeText(raw.text)
    if (!normalized) {
      stats.droppedEmpty += 1
      continue
    }
    if (SYSTEM_REMINDER_RE.test(normalized)) {
      stats.droppedSystemReminder += 1
      continue
    }
    if (lastAcceptedText !== null && lastAcceptedText === normalized) {
      stats.droppedDuplicate += 1
      continue
    }
    lastAcceptedText = normalized

    let truncated = false
    let text = normalized
    if (text.length > maxMessageChars) {
      text = text.slice(0, maxMessageChars)
      truncated = true
    }

    const separator = messages.length > 0 ? 1 : 0
    const remaining = maxSessionChars - used - separator
    if (remaining <= 0) {
      // No room left for this (non-empty) message: it is truncated away.
      stats.truncatedMessages += 1
      continue
    }
    if (text.length > remaining) {
      text = text.slice(0, remaining)
      truncated = true
    }
    if (!text) {
      stats.truncatedMessages += 1
      continue
    }
    if (truncated) stats.truncatedMessages += 1

    messages.push({
      index: messages.length,
      seq: Number.isFinite(raw.seq) ? raw.seq : -1,
      time: Number.isFinite(raw.time) ? raw.time : 0,
      text,
      truncated,
    })
    used += separator + text.length
  }

  stats.kept = messages.length
  const text = messages.map((message) => message.text).join('\n')
  return { text, messages, stats }
}
