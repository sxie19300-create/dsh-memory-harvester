#!/usr/bin/env node
/**
 * Stage 3 — read-only legacy-memory migration converter (TEMPLATE MODE).
 *
 * The old plugin export format has never been inspected (Stage 3 is not allowed to read
 * production memory), so this converter is deliberately *contract driven*: every field it
 * accepts, every enum value and every numeric scale comes from
 * `migration/legacy-contract.v1.json`. When the input disagrees with the contract it fails
 * closed (exit 2) with an exact list of missing fields / contract assumptions, and never
 * guesses, coerces or silently drops a record.
 *
 * Hard guarantees
 *  - Read-only source: the source file is only ever opened for reading, sha256 is taken
 *    before and after the run, and any change aborts the run (exit 4).
 *  - Protected paths: any source/out/contract path inside the user's DSH profile directory
 *    is refused *lexically* (exit 3) before it is opened, stat'ed or listed. No override.
 *  - Zero egress: no network module or call anywhere (audited by tools/stage3/source-guard.mjs).
 *  - Zero DSH coupling: plain Node ESM + the local pure redaction helper; no DSH package,
 *    no memory-provider import, no Cordis host.
 *  - Dry-run by default: nothing is written unless `--write --out <dir>` is given.
 *  - No raw secret/PII: bodies are masked before they reach any artifact; reports carry ids,
 *    dispositions, counts and content sha256 only. Absolute paths in diagnostics are
 *    home-masked.
 *  - Deterministic: every timestamp comes from `--now`; two dry-runs are byte-identical.
 *  - Atomic writes: artifacts are written to a temporary sibling and then renamed.
 *
 * Exit codes: 0 ok · 2 contract/input invalid or missing fields · 3 policy refusal
 * (protected source/out path) · 4 I/O or source-changed failure · 5 internal error.
 *
 * Pure helpers are exported so tests and tools/stage3 can drive the converter in-process
 * (no child process, no pipes, no shell).
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { scanSecrets, redactPii } from '../src/remote/redact.mjs'

// ---------------------------------------------------------------------------
// 1. Constants
// ---------------------------------------------------------------------------

export const CONVERTER_VERSION = '1.0.0'

export const EXIT = Object.freeze({ OK: 0, CONTRACT: 2, POLICY: 3, IO: 4, INTERNAL: 5 })

/** Every record gets exactly one of these dispositions; order of evaluation is fixed. */
export const DISPOSITIONS = Object.freeze([
  'rejected-invalid-shape',
  'excluded-deleted',
  'excluded-superseded',
  'excluded-retired',
  'excluded-expired',
  'excluded-empty',
  'excluded-duplicate',
  'rejected-unknown-scope',
  'rejected-unknown-kind',
  'kept',
])

export const KEPT = 'kept'

/** Legacy values that may only ever mean "not current" (never a silent keep). */
const DELETION_STATUS_KEYS = Object.freeze(['deleted', 'removed'])
/** Explicit deletion markers accepted regardless of contract status enum. */
const DELETION_MARKER_FIELDS = Object.freeze(['deletedAt', 'deleted', 'tombstone'])

/** Target vocabulary (the installed DSH memory provider, 0.60.2). */
export const TARGET_KINDS = Object.freeze([
  'fact',
  'decision',
  'preference',
  'procedure',
  'note',
  'rule',
  'state',
])
/** Kinds that may be promoted to a formal scope without human review. */
export const PROMOTABLE_KINDS = Object.freeze(['fact', 'decision', 'preference', 'procedure'])
/** Legacy scopes the converter understands. Everything else is rejected, not guessed. */
export const KNOWN_LEGACY_SCOPES = Object.freeze(['global', 'workspace'])
/** Conservative landing scope for anything not auto-promoted. */
export const INBOX_SCOPE = 'harvest-inbox'

const SECRET_PLACEHOLDER = '<REDACTED:SECRET>'
const HOME_PLACEHOLDER = '<HOME>'
const EMAIL_PLACEHOLDER = '<EMAIL>'

const MAX_BUNDLE_RECORDS = 5000
const MAX_CONTENT_CHARS = 4000 // target provider `limits.maxRecordChars` default
const MAX_TAGS = 16
const MAX_TAG_CHARS = 64
const REPORT_REASON_CHARS = 120

/** Contract type names the validator understands. */
const CONTRACT_TYPE_NAMES = Object.freeze(['string', 'number', 'array', 'boolean'])

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const DEFAULT_CONTRACT_PATH = path.join(HERE, 'legacy-contract.v1.json')

