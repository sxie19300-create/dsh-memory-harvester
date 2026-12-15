/**
 * Deterministic candidate extraction (Stage 2B, zero model).
 *
 * Input is the Stage 2A pre-clean output: `{ messages: [{seq, time, text}] }`
 * where every message already passed `source.kind === 'user'`. This module adds
 * a second, defensive source-kind check so injected envelopes can never become
 * candidates even if a caller feeds raw messages.
 *
 * Rules are ordered and mutually exclusive per message (at most one candidate
 * per message): remember -> preference -> decision.
 *
 * Identity model (spec §5):
 *   sourceKey    = sha256('dme2b:source:'    + sessionId + ':seq:' + seq + ':rule:' + ruleKind)
 *   candidateKey = sha256('dme2b:candidate:' + sourceKey)
 *   contentDigest= sha256(normalizedContent)
 *
 * Neither key contains the extractor version, a timestamp or the body, so a
 * content rewrite or an extractor bump still maps to the same candidate.
 */
import crypto from 'node:crypto'
import { isNonEmptyString, toFiniteInt } from '../host/contract.mjs'

export const RULE_KINDS = Object.freeze(['remember', 'preference', 'decision'])
/** Per-message content cap (spec §5). */
export const MAX_CANDIDATE_CONTENT_CHARS = 480
export const TRUNCATION_MARK = '…'
export const DEFAULT_MAX_CANDIDATES = 200

const REMEMBER_PATTERNS = Object.freeze([
  /(?:请)?记住[：:\s]*(.+)$/,
  /\bremember(?: that)?[:,]?\s*(.+)$/i,
])

const PREFERENCE_MARKERS = Object.freeze([
  '我习惯',
  '我偏好',
  '我更喜欢',
  '我一般用',
  '我通常用',
  '以后都用',
  '请统一用',
  '请优先用',
  '优先使用',
  '不要用',
  '以后不要',
  '我要求用',
  '统一用',
])

const DECISION_MARKERS = Object.freeze([
  '我们决定',
  '决定：',
  '决定:',
  '最后决定',
  '方案定为',
  '结论是',
  '约定：',
  '约定:',
  '以后统一',
  '拍板',
  '最终选择',
])

/** Sentence delimiters from spec §5 (plus their ASCII forms). */
const SENTENCE_SPLIT_RE = /[。！？!?；;]/
const LIST_BULLET_RE = /^(?:[-*•]|\d{1,3}[.)、])\s+/
const MIN_PREFERENCE_CHARS = 8
const MIN_DECISION_CHARS = 8
const MIN_REMEMBER_CHARS = 4

function sha256(value) {
  return `sha256:${crypto.createHash('sha256').update(String(value), 'utf8').digest('hex')}`
}

/** Collapse whitespace/newlines to single spaces and trim. */
export function flattenText(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/g, ' ').trim()
}

/** Normalized candidate content: flattened, leading list bullets stripped. */
export function normalizeContent(value) {
  let text = flattenText(value)
  // A maximum of two leading bullet layers is enough for ordered/unordered lists.
  for (let round = 0; round < 2; round += 1) {
    const stripped = text.replace(LIST_BULLET_RE, '')
    if (stripped === text) break
    text = stripped.trim()
  }
  return text
}

/** sha256 of the normalized body. */
export function contentDigestOf(content) {
  return sha256(content)
}

/** Stable source identity: session + message seq + rule kind only. */
export function deriveSourceKey({ sessionId, messageSeq, ruleKind }) {
  return sha256(`dme2b:source:${sessionId}:seq:${messageSeq}:rule:${ruleKind}`)
}

/** Stable candidate identity: derived only from sourceKey. */
export function deriveCandidateKey(sourceKey) {
  return sha256(`dme2b:candidate:${sourceKey}`)
}

function sentencesOf(flat) {
  return flat
    .split(SENTENCE_SPLIT_RE)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
}

function matchRemember(flat) {
  for (const pattern of REMEMBER_PATTERNS) {
    const match = pattern.exec(flat)
    if (!match) continue
    const content = normalizeContent(match[1] ?? '')
    if (content.length < MIN_REMEMBER_CHARS) return null
    return { ruleKind: 'remember', content }
  }
  return null
}

