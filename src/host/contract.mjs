/**
 * Runtime guards, error codes and tiny shared helpers.
 *
 * Stage 2A hard rules encoded here:
 *   - only the `shadow` watermark lane may be written (assertStage2aLane);
 *   - seen_digests / budget_ledger repository methods throw
 *     NOT_AUTHORIZED_IN_STAGE_2A unless the store was explicitly opened with
 *     allowStage2B (tests only, default false);
 *   - nothing in this module talks to the network, the model or DSH sessions.
 */
import fs from 'node:fs'
import path from 'node:path'

/** Stable error codes. Tests and the root agent assert on these. */
export const ERROR_CODES = Object.freeze({
  LANE_NOT_AUTHORIZED_IN_STAGE_2A: 'LANE_NOT_AUTHORIZED_IN_STAGE_2A',
  NOT_AUTHORIZED_IN_STAGE_2A: 'NOT_AUTHORIZED_IN_STAGE_2A',
  INVALID_LANE: 'INVALID_LANE',
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  DB_PATH_REQUIRED: 'DB_PATH_REQUIRED',
  STATE_DB_OPEN_FAILED: 'STATE_DB_OPEN_FAILED',
  STATE_DB_FUTURE_VERSION: 'STATE_DB_FUTURE_VERSION',
  STATE_DB_INVALID_SCHEMA: 'STATE_DB_INVALID_SCHEMA',
  STORE_CLOSED: 'STORE_CLOSED',
  DUPLICATE_CANDIDATE_KEY: 'DUPLICATE_CANDIDATE_KEY',
  DUPLICATE_REQUEST_ID: 'DUPLICATE_REQUEST_ID',
  BUDGET_ENTRY_NOT_FOUND: 'BUDGET_ENTRY_NOT_FOUND',
  EVIDENCE_WRITE_FAILED: 'EVIDENCE_WRITE_FAILED',
  TRACKER_UNAVAILABLE: 'TRACKER_UNAVAILABLE',
  TRACKER_STOPPED: 'TRACKER_STOPPED',
  TASK_ABORTED: 'TASK_ABORTED',
  // --- Stage 2B ---
  LANE_NOT_AUTHORIZED_IN_STAGE_2B: 'LANE_NOT_AUTHORIZED_IN_STAGE_2B',
  CANDIDATE_ALREADY_EXISTS: 'CANDIDATE_ALREADY_EXISTS',
  SEEN_DIGEST_NOT_FOUND: 'SEEN_DIGEST_NOT_FOUND',
  INVALID_STATE_TRANSITION: 'INVALID_STATE_TRANSITION',
  // --- Stage 2C (D6 remote budget) ---
  LANE_NOT_AUTHORIZED_IN_STAGE_2C: 'LANE_NOT_AUTHORIZED_IN_STAGE_2C',
  BUDGET_DAILY_CALL_CAP: 'BUDGET_DAILY_CALL_CAP',
  BUDGET_DAILY_INPUT_CAP: 'BUDGET_DAILY_INPUT_CAP',
  BUDGET_DAILY_OUTPUT_CAP: 'BUDGET_DAILY_OUTPUT_CAP',
  BUDGET_PER_CALL_INPUT_CAP: 'BUDGET_PER_CALL_INPUT_CAP',
  BUDGET_PER_CALL_OUTPUT_CAP: 'BUDGET_PER_CALL_OUTPUT_CAP',
  BUDGET_CONCURRENCY: 'BUDGET_CONCURRENCY',
  BUDGET_NOT_RESERVED: 'BUDGET_NOT_RESERVED',
  BUDGET_USAGE_SOURCE_INVALID: 'BUDGET_USAGE_SOURCE_INVALID',
})

/** Every lane the schema knows about. */
export const LANES = Object.freeze(['shadow', 'local', 'remote'])
/** Stage 2A may only write this lane. */
export const STAGE_2A_WRITABLE_LANES = Object.freeze(['shadow'])