/** Byte-identical serialization used for both hashing and writing. */
export function serializeJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`
}

// ---------------------------------------------------------------------------
// 2. Errors
// ---------------------------------------------------------------------------

class CliError extends Error {
  constructor(exitCode, code, message) {
    super(message)
    this.name = 'CliError'
    this.exitCode = exitCode
    this.code = code
  }
}

const contractError = (code, message) => new CliError(EXIT.CONTRACT, code, message)
const policyError = (code, message) => new CliError(EXIT.POLICY, code, message)
const ioError = (code, message) => new CliError(EXIT.IO, code, message)

/** Home-mask a diagnostic string so absolute local paths never reach logs/artifacts. */
export function sanitizeMessage(value) {
  try {
    return redactPii(String(value)).text
  } catch {
    return String(value)
  }
}

// ---------------------------------------------------------------------------
// 3. Path policy — protected (production) locations
// ---------------------------------------------------------------------------

/**
 * The protected root is the DSH home (`<home>/.dsh`). The spec requires refusing the
 * `<home>/.dsh/memory` subtree; refusing the whole `.dsh` tree is a strict superset and
 * avoids reasoning about which sub-directory holds a live database.
 *
 * NOTE: the root is *derived* at runtime; no local machine path is hardcoded anywhere in
 * this package (audited by tools/stage3/source-guard.mjs).
 */
export function protectedRoots() {
  const roots = new Set()
  const add = (base) => {
    if (typeof base === 'string' && base.trim() !== '') roots.add(path.join(path.resolve(base), '.dsh'))
  }
  add(safeRealpath(os.homedir()) ?? os.homedir())
  if (process.env.USERPROFILE) add(safeRealpath(process.env.USERPROFILE) ?? process.env.USERPROFILE)
  if (process.env.HOME) add(safeRealpath(process.env.HOME) ?? process.env.HOME)
  // An explicit DSH home override (same variable the host honours) is protected as a whole.
  if (process.env.DSH_HOME && process.env.DSH_HOME.trim() !== '') {
    roots.add(path.resolve(safeRealpath(process.env.DSH_HOME) ?? process.env.DSH_HOME))
  }
  return [...roots]
}

function safeRealpath(target) {
  try {
    return fs.realpathSync.native(target)
  } catch {
    return null
  }
}

/** Windows/POSIX-insensitive normalized form used only for prefix comparison. */
function pathKey(value) {
  let key = path.resolve(value)
  key = key.replace(/[\\/]+$/, '')
  if (process.platform === 'win32') key = key.toLowerCase()
  return key
}

/** True when `candidate` is `parent` or lives underneath it. */
export function isUnderPath(candidate, parent) {
  const child = pathKey(candidate)
  const base = pathKey(parent)
  if (child === base) return true
  return child.startsWith(base + path.sep) || child.startsWith(base + '/') || child.startsWith(base + '\\')
}

/**
 * Refuse paths inside the protected tree. The lexical check runs first and returns before
 * any filesystem call, so a protected path is never opened, stat'ed or listed.
 */
export function assertSafePath(candidate, role) {
  const lexical = path.resolve(candidate)
  for (const root of protectedRoots()) {
    if (isUnderPath(lexical, root)) {
      throw policyError(
        'PROTECTED_PATH',
        `${role} path is inside the protected DSH profile directory; refusing to touch it`,
      )
    }
  }
  // Defence in depth: resolve symlinks/junctions *only* for paths that already passed the
  // lexical check (resolving a protected path would itself be a forbidden touch).
  const real = safeRealpath(lexical)
  if (real !== null) {
    for (const root of protectedRoots()) {
      if (isUnderPath(real, root)) {
        throw policyError('PROTECTED_PATH', `${role} path resolves into the protected DSH profile directory`)
      }
    }
  }
  return real === null ? lexical : real
}

// ---------------------------------------------------------------------------
// 4. Contract loading + structural validation
// ---------------------------------------------------------------------------

/** Structural validation of the contract itself (not of the input). */
export function validateContract(value) {
  const missingFields = []
  const errors = []
  const miss = (fieldPath) => {
    if (!missingFields.includes(fieldPath)) missingFields.push(fieldPath)
  }
  const bad = (fieldPath, message) => errors.push({ field: fieldPath, message })

  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, missingFields: ['<contract>'], errors: [{ field: '<contract>', message: 'contract must be a JSON object' }] }
  }

  // --- header ---
  if (typeof value.contract !== 'string' || value.contract.trim() === '') miss('contract')
  if (value.contractVersion !== 1) {
    miss('contractVersion')
    bad('contractVersion', `expected 1, got ${JSON.stringify(value.contractVersion)}`)
  }
  if (typeof value.verified !== 'boolean') {
    miss('verified')
    bad('verified', `expected boolean, got ${typeof value.verified}`)
  }

  // --- top level ---
  const top = value.topLevel
  if (top === null || typeof top !== 'object' || Array.isArray(top)) {
    miss('topLevel')
  } else {
    if (!Array.isArray(top.required)) miss('topLevel.required')
    else {
      for (const key of ['version', 'records']) {
        if (!top.required.includes(key)) miss(`topLevel.required.${key}`)
      }
      if (!top.required.every((key) => typeof key === 'string' && key !== '')) {
        bad('topLevel.required', 'required entries must be non-empty strings')
      }
    }
    if (!Array.isArray(top.optional)) miss('topLevel.optional')
    else if (!top.optional.every((key) => typeof key === 'string' && key !== '')) {
      bad('topLevel.optional', 'optional entries must be non-empty strings')
    }
    if (typeof top.recordsKey !== 'string' || top.recordsKey === '') miss('topLevel.recordsKey')
    if (typeof top.versionValue !== 'number' || !Number.isFinite(top.versionValue)) miss('topLevel.versionValue')
  }

  // --- record ---
  const rec = value.record
  const requiredFields = []
  if (rec === null || typeof rec !== 'object' || Array.isArray(rec)) {
    miss('record')
  } else {
    if (!Array.isArray(rec.required)) miss('record.required')
    else {
      requiredFields.push(...rec.required)
      for (const key of ['id', 'kind', 'text', 'scope', 'status', 'createdAt']) {
        if (!rec.required.includes(key)) miss(`record.required.${key}`)
      }
      if (!rec.required.every((key) => typeof key === 'string' && key !== '')) {
        bad('record.required', 'required entries must be non-empty strings')
      }
    }
    if (!Array.isArray(rec.optional)) miss('record.optional')
    else if (!rec.optional.every((key) => typeof key === 'string' && key !== '')) {
      bad('record.optional', 'optional entries must be non-empty strings')
    }
    if (rec.requiredWhen === null || typeof rec.requiredWhen !== 'object' || Array.isArray(rec.requiredWhen)) {
      miss('record.requiredWhen')
    } else {
      for (const [field, condition] of Object.entries(rec.requiredWhen)) {
        if (condition === null || typeof condition !== 'object') miss(`record.requiredWhen.${field}`)
        else {
          if (typeof condition.field !== 'string' || condition.field === '') miss(`record.requiredWhen.${field}.field`)
          if (typeof condition.equals !== 'string') miss(`record.requiredWhen.${field}.equals`)
        }
      }
    }
    if (rec.types === null || typeof rec.types !== 'object' || Array.isArray(rec.types)) {
      miss('record.types')
    } else {
      for (const field of requiredFields) {
        if (!(field in rec.types)) miss(`record.types.${field}`)
      }
      for (const [field, typeName] of Object.entries(rec.types)) {
        if (!CONTRACT_TYPE_NAMES.includes(typeName)) {
          miss(`record.types.${field}`)
          bad(`record.types.${field}`, `unknown type "${typeName}"`)
        }
      }
    }
    if (rec.status === null || typeof rec.status !== 'object' || Array.isArray(rec.status)) {
      miss('record.status')
    } else {
      const keys = Object.keys(rec.status)
      const values = Object.values(rec.status)
      if (keys.length === 0) miss('record.status.active')
      if (!keys.every((key) => key !== '')) bad('record.status', 'status keys must be non-empty strings')
      if (!values.every((v) => typeof v === 'string' && v !== '')) bad('record.status', 'status values must be non-empty strings')
      if (new Set(values).size !== values.length) bad('record.status', 'status values must be unique')
      if (!keys.includes('active')) miss('record.status.active')
    }
    for (const [field, bounds] of [
      ['importance', rec.importance],
      ['confidence', rec.confidence],
    ]) {
      if (bounds === null || typeof bounds !== 'object' || Array.isArray(bounds)) {
        miss(`record.${field}`)
        continue
      }
      if (typeof bounds.scale !== 'string' || bounds.scale === '') miss(`record.${field}.scale`)
      for (const edge of ['min', 'max']) {
        if (typeof bounds[edge] !== 'number' || !Number.isFinite(bounds[edge])) miss(`record.${field}.${edge}`)
      }
      if (
        typeof bounds.min === 'number' &&
        typeof bounds.max === 'number' &&
        Number.isFinite(bounds.min) &&
        Number.isFinite(bounds.max) &&
        !(bounds.min < bounds.max)
      ) {
        bad(`record.${field}`, 'min must be lower than max')
      }
    }
    const confidence = rec.confidence
    if (confidence !== null && typeof confidence === 'object' && !Array.isArray(confidence)) {
      if (typeof confidence.confirmedAt !== 'number' || !Number.isFinite(confidence.confirmedAt)) {
        miss('record.confidence.confirmedAt')
      } else if (
        typeof confidence.min === 'number' &&
        typeof confidence.max === 'number' &&
        (confidence.confirmedAt < confidence.min || confidence.confirmedAt > confidence.max)
      ) {
        bad('record.confidence.confirmedAt', 'confirmedAt must lie inside the confidence scale')
      }
    }
  }

  if (!Array.isArray(value.notes)) miss('notes')

  return { ok: missingFields.length === 0 && errors.length === 0, missingFields, errors, contract: value }
}

export function loadContract(contractPath) {
  const safe = assertSafePath(contractPath, '--contract')
  let text
  try {
    text = fs.readFileSync(safe, 'utf8')
  } catch (error) {
    return {
      ok: false,
      missingFields: ['<contract-file>'],
      errors: [{ field: '<contract-file>', message: `cannot read contract: ${sanitizeMessage(error.message)}` }],
      contract: null,
    }
  }
  let parsed
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (error) {
    return {
      ok: false,
      missingFields: ['<contract-json>'],
      errors: [{ field: '<contract-json>', message: `contract is not valid JSON: ${sanitizeMessage(error.message)}` }],
      contract: null,
    }
  }
  return validateContract(parsed)
}

// ---------------------------------------------------------------------------
// 5. Pure conversion helpers
// ---------------------------------------------------------------------------

/** Canonical workspace path used as the target project scope. */
export function canonicalizeWorkspace(raw) {
  let value = String(raw ?? '').trim().replace(/\//g, '\\')
  value = value.replace(/\\+$/, '')
  if (/^[A-Za-z]:/.test(value)) value = value[0].toUpperCase() + value.slice(1)
  return value
}

function isAbsoluteWindowsPath(value) {
  return /^[A-Za-z]:\\/.test(value) || /^\\\\/.test(value)
}

/** Dedupe normalization: whitespace-insensitive, case-insensitive body. */
export function normalizeContent(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex')
}

export function sha1Hex(value) {
  return crypto.createHash('sha1').update(value, 'utf8').digest('hex')
}

/**
 * `legacy-created-YYYYMMDD`, UTC so the tag is timezone independent.
 * Range-safe: an out-of-range or non-finite timestamp yields `legacy-created-unknown`
 * instead of throwing a RangeError (which would abort the run with exit 5).
 */
export function createdTagFor(epochMs) {
  const value = Number(epochMs)
  if (!Number.isFinite(value) || Math.abs(value) > 8.64e15) return 'legacy-created-unknown'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return 'legacy-created-unknown'
  return `legacy-created-${date.toISOString().slice(0, 10).replace(/-/g, '')}`
}

/**
 * Credential masks — a superset of the denylist of the installed target (0.60.2,
 * `lib/provider/secrets.js`) plus the Stage 2C patterns from `src/remote/redact.mjs`.
 * The target refuses record bodies that still match its own denylist, so masking "at least
 * the target's rules" is mandatory. A future target version may be stricter, in which case
 * the import can still reject records (the runbook treats `rejected > 0` as a stop signal).
 *
 * The PEM rule masks the WHOLE block (header + base64 body + END line), exactly like the
 * target: masking only the header would leave the private key in the bundle.
 */
export const PEM_BLOCK_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g
/** Truncated PEM: a BEGIN line with no END line survived the legacy export. */
const PEM_TRUNCATED_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*$/g
/** A stray END line whose BEGIN was already removed (never safe to keep). */
const PEM_END_ONLY_RE = /-----END [A-Z ]*PRIVATE KEY-----/g
/** Non-global PEM marker detector used for post-mask assertions. */
const PEM_MARKER_RE = /-----(?:BEGIN|END) [A-Z ]*PRIVATE KEY-----/

export const SECRET_MASKS = Object.freeze([
  { category: 'private-key-block', re: PEM_BLOCK_RE },
  { category: 'openai-key', re: /\bsk-[A-Za-z0-9_-]{16,}\b/g },
  { category: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { category: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { category: 'slack-token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { category: 'bearer-token', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g },
  // Stage 2C assignment flavour first (it consumes quoted values including the quotes, so no
  // stray quote is left behind); the target's broader unquoted rule runs after it.
  {
    category: 'credential-assignment',
    re: /\b(?:password|passwd|pwd|passphrase|secret|client[_-]?secret|api[_-]?key|access[_-]?token|auth[_-]?token)\b\s*[:=]\s*(?:"[^"\n]{6,}"|'[^'\n]{6,}'|[^\s'",;]{6,})/gi,
  },
  // Target `key-assignment`: api_key/secret/token/password/passwd/pwd followed by : or =.
  {
    category: 'credential-assignment',
    re: /\b(api[_-]?key|secret|token|password|passwd|pwd)\b\s*[:=]\s*['"]?[^\s'"]{8,}/gi,
  },
  // Fallbacks run last so a truncated/END-only block is destroyed even without a header match.
  { category: 'private-key-block', re: PEM_TRUNCATED_RE },
  { category: 'private-key-block', re: PEM_END_ONLY_RE },
])

function addCategory(categories, category, count) {
  const found = categories.find((item) => item.category === category)
  if (found === undefined) categories.push({ category, count })
  else found.count += count
}

export function maskSecretText(text) {
  let output = String(text ?? '')
  const categories = []
  for (const { category, re } of SECRET_MASKS) {
    re.lastIndex = 0
    let count = 0
    output = output.replace(re, () => {
      count += 1
      return SECRET_PLACEHOLDER
    })
    re.lastIndex = 0
    if (count > 0) addCategory(categories, category, count)
  }
  return { text: output, categories }
}

/**
 * Mask a body: credentials first (body is kept, never dropped), then PII unless disabled.
 *
 * Masking repeats until no rule matches (overlapping matches such as `password = sk-…` need a
 * second pass), then asserts that neither the target-style rules, the Stage 2C scanner, nor a
 * PEM marker survived. If anything survives, the converter refuses to emit (exit 5) — a
 * leaked credential must never reach an artifact.
 */
export function maskContent(text, options = {}) {
  const keepPii = options.keepPii === true
  const source = String(text ?? '')
  const totals = []
  let current = source
  for (let pass = 0; pass < 4; pass += 1) {
    const result = maskSecretText(current)
    if (result.categories.length === 0) break
    for (const hit of result.categories) addCategory(totals, hit.category, hit.count)
    current = result.text
  }
  const residual = maskSecretText(current)
  const legacy = scanSecrets(current)
  if (residual.categories.length > 0 || legacy.blocked || PEM_MARKER_RE.test(current)) {
    throw new CliError(EXIT.INTERNAL, 'MASK_RESIDUAL', 'credential mask left a detectable secret behind; refusing to emit')
  }
  let pii = { home: 0, email: 0, categories: [] }
  let output = current
  if (!keepPii) {
    const redacted = redactPii(output)
    output = redacted.text
    pii = {
      home: redacted.replacements.home,
      email: redacted.replacements.email,
      categories: [...redacted.piiCategories],
    }
  }
  const credentialHit = totals.length > 0 || scanSecrets(source).blocked
  return {
    text: output,
    credentialHit,
    credentialCategories: totals,
    detectedCategories: totals,
    pii,
  }
}

/** Old importance (contract scale) -> target 0..1. */
export function mapImportance(value, scale) {
  const min = scale.min
  const max = scale.max
  const ratio = (value - min) / (max - min)
  const clamped = Math.min(1, Math.max(0, ratio))
  return Math.round(clamped * 1000) / 1000
}

/** Has the target semantic mapping for a declared status key? */
function statusSemantics(key) {
  if (DELETION_STATUS_KEYS.includes(key)) return 'deleted'
  if (key === 'active') return 'active'
  if (key === 'superseded') return 'superseded'
  if (key === 'retired') return 'retired'
  return null
}

function statusKeyFor(value, contract) {
  const entries = Object.entries(contract.record.status)
  for (const [key, declared] of entries) {
    if (declared === value) return key
  }
  return null
}

function hasDeletionMarker(record) {
  for (const field of DELETION_MARKER_FIELDS) {
    const value = record[field]
    if (field === 'deletedAt') {
      if (typeof value === 'number' && Number.isFinite(value)) return true
    } else if (value === true) {
      return true
    }
  }
  return false
}

function isExpired(record, now) {
  for (const field of ['expiresAt', 'expiredAt']) {
    const value = record[field]
    if (typeof value === 'number' && Number.isFinite(value) && value <= now) return true
  }
  return false
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function matchesType(value, typeName) {
  switch (typeName) {
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'array':
      return Array.isArray(value)
    case 'boolean':
      return typeof value === 'boolean'
    default:
      return false
  }
}

/**
 * Per-record shape check (disposition #1). Null on an optional field counts as "absent";
 * null on a required field counts as missing (fail closed, never guess a default).
 */
export function checkRecordShape(record, contract, seenIds) {
  const problems = []
  const push = (field, kind) => problems.push({ field, kind })
  if (!isPlainObject(record)) {
    push('<record>', 'not-object')
    return { ok: false, problems }
  }
  const types = contract.record.types ?? {}
  for (const field of contract.record.required) {
    if (record[field] === undefined || record[field] === null) push(field, 'missing')
  }
  for (const [field, typeName] of Object.entries(types)) {
    const value = record[field]
    if (value === undefined || value === null) continue
    if (!matchesType(value, typeName)) push(field, `type:${typeName}`)
    // Timestamps must be positive epoch milliseconds; 0/negative is not a usable clock value.
    if ((field === 'createdAt' || field === 'updatedAt') && matchesType(value, 'number') && value <= 0) {
      push(field, 'not-positive')
    }
  }
  for (const [field, condition] of Object.entries(contract.record.requiredWhen ?? {})) {
    if (record[condition.field] === condition.equals) {
      const value = record[field]
      const empty = value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
      if (empty) push(field, 'missing-when-scope')
    }
  }
  for (const field of ['keywords', 'supersedes', 'provenance']) {
    const value = record[field]
    if (Array.isArray(value) && !value.every((item) => typeof item === 'string')) {
      push(field, 'array-element-type:string')
    }
  }
  if (typeof record.id === 'string') {
    if (record.id.trim() === '') push('id', 'empty')
    else if (seenIds.has(record.id)) push('id', 'duplicate-id')
    else seenIds.add(record.id)
  }
  // The target cannot host a non-absolute project scope; reject rather than rewrite.
  if (record.scope === 'workspace' && typeof record.workspace === 'string' && record.workspace.trim() !== '') {
    const canonical = canonicalizeWorkspace(record.workspace)
    if (!isAbsoluteWindowsPath(canonical)) push('workspace', 'not-absolute')
  }
  return { ok: problems.length === 0, problems }
}

/**
 * Systemic mismatch detection (lead refinement, template mode).
 *
 * A single out-of-scale `confidence`/`importance`, or a status/kind vocabulary where *no*
 * record matches the contract, means the contract template is wrong for this store — not
 * that a handful of records are bad. The whole run must stop before anything is written.
 */
export function detectSystemicMismatches(records, contract) {
  const confidenceBad = []
  const importanceBad = []
  const createdAtBad = []
  const updatedAtBad = []
  let statusPresent = 0
  let statusMatched = 0
  let kindPresent = 0
  let kindMatched = 0
  const statusValues = new Set()

  records.forEach((record, index) => {
    if (!isPlainObject(record)) return
    const id = typeof record.id === 'string' ? record.id : `#${index}`

    const confidence = record.confidence
    if (confidence !== undefined && confidence !== null) {
      const numeric = typeof confidence === 'number' && Number.isFinite(confidence)
      const bounds = contract.record.confidence
      const inRange = numeric && confidence >= bounds.min && confidence <= bounds.max
      if (!numeric || !inRange) confidenceBad.push({ id, value: confidence })
    }

    const importance = record.importance
    if (importance !== undefined && importance !== null) {
      const numeric = typeof importance === 'number' && Number.isFinite(importance)
      const bounds = contract.record.importance
      const inRange = numeric && importance >= bounds.min && importance <= bounds.max
      if (!numeric || !inRange) importanceBad.push({ id, value: importance })
    }

    if (typeof record.status === 'string') {
      statusPresent += 1
      statusValues.add(record.status)
      if (statusKeyFor(record.status, contract) !== null) statusMatched += 1
    }
    if (typeof record.kind === 'string') {
      kindPresent += 1
      if (TARGET_KINDS.includes(record.kind)) kindMatched += 1
    }

    // Timestamp scale: a value clearly below 1e11 must be epoch SECONDS (1e11 ms = 1973-03),
    // which would silently produce nonsense (e.g. 1970 tags). Guessing would corrupt dates.
    for (const [field, bucket] of [
      ['createdAt', createdAtBad],
      ['updatedAt', updatedAtBad],
    ]) {
      const value = record[field]
      if (typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 1e11) {
        bucket.push({ id, value })
      }
    }
  })

  const issues = []
  if (confidenceBad.length > 0) {
    issues.push({
      field: 'record.confidence.scale',
      affectedRecords: confidenceBad.length,
      detail: `confidence must be a finite number in ${contract.record.confidence.min}..${contract.record.confidence.max}; got ${summaryValues(confidenceBad.map((hit) => hit.value))}`,
    })
  }
  if (importanceBad.length > 0) {
    issues.push({
      field: 'record.importance.scale',
      affectedRecords: importanceBad.length,
      detail: `importance must be a finite number in ${contract.record.importance.min}..${contract.record.importance.max}; got ${summaryValues(importanceBad.map((hit) => hit.value))}`,
    })
  }
  if (statusPresent > 0 && statusMatched === 0) {
    issues.push({
      field: 'record.status.enum',
      affectedRecords: statusPresent,
      detail: `none of the ${statusPresent} status values match the contract; saw ${summaryValues([...statusValues])}`,
    })
  }
  if (kindPresent > 0 && kindMatched === 0) {
    issues.push({
      field: 'record.kind.enum',
      affectedRecords: kindPresent,
      detail: `none of the ${kindPresent} kind values match the target enum ${TARGET_KINDS.join('|')}`,
    })
  }
  if (createdAtBad.length > 0) {
    issues.push({
      field: 'record.createdAt.scale',
      affectedRecords: createdAtBad.length,
      detail: `createdAt must be epoch milliseconds (>= 1e11); values this small look like epoch seconds: ${summaryValues(createdAtBad.map((hit) => hit.value))}`,
    })
  }
  if (updatedAtBad.length > 0) {
    issues.push({
      field: 'record.updatedAt.scale',
      affectedRecords: updatedAtBad.length,
      detail: `updatedAt must be epoch milliseconds (>= 1e11); values this small look like epoch seconds: ${summaryValues(updatedAtBad.map((hit) => hit.value))}`,
    })
  }
  return { ok: issues.length === 0, issues }
}

