/**
 * Own state DB (node:sqlite DatabaseSync).
 *
 * Stage 2A write scope: schema / PRAGMA bootstrap (user_version 0 -> 1) and
 * scan_watermarks rows for lane 'shadow'.
 *
 * Stage 2B (opt-in via `allowStage2B:true`, only `mode:'harvest-once'`):
 *   - `local` watermark advancement (never `remote`);
 *   - seen_digests two-phase lifecycle prepared -> submitted -> confirmed,
 *     plus `orphaned` for conservative pausing.
 * budget_ledger stays untouched in Stage 2B (0 rows).
 *
 * Stage 2C (same `allowStage2B:true` opt-in, only `mode:'remote-once'`):
 *   - budget_ledger rows for lane `remote` through the transactional
 *     `reserveRemoteBudget` / `settleRemoteBudget` API (D6 caps are hard
 *     constants, a caller may only pass *lower* caps and they are re-clamped
 *     here);
 *   - `remote` watermark advancement only (`advanceRemoteWatermark`).
 *   No schema change: user_version stays 1 and no table/column is added.
 *
 * Timings: every public call is measured with performance.now(); a rolling
 * `maxOpMs` is kept for evidence.
 */
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import {
  ERROR_CODES,
  assertKnownLane,
  assertLocalLane,
  assertRemoteLane,
  assertStage2aLane,
  assertStage2bAuthorized,
  fail,
  isFiniteInteger,
  isNonEmptyString,
  toFiniteInt,
} from '../host/contract.mjs'

export const SCHEMA_VERSION = 1
export const BUSY_TIMEOUT_MS = 5000
export const BUSINESS_TABLES = Object.freeze(['scan_watermarks', 'seen_digests', 'budget_ledger'])
export const SEEN_DIGEST_STATUSES = Object.freeze([
  'prepared',
  'submitted',
  'confirmed',
  'rejected',
  'superseded',
  'orphaned',
])
export const BUDGET_STATUSES = Object.freeze(['reserved', 'settled', 'released', 'orphaned'])
export const BUDGET_LANES = Object.freeze(['local', 'remote'])
export const BUDGET_USAGE_SOURCES = Object.freeze(['reported', 'reserved-fallback', 'failure-fallback'])

/**
 * D6 hard caps — Stage 2C. These are constants: configuration may only lower a
 * limit. The store re-clamps every caller supplied cap set, so a buggy or
 * malicious caller cannot raise them.
 */
export const D6_LIMITS = Object.freeze({
  dailyCalls: 3,
  dailyInputTokens: 24000,
  dailyOutputTokens: 4000,
  perCallInputTokens: 8000,
  perCallOutputTokens: 1300,
  concurrency: 1,
})

const D6_CAP_KEYS = Object.freeze(Object.keys(D6_LIMITS))

function clampCaps(caps) {
  const source = caps && typeof caps === 'object' ? caps : {}
  const clamped = {}
  for (const key of D6_CAP_KEYS) {
    const raw = toFiniteInt(source[key], D6_LIMITS[key], { min: 1 })
    clamped[key] = Math.min(raw, D6_LIMITS[key])
  }
  return clamped
}

const SCHEMA_PATH = fileURLToPath(new URL('./schema.sql', import.meta.url))

const REQUIRED_COLUMNS = Object.freeze({
  scan_watermarks: ['lane', 'session_id', 'last_seq', 'last_event_time', 'updated_at'],
  seen_digests: [
    'id',
    'candidate_key',
    'source_key',
    'content_digest',
    'memory_record_id',
    'status',
    'extractor_version',
    'created_at',
    'updated_at',
  ],
  budget_ledger: [
    'id',
    'utc_date',
    'request_id',
    'lane',
    'reserved_input',
    'reserved_output',
    'settled_input',
    'settled_output',
    'status',
    'created_at',
    'settled_at',
  ],
})

function toPlainRow(row) {
  return row === undefined || row === null ? null : { ...row }
}

function toPlainRows(rows) {
  return Array.isArray(rows) ? rows.map((row) => ({ ...row })) : []
}

function watermarkFromRow(row) {
  if (!row) return null
  const plain = { ...row }
  return {
    lane: plain.lane,
    sessionId: plain.session_id,
    lastSeq: Number(plain.last_seq),
    lastEventTime: Number(plain.last_event_time),
    updatedAt: Number(plain.updated_at),
  }
}

function isUniqueConstraintError(error) {
  const message = String((error && error.message) || error || '')
  return /UNIQUE constraint failed/i.test(message)
}

/** Transaction helper: single short statement, never across an await. */
function withImmediateTransaction(db, run) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = run()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* rollback is best effort */
    }
    throw error
  }
}