/** Error type carrying a machine-readable `code` (and optional details). */
export class HarvesterError extends Error {
  constructor(code, message, details) {
    super(message)
    this.name = 'HarvesterError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}

/** Throw a HarvesterError. */
export function fail(code, message, details) {
  throw new HarvesterError(code, message, details)
}

export function isHarvesterError(error) {
  return error instanceof HarvesterError
}

export function hasErrorCode(error, code) {
  return Boolean(error) && error.code === code
}

/** Reject unknown lane names (schema CHECK guard gives a clearer error). */
export function assertKnownLane(lane) {
  if (!LANES.includes(lane)) {
    fail(ERROR_CODES.INVALID_LANE, `unknown watermark lane: ${String(lane)} (expected ${LANES.join('|')})`, { lane })
  }
  return lane
}

/**
 * Stage 2A guard: writing any lane other than `shadow` is a hard failure.
 * @param {string} lane
 * @returns {string} the lane, when it is `shadow`
 */
export function assertStage2aLane(lane) {
  assertKnownLane(lane)
  if (lane !== 'shadow') {
    fail(
      ERROR_CODES.LANE_NOT_AUTHORIZED_IN_STAGE_2A,
      `lane '${lane}' cannot be advanced in Stage 2A (shadow only)`,
      { lane },
    )
  }
  return lane
}

/**
 * Stage 2B guard: the local watermark lane is the only lane Stage 2B may
 * advance. `remote` is permanently forbidden; any other lane name is invalid.
 * @param {string} lane
 * @returns {string} the lane, when it is `local`
 */
export function assertLocalLane(lane) {
  assertKnownLane(lane)
  if (lane === 'remote') {
    fail(
      ERROR_CODES.LANE_NOT_AUTHORIZED_IN_STAGE_2B,
      "lane 'remote' is forbidden: Stage 2B may only advance the local lane",
      { lane },
    )
  }
  if (lane !== 'local') {
    fail(ERROR_CODES.INVALID_LANE, `advanceLocalWatermark only accepts lane 'local', got '${lane}'`, { lane })
  }
  return lane
}

/**
 * Stage 2B guard for seen_digests / budget_ledger write+read APIs.
 * Production paths always open the store with allowStage2B=false.
 */
export function assertStage2bAuthorized(allowStage2B, operation) {
  if (allowStage2B !== true) {
    fail(
      ERROR_CODES.NOT_AUTHORIZED_IN_STAGE_2A,
      `${operation} is not authorized in Stage 2A (seen_digests/budget_ledger must stay empty)`,
      { operation },
    )
  }
}

/**
 * Stage 2C guard: the `remote` watermark lane is the only lane the remote
 * extractor may advance. `local`/`shadow` stay forbidden so a remote pass can
 * never make a local lane look "already harvested by the deterministic lane".
 * @param {string} lane
 * @returns {string} the lane, when it is `remote`
 */
export function assertRemoteLane(lane) {
  assertKnownLane(lane)
  if (lane !== 'remote') {
    fail(
      ERROR_CODES.LANE_NOT_AUTHORIZED_IN_STAGE_2C,
      `advanceRemoteWatermark only accepts lane 'remote', got '${lane}'`,
      { lane },
    )
  }
  return lane
}

export function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

export function isFiniteInteger(value) {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value)
}

/**
 * Coerce a JSON/YAML config value to a finite integer, falling back on the
 * default (never throws: config must not break plugin boot).
 */
export function toFiniteInt(value, fallback, options = {}) {
  const { min = Number.NEGATIVE_INFINITY, max = Number.POSITIVE_INFINITY } = options
  let candidate = value
  if (typeof candidate === 'string' && candidate.trim() !== '') candidate = Number(candidate)
  if (typeof candidate !== 'number' || !Number.isFinite(candidate)) return fallback
  const rounded = Math.trunc(candidate)
  if (rounded < min || rounded > max) return fallback
  return rounded
}

export function toBoolean(value, fallback = false) {
  if (typeof value === 'boolean') return value
  if (value === 'true' || value === 1 || value === '1') return true
  if (value === 'false' || value === 0 || value === '0') return false
  return fallback
}

/** Read a Cordis service without ever throwing at boot.
 * Property access is gated by Cordis' inject contract, so fall back to ctx.get()
 * (available to every plugin) before reporting the service as absent. */
export function readService(ctx, name) {
  if (ctx === null || ctx === undefined) return null
  try {
    const value = ctx[name]
    if (value !== undefined) return value
  } catch {
    /* property access without inject throws; fall through to ctx.get */
  }
  try {
    if (typeof ctx.get === 'function') {
      const value = ctx.get(name)
      if (value !== undefined && value !== null) return value
    }
  } catch {
    /* ctx.get may throw while the service is not yet registered */
  }
  return null
}

/** Create a directory recursively, ignoring "already exists". */
export function ensureDirectory(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true })
  return dirPath
}

/**
 * Atomically write JSON (temp file + rename). Used for evidence files only.
 * @returns {string} absolute path written
 */
export function writeJsonFileAtomic(filePath, value) {
  if (!isNonEmptyString(filePath)) {
    fail(ERROR_CODES.INVALID_ARGUMENT, 'writeJsonFileAtomic requires a non-empty file path')
  }
  const absolute = path.resolve(filePath)
  const directory = path.dirname(absolute)
  const temp = path.join(directory, `.${path.basename(absolute)}.${process.pid}.${Date.now()}.tmp`)
  try {
    ensureDirectory(directory)
    fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    fs.renameSync(temp, absolute)
  } catch (error) {
    try {
      fs.rmSync(temp, { force: true })
    } catch {
      /* best effort */
    }
    fail(ERROR_CODES.EVIDENCE_WRITE_FAILED, `failed to write evidence file ${absolute}: ${error.message}`, {
      path: absolute,
      cause: String(error && error.message),
    })
  }
  return absolute
}

/** Round a duration for evidence output. */
export function roundMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.round(value * 100) / 100
}