/** Value preview for diagnostics: shape only, never body text (numbers/strings are enums). */
function summaryValues(values) {
  const preview = [...new Set(values.map((value) => (typeof value === 'string' ? JSON.stringify(value.slice(0, 40)) : String(value))))]
  return preview.slice(0, 6).join(', ') + (preview.length > 6 ? ', …' : '')
}

// ---------------------------------------------------------------------------
// 6. Document validation + classification
// ---------------------------------------------------------------------------

export function validateDocument(doc, contract) {
  const missingFields = []
  const errors = []
  if (!isPlainObject(doc)) {
    return { ok: false, missingFields: ['<root>'], errors: [{ field: '<root>', message: 'input must be a JSON object' }] }
  }
  const top = contract.topLevel
  for (const key of top.required) {
    if (doc[key] === undefined) missingFields.push(key)
  }
  if (doc.version !== undefined && doc.version !== top.versionValue) {
    errors.push({ field: 'version', message: `expected ${top.versionValue}, got ${JSON.stringify(doc.version)}` })
  }
  const records = doc[top.recordsKey]
  if (records !== undefined && !Array.isArray(records)) {
    errors.push({ field: top.recordsKey, message: `expected an array, got ${Array.isArray(records) ? 'array' : typeof records}` })
  }
  const known = new Set([...top.required, ...top.optional])
  const unknownKeys = Object.keys(doc).filter((key) => !known.has(key))
  return {
    ok: missingFields.length === 0 && errors.length === 0,
    missingFields,
    errors,
    unknownKeys,
    records: Array.isArray(records) ? records : [],
  }
}