export class StateStore {
  /**
   * @param {object} options
   * @param {string} options.path absolute or relative state DB path
   * @param {boolean} [options.allowStage2B=false] tests only; production always false
   * @param {() => number} [options.now]
   */
  constructor(options = {}) {
    const { path: dbPath, allowStage2B = false, now = () => Date.now() } = options
    if (!isNonEmptyString(dbPath)) {
      fail(ERROR_CODES.DB_PATH_REQUIRED, 'state DB path is required')
    }
    this.path = dbPath
    this.allowStage2B = allowStage2B === true
    this.now = typeof now === 'function' ? now : () => Date.now()
    this.closed = false
    this.timing = { calls: 0, lastOpMs: 0, maxOpMs: 0, totalOpMs: 0 }
    // Reuse compiled statements: every repository call used to re-prepare its
    // SQL, which dominated short cache-hit/QPS workloads.
    this._statements = new Map()

    try {
      fs.mkdirSync(this._directory(), { recursive: true })
      this.db = new DatabaseSync(dbPath)
    } catch (error) {
      fail(ERROR_CODES.STATE_DB_OPEN_FAILED, `cannot open state DB ${dbPath}: ${error.message}`, {
        path: dbPath,
      })
    }

    try {
      this._bootstrap()
    } catch (error) {
      try {
        this.db.close()
      } catch {
        /* best effort */
      }
      throw error
    }
  }

  /** Convenience factory. */
  static open(options = {}) {
    return new StateStore(options)
  }

  _directory() {
    const index = Math.max(this.path.lastIndexOf('/'), this.path.lastIndexOf('\\'))
    return index <= 0 ? '.' : this.path.slice(0, index)
  }

  // ---------------------------------------------------------------- bootstrap

  _bootstrap() {
    this.exec('PRAGMA journal_mode = WAL')
    this.exec('PRAGMA synchronous = FULL')
    this.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
    this.exec('PRAGMA foreign_keys = ON')

    const version = this._readUserVersion()
    if (version === 0) {
      this._applySchema()
      this.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    } else if (version === 1) {
      this._validateSchema()
      // Validation is the contract; nothing to migrate in Stage 2A.
    } else {
      fail(
        ERROR_CODES.STATE_DB_FUTURE_VERSION,
        `state DB schema version ${version} is newer than supported ${SCHEMA_VERSION}`,
        { path: this.path, version, supported: SCHEMA_VERSION },
      )
    }
    // Defensive: after bootstrap the schema must be exactly present.
    this._validateSchema()
  }

  _applySchema() {
    const sql = fs.readFileSync(SCHEMA_PATH, 'utf8')
    this.exec(sql)
  }

  _readUserVersion() {
    const row = this._prepare('PRAGMA user_version').get()
    return Number((row && row.user_version) || 0)
  }

