/**
 * CandidateWriter — the D3 runtime guard for Stage 2B.
 *
 * This is the ONLY module that writes a harvested candidate into
 * `@restregular/dsh-memory`, and it may only call two methods on the injected
 * memory facade: `save(...)` and `getByIds(...)`.
 *
 * Hard lock (not configurable, not overridable by the caller):
 *   scope = 'custom:harvest-inbox'
 *   kind  = 'note'
 *   tags  = ['harvested', 'pending-review', ('rule:<ruleKind>')?]
 *   importance = 0.5
 *
 * The payload is built here from scratch: no supersedes / contradicts /
 * initial / expiresAt / id / tags / scope field can survive validation, and the
 * returned object is frozen. There is deliberately no method that accepts a
 * record id together with a modification, and no delete path at all.
 *
 * Static guard (grep-audited by test/writer.test.mjs): this file must not
 * mention any other memory API, must not import fs/http and must not perform
 * network I/O.
 */
import { isNonEmptyString, isPlainObject } from '../host/contract.mjs'

/** The single isolation scope Stage 2B/2C are allowed to write to. */
export const CANDIDATE_SCOPE = 'custom:harvest-inbox'
/** The host normalizes `custom:harvest-inbox` to the bare name; accept both. */
export const ACCEPTED_SCOPES = Object.freeze(['harvest-inbox', 'custom:harvest-inbox'])
export const CANDIDATE_KIND = 'note'
export const REQUIRED_TAGS = Object.freeze(['harvested', 'pending-review'])
export const CANDIDATE_IMPORTANCE = 0.5
export const MAX_CONTENT_LENGTH = 4000
/**
 * Stage 2C: the ONLY optional tag source. `origin:'remote'` appends
 * `origin:remote` so remote-extracted inbox rows stay distinguishable from the
 * deterministic Stage 2B rows. The caller cannot supply tags directly.
 */
export const CANDIDATE_ORIGINS = Object.freeze(['remote'])
export const ORIGIN_TAGS = Object.freeze({ remote: 'origin:remote' })

/** Machine-readable writer error codes (asserted by tests). */
export const WRITER_ERROR_CODES = Object.freeze({
  FORBIDDEN_FIELD: 'FORBIDDEN_FIELD',
  FORMAL_SCOPE: 'FORMAL_SCOPE',
  INVALID_KIND: 'INVALID_KIND',
  INVALID_CONTENT: 'INVALID_CONTENT',
  INVALID_TAGS: 'INVALID_TAGS',
  INVALID_IMPORTANCE: 'INVALID_IMPORTANCE',
  INVALID_ORIGIN: 'INVALID_ORIGIN',
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  WRITER_UNAVAILABLE: 'WRITER_UNAVAILABLE',
  WRITER_SAVE_FAILED: 'WRITER_SAVE_FAILED',
  WRITER_READ_FAILED: 'WRITER_READ_FAILED',
  WRITER_RESPONSE_MISMATCH: 'WRITER_RESPONSE_MISMATCH',
})

const CODES = WRITER_ERROR_CODES