/**
 * Convert a parsed legacy document. Pure: no filesystem, no clock (all time from options.now).
 *
 * @param {object} doc parsed legacy export
 * @param {{contract:object, now:number, confirmMinConfidence?:number, keepPii?:boolean}} options
 */
export function convertDocument(doc, options) {
  const contract = options.contract
  const now = options.now
  const confirmMin = options.confirmMinConfidence ?? contract.record.confidence.confirmedAt
  const keepPii = options.keepPii === true
  const records = options.records ?? doc[contract.topLevel.recordsKey] ?? []

  const dispositions = Object.fromEntries(DISPOSITIONS.map((name) => [name, 0]))
  const entries = []
  let order = 0
  const entryFor = (index, record) => ({
    index,
    order: order++,
    legacyId: typeof record?.id === 'string' && record.id !== '' ? record.id : `#${index}`,
    disposition: null,
    reason: '',
    targetScope: '',
    kind: '',
    contentSha256: '',
    content: null,
    tags: [],
    importance: undefined,
    createdAt: undefined,
    updatedAt: undefined,
    credentialHit: false,
    piiMasked: false,
  })

  // --- systemic pre-flight (aborts the run; nothing is written) ---
  const systemic = detectSystemicMismatches(records, contract)

  const seenIds = new Set()
  const candidates = []
  const contractGaps = []
  const redaction = { credentialRecords: 0, secretCategories: [], piiRecords: 0, piiCategories: [], homePaths: 0, emails: 0 }
  const losses = { relationLinkRecords: 0, updatedAtPresent: 0, importanceDefaulted: 0, tagsTruncated: 0, tagsDropped: 0 }
  const warnings = []

  const setDisposition = (entry, disposition, reason = '') => {
    entry.disposition = disposition
    entry.reason = reason
    dispositions[disposition] += 1
  }

  // --- pass 1: shape / lifecycle exclusions / scope+kind vocabulary ---
  records.forEach((record, index) => {
    const entry = entryFor(index, record)
    entries.push(entry)

    const shape = checkRecordShape(record, contract, seenIds)
    if (!shape.ok) {
      setDisposition(entry, 'rejected-invalid-shape', shape.problems.map((p) => `${p.field}:${p.kind}`).join('; '))
      return
    }

    const statusKey = statusKeyFor(record.status, contract)
    if (statusKey === null) {
      // The contract does not describe this status value: a contract gap, never a guess.
      contractGaps.push({ field: `contract.record.status.${record.status}`, value: record.status, recordId: entry.legacyId })
      setDisposition(entry, 'rejected-invalid-shape', 'status:undeclared')
      return
    }
    const semantics = statusSemantics(statusKey)
    if (semantics === null) {
      contractGaps.push({ field: `contract.record.status.${statusKey}`, value: record.status, recordId: entry.legacyId })
      setDisposition(entry, 'rejected-invalid-shape', 'status:no-semantic-mapping')
      return
    }

    // #2 deleted (status alias or an explicit tombstone marker)
    if (semantics === 'deleted' || hasDeletionMarker(record)) {
      setDisposition(entry, 'excluded-deleted', semantics === 'deleted' ? `status:${statusKey}` : 'deletion-marker')
      return
    }
    // #3 superseded (status or a supersededBy pointer)
    if (semantics === 'superseded' || record.supersededBy !== undefined) {
      setDisposition(entry, 'excluded-superseded', semantics === 'superseded' ? `status:${statusKey}` : 'supersededBy')
      return
    }
    // #4 retired
    if (semantics === 'retired') {
      setDisposition(entry, 'excluded-retired', `status:${statusKey}`)
      return
    }
    // #5 expired
    if (isExpired(record, now)) {
      setDisposition(entry, 'excluded-expired', 'expiresAt/expiredAt <= now')
      return
    }
    // #6 empty body
    if (record.text.trim() === '') {
      setDisposition(entry, 'excluded-empty', 'text is empty after trim')
      return
    }
    // #8 unknown scope (#7 dedupe runs in pass 2 and needs a mappable scope)
    if (!KNOWN_LEGACY_SCOPES.includes(record.scope)) {
      setDisposition(entry, 'rejected-unknown-scope', `scope:${String(record.scope).slice(0, 40)}`)
      return
    }
    // #9 unknown kind
    if (!TARGET_KINDS.includes(record.kind)) {
      setDisposition(entry, 'rejected-unknown-kind', `kind:${String(record.kind).slice(0, 40)}`)
      return
    }

    const targetScope = record.scope === 'global' ? 'global' : `project:${canonicalizeWorkspace(record.workspace)}`
    candidates.push({ entry, record, targetScope, origin: record.scope })
  })

  // --- pass 2: duplicate content per target scope (earliest createdAt wins) ---
  const byKey = new Map()
  for (const candidate of candidates) {
    const key = `${candidate.targetScope}\u0000${normalizeContent(candidate.record.text)}`
    const existing = byKey.get(key)
    if (existing === undefined) {
      byKey.set(key, candidate)
      continue
    }
    const keepCandidate =
      compareCreatedAt(candidate.record, existing.record) < 0 ? candidate : existing
    const dropCandidate = keepCandidate === candidate ? existing : candidate
    byKey.set(key, keepCandidate)
    setDisposition(dropCandidate.entry, 'excluded-duplicate', `duplicate-of:${keepCandidate.entry.legacyId}`)
  }

  // --- pass 3: masking, routing, tags, target records ---
  const maskedKeys = new Map()
  const kept = []
  for (const candidate of byKey.values()) {
    if (candidate.entry.disposition !== null) continue // already dropped by pass 2
    const entry = candidate.entry
    const record = candidate.record

    const masked = maskContent(record.text, { keepPii })
    const content = masked.text.trim()
    if (content.length > MAX_CONTENT_CHARS) {
      setDisposition(entry, 'rejected-invalid-shape', `content-too-long:${content.length}>${MAX_CONTENT_CHARS}`)
      continue
    }
    // Post-masking collision (two different bodies that mask to the same text) would be
    // dropped by the target's content dedupe; drop it here so counts stay honest.
    const maskedKey = `${candidate.targetScope}\u0000${normalizeContent(content)}`
    const earlier = maskedKeys.get(maskedKey)
    if (earlier !== undefined) {
      setDisposition(entry, 'excluded-duplicate', `duplicate-after-masking:${earlier}`)
      continue
    }
    maskedKeys.set(maskedKey, entry.legacyId)

    if (masked.credentialHit) {
      redaction.credentialRecords += 1
      for (const hit of masked.credentialCategories) {
        const found = redaction.secretCategories.find((item) => item.category === hit.category)
        if (found === undefined) redaction.secretCategories.push({ category: hit.category, count: hit.count })
        else found.count += hit.count
      }
    }
    if (masked.pii.home > 0 || masked.pii.email > 0) {
      redaction.piiRecords += 1
      redaction.homePaths += masked.pii.home
      redaction.emails += masked.pii.email
      for (const category of masked.pii.categories) {
        if (!redaction.piiCategories.includes(category)) redaction.piiCategories.push(category)
      }
    }

    const confidence = record.confidence
    const confidenceOk =
      typeof confidence === 'number' &&
      Number.isFinite(confidence) &&
      confidence >= contract.record.confidence.min &&
      confidence <= contract.record.confidence.max &&
      confidence >= confirmMin
    const promotable = PROMOTABLE_KINDS.includes(record.kind)
    const confirmed = confidenceOk && promotable && !masked.credentialHit
    const targetScope = confirmed ? candidate.targetScope : INBOX_SCOPE

    const importance =
      typeof record.importance === 'number' && Number.isFinite(record.importance)
        ? mapImportance(record.importance, contract.record.importance)
        : undefined
    if (importance === undefined) losses.importanceDefaulted += 1

    const tags = buildTags({
      record,
      legacyId: entry.legacyId,
      origin: candidate.origin,
      confirmed,
      credentialHit: masked.credentialHit,
      piiMasked: masked.pii.home > 0 || masked.pii.email > 0,
      truncated: (count) => {
        losses.tagsTruncated += count
      },
      dropped: (count) => {
        losses.tagsDropped += count
      },
    })

    entry.disposition = KEPT
    dispositions.kept += 1
    entry.targetScope = targetScope
    entry.kind = record.kind
    entry.content = content
    entry.contentSha256 = sha256Hex(content)
    entry.tags = tags
    entry.importance = importance
    entry.createdAt = record.createdAt
    // Only carry updatedAt when the source actually has it: never fabricate one.
    entry.updatedAt = record.updatedAt
    entry.credentialHit = masked.credentialHit
    entry.piiMasked = masked.pii.home > 0 || masked.pii.email > 0
    entry.confirmed = confirmed

    if (record.updatedAt !== undefined) losses.updatedAtPresent += 1
    const hasRelations =
      (Array.isArray(record.supersedes) && record.supersedes.length > 0) ||
      (typeof record.supersededBy === 'string' && record.supersededBy !== '')
    if (hasRelations) losses.relationLinkRecords += 1

    kept.push(entry)
  }

  // --- bundles (chunked); always emit at least one file so every consumer has a target ---
  kept.sort((a, b) => a.index - b.index)
  const chunks = []
  for (let offset = 0; offset < kept.length; offset += MAX_BUNDLE_RECORDS) {
    const slice = kept.slice(offset, offset + MAX_BUNDLE_RECORDS)
    chunks.push({
      file: `import-bundle-${String(chunks.length + 1).padStart(3, '0')}.json`,
      records: slice.map((entry) => toBundleRecord(entry)),
    })
  }
  if (chunks.length === 0) {
    // Zero kept records is a legitimate (fail-closed) outcome: still emit an empty bundle so
    // the runbook/verifier see a well-formed, skippable import file instead of a missing one.
    chunks.push({ file: 'import-bundle-001.json', records: [] })
  }

  const keptCount = kept.length
  const excludedCount =
    dispositions['excluded-deleted'] +
    dispositions['excluded-superseded'] +
    dispositions['excluded-retired'] +
    dispositions['excluded-expired'] +
    dispositions['excluded-empty'] +
    dispositions['excluded-duplicate']
  const rejectedCount =
    dispositions['rejected-invalid-shape'] +
    dispositions['rejected-unknown-scope'] +
    dispositions['rejected-unknown-kind']
  const confirmedCount = kept.filter((entry) => entry.confirmed).length
  const pendingCount = keptCount - confirmedCount

  if (contract.verified !== true) {
    warnings.push('legacy contract is UNVERIFIED (verified:false): a sanitized sample must confirm it before production import')
  }
  if (redaction.credentialRecords > 0) {
    warnings.push(`${redaction.credentialRecords} record(s) contained credentials; bodies were masked and routed to ${INBOX_SCOPE}`)
  }
  if (losses.relationLinkRecords > 0) {
    warnings.push(`${losses.relationLinkRecords} kept record(s) lose supersedes/supersededBy links: the target import format cannot carry relations`)
  }
  for (const entry of kept) {
    if (entry.targetScope.startsWith('project:')) {
      const projectPath = entry.targetScope.slice('project:'.length)
      if (redactPii(projectPath).replacements.home > 0) {
        warnings.push('a project scope path contains a home directory: the target format requires the literal path, review before import')
        break
      }
    }
  }

  const counts = {
    inputRecords: records.length,
    kept: keptCount,
    excluded: excludedCount,
    rejected: rejectedCount,
    confirmed: confirmedCount,
    pending: pendingCount,
    chunks: chunks.length,
  }

  return {
    ok: true,
    systemic,
    contractGaps,
    entries,
    kept,
    chunks,
    counts,
    dispositions,
    redaction,
    losses,
    warnings,
    routing: {
      inboxScope: INBOX_SCOPE,
      confirmMinConfidence: confirmMin,
      contractConfirmedAt: contract.record.confidence.confirmedAt,
      promotableKinds: [...PROMOTABLE_KINDS],
      confidenceRange: [contract.record.confidence.min, contract.record.confidence.max],
    },
  }
}