  _tableNames() {
    const rows = this._prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    ).all()
    return toPlainRows(rows).map((row) => String(row.name))
  }

  _columnNames(table) {
    const rows = this._prepare(`PRAGMA table_info(${table})`).all()
    return toPlainRows(rows).map((row) => String(row.name))
  }

  _validateSchema() {
    const tables = this._tableNames()
    for (const table of BUSINESS_TABLES) {
      if (!tables.includes(table)) {
        fail(ERROR_CODES.STATE_DB_INVALID_SCHEMA, `state DB is missing table '${table}'`, {
          path: this.path,
          table,
          tables,
        })
      }
      const columns = this._columnNames(table)
      const missing = REQUIRED_COLUMNS[table].filter((column) => !columns.includes(column))
      if (missing.length > 0) {
        fail(
          ERROR_CODES.STATE_DB_INVALID_SCHEMA,
          `state DB table '${table}' is missing columns: ${missing.join(', ')}`,
          { path: this.path, table, missing },
        )
      }
    }
  }

  // ------------------------------------------------------------------ plumbing

  _ensureOpen() {
    if (this.closed) fail(ERROR_CODES.STORE_CLOSED, `state DB is closed: ${this.path}`)
    if (!this.db) fail(ERROR_CODES.STORE_CLOSED, `state DB is not open: ${this.path}`)
  }

  _measure(run) {
    const startedAt = performance.now()
    try {
      return run()
    } finally {
      const elapsed = performance.now() - startedAt
      this.timing.calls += 1
      this.timing.lastOpMs = elapsed
      this.timing.totalOpMs += elapsed
      if (elapsed > this.timing.maxOpMs) this.timing.maxOpMs = elapsed
    }
  }

  _prepare(sql) {
    this._ensureOpen()
    let statement = this._statements.get(sql)
    if (statement === undefined) {
      statement = this.db.prepare(sql)
      this._statements.set(sql, statement)
    }
    return statement
  }

  /** Public: execute raw SQL (multiple statements allowed), measured. */
  exec(sql) {
    return this._measure(() => {
      this._ensureOpen()
      this.db.exec(sql)
    })
  }

  /** Public: prepare a statement, measured. */
  prepare(sql) {
    return this._measure(() => this._prepare(sql))
  }

  timingSnapshot() {
    return {
      calls: this.timing.calls,
      lastOpMs: Math.round(this.timing.lastOpMs * 100) / 100,
      maxOpMs: Math.round(this.timing.maxOpMs * 100) / 100,
      totalOpMs: Math.round(this.timing.totalOpMs * 100) / 100,
    }
  }

  // -------------------------------------------------------------- watermarks

  /** @returns {{lane:string,sessionId:string,lastSeq:number,lastEventTime:number,updatedAt:number}|null} */
  getWatermark(lane, sessionId) {
    assertKnownLane(lane)
    if (!isNonEmptyString(sessionId)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'getWatermark requires a non-empty sessionId')
    }
    return this._measure(() => {
      const row = this._prepare(
        'SELECT lane, session_id, last_seq, last_event_time, updated_at FROM scan_watermarks WHERE lane = ? AND session_id = ?',
      ).get(lane, sessionId)
      return watermarkFromRow(toPlainRow(row))
    })
  }

  /** @returns {Array<object>} ordered by session_id ascending */
  listWatermarks(lane) {
    assertKnownLane(lane)
    return this._measure(() => {
      const rows = this._prepare(
        'SELECT lane, session_id, last_seq, last_event_time, updated_at FROM scan_watermarks WHERE lane = ? ORDER BY session_id ASC',
      ).all(lane)
      return toPlainRows(rows).map(watermarkFromRow)
    })
  }

  /**
   * Advance the shadow watermark (Stage 2A: shadow only).
   * Monotonic: last_seq / last_event_time never move backwards.
   * @param {{lane:string,sessionId:string,lastSeq:number,lastEventTime:number,now?:number}} input
   */
  advanceWatermark(input = {}) {
    const { lane } = input
    assertStage2aLane(lane)
    return this._advanceWatermarkRow(lane, input)
  }

  /**
   * Stage 2B: advance the `local` lane only. Requires allowStage2B:true.
   * `remote` throws LANE_NOT_AUTHORIZED_IN_STAGE_2B; every other lane is invalid.
   * @param {{lane?:'local',sessionId:string,lastSeq:number,lastEventTime:number,now?:number}} input
   */
  advanceLocalWatermark(input = {}) {
    assertStage2bAuthorized(this.allowStage2B, 'advanceLocalWatermark')
    const { lane = 'local' } = input
    assertLocalLane(lane)
    return this._advanceWatermarkRow(lane, input)
  }

  /**
   * Stage 2C: advance the `remote` lane only. Requires allowStage2B:true.
   * The remote lane is completely independent from `local`/`shadow`, so a remote
   * pass can never make the deterministic lane look done (and vice versa).
   * @param {{lane?:'remote',sessionId:string,lastSeq:number,lastEventTime:number,now?:number}} input
   */
  advanceRemoteWatermark(input = {}) {
    assertStage2bAuthorized(this.allowStage2B, 'advanceRemoteWatermark')
    const { lane = 'remote' } = input
    assertRemoteLane(lane)
    return this._advanceWatermarkRow(lane, input)
  }

  /** Shared monotonic watermark UPSERT (single short transaction, no await). */
  _advanceWatermarkRow(lane, input = {}) {
    const { sessionId, lastEventTime = 0, now } = input
    const lastSeq = isFiniteInteger(input.lastSeq) ? input.lastSeq : toFiniteInt(input.lastSeq, -1)
    if (!isNonEmptyString(sessionId)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'advanceWatermark requires a non-empty sessionId')
    }
    if (!isFiniteInteger(lastSeq) || lastSeq < -1) {
      fail(ERROR_CODES.INVALID_ARGUMENT, `advanceWatermark got an invalid lastSeq: ${String(input.lastSeq)}`)
    }
    const eventTime = toFiniteInt(lastEventTime, 0)
    const updatedAt = isFiniteInteger(now) ? now : this.now()
    return this._measure(() => {
      withImmediateTransaction(this.db, () => {
        this._prepare(
          `INSERT INTO scan_watermarks (lane, session_id, last_seq, last_event_time, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(lane, session_id) DO UPDATE SET
             last_seq = MAX(scan_watermarks.last_seq, excluded.last_seq),
             last_event_time = MAX(scan_watermarks.last_event_time, excluded.last_event_time),
             updated_at = excluded.updated_at`,
        ).run(lane, sessionId, lastSeq, eventTime, updatedAt)
      })
      return this.getWatermark(lane, sessionId)
    })
  }

  // ------------------------------------------------------- Stage 2B (guarded)

  /**
   * Stage 2B only. Always throws NOT_AUTHORIZED_IN_STAGE_2A unless the store was
   * opened with allowStage2B:true. No scan/plugin path calls this in Stage 2A.
   */
  insertSeenDigest(input = {}) {
    assertStage2bAuthorized(this.allowStage2B, 'insertSeenDigest')
    const {
      candidateKey,
      sourceKey,
      contentDigest,
      memoryRecordId = null,
      status = 'prepared',
      extractorVersion,
      now,
    } = input
    for (const [field, value] of [
      ['candidateKey', candidateKey],
      ['sourceKey', sourceKey],
      ['contentDigest', contentDigest],
      ['extractorVersion', extractorVersion],
    ]) {
      if (!isNonEmptyString(value)) {
        fail(ERROR_CODES.INVALID_ARGUMENT, `insertSeenDigest requires a non-empty ${field}`)
      }
    }
    if (!SEEN_DIGEST_STATUSES.includes(status)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, `insertSeenDigest got an invalid status: ${String(status)}`)
    }
    const at = isFiniteInteger(now) ? now : this.now()
    return this._measure(() => {
      try {
        const result = this._prepare(
          `INSERT INTO seen_digests
             (candidate_key, source_key, content_digest, memory_record_id, status, extractor_version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(candidateKey, sourceKey, contentDigest, memoryRecordId, status, extractorVersion, at, at)
        return { id: Number(result.lastInsertRowid) }
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          fail(ERROR_CODES.DUPLICATE_CANDIDATE_KEY, `candidate_key already exists: ${candidateKey}`, {
            candidateKey,
          })
        }
        throw error
      }
    })
  }

  /** Stage 2B only (guarded like insertSeenDigest). */
  getSeenDigestByCandidateKey(candidateKey) {
    assertStage2bAuthorized(this.allowStage2B, 'getSeenDigestByCandidateKey')
    if (!isNonEmptyString(candidateKey)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'getSeenDigestByCandidateKey requires a non-empty candidateKey')
    }
    return this._measure(() => {
      const row = this._prepare('SELECT * FROM seen_digests WHERE candidate_key = ?').get(candidateKey)
      return toPlainRow(row)
    })
  }

  /** Stage 2B only. First row (lowest id) with this source_key. */
  getSeenDigestBySourceKey(sourceKey) {
    assertStage2bAuthorized(this.allowStage2B, 'getSeenDigestBySourceKey')
    if (!isNonEmptyString(sourceKey)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'getSeenDigestBySourceKey requires a non-empty sourceKey')
    }
    return this._measure(() => {
      const row = this._prepare('SELECT * FROM seen_digests WHERE source_key = ? ORDER BY id ASC LIMIT 1').get(
        sourceKey,
      )
      return toPlainRow(row)
    })
  }

  /**
   * Stage 2B only. First row with this content_digest whose status is in
   * `statuses` (default: submitted/confirmed — the "already persisted" set).
   */
  getSeenDigestByContentDigest(contentDigest, statuses = ['submitted', 'confirmed']) {
    assertStage2bAuthorized(this.allowStage2B, 'getSeenDigestByContentDigest')
    if (!isNonEmptyString(contentDigest)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'getSeenDigestByContentDigest requires a non-empty contentDigest')
    }
    const list = Array.isArray(statuses) ? statuses.filter((status) => SEEN_DIGEST_STATUSES.includes(status)) : []
    if (list.length === 0) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'getSeenDigestByContentDigest requires at least one known status')
    }
    const placeholders = list.map(() => '?').join(', ')
    return this._measure(() => {
      const row = this._prepare(
        `SELECT * FROM seen_digests WHERE content_digest = ? AND status IN (${placeholders}) ORDER BY id ASC LIMIT 1`,
      ).get(contentDigest, ...list)
      return toPlainRow(row)
    })
  }

  /**
   * Stage 2B only: insert a `prepared` row (2PC step 1).
   * Duplicate candidate_key throws CANDIDATE_ALREADY_EXISTS; the existing row can
   * then be read with getSeenDigestByCandidateKey.
   * @returns {object} the inserted row
   */
  insertPreparedCandidate(input = {}) {
    assertStage2bAuthorized(this.allowStage2B, 'insertPreparedCandidate')
    const { candidateKey, sourceKey, contentDigest, extractorVersion, now } = input
    if (!isNonEmptyString(candidateKey)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'insertPreparedCandidate requires a non-empty candidateKey')
    }
    try {
      this.insertSeenDigest({
        candidateKey,
        sourceKey,
        contentDigest,
        extractorVersion,
        status: 'prepared',
        now,
      })
    } catch (error) {
      if (error && error.code === ERROR_CODES.DUPLICATE_CANDIDATE_KEY) {
        fail(ERROR_CODES.CANDIDATE_ALREADY_EXISTS, `candidate_key already exists: ${candidateKey}`, {
          candidateKey,
          sourceKey,
        })
      }
      throw error
    }
    return this.getSeenDigestByCandidateKey(candidateKey)
  }

  /** Shared 2PC transition helper: expected statuses -> next status. */
  _transitionCandidate(candidateKey, nextStatus, expectedStatuses, patch = {}) {
    assertStage2bAuthorized(this.allowStage2B, `mark${nextStatus}`)
    if (!isNonEmptyString(candidateKey)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, `mark${nextStatus} requires a non-empty candidateKey`)
    }
    const at = isFiniteInteger(patch.now) ? patch.now : this.now()
    const setMemoryRecordId = Object.prototype.hasOwnProperty.call(patch, 'memoryRecordId')
    const memoryRecordId = patch.memoryRecordId === undefined ? null : patch.memoryRecordId
    if (setMemoryRecordId && memoryRecordId !== null && !isNonEmptyString(memoryRecordId)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, `mark${nextStatus} requires a non-empty memoryRecordId`)
    }
    return this._measure(() => {
      const current = this._prepare('SELECT * FROM seen_digests WHERE candidate_key = ?').get(candidateKey)
      if (!current) {
        fail(ERROR_CODES.SEEN_DIGEST_NOT_FOUND, `no seen_digests row for candidate_key: ${candidateKey}`, {
          candidateKey,
        })
      }
      if (!expectedStatuses.includes(current.status)) {
        fail(
          ERROR_CODES.INVALID_STATE_TRANSITION,
          `cannot move candidate ${candidateKey} from '${current.status}' to '${nextStatus}' ` +
            `(expected one of: ${expectedStatuses.join(', ')})`,
          { candidateKey, from: current.status, to: nextStatus, expected: expectedStatuses },
        )
      }
      this._prepare(
        `UPDATE seen_digests
            SET status = ?,
                memory_record_id = CASE WHEN ? THEN ? ELSE memory_record_id END,
                updated_at = ?
          WHERE candidate_key = ?`,
      ).run(
        nextStatus,
        setMemoryRecordId ? 1 : 0,
        setMemoryRecordId ? memoryRecordId : null,
        at,
        candidateKey,
      )
      return this.getSeenDigestByCandidateKey(candidateKey)
    })
  }

  /** 2PC step 2: prepared -> submitted, recording the memory record id. */
  markSubmitted(candidateKey, memoryRecordId, now) {
    if (!isNonEmptyString(memoryRecordId)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'markSubmitted requires a non-empty memoryRecordId')
    }
    return this._transitionCandidate(candidateKey, 'submitted', ['prepared'], { memoryRecordId, now })
  }

  /** 2PC step 3: submitted -> confirmed (idempotent for already-confirmed rows). */
  markConfirmed(candidateKey, now) {
    return this._transitionCandidate(candidateKey, 'confirmed', ['submitted', 'confirmed'], { now })
  }

  /**
   * Conservative terminal state: the candidate must never be re-written.
   * Allowed from prepared/submitted/confirmed; idempotent when already orphaned.
   */
  markOrphaned(candidateKey, reason, now) {
    const row = this._transitionCandidate(candidateKey, 'orphaned', [
      'prepared',
      'submitted',
      'confirmed',
      'orphaned',
    ], { now })
    if (row && isNonEmptyString(reason)) row.orphan_reason = reason
    return row
  }

  /** Stage 2B only. Rows ordered by id ascending. */
  listSeenDigests(options = {}) {
    assertStage2bAuthorized(this.allowStage2B, 'listSeenDigests')
    const { status } = options
    if (status !== undefined && !SEEN_DIGEST_STATUSES.includes(status)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, `listSeenDigests got an invalid status: ${String(status)}`)
    }
    const limit = toFiniteInt(options.limit, 200, { min: 1, max: 5000 })
    return this._measure(() => {
      const rows = status
        ? this._prepare('SELECT * FROM seen_digests WHERE status = ? ORDER BY id ASC LIMIT ?').all(status, limit)
        : this._prepare('SELECT * FROM seen_digests ORDER BY id ASC LIMIT ?').all(limit)
      return toPlainRows(rows)
    })
  }

  /** Stage 2B only: {prepared,submitted,confirmed,rejected,superseded,orphaned}. */
  countSeenDigestsByStatus() {
    assertStage2bAuthorized(this.allowStage2B, 'countSeenDigestsByStatus')
    return this._measure(() => {
      const counts = Object.fromEntries(SEEN_DIGEST_STATUSES.map((status) => [status, 0]))
      const rows = this._prepare('SELECT status, COUNT(*) AS n FROM seen_digests GROUP BY status').all()
      for (const row of toPlainRows(rows)) {
        if (Object.prototype.hasOwnProperty.call(counts, row.status)) counts[row.status] = Number(row.n)
      }
      return counts
    })
  }

  /** Stage 2B only. */
  reserveBudget(input = {}) {
    assertStage2bAuthorized(this.allowStage2B, 'reserveBudget')
    const {
      utcDate,
      requestId,
      lane = 'local',
      reservedInput = 0,
      reservedOutput = 0,
      status = 'reserved',
      now,
    } = input
    if (!isNonEmptyString(utcDate)) fail(ERROR_CODES.INVALID_ARGUMENT, 'reserveBudget requires utcDate')
    if (!isNonEmptyString(requestId)) fail(ERROR_CODES.INVALID_ARGUMENT, 'reserveBudget requires requestId')
    if (!BUDGET_LANES.includes(lane)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, `reserveBudget got an invalid lane: ${String(lane)}`)
    }
    if (!BUDGET_STATUSES.includes(status)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, `reserveBudget got an invalid status: ${String(status)}`)
    }
    const at = isFiniteInteger(now) ? now : this.now()
    return this._measure(() => {
      try {
        const result = this._prepare(
          `INSERT INTO budget_ledger
             (utc_date, request_id, lane, reserved_input, reserved_output, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          utcDate,
          requestId,
          lane,
          toFiniteInt(reservedInput, 0, { min: 0 }),
          toFiniteInt(reservedOutput, 0, { min: 0 }),
          status,
          at,
        )
        return { id: Number(result.lastInsertRowid) }
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          fail(ERROR_CODES.DUPLICATE_REQUEST_ID, `request_id already exists: ${requestId}`, { requestId })
        }
        throw error
      }
    })
  }

  /** Stage 2B only. */
  settleBudget(input = {}) {
    assertStage2bAuthorized(this.allowStage2B, 'settleBudget')
    const { requestId, settledInput = null, settledOutput = null, status = 'settled', now } = input
    if (!isNonEmptyString(requestId)) fail(ERROR_CODES.INVALID_ARGUMENT, 'settleBudget requires requestId')
    if (!BUDGET_STATUSES.includes(status) || status === 'reserved') {
      fail(ERROR_CODES.INVALID_ARGUMENT, `settleBudget got an invalid status: ${String(status)}`)
    }
    const at = isFiniteInteger(now) ? now : this.now()
    return this._measure(() => {
      const result = this._prepare(
        `UPDATE budget_ledger
           SET settled_input = COALESCE(?, settled_input),
               settled_output = COALESCE(?, settled_output),
               status = ?,
               settled_at = ?
         WHERE request_id = ?`,
      ).run(
        settledInput === null ? null : toFiniteInt(settledInput, 0, { min: 0 }),
        settledOutput === null ? null : toFiniteInt(settledOutput, 0, { min: 0 }),
        status,
        at,
        requestId,
      )
      if (!result.changes) {
        fail(ERROR_CODES.BUDGET_ENTRY_NOT_FOUND, `no budget ledger row for request_id: ${requestId}`, { requestId })
      }
      const row = this._prepare('SELECT * FROM budget_ledger WHERE request_id = ?').get(requestId)
      return toPlainRow(row)
    })
  }

  // ------------------------------------------------- Stage 2C remote budget

  /**
   * Transactional D6 reservation (lane 'remote', one row, no schema change).
   *
   * Order of checks (first failure wins): per-call caps -> daily call cap ->
   * daily input cap -> daily output cap -> concurrency -> unique request id.
   * `caps` may only lower the D6 hard limits (each key is re-clamped here).
   *
   * @param {{requestId:string, utcDate:string, inputTokens:number,
   *          outputTokens?:number, now?:number, caps?:object}} input
   * @returns {{row:object, usage:object}} the inserted row + the day's usage after insert
   */
  reserveRemoteBudget(input = {}) {
    assertStage2bAuthorized(this.allowStage2B, 'reserveRemoteBudget')
    const { requestId, utcDate, inputTokens, now } = input
    if (!isNonEmptyString(requestId)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'reserveRemoteBudget requires a non-empty requestId')
    }
    if (!isNonEmptyString(utcDate) || !/^\d{4}-\d{2}-\d{2}$/.test(utcDate)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, `reserveRemoteBudget requires a UTC date (YYYY-MM-DD), got ${String(utcDate)}`)
    }
    if (!isFiniteInteger(inputTokens) || inputTokens < 0) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'reserveRemoteBudget requires a non-negative integer inputTokens')
    }
    const caps = clampCaps(input.caps)
    const outputTokens = toFiniteInt(input.outputTokens, caps.perCallOutputTokens, { min: 0 })
    if (inputTokens > caps.perCallInputTokens) {
      fail(
        ERROR_CODES.BUDGET_PER_CALL_INPUT_CAP,
        `input reservation ${inputTokens} exceeds the per-call input cap ${caps.perCallInputTokens}`,
        { requestId, inputTokens, cap: caps.perCallInputTokens },
      )
    }
    if (outputTokens > caps.perCallOutputTokens) {
      fail(
        ERROR_CODES.BUDGET_PER_CALL_OUTPUT_CAP,
        `output reservation ${outputTokens} exceeds the per-call output cap ${caps.perCallOutputTokens}`,
        { requestId, outputTokens, cap: caps.perCallOutputTokens },
      )
    }
    const at = isFiniteInteger(now) ? now : this.now()
    return this._measure(() => {
      const row = withImmediateTransaction(this.db, () => {
        const usage = this._remoteUsageRow(utcDate)
        if (usage.calls + 1 > caps.dailyCalls) {
          fail(
            ERROR_CODES.BUDGET_DAILY_CALL_CAP,
            `daily remote call cap reached (${usage.calls}/${caps.dailyCalls}) for ${utcDate}`,
            { utcDate, calls: usage.calls, cap: caps.dailyCalls },
          )
        }
        if (usage.inputTokens + inputTokens > caps.dailyInputTokens) {
          fail(
            ERROR_CODES.BUDGET_DAILY_INPUT_CAP,
            `daily remote input token cap would be exceeded for ${utcDate} ` +
              `(${usage.inputTokens}+${inputTokens} > ${caps.dailyInputTokens})`,
            { utcDate, used: usage.inputTokens, requested: inputTokens, cap: caps.dailyInputTokens },
          )
        }
        if (usage.outputTokens + outputTokens > caps.dailyOutputTokens) {
          fail(
            ERROR_CODES.BUDGET_DAILY_OUTPUT_CAP,
            `daily remote output token cap would be exceeded for ${utcDate} ` +
              `(${usage.outputTokens}+${outputTokens} > ${caps.dailyOutputTokens})`,
            { utcDate, used: usage.outputTokens, requested: outputTokens, cap: caps.dailyOutputTokens },
          )
        }
        // Concurrency is a global D6 invariant, not a per-UTC-day quota: an
        // unsettled reservation from yesterday still occupies the only slot.
        const outstanding = this._prepare(
          "SELECT COUNT(*) AS n FROM budget_ledger WHERE lane = 'remote' AND status = 'reserved'",
        ).get()
        const outstandingCalls = Number((outstanding && outstanding.n) || 0)
        if (outstandingCalls >= caps.concurrency) {
          fail(
            ERROR_CODES.BUDGET_CONCURRENCY,
            'remote concurrency cap is ' + caps.concurrency + ' and ' + outstandingCalls + ' reservation(s) are outstanding',
            { utcDate, reservedCalls: outstandingCalls, cap: caps.concurrency },
          )
        }
        let inserted
        try {
          inserted = this._prepare(
            `INSERT INTO budget_ledger
               (utc_date, request_id, lane, reserved_input, reserved_output, status, created_at)
             VALUES (?, ?, 'remote', ?, ?, 'reserved', ?)`,
          ).run(utcDate, requestId, inputTokens, outputTokens, at)
        } catch (error) {
          if (isUniqueConstraintError(error)) {
            fail(ERROR_CODES.DUPLICATE_REQUEST_ID, `request_id already exists: ${requestId}`, { requestId })
          }
          throw error
        }
        const saved = this._prepare('SELECT * FROM budget_ledger WHERE id = ?').get(
          Number(inserted.lastInsertRowid),
        )
        return toPlainRow(saved)
      })
      return { row, usage: this._remoteUsageRow(utcDate) }
    })
  }

  /**
   * Settle an outstanding `reserved` remote row. Only `reserved` rows may be
   * settled; `utc_date` is never touched, so a settlement after UTC midnight
   * still belongs to the reservation's day.
   * @param {{requestId:string, settledInput:number, settledOutput:number,
   *          usageSource?:string, now?:number}} input
   * @returns {object} the settled row (plus `usageSource` echoed for evidence)
   */
  settleRemoteBudget(input = {}) {
    assertStage2bAuthorized(this.allowStage2B, 'settleRemoteBudget')
    const { requestId, settledInput, settledOutput, usageSource = 'reported', now } = input
    if (!isNonEmptyString(requestId)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'settleRemoteBudget requires a non-empty requestId')
    }
    if (!BUDGET_USAGE_SOURCES.includes(usageSource)) {
      fail(ERROR_CODES.BUDGET_USAGE_SOURCE_INVALID, `unknown usageSource: ${String(usageSource)}`, {
        usageSource: String(usageSource),
      })
    }
    if (!isFiniteInteger(settledInput) || settledInput < 0 || !isFiniteInteger(settledOutput) || settledOutput < 0) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'settleRemoteBudget requires non-negative integer settled values')
    }
    const at = isFiniteInteger(now) ? now : this.now()
    return this._measure(() => {
      return withImmediateTransaction(this.db, () => {
        const current = this._prepare('SELECT * FROM budget_ledger WHERE request_id = ?').get(requestId)
        if (!current) {
          fail(ERROR_CODES.BUDGET_ENTRY_NOT_FOUND, `no budget ledger row for request_id: ${requestId}`, {
            requestId,
          })
        }
        if (current.status !== 'reserved') {
          fail(
            ERROR_CODES.BUDGET_NOT_RESERVED,
            `budget row ${requestId} is '${current.status}', only 'reserved' rows can be settled`,
            { requestId, status: current.status },
          )
        }
        this._prepare(
          `UPDATE budget_ledger
              SET settled_input = ?, settled_output = ?, status = 'settled', settled_at = ?
            WHERE request_id = ? AND status = 'reserved'`,
        ).run(settledInput, settledOutput, at, requestId)
        const row = this._prepare('SELECT * FROM budget_ledger WHERE request_id = ?').get(requestId)
        const plain = toPlainRow(row)
        if (plain) plain.usageSource = usageSource
        return plain
      })
    })
  }

  /** Internal: aggregate a UTC day of the remote lane (committed + reserved). */
  _remoteUsageRow(utcDate) {
    const row = this._prepare(
      `SELECT
         SUM(CASE WHEN status IN ('reserved','settled') THEN 1 ELSE 0 END) AS calls,
         SUM(CASE WHEN status = 'reserved' THEN reserved_input
                  WHEN status = 'settled' THEN COALESCE(settled_input, reserved_input)
                  ELSE 0 END) AS input_tokens,
         SUM(CASE WHEN status = 'reserved' THEN reserved_output
                  WHEN status = 'settled' THEN COALESCE(settled_output, reserved_output)
                  ELSE 0 END) AS output_tokens,
         SUM(CASE WHEN status = 'reserved' THEN 1 ELSE 0 END) AS reserved_calls,
         SUM(CASE WHEN status = 'reserved' THEN reserved_input ELSE 0 END) AS reserved_input,
         SUM(CASE WHEN status = 'reserved' THEN reserved_output ELSE 0 END) AS reserved_output
       FROM budget_ledger
       WHERE lane = 'remote' AND utc_date = ?`,
    ).get(utcDate)
    const plain = toPlainRow(row) ?? {}
    return {
      calls: Number(plain.calls ?? 0),
      inputTokens: Number(plain.input_tokens ?? 0),
      outputTokens: Number(plain.output_tokens ?? 0),
      reservedCalls: Number(plain.reserved_calls ?? 0),
      reservedInput: Number(plain.reserved_input ?? 0),
      reservedOutput: Number(plain.reserved_output ?? 0),
    }
  }

  /** Aggregated remote usage of one UTC day: committed + outstanding reserved. */
  remoteDailyUsage(utcDate) {
    assertStage2bAuthorized(this.allowStage2B, 'remoteDailyUsage')
    if (!isNonEmptyString(utcDate) || !/^\d{4}-\d{2}-\d{2}$/.test(utcDate)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, `remoteDailyUsage requires a UTC date (YYYY-MM-DD), got ${String(utcDate)}`)
    }
    return this._measure(() => this._remoteUsageRow(utcDate))
  }

  /** Outstanding (crash leftover) remote reservation, or null when settled. */
  getReservedBudget(requestId) {
    assertStage2bAuthorized(this.allowStage2B, 'getReservedBudget')
    if (!isNonEmptyString(requestId)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'getReservedBudget requires a non-empty requestId')
    }
    return this._measure(() => {
      const row = this._prepare(
        "SELECT * FROM budget_ledger WHERE request_id = ? AND status = 'reserved' AND lane = 'remote'",
      ).get(requestId)
      return toPlainRow(row)
    })
  }

  /** All outstanding remote reservations, ordered by id ascending. */
  listReservedBudgets() {
    assertStage2bAuthorized(this.allowStage2B, 'listReservedBudgets')
    return this._measure(() => {
      const rows = this._prepare(
        "SELECT * FROM budget_ledger WHERE lane = 'remote' AND status = 'reserved' ORDER BY id ASC",
      ).all()
      return toPlainRows(rows)
    })
  }

  /**
   * Fail-closed settle for a failed / aborted call: keep the reservation's
   * consumption (no refund) and record the row as `settled`. The failure reason
   * is evidence-only — no column is added. Idempotent for already settled rows.
   */
  markBudgetFailed(requestId, reason, now) {
    assertStage2bAuthorized(this.allowStage2B, 'markBudgetFailed')
    if (!isNonEmptyString(requestId)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'markBudgetFailed requires a non-empty requestId')
    }
    return this._measure(() => {
      const row = this._prepare('SELECT * FROM budget_ledger WHERE request_id = ?').get(requestId)
      const plain = toPlainRow(row)
      if (!plain) {
        fail(ERROR_CODES.BUDGET_ENTRY_NOT_FOUND, `no budget ledger row for request_id: ${requestId}`, {
          requestId,
        })
      }
      if (plain.status !== 'reserved') return plain
      const at = isFiniteInteger(now) ? now : this.now()
      this._prepare(
        `UPDATE budget_ledger
            SET settled_input = reserved_input, settled_output = reserved_output,
                status = 'settled', settled_at = ?
          WHERE request_id = ? AND status = 'reserved'`,
      ).run(at, requestId)
      const settled = toPlainRow(this._prepare('SELECT * FROM budget_ledger WHERE request_id = ?').get(requestId))
      if (settled) {
        settled.usageSource = 'failure-fallback'
        if (isNonEmptyString(reason)) settled.failureReason = reason
      }
      return settled
    })
  }

  // ------------------------------------------------------------------ reports

  /** PRAGMA-derived schema facts for evidence. */
  schemaInfo() {
    return this._measure(() => {
      const version = this._readUserVersion()
      const journal = this._prepare('PRAGMA journal_mode').get()
      const synchronous = this._prepare('PRAGMA synchronous').get()
      const busyTimeout = this._prepare('PRAGMA busy_timeout').get()
      const foreignKeys = this._prepare('PRAGMA foreign_keys').get()
      const existing = this._tableNames()
      const ordered = [
        ...BUSINESS_TABLES.filter((table) => existing.includes(table)),
        ...existing.filter((table) => !BUSINESS_TABLES.includes(table)).sort(),
      ]
      return {
        path: this.path,
        schemaVersion: version,
        journalMode: String((journal && journal.journal_mode) || '').toLowerCase(),
        synchronous: Number((synchronous && synchronous.synchronous) || 0),
        busyTimeout: Number((busyTimeout && busyTimeout.timeout) || 0),
        foreignKeys: Number((foreignKeys && foreignKeys.foreign_keys) || 0) === 1,
        tables: ordered,
      }
    })
  }

  /** Stage 2A invariant counters (must both stay 0 in this stage). */
  stage2aCounts() {
    return this._measure(() => {
      const seen = this._prepare('SELECT COUNT(*) AS n FROM seen_digests').get()
      const budget = this._prepare('SELECT COUNT(*) AS n FROM budget_ledger').get()
      return {
        seenDigestsRows: Number((seen && seen.n) || 0),
        budgetLedgerRows: Number((budget && budget.n) || 0),
      }
    })
  }

  /** Close the DB (idempotent). Checkpoints WAL first so the file is tidy. */
  close() {
    if (this.closed) return
    try {
      this.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } catch {
      /* best effort */
    } finally {
      this.closed = true
      this._statements.clear()
      try {
        this.db.close()
      } catch {
        /* best effort */
      }
      this.db = null
    }
  }
}

/** Factory used by the plugin and tests. */
export function openStore(options = {}) {
  return StateStore.open(options)
}
