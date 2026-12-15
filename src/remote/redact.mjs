/**
 * Stage 2C — local secret scan + redaction (pure, no I/O).
 *
 * Order of defence (spec §0.4): this runs **before** any budget reservation and
 * before any network action. Two classes of finding:
 *
 *   high-confidence credentials  -> the whole message is refused (`blocked:true`);
 *        nothing is reserved, nothing is called, and `text` is `null` so the raw
 *        secret cannot leak into a prompt, a log or the evidence file. Only
 *        category names + counts are reported.
 *   medium PII (home path/email) -> replaced with `<HOME>` / `<EMAIL>`, the
 *        redacted text is what gets sent.
 *
 * The scan is deterministic (no heuristics beyond the documented patterns) and
 * never writes anywhere. `redactMessage` output never contains the matched
 * secret material.
 */

/** High-confidence credential categories: a hit refuses the message. */
export const SECRET_CATEGORIES = Object.freeze([
  'private-key-block',
  'openai-key',
  'github-token',
  'aws-access-key',
  'bearer-token',
  'credential-assignment',
])

/** Medium PII categories: replaced, not refused. */
export const PII_CATEGORIES = Object.freeze(['home-path', 'email'])

export const HOME_PLACEHOLDER = '<HOME>'
export const EMAIL_PLACEHOLDER = '<EMAIL>'

/**
 * High-confidence patterns. Each must never be logged with its match: only the
 * category name and the hit count leave this module.
 */
const SECRET_PATTERNS = Object.freeze([
  // PEM private key header (any algorithm, RSA/EC/OPENSSH/PGP/...).
  { category: 'private-key-block', re: /-----BEGIN (?:[A-Z0-9]+ )*(?:PRIVATE KEY BLOCK|PRIVATE KEY)-----/g },
  // OpenAI / DeepSeek style API keys.
  { category: 'openai-key', re: /\bsk-[A-Za-z0-9_-]{16,}\b/g },
  // GitHub tokens (classic + fine grained prefixes).
  { category: 'github-token', re: /(?:github_pat_[A-Za-z0-9_]{20,}|\bgh[pousr]_[A-Za-z0-9]{20,}\b)/g },
  // AWS access key id (AKIA permanent, ASIA temporary).
  { category: 'aws-access-key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  // `Authorization: Bearer <token>`
  { category: 'bearer-token', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi },
  // `password = "..."` / `api_key: ...` style assignments.
  {
    category: 'credential-assignment',
    re: /(?:^|[^A-Za-z0-9])(?:[A-Za-z0-9]+[_-])*(?:password|passwd|pwd|passphrase|secret|client[_-]?secret|api[_-]?key|apikey|access[ _-]?token|auth[ _-]?token|refresh[ _-]?token|token)\b\s*[:=]\s*(?:"[^"\n]{6,}"|'[^'\n]{6,}'|[^\s'",;]{6,})/gi,
  },
])

/** Home directory prefixes: Windows `C:\Users\<user>`, macOS `/Users/<user>`, Linux `/home/<user>`. */
const HOME_PATH_RE = /(?:[A-Za-z]:[\\/]+Users[\\/]+|\/Users\/|\/home\/)[^\s\\/]+/g
/** Pragmatic e-mail pattern (enough to keep an address out of the prompt). */
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+/g

function countMatches(re, text) {
  // `re` is global; reset lastIndex defensively so repeated calls are stable.
  re.lastIndex = 0
  let count = 0
  while (re.exec(text) !== null) {
    count += 1
    if (count > 1000) break
    if (re.lastIndex === 0) break
  }
  re.lastIndex = 0
  return count
}

/**
 * Scan a text for high-confidence credentials.
 * @param {string} text
 * @returns {{blocked:boolean, categories:Array<{category:string,count:number}>}}
 *          category names + counts only (never the matched material)
 */
export function scanSecrets(text) {
  const input = typeof text === 'string' ? text : ''
  const categories = []
  for (const { category, re } of SECRET_PATTERNS) {
    const count = countMatches(re, input)
    if (count > 0) categories.push({ category, count })
  }
  return { blocked: categories.length > 0, categories }
}

/**
 * Replace medium PII with placeholders.
 * @param {string} text
 * @returns {{text:string, replacements:{home:number,email:number}, piiCategories:string[]}}
 */
export function redactPii(text) {
  const input = typeof text === 'string' ? text : ''
  const home = countMatches(HOME_PATH_RE, input)
  let output = input.replace(HOME_PATH_RE, HOME_PLACEHOLDER)
  const email = countMatches(EMAIL_RE, output)
  output = output.replace(EMAIL_RE, EMAIL_PLACEHOLDER)
  const piiCategories = []
  if (home > 0) piiCategories.push('home-path')
  if (email > 0) piiCategories.push('email')
  return { text: output, replacements: { home, email }, piiCategories }
}

/**
 * Full per-message redaction decision.
 *
 * @param {string} text
 * @returns {{
 *   blocked: boolean,
 *   text: string|null,
 *   blockCategories: Array<{category:string,count:number}>,
 *   redacted: boolean,
 *   piiCategories: string[],
 *   replacements: {home:number,email:number},
 *   scannedChars: number
 * }}
 * `text` is `null` whenever the message is blocked, so a caller that ignores
 * `blocked` still cannot send the secret by accident.
 */
export function redactMessage(text) {
  const input = typeof text === 'string' ? text : ''
  const scan = scanSecrets(input)
  if (scan.blocked) {
    return {
      blocked: true,
      text: null,
      blockCategories: scan.categories,
      redacted: false,
      piiCategories: [],
      replacements: { home: 0, email: 0 },
      scannedChars: input.length,
    }
  }
  const pii = redactPii(input)
  return {
    blocked: false,
    text: pii.text,
    blockCategories: [],
    redacted: pii.piiCategories.length > 0,
    piiCategories: pii.piiCategories,
    replacements: pii.replacements,
    scannedChars: input.length,
  }
}

/**
 * Evidence-safe summary of a redaction result: category names + counts only.
 * @param {ReturnType<typeof redactMessage>} result
 */
export function redactionSummary(result) {
  return {
    blocked: Boolean(result && result.blocked),
    redacted: Boolean(result && result.redacted),
    blockCategories: (result && result.blockCategories ? result.blockCategories : []).map((hit) => ({
      category: hit.category,
      count: hit.count,
    })),
    piiCategories: [...((result && result.piiCategories) ?? [])],
  }
}