function compareCreatedAt(a, b) {
  const left = typeof a.createdAt === 'number' && Number.isFinite(a.createdAt) ? a.createdAt : Number.POSITIVE_INFINITY
  const right = typeof b.createdAt === 'number' && Number.isFinite(b.createdAt) ? b.createdAt : Number.POSITIVE_INFINITY
  if (left === right) return 0
  return left < right ? -1 : 1
}

function trimTag(value) {
  const text = String(value).trim()
  if (text === '') return { tag: '', truncated: false }
  if (text.length > MAX_TAG_CHARS) return { tag: text.slice(0, MAX_TAG_CHARS), truncated: true }
  return { tag: text, truncated: false }
}

/**
 * Build target tags (§3): mandatory legacy markers always win the 16-slot budget.
 *
 * Loss accounting is deliberately split: `truncated` counts source tags shortened to 64 chars,
 * `dropped` counts only *original* tags that did not fit the 16-slot budget (duplicates of a
 * mandatory legacy tag, or repeated originals, are neither truncated nor dropped).
 */
export function buildTags(input) {
  const { record, legacyId, origin, confirmed, credentialHit, piiMasked, truncated, dropped } = input
  const idTag = trimTag(`legacy-id-${legacyId}`)
  const createdTag = trimTag(createdTagFor(record.createdAt))
  const mandatory = confirmed
    ? ['legacy-migration', idTag.tag, createdTag.tag]
    : [
        'harvested',
        'pending-review',
        'legacy-migration',
        idTag.tag,
        createdTag.tag,
        `legacy-origin-${origin}`,
        `legacy-scope-${sha1Hex(String(record.scope)).slice(0, 8)}`,
        ...(credentialHit ? ['legacy-credential-masked'] : []),
        ...(piiMasked ? ['legacy-pii-masked'] : []),
      ]
  const tags = []
  const add = (tag) => {
    if (tag === '' || tags.includes(tag)) return false
    tags.push(tag)
    return true
  }
  for (const tag of mandatory) add(tag)

  if (confirmed) {
    const originals = []
    let truncatedCount = 0
    for (const source of [record.tags, record.keywords]) {
      if (!Array.isArray(source)) continue
      for (const value of source) {
        if (typeof value !== 'string') continue
        const trimmed = trimTag(value)
        if (trimmed.tag === '' || originals.includes(trimmed.tag)) continue
        originals.push(trimmed.tag)
        if (trimmed.truncated) truncatedCount += 1
      }
    }
    if (truncatedCount > 0 && typeof truncated === 'function') truncated(truncatedCount)

    let budgetDropped = 0
    for (const tag of originals) {
      // A source tag that duplicates a mandatory/original tag is neutral, not a budget loss.
      if (tags.includes(tag)) continue
      if (tags.length >= MAX_TAGS) {
        budgetDropped += 1
        continue
      }
      tags.push(tag)
    }
    if (budgetDropped > 0 && typeof dropped === 'function') dropped(budgetDropped)
  }
  return tags.slice(0, MAX_TAGS)
}