function matchMarkerSentence(flat, markers, minChars) {
  for (const sentence of sentencesOf(flat)) {
    const hit = markers.some((marker) => sentence.includes(marker))
    if (!hit) continue
    const content = normalizeContent(sentence)
    if (content.length < minChars) return null
    return content
  }
  return null
}

function matchPreference(flat) {
  const content = matchMarkerSentence(flat, PREFERENCE_MARKERS, MIN_PREFERENCE_CHARS)
  return content === null ? null : { ruleKind: 'preference', content }
}

function matchDecision(flat) {
  const content = matchMarkerSentence(flat, DECISION_MARKERS, MIN_DECISION_CHARS)
  return content === null ? null : { ruleKind: 'decision', content }
}

/** First applicable rule for one message (mutually exclusive). */
export function matchMessage(text) {
  const flat = flattenText(text)
  if (!flat) return null
  return matchRemember(flat) ?? matchPreference(flat) ?? matchDecision(flat)
}

function messagesOf(precleaned) {
  if (Array.isArray(precleaned)) return precleaned
  if (precleaned && Array.isArray(precleaned.messages)) return precleaned.messages
  return []
}

/**
 * Extract at most one candidate per message, dedupe by normalized content and
 * cap the result.
 * @param {{messages?:Array<{seq:number,time:number,text:string,sourceKind?:string}>}|Array<object>} precleaned
 * @param {{sessionId:string, maxCandidates?:number}} options
 * @returns {Array<object>} candidates (never null)
 */
export function extractCandidatesWithStats(precleaned, options = {}) {
  const sessionId = options.sessionId
  if (!isNonEmptyString(sessionId)) {
    throw new TypeError('extractCandidates requires a non-empty sessionId')
  }
  const maxCandidates = toFiniteInt(options.maxCandidates, DEFAULT_MAX_CANDIDATES, { min: 1, max: 1000 })
  const messages = messagesOf(precleaned)

  const candidates = []
  const seenContent = new Set()
  const stats = {
    messages: 0,
    matched: 0,
    deduped: 0,
    skippedNoSeq: 0,
    skippedNonUser: 0,
    capped: 0,
  }
  let lastSeq = -1
  let lastProcessedSeq = -1

  for (const message of messages) {
    if (candidates.length >= maxCandidates) {
      stats.capped += 1
      continue
    }
    if (!message || typeof message !== 'object') continue
    stats.messages += 1
    // Defensive: the 2A pre-clean already guarantees source.kind === 'user'.
    if (message.sourceKind !== undefined && message.sourceKind !== 'user') {
      stats.skippedNonUser += 1
      continue
    }
    const messageSeq = Number.isFinite(message.seq) && message.seq >= 0 ? Math.trunc(message.seq) : null
    if (messageSeq === null) {
      // Without a stable seq the identity model cannot be honoured.
      stats.skippedNoSeq += 1
      continue
    }
    if (messageSeq <= lastSeq) {
      stats.skippedNoSeq += 1
      continue
    }
    lastSeq = messageSeq
    lastProcessedSeq = messageSeq

    const match = matchMessage(message.text)
    if (!match) continue
    stats.matched += 1
    if (seenContent.has(match.content)) {
      stats.deduped += 1
      continue
    }
    seenContent.add(match.content)

    let content = match.content
    let truncated = false
    if (content.length > MAX_CANDIDATE_CONTENT_CHARS) {
      content = `${content.slice(0, MAX_CANDIDATE_CONTENT_CHARS - 1)}${TRUNCATION_MARK}`
      truncated = true
    }
    const contentDigest = contentDigestOf(content)
    const sourceKey = deriveSourceKey({ sessionId, messageSeq, ruleKind: match.ruleKind })
    const candidateKey = deriveCandidateKey(sourceKey)
    candidates.push({
      sessionId,
      messageSeq,
      seq: messageSeq,
      time: Number.isFinite(message.time) ? message.time : 0,
      ruleKind: match.ruleKind,
      content,
      contentLength: content.length,
      truncated,
      sourceKey,
      candidateKey,
      contentDigest,
    })
  }

  return { candidates, stats, lastProcessedSeq }
}

/** Backward-compatible array form; use extractCandidatesWithStats for cap info. */
export function extractCandidates(precleaned, options = {}) {
  return extractCandidatesWithStats(precleaned, options).candidates
}