/** Error type carrying a machine-readable `code`. Never silently coerced. */
export class CandidateWriterError extends Error {
  constructor(code, message, details) {
    super(message)
    this.name = 'CandidateWriterError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

function writerFail(code, message, details) {
  throw new CandidateWriterError(code, message, details)
}

const ALLOWED_INPUT_KEYS = new Set(['content', 'ruleKind', 'importance', 'origin'])
/** Fields that would escape the isolation scope or the 2PC ownership. */
const FORBIDDEN_INPUT_KEYS = new Set(['supersedes', 'contradicts', 'initial', 'id'])
const RULE_KIND_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/

/** Build the forced payload. Exported for tests only; always frozen. */
export function buildForcedPayload(input) {
  const ruleKind = input.ruleKind
  const origin = input.origin
  const tags = [...REQUIRED_TAGS]
  if (isNonEmptyString(ruleKind)) tags.push(`rule:${ruleKind}`)
  if (isNonEmptyString(origin) && Object.prototype.hasOwnProperty.call(ORIGIN_TAGS, origin)) {
    tags.push(ORIGIN_TAGS[origin])
  }
  return Object.freeze({
    content: input.content,
    scope: CANDIDATE_SCOPE,
    kind: CANDIDATE_KIND,
    tags: Object.freeze(tags),
    importance: CANDIDATE_IMPORTANCE,
  })
}

/**
 * Runtime validation. Throws CandidateWriterError before any memory call.
 * @param {unknown} input
 * @returns {Readonly<{content:string,scope:string,kind:string,tags:readonly string[],importance:number}>}
 */
export function validateCandidate(input) {
  if (!isPlainObject(input)) {
    writerFail(CODES.INVALID_CONTENT, 'candidate must be a plain object')
  }
  const keys = Object.keys(input)
  for (const key of keys) {
    if (key === 'scope') {
      writerFail(
        CODES.FORMAL_SCOPE,
        "candidate scope is fixed to 'custom:harvest-inbox'; explicit scope is forbidden",
        { field: key },
      )
    }
    if (key === 'tags') {
      writerFail(CODES.INVALID_TAGS, 'candidate tags are fixed; tag overrides are forbidden', { field: key })
    }
    if (FORBIDDEN_INPUT_KEYS.has(key)) {
      writerFail(CODES.FORBIDDEN_FIELD, `candidate field '${key}' is forbidden`, { field: key })
    }
    if (key === 'kind') {
      if (input.kind !== CANDIDATE_KIND) {
        writerFail(CODES.INVALID_KIND, `candidate kind must be '${CANDIDATE_KIND}', got '${String(input.kind)}'`, {
          field: key,
          value: String(input.kind),
        })
      }
      writerFail(CODES.FORBIDDEN_FIELD, "candidate kind is fixed to 'note'; explicit kind is forbidden", {
        field: key,
      })
    }
    if (!ALLOWED_INPUT_KEYS.has(key)) {
      writerFail(CODES.FORBIDDEN_FIELD, `candidate field '${key}' is not allowed`, { field: key })
    }
  }

  const { content, ruleKind, importance, origin } = input
  if (typeof content !== 'string' || content.trim().length === 0) {
    writerFail(CODES.INVALID_CONTENT, 'candidate content must be a non-empty string')
  }
  if (content.length > MAX_CONTENT_LENGTH) {
    writerFail(CODES.INVALID_CONTENT, `candidate content is longer than ${MAX_CONTENT_LENGTH} characters`, {
      length: content.length,
    })
  }
  if (ruleKind !== undefined && ruleKind !== null) {
    if (typeof ruleKind !== 'string' || !RULE_KIND_PATTERN.test(ruleKind)) {
      writerFail(CODES.INVALID_KIND, `ruleKind '${String(ruleKind)}' is not a valid rule label`, {
        field: 'ruleKind',
      })
    }
  }
  if (importance !== undefined && importance !== null) {
    if (typeof importance !== 'number' || !Number.isFinite(importance)) {
      writerFail(CODES.INVALID_IMPORTANCE, 'candidate importance must be a finite number when supplied')
    }
  }
  if (origin !== undefined && origin !== null) {
    if (typeof origin !== 'string' || !CANDIDATE_ORIGINS.includes(origin)) {
      writerFail(CODES.INVALID_ORIGIN, `origin '${String(origin)}' is not an accepted candidate origin`, {
        field: 'origin',
      })
    }
  }

  return buildForcedPayload({
    content,
    ruleKind: isNonEmptyString(ruleKind) ? ruleKind : null,
    origin: typeof origin === 'string' ? origin : null,
  })
}

function recordMatchesId(record, id) {
  if (!record || typeof record !== 'object') return false
  if (typeof record.id !== 'string' || record.id.length === 0) return false
  return record.id === id || record.id.startsWith(id) || id.startsWith(record.id)
}

function pickRecord(result, id) {
  if (Array.isArray(result)) {
    return result.find((record) => recordMatchesId(record, id)) ?? null
  }
  if (isPlainObject(result)) {
    if (Array.isArray(result.records)) {
      return result.records.find((record) => recordMatchesId(record, id)) ?? null
    }
    if (Array.isArray(result.items)) {
      return result.items.find((record) => recordMatchesId(record, id)) ?? null
    }
    if (recordMatchesId(result, id)) return result
  }
  return null
}

function verifyWrittenRecord(record, payload) {
  if (!isPlainObject(record)) {
    writerFail(CODES.WRITER_RESPONSE_MISMATCH, 'memory save did not return a record object')
  }
  if (!isNonEmptyString(record.id)) {
    writerFail(CODES.WRITER_RESPONSE_MISMATCH, 'memory save returned a record without a string id')
  }
  if (!ACCEPTED_SCOPES.includes(record.scope)) {
    writerFail(
      CODES.WRITER_RESPONSE_MISMATCH,
      `memory save returned scope '${String(record.scope)}' instead of '${CANDIDATE_SCOPE}'`,
      { scope: String(record.scope) },
    )
  }
  if (record.kind !== CANDIDATE_KIND) {
    writerFail(
      CODES.WRITER_RESPONSE_MISMATCH,
      `memory save returned kind '${String(record.kind)}' instead of '${CANDIDATE_KIND}'`,
      { kind: String(record.kind) },
    )
  }
  const tags = Array.isArray(record.tags) ? record.tags : []
  for (const tag of REQUIRED_TAGS) {
    if (!tags.includes(tag)) {
      writerFail(CODES.WRITER_RESPONSE_MISMATCH, `memory save returned a record missing required tag '${tag}'`, {
        tag,
        tags,
      })
    }
  }
  return record
}

/**
 * Create the frozen candidate writer.
 * @param {{memory:object, logger?:{warn?:Function, info?:Function}}} deps
 */
export function createCandidateWriter(deps = {}) {
  const memory = deps.memory
  const logger = deps.logger && typeof deps.logger === 'object' ? deps.logger : {}
  if (!memory || typeof memory.save !== 'function' || typeof memory.getByIds !== 'function') {
    writerFail(CODES.WRITER_UNAVAILABLE, 'candidate writer requires a memory facade with save() and getByIds()')
  }

  function log(level, message) {
    const handler = typeof logger[level] === 'function' ? logger[level] : null
    if (!handler) return
    try {
      handler(`[candidate-writer] ${message}`)
    } catch {
      /* logging must never break a write */
    }
  }

  async function write(input) {
    const payload = validateCandidate(input)
    let record
    try {
      record = await memory.save(payload)
    } catch (error) {
      writerFail(
        CODES.WRITER_SAVE_FAILED,
        `memory save rejected the candidate: ${String((error && error.message) || error)}`,
        { cause: String((error && error.message) || error) },
      )
    }
    const verified = verifyWrittenRecord(record, payload)
    log('info', `wrote candidate record ${String(verified.id)}`)
    return verified
  }

  async function getById(id) {
    if (!isNonEmptyString(id)) {
      writerFail(CODES.INVALID_ARGUMENT, 'getById requires a non-empty record id')
    }
    let result
    try {
      result = await memory.getByIds([id])
    } catch (error) {
      writerFail(
        CODES.WRITER_READ_FAILED,
        `memory getByIds failed: ${String((error && error.message) || error)}`,
        { cause: String((error && error.message) || error) },
      )
    }
    return pickRecord(result, id)
  }

  async function exists(id) {
    return Boolean(await getById(id))
  }

  function validate(input) {
    return validateCandidate(input)
  }

  return Object.freeze({
    validateCandidate: validate,
    write,
    getById,
    exists,
    scope: CANDIDATE_SCOPE,
    kind: CANDIDATE_KIND,
    requiredTags: REQUIRED_TAGS,
    importance: CANDIDATE_IMPORTANCE,
  })
}

/** True when `value` is a writer produced by createCandidateWriter. */
export function isCandidateWriter(value) {
  return Boolean(value) && typeof value.write === 'function' && Object.isFrozen(value)
}