function toBundleRecord(entry) {
  const record = {
    scope: entry.targetScope,
    kind: entry.kind,
    content: entry.content,
    tags: entry.tags,
    createdAt: entry.createdAt,
  }
  // updatedAt is only carried when the legacy record actually had one (never fabricated).
  if (entry.updatedAt !== undefined) record.updatedAt = entry.updatedAt
  if (entry.importance !== undefined) record.importance = entry.importance
  return record
}

// ---------------------------------------------------------------------------
// 7. Artifacts (manifest / report / id map)
// ---------------------------------------------------------------------------

export function contractAssumptions(contract) {
  const notes = Array.isArray(contract.notes) ? contract.notes.map(String) : []
  return [
    `contract "${contract.contract}" v${contract.contractVersion} is ${contract.verified ? 'verified' : 'UNVERIFIED'}`,
    `top level: {${contract.topLevel.required.join(', ')}} with recordsKey="${contract.topLevel.recordsKey}" and version=${contract.topLevel.versionValue}`,
    `record required fields: ${contract.record.required.join(', ')}`,
    `record status enum: ${JSON.stringify(contract.record.status)}`,
    `record importance scale: ${contract.record.importance.scale} (${contract.record.importance.min}..${contract.record.importance.max})`,
    `record confidence scale: ${contract.record.confidence.scale} (${contract.record.confidence.min}..${contract.record.confidence.max}), confirmedAt=${contract.record.confidence.confirmedAt}`,
    'timestamps are treated as epoch milliseconds; the created tag uses the UTC date part',
    'timestamp sanity: finite positive values below 1e11 are rejected as a seconds/milliseconds scale mismatch',
    'bodies are masked against the installed target (0.60.2) denylist (PEM whole block, sk-/gh/AKIA/slack/bearer tokens, key assignments) plus the Stage 2C patterns; a stricter future target can still reject records, so stop on rejected > 0',
    `target kinds: ${TARGET_KINDS.join('|')}`,
    `target scopes: global | project:<absolute path> | ${INBOX_SCOPE}`,
    ...notes,
  ]
}

export function buildManifest(context) {
  const { result, contract, source, now, mode, chunks } = context
  return {
    schema: 'dsh-memory-migration-manifest/v1',
    converter: 'migration/convert-legacy.mjs',
    converterVersion: CONVERTER_VERSION,
    mode,
    generatedAt: new Date(now).toISOString(),
    contract: contract.contract,
    contractVersion: contract.contractVersion,
    contractVerified: contract.verified === true,
    contractAssumptions: contractAssumptions(contract),
    sourceName: source.name,
    sourceSha256: source.sha256,
    sourceBytes: source.bytes,
    sourceRecords: result.counts.inputRecords,
    counts: { ...result.counts },
    dispositions: { ...result.dispositions },
    routing: { ...result.routing },
    redaction: { ...result.redaction },
    losses: { ...result.losses },
    warnings: [...result.warnings],
    chunks: chunks.map((chunk) => ({ file: chunk.file, records: chunk.records.length, sha256: chunk.sha256 })),
    outputs: ['migration-manifest.json', 'migration-report.md', 'id-map.csv', ...chunks.map((chunk) => chunk.file)],
  }
}

export function buildReport(context) {
  const { result, contract, source, now, mode } = context
  const lines = []
  const counts = result.counts
  lines.push('# Legacy memory migration report', '')
  lines.push(`- generated: ${new Date(now).toISOString()} (mode: ${mode})`)
  lines.push(`- source: \`${source.name}\` (sha256 \`${source.sha256}\`, ${source.bytes} bytes, ${counts.inputRecords} records)`)
  lines.push(`- contract: \`${contract.contract}\` v${contract.contractVersion} — verified: **${contract.verified === true}**`)
  lines.push(`- dispositions add up: ${counts.kept} kept + ${counts.excluded} excluded + ${counts.rejected} rejected = ${counts.kept + counts.excluded + counts.rejected} = ${counts.inputRecords} input records`)
  lines.push('')
  if (contract.verified !== true) {
    lines.push('> Contract is UNVERIFIED. This run is a dry-run/template exercise until a sanitized sample')
    lines.push('> confirms `legacy-contract.v1.json`; `--write` requires `--ack-unverified-contract`.')
    lines.push('')
  }
  lines.push('## Dispositions', '')
  lines.push('| disposition | count |')
  lines.push('| --- | --- |')
  for (const name of DISPOSITIONS) lines.push(`| ${name} | ${result.dispositions[name]} |`)
  lines.push(`| **total** | **${counts.inputRecords}** |`)
  lines.push('')
  lines.push('## Routing', '')
  lines.push(`- confirmed → original scope (\`global\`/\`project:<path>\`): **${counts.confirmed}**`)
  lines.push(`- pending → \`${INBOX_SCOPE}\`: **${counts.pending}**`)
  lines.push(`- effective confirmation threshold: **${result.routing.confirmMinConfidence}** (contract confirmedAt ${result.routing.contractConfirmedAt}; override with \`--confirm-min-confidence\`; lowering it is an explicit user decision after reviewing a sanitized sample)`)
  lines.push(`- promotion rule: confidence ∈ [${result.routing.confidenceRange[0]}, ${result.routing.confidenceRange[1]}], ≥ ${result.routing.confirmMinConfidence}, kind ∈ {${result.routing.promotableKinds.join(', ')}}, no credential mask`)
  lines.push('')
  lines.push('## Redaction', '')
  lines.push(`- records with masked credentials: **${result.redaction.credentialRecords}**`)
  for (const hit of result.redaction.secretCategories) lines.push(`  - category \`${hit.category}\`: ${hit.count} replacement(s)`)
  lines.push(`- records with masked PII: **${result.redaction.piiRecords}** (home paths ${result.redaction.homePaths}, e-mails ${result.redaction.emails})`)
  lines.push('')
  lines.push('## Known losses (target import format)', '')
  const createdLine = [
    `- createdAt: restamped by the target \`save()\` on import — **${counts.kept}** record(s) affected`,
    '(written into the bundle for documentation, plus `legacy-created-YYYYMMDD` tags)',
  ].join(' ')
  lines.push(createdLine)
  lines.push(`- updatedAt present in source but not importable: **${result.losses.updatedAtPresent}**`)
  lines.push(`- source/provenance not importable (tags only: \`legacy-migration\`, \`legacy-id-<id>\`): **${counts.kept}**`)
  lines.push(`- supersedes/supersededBy relations not importable: **${result.losses.relationLinkRecords}**`)
  lines.push(`- importance missing in source (target default applies): **${result.losses.importanceDefaulted}**`)
  lines.push(`- original tags shortened to 64 chars: **${result.losses.tagsTruncated}**`)
  lines.push(`- original tags dropped by the 16-tag budget: **${result.losses.tagsDropped}**`)
  lines.push('')
  lines.push('## Contract assumptions', '')
  for (const assumption of contractAssumptions(contract)) lines.push(`- ${assumption}`)
  lines.push('')
  if (result.warnings.length > 0) {
    lines.push('## Warnings', '')
    for (const warning of result.warnings) lines.push(`- ${warning}`)
    lines.push('')
  }
  lines.push('## Records', '')
  lines.push('Ids, dispositions, target scope and body sha256 only — bodies are never written to this report.')
  lines.push('')
  lines.push('| # | id | disposition | target scope | kind | content sha256 | reason |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- |')
  result.entries.forEach((entry) => {
    const scope = entry.targetScope === '' ? '-' : `\`${entry.targetScope}\``
    const kind = entry.kind === '' ? '-' : entry.kind
    const sha = entry.contentSha256 === '' ? '-' : `\`${entry.contentSha256.slice(0, 16)}…\``
    const reason = escapeTable(entry.reason.length > REPORT_REASON_CHARS ? `${entry.reason.slice(0, REPORT_REASON_CHARS)}…` : entry.reason)
    lines.push(`| ${entry.index + 1} | \`${entry.legacyId}\` | ${entry.disposition} | ${scope} | ${kind} | ${sha} | ${reason} |`)
  })
  lines.push('')
  return `${lines.join('\n')}\n`
}

