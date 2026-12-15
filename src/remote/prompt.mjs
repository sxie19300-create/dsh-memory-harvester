/**
 * Stage 2C — deterministic remote prompt builder + strict output parser.
 *
 * The prompt is built from an ALREADY redacted message (see redact.mjs); this
 * module never sees raw credentials by construction. The parser is the only
 * place model output is trusted, and it trusts very little:
 *   - exactly one balanced JSON object (first one found);
 *   - `candidates` must be an array with at most one entry;
 *   - one entry = `{content: 1..480 chars, ruleKind: preference|remember|decision}`;
 *   - unknown keys are dropped (scope/tags/ids can never come from the model —
 *     the frozen CandidateWriter forces them anyway).
 */

/** Rule kinds the model may return (mirrors extract/rules.mjs). */
export const REMOTE_RULE_KINDS = Object.freeze(['preference', 'remember', 'decision'])
export const MAX_CANDIDATE_CHARS = 480
export const PROMPT_VERSION = 'stage2c-prompt-v1'

export const PARSER_REASONS = Object.freeze([
  'empty-output',
  'no-json',
  'json-parse-failed',
  'invalid-shape',
  'too-many-candidates',
  'invalid-content',
  'invalid-rule-kind',
])

/**
 * Build the deterministic one-message prompt.
 * @param {string} redactedText
 * @returns {string}
 */
export function buildPrompt(redactedText) {
  const text = typeof redactedText === 'string' ? redactedText : ''
  return [
    'You extract durable memory candidates from one user message.',
    'Return ONLY compact JSON: {"candidates":[{"content":"...","ruleKind":"preference|remember|decision"}]}',
    'At most ONE candidate. Use the original wording. If nothing qualifies return {"candidates":[]}.',
    'User message:',
    '<<<',
    text,
    '>>>',
  ].join('\n')
}

/** Whole prompt as the single text block of a one-message conversation. */
/**
 * Find the first balanced `{...}` object in `text`, ignoring braces inside JSON
 * strings and escaped quotes.
 * @param {string} text
 * @returns {string|null}
 */
export function extractFirstJsonObject(text) {
  if (typeof text !== 'string') return null
  const start = text.indexOf('{')
  if (start < 0) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (char === '\\') {
        escaped = true
      } else if (char === '"') {
        inString = false
      }
      continue
    }
    if (char === '"') {
      inString = true
      continue
    }
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return text.slice(start, index + 1)
      if (depth < 0) return null
    }
  }
  return null
}

function failParse(reason, detail) {
  return { ok: false, reason, candidates: [] }
}

/**
 * Parse + validate a model answer.
 * @param {string} output raw model text
 * @returns {{ok:true, candidates:Array<{content:string,ruleKind:string}>}|{ok:false, reason:string, candidates:[]}}
 */
export function parseCandidateOutput(output) {
  if (typeof output !== 'string' || output.trim().length === 0) {
    return failParse('empty-output')
  }
  const json = extractFirstJsonObject(output)
  if (json === null) return failParse('no-json')
  let parsed
  try {
    parsed = JSON.parse(json)
  } catch {
    return failParse('json-parse-failed')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return failParse('invalid-shape')
  }
  const candidates = parsed.candidates
  if (!Array.isArray(candidates)) return failParse('invalid-shape')
  if (candidates.length > 1) return failParse('too-many-candidates')
  if (candidates.length === 0) return { ok: true, candidates: [] }

  const entry = candidates[0]
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return failParse('invalid-shape')
  const content = typeof entry.content === 'string' ? entry.content.trim() : ''
  if (content.length === 0 || content.length > MAX_CANDIDATE_CHARS) {
    return failParse('invalid-content')
  }
  const ruleKind = typeof entry.ruleKind === 'string' ? entry.ruleKind.trim().toLowerCase() : ''
  if (!REMOTE_RULE_KINDS.includes(ruleKind)) return failParse('invalid-rule-kind')
  // Only these two fields survive: scope/tags/ids can never be spoofed by output.
  return { ok: true, candidates: [{ content, ruleKind }] }
}