function escapeTable(value) {
  return String(value).replace(/\|/g, '\\|')
}

function csvCell(value) {
  const text = value === undefined || value === null ? '' : String(value)
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

export function buildIdMap(result) {
  const lines = ['legacyId,disposition,targetScope,kind,contentSha256']
  for (const entry of result.entries) {
    lines.push(
      [entry.legacyId, entry.disposition, entry.targetScope, entry.kind, entry.contentSha256].map(csvCell).join(','),
    )
  }
  return `${lines.join('\n')}\n`
}

// ---------------------------------------------------------------------------
// 8. Atomic writes
// ---------------------------------------------------------------------------

let tempCounter = 0

export function writeFileAtomic(target, text) {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  tempCounter += 1
  const temp = `${target}.tmp-${process.pid}-${tempCounter}`
  fs.writeFileSync(temp, text, { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(temp, target)
}

/** Assemble the on-disk artifacts from a conversion result. */
export function buildArtifacts(context) {
  const { result, contract, source, now, mode } = context
  const chunks = result.chunks.map((chunk) => {
    const body = { version: 1, exportedAt: new Date(now).toISOString(), records: chunk.records }
    const text = serializeJson(body)
    return { file: chunk.file, records: chunk.records, text, sha256: sha256Hex(text) }
  })
  const manifest = buildManifest({ ...context, chunks })
  const manifestText = serializeJson(manifest)
  const reportText = buildReport(context)
  const idMapText = buildIdMap(result)
  return { chunks, manifest, manifestText, reportText, idMapText }
}

// ---------------------------------------------------------------------------
// 9. CLI
// ---------------------------------------------------------------------------

export const USAGE = [
  'node migration/convert-legacy.mjs --source <legacy.json> [--out <dir>] [--contract <file>]',
  '  [--dry-run | --write] [--ack-unverified-contract] [--now <epoch-ms>]',
  '  [--confirm-min-confidence <n>] [--keep-pii] [--report-json <file>] [--quiet] [--help]',
  '',
  'Read-only legacy memory converter. Dry-run by default: nothing is written unless --write --out <dir>.',
  'Exit codes: 0 ok · 2 contract/input invalid · 3 policy refusal · 4 I/O or source changed · 5 internal.',
].join('\n')

export function parseArgs(argv) {
  const options = {
    source: null,
    out: null,
    contract: null,
    write: false,
    ackUnverified: false,
    now: null,
    confirmMinConfidence: null,
    keepPii: false,
    reportJson: null,
    quiet: false,
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index]
    if (typeof raw !== 'string' || !raw.startsWith('--')) {
      throw contractError('USAGE', `unexpected positional argument: ${String(raw)}`)
    }
    const equals = raw.indexOf('=')
    const name = equals === -1 ? raw : raw.slice(0, equals)
    let inline = equals === -1 ? undefined : raw.slice(equals + 1)
    const takeValue = () => {
      if (inline !== undefined) return inline
      index += 1
      if (index >= argv.length) throw contractError('USAGE', `${name} requires a value`)
      return argv[index]
    }
    switch (name) {
      case '--source':
        options.source = takeValue()
        break
      case '--out':
        options.out = takeValue()
        break
      case '--contract':
        options.contract = takeValue()
        break
      case '--report-json':
        options.reportJson = takeValue()
        break
      case '--now': {
        const value = Number(takeValue())
        if (!Number.isFinite(value) || value <= 0) throw contractError('USAGE', '--now must be a positive epoch-ms number')
        options.now = Math.trunc(value)
        break
      }
      case '--confirm-min-confidence': {
        const value = Number(takeValue())
        if (!Number.isFinite(value)) throw contractError('USAGE', '--confirm-min-confidence must be a number')
        options.confirmMinConfidence = value
        break
      }
      case '--dry-run':
        options.write = false
        break
      case '--write':
        options.write = true
        break
      case '--ack-unverified-contract':
        options.ackUnverified = true
        break
      case '--keep-pii':
        options.keepPii = true
        break
      case '--quiet':
        options.quiet = true
        break
      case '--help':
        options.help = true
        break
      default:
        throw contractError('USAGE', `unknown option: ${name}`)
    }
  }
  return options
}

function emptySummary(mode = 'dry-run') {
  return {
    ok: false,
    mode,
    counts: { inputRecords: 0, kept: 0, excluded: 0, rejected: 0, confirmed: 0, pending: 0, chunks: 0 },
    dispositions: Object.fromEntries(DISPOSITIONS.map((name) => [name, 0])),
    missingFields: [],
    contractVerified: false,
    sourceSha256: null,
    outputs: [],
    notes: [],
    errors: [],
    contractIssues: [],
  }
}

function fileSha256(target) {
  return sha256Hex(fs.readFileSync(target))
}

function readJsonSource(target) {
  let stat
  try {
    stat = fs.statSync(target)
  } catch (error) {
    throw ioError('SOURCE_UNREADABLE', `cannot stat source: ${sanitizeMessage(error.message)}`)
  }
  if (!stat.isFile()) throw ioError('SOURCE_NOT_FILE', 'source must be a regular file')
  let bytes
  try {
    bytes = fs.readFileSync(target)
  } catch (error) {
    throw ioError('SOURCE_UNREADABLE', `cannot read source: ${sanitizeMessage(error.message)}`)
  }
  return { bytes, sha256: sha256Hex(bytes), size: bytes.length }
}

/**
 * Run the converter end to end. Returns `{ exitCode, summary }`; the caller decides whether
 * to print/exit, which keeps tests and tools free of child processes and pipes.
 *
 * @param {string[]} argv
 * @param {{onAfterSourceRead?: Function}} [hooks] test seam only (used to simulate a
 *        source file that changes during the run).
 */
export function runCli(argv, hooks = {}) {
  let options = null
  const summary = emptySummary()
  const finish = (exitCode, extra = {}) => {
    summary.ok = exitCode === EXIT.OK
    Object.assign(summary, extra)
    return { exitCode, summary }
  }

  try {
    options = parseArgs(argv)
    summary.mode = options.write ? 'write' : 'dry-run'
    if (options.help) {
      return finish(EXIT.OK, { mode: 'help', notes: USAGE.split('\n') })
    }

    // --- arguments ---
    if (typeof options.source !== 'string' || options.source.trim() === '') {
      throw contractError('USAGE', '--source <legacy.json> is required')
    }
    if (options.write && (typeof options.out !== 'string' || options.out.trim() === '')) {
      throw contractError('USAGE', '--write requires --out <dir>')
    }

    // --- contract (structural validation first: it drives everything else) ---
    const contractPath = options.contract ?? DEFAULT_CONTRACT_PATH
    const loaded = loadContract(contractPath)
    summary.contractVerified = loaded.contract?.verified === true
    if (loaded.contract !== null) {
      summary.contract = {
        name: loaded.contract.contract,
        version: loaded.contract.contractVersion,
        verified: loaded.contract.verified === true,
      }
    }
    if (!loaded.ok) {
      return finish(EXIT.CONTRACT, {
        missingFields: loaded.missingFields,
        errors: loaded.errors.map((error) => ({
          code: 'CONTRACT_INVALID',
          message: `${error.field}: ${error.message}`,
        })),
        notes: ['contract is invalid or incomplete; nothing was read or written'],
      })
    }
    const contract = loaded.contract
    summary.contractAssumptions = contractAssumptions(contract)

    const now = options.now ?? Date.now()
    summary.now = now

    if (options.confirmMinConfidence !== null) {
      const bounds = contract.record.confidence
      if (options.confirmMinConfidence < bounds.min || options.confirmMinConfidence > bounds.max) {
        throw contractError(
          'CONFIRM_MIN_OUT_OF_SCALE',
          `--confirm-min-confidence must lie in ${bounds.min}..${bounds.max} (contract confidence scale)`,
        )
      }
    }

    // --- policy: protected paths + out placement ---
    const sourcePath = assertSafePath(options.source, '--source')
    let outDir = null
    if (options.out !== null && options.out !== undefined && options.out.trim() !== '') {
      outDir = assertSafePath(options.out, '--out')
      const sourceDir = path.dirname(sourcePath)
      if (isUnderPath(outDir, sourceDir)) {
        throw policyError('OUT_INSIDE_SOURCE', '--out must live outside the source directory')
      }
    }
    let reportJsonPath = null
    if (options.reportJson !== null && options.reportJson !== undefined) {
      reportJsonPath = assertSafePath(options.reportJson, '--report-json')
      // A report path must never be able to destroy or shadow the source copy: refuse the
      // source file itself and anything inside the source directory (exit 3, before reading).
      if (pathKey(reportJsonPath) === pathKey(sourcePath)) {
        throw policyError('REPORT_JSON_IS_SOURCE', '--report-json must not be the source file')
      }
      if (isUnderPath(reportJsonPath, path.dirname(sourcePath))) {
        throw policyError('REPORT_JSON_INSIDE_SOURCE', '--report-json must live outside the source directory')
      }
    }

    // --- fail closed: an unverified contract cannot write without explicit acknowledgement ---
    if (options.write && contract.verified !== true && options.ackUnverified !== true) {
      throw contractError(
        'CONTRACT_UNVERIFIED',
        'contract is unverified (verified:false); --write requires --ack-unverified-contract',
      )
    }
    // Every artifact write must have a destination: refuse early instead of failing mid-run.
    if (options.write && outDir === null) {
      throw contractError('USAGE', '--write requires --out <dir>')
    }

    // --- read the source (read-only) ---
    const source = readJsonSource(sourcePath)
    summary.sourceSha256 = source.sha256
    summary.sourceName = path.basename(sourcePath)
    summary.sourceBytes = source.size
    if (typeof hooks.onAfterSourceRead === 'function') hooks.onAfterSourceRead({ sourcePath })

    let doc
    try {
      doc = JSON.parse(source.bytes.toString('utf8').replace(/^\uFEFF/, ''))
    } catch (error) {
      return finish(EXIT.CONTRACT, {
        missingFields: ['<source-json>'],
        errors: [{ code: 'SOURCE_INVALID_JSON', message: sanitizeMessage(error.message) }],
        notes: ['source is not valid JSON; nothing was read or written'],
      })
    }

    const document = validateDocument(doc, contract)
    if (!document.ok) {
      return finish(EXIT.CONTRACT, {
        missingFields: document.missingFields,
        errors: document.errors.map((error) => ({ code: 'INPUT_INVALID', message: `${error.field}: ${error.message}` })),
        notes: ['input does not match the top-level contract; nothing was written'],
      })
    }
    if (document.unknownKeys.length > 0) {
      summary.notes = [`uncontracted top-level keys ignored: ${document.unknownKeys.join(', ')}`]
    }

    // --- systemic contract mismatch: abort before any write ---
    const systemic = detectSystemicMismatches(document.records, contract)
    if (!systemic.ok) {
      return finish(EXIT.CONTRACT, {
        missingFields: systemic.issues.map((issue) => issue.field),
        contractIssues: systemic.issues,
        errors: systemic.issues.map((issue) => ({
          code: 'CONTRACT_TEMPLATE_MISMATCH',
          message: `${issue.field}: ${issue.detail} (${issue.affectedRecords} record(s))`,
        })),
        notes: [
          'contract template mismatch — refine legacy-contract.v1.json with a sanitized sample',
          'nothing was written (fail closed)',
        ],
      })
    }

    // --- convert ---
    const result = convertDocument(doc, {
      contract,
      records: document.records,
      now,
      confirmMinConfidence: options.confirmMinConfidence ?? contract.record.confidence.confirmedAt,
      keepPii: options.keepPii,
    })

    if (result.contractGaps.length > 0) {
      const fields = [...new Set(result.contractGaps.map((gap) => gap.field))]
      return finish(EXIT.CONTRACT, {
        missingFields: fields,
        contractIssues: result.contractGaps.map((gap) => ({
          field: gap.field,
          value: gap.value,
          recordIds: [gap.recordId],
        })),
        errors: result.contractGaps.map((gap) => ({
          code: 'STATUS_NOT_IN_CONTRACT',
          message: `${gap.field}: record ${gap.recordId} has a status value the contract does not declare`,
        })),
        counts: { ...result.counts },
        dispositions: { ...result.dispositions },
        notes: [
          'contract template mismatch — refine legacy-contract.v1.json with a sanitized sample',
          'nothing was written (fail closed)',
        ],
      })
    }

    summary.counts = { ...result.counts }
    summary.dispositions = { ...result.dispositions }
    summary.routing = { ...result.routing }
    summary.redaction = { ...result.redaction }
    summary.losses = { ...result.losses }
    summary.warnings = [...result.warnings]
    summary.notes = [...(summary.notes ?? []), ...result.warnings]
    if (contract.verified !== true) {
      summary.notes.push('contract unverified: --write requires --ack-unverified-contract')
    }

    const context = { result, contract, source: { name: summary.sourceName, sha256: source.sha256, bytes: source.size }, now, mode: summary.mode }
    const artifacts = buildArtifacts(context)

    // --- source must not have changed while we were working ---
    const afterConvert = fileSha256(sourcePath)
    if (afterConvert !== source.sha256) {
      return finish(EXIT.IO, {
        errors: [{ code: 'SOURCE_CHANGED', message: 'source sha256 changed during the run; refusing to write' }],
        notes: ['source changed during the run; no artifacts were written'],
      })
    }

    const outputs = []
    if (options.write && outDir !== null) {
      try {
        for (const chunk of artifacts.chunks) {
          writeFileAtomic(path.join(outDir, chunk.file), chunk.text)
          outputs.push(chunk.file)
        }
        writeFileAtomic(path.join(outDir, 'migration-manifest.json'), artifacts.manifestText)
        writeFileAtomic(path.join(outDir, 'migration-report.md'), artifacts.reportText)
        writeFileAtomic(path.join(outDir, 'id-map.csv'), artifacts.idMapText)
        outputs.push('migration-manifest.json', 'migration-report.md', 'id-map.csv')
      } catch (error) {
        throw ioError('OUTPUT_WRITE_FAILED', `cannot write artifacts: ${sanitizeMessage(error.message)}`)
      }

      const afterWrite = fileSha256(sourcePath)
      if (afterWrite !== source.sha256) {
        return finish(EXIT.IO, {
          outputs,
          errors: [{ code: 'SOURCE_CHANGED', message: 'source sha256 changed after writing; treat artifacts as stale' }],
        })
      }
    }

    summary.outputs = outputs
    summary.outDirName = outDir === null ? null : path.basename(outDir)
    if (options.write) summary.manifest = artifacts.manifest

    // Every output name is known before the summary is serialized, so the --report-json file
    // and stdout agree (including its own basename).
    if (reportJsonPath !== null) outputs.push(path.basename(reportJsonPath))

    // The run is successful at this point: mark it BEFORE persisting the summary so the
    // --report-json file never claims ok:false for a successful run.
    summary.ok = true
    if (reportJsonPath !== null) {
      try {
        writeFileAtomic(reportJsonPath, serializeJson(summary))
      } catch (error) {
        throw ioError('REPORT_WRITE_FAILED', `cannot write --report-json: ${sanitizeMessage(error.message)}`)
      }
      // Last line of defence: the source copy must still be byte-identical after every write.
      const afterReport = fileSha256(sourcePath)
      if (afterReport !== source.sha256) {
        return finish(EXIT.IO, {
          outputs,
          errors: [{ code: 'SOURCE_CHANGED', message: 'source sha256 changed after writing --report-json; treat outputs as stale' }],
        })
      }
    }

    return finish(EXIT.OK, { notes: summary.notes })
  } catch (error) {
    const exitCode =
      error instanceof CliError
        ? error.exitCode
        : EXIT.INTERNAL
    const code = error instanceof CliError ? error.code : 'INTERNAL_ERROR'
    const message = error instanceof CliError ? sanitizeMessage(error.message) : sanitizeMessage(error?.stack ?? error)
    const extra = {
      errors: [{ code, message }],
      notes: [modeNote(exitCode)],
    }
    if (options && typeof options.source === 'string') extra.sourceSha256 = null
    return finish(exitCode, extra)
  }
}

function modeNote(exitCode) {
  switch (exitCode) {
    case EXIT.CONTRACT:
      return 'contract/input invalid — nothing was written'
    case EXIT.POLICY:
      return 'policy refusal (protected path) — nothing was read or written'
    case EXIT.IO:
      return 'I/O failure — inspect the error, no partial artifacts are expected'
    default:
      return 'internal error — nothing should be imported from this run'
  }
}

const isMain =
  typeof process.argv[1] === 'string' &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url

if (isMain) {
  const { exitCode, summary } = runCli(process.argv.slice(2))
  process.stdout.write(serializeJson(summary))
  process.exitCode = exitCode
}
