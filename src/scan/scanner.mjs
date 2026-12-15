/**
 * Read-only shadow scanner (Stage 2A).
 *
 * Reads completed, idle sessions through ctx.sessionQuery, folds + pre-cleans
 * them in memory, and advances ONLY the shadow watermark. It never inserts
 * seen_digests/budget_ledger rows, never touches local/remote lanes, never
 * mutates a session and never calls a model.
 */
import crypto from 'node:crypto'
import { performance } from 'node:perf_hooks'
import {
  ERROR_CODES,
  fail,
  roundMs,
} from '../host/contract.mjs'
import { evidenceConfig, PLUGIN_NAME, PLUGIN_VERSION } from '../config.mjs'
import { foldSession } from './fold.mjs'
import { preclean } from './preclean.mjs'

export const EXTRACTOR_VERSION = 'stage2a-shadow-v1'
export const SHADOW_LANE = 'shadow'

/** Skip reasons in eligibility-check order (first failure wins). */
export const SKIP_REASONS = Object.freeze([
  'subagent',
  'live',
  'not-persisted',
  'read-failed',
  'unknown-event',
  'pending-approval',
  'pending-tool',
  'pending-job',
  'open-turn',
  'unconfirmed-end',
  'open-step',
  'not-idle-6h',
])

/** sha256 helper: evidence digests are prefixed with the algorithm name. */
export function digest(value) {
  return `sha256:${crypto.createHash('sha256').update(String(value), 'utf8').digest('hex')}`
}

function asText(value) {
  return typeof value === 'string' ? value : ''
}

const EVIDENCE_CONFIG_DEFAULTS = Object.freeze({
  mode: 'off',
  idleMs: 120000,
  sessionIdleMs: 21600000,
  scanLimit: 200,
  maxMessageChars: 2000,
  maxSessionChars: 8000,
  longTaskMs: 0,
  exitAfterRun: false,
})

/**
 * Build the §7 scan evidence skeleton (also used when the store cannot open).
 * @param {object} input
 * @param {string} [input.mode]
 * @param {object} [input.config]
 * @param {{sessionQuery:boolean, agents:boolean}} [input.services]
 * @param {string[]} [input.notes]
 * @param {number} [input.nowMs]
 */
export function buildScanEvidenceSkeleton(input = {}) {
  const config = input.config ?? {}
  const nowMs = Number.isFinite(input.nowMs) ? input.nowMs : Date.now()
  return {
    ok: true,
    mode: input.mode ?? config.mode ?? 'scan-once',
    at: new Date(nowMs).toISOString(),
    plugin: PLUGIN_NAME,
    version: PLUGIN_VERSION,
    config: evidenceConfig({ ...EVIDENCE_CONFIG_DEFAULTS, ...config }),
    db: null,
    services: input.services ?? {
      sessionQuery: Boolean(config.sessionQuery),
      agents: false,
    },
    stats: {
      listed: 0,
      eligible: 0,
      candidates: 0,
      watermarkAdvanced: 0,
      watermarkStable: 0,
      skippedByReason: {},
    },
    skipped: [],
    candidates: [],
    watermarks: { shadow: [], local: [], remote: [] },
    stage2a: { seenDigestsRows: 0, budgetLedgerRows: 0, localAdvanced: 0, remoteAdvanced: 0 },
    timing: { scanMs: 0 },
    notes: [...(input.notes ?? [])],
  }
}

/**
 * @param {object} deps
 * @param {{listSessions:Function, readSession:Function}|null} deps.sessionQuery
 * @param {import('../store/store.mjs').StateStore} deps.store
 * @param {() => number} [deps.now]
 * @param {object} [deps.config]
 * @param {() => {sessionQuery:boolean, agents:boolean}} [deps.availability]
 * @param {(line:string)=>void} [deps.log]
 */
export function createScanner(deps = {}) {
  const store = deps.store
  if (!store || typeof store.getWatermark !== 'function' || typeof store.advanceWatermark !== 'function') {
    fail(ERROR_CODES.INVALID_ARGUMENT, 'createScanner requires an open StateStore')
  }
  const sessionQuery = deps.sessionQuery ?? null
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const config = deps.config ?? {}
  const log = typeof deps.log === 'function' ? deps.log : () => {}
  const availability =
    typeof deps.availability === 'function'
      ? deps.availability
      : () => ({
          sessionQuery: Boolean(sessionQuery && typeof sessionQuery.listSessions === 'function'),
          agents: false,
        })

  const scanLimit = Number.isFinite(config.scanLimit) ? Math.max(0, Math.trunc(config.scanLimit)) : 200
  const sessionIdleMs = Number.isFinite(config.sessionIdleMs) ? Math.max(0, config.sessionIdleMs) : 21600000
  const maxMessageChars = Number.isFinite(config.maxMessageChars) ? config.maxMessageChars : 2000
  const maxSessionChars = Number.isFinite(config.maxSessionChars) ? config.maxSessionChars : 8000

  function baseEvidence(nowMs, notes) {
    return buildScanEvidenceSkeleton({
      mode: config.mode ?? 'scan-once',
      config,
      services: availability(),
      notes,
      nowMs,
    })
  }

  function readDbFacts() {
    if (typeof store.schemaInfo !== 'function') return null
    try {
      const info = store.schemaInfo()
      const timing = typeof store.timingSnapshot === 'function' ? store.timingSnapshot() : null
      return {
        path: info.path,
        schemaVersion: info.schemaVersion,
        journalMode: info.journalMode,
        synchronous: info.synchronous,
        busyTimeout: info.busyTimeout,
        foreignKeys: info.foreignKeys,
        tables: info.tables,
        maxOpMs: timing ? timing.maxOpMs : 0,
      }
    } catch (error) {
      log(`schemaInfo failed: ${error && error.message}`)
      return null
    }
  }

  function readWatermarks(lane) {
    try {
      return store.listWatermarks(lane).map((row) => ({
        sessionId: row.sessionId,
        lastSeq: row.lastSeq,
        lastEventTime: row.lastEventTime,
      }))
    } catch (error) {
      log(`listWatermarks(${lane}) failed: ${error && error.message}`)
      return []
    }
  }

  /** First-failure-wins eligibility evaluation. */
  async function evaluate(record, nowMs) {
    const header = record && typeof record === 'object' ? record.header : null
    const sessionId = header && typeof header.id === 'string' ? header.id : ''
    if (!sessionId) {
      return { skip: { sessionId: '<unknown>', reason: 'read-failed', detail: 'missing-session-id' } }
    }
    if (header.origin === 'subagent') {
      return { skip: { sessionId, reason: 'subagent', detail: 'origin=subagent' } }
    }
    if (record.live === true) {
      return { skip: { sessionId, reason: 'live', detail: 'live=true' } }
    }
    if (record.persisted !== true) {
      return { skip: { sessionId, reason: 'not-persisted', detail: `persisted=${String(record.persisted)}` } }
    }

    let snapshot
    try {
      if (!sessionQuery || typeof sessionQuery.readSession !== 'function') {
        throw new Error('sessionQuery.readSession is unavailable')
      }
      snapshot = await sessionQuery.readSession(sessionId)
    } catch (error) {
      return {
        skip: {
          sessionId,
          reason: 'read-failed',
          detail: String((error && error.message) || error || 'read-failed'),
        },
      }
    }

    const events = snapshot && Array.isArray(snapshot.events) ? snapshot.events : []
    let folded
    try {
      folded = foldSession(events)
    } catch (error) {
      return {
        skip: {
          sessionId,
          reason: 'fold-failed',
          detail: String((error && error.message) || error || 'fold-failed'),
        },
      }
    }

    if (folded.unknownCritical.length > 0) {
      return { skip: { sessionId, reason: 'unknown-event', detail: `types=${folded.unknownCritical.join(',')}` } }
    }
    if (folded.pendingApprovals.length > 0) {
      return { skip: { sessionId, reason: 'pending-approval', detail: `ids=${folded.pendingApprovals.join(',')}` } }
    }
    if (folded.pendingTools.length > 0) {
      return { skip: { sessionId, reason: 'pending-tool', detail: `callIds=${folded.pendingTools.join(',')}` } }
    }
    if (folded.pendingJobs.length > 0) {
      return { skip: { sessionId, reason: 'pending-job', detail: `jobIds=${folded.pendingJobs.join(',')}` } }
    }
    if (folded.turns.openTurn !== null) {
      return { skip: { sessionId, reason: 'open-turn', detail: `turn=${String(folded.turns.openTurn)}` } }
    }
    if (folded.turns.lastEndReason === 'interrupted' || folded.turns.lastEndReason === 'forked') {
      return {
        skip: {
          sessionId,
          reason: 'unconfirmed-end',
          detail: `reason=${String(folded.turns.lastEndReason)}`,
        },
      }
    }
    if (folded.steps.open.length > 0) {
      return { skip: { sessionId, reason: 'open-step', detail: `steps=${folded.steps.open.join(',')}` } }
    }
    const idleFor = nowMs - folded.lastEventTime
    if (idleFor < sessionIdleMs) {
      return {
        skip: { sessionId, reason: 'not-idle-6h', detail: `idleMs=${idleFor} thresholdMs=${sessionIdleMs}` },
      }
    }

    return { sessionId, folded }
  }

  function buildCandidate(sessionId, folded, text) {
    return {
      sessionId,
      seq: folded.lastSeq,
      sourceKey: digest(`session:${sessionId}:seq:${folded.lastSeq}`),
      contentDigest: digest(text),
      textPreview: text.slice(0, 120),
      textLength: text.length,
      eventTime: folded.lastEventTime,
      extractorVersion: EXTRACTOR_VERSION,
    }
  }

  /**
   * Run one read-only scan pass and return the §7 scan evidence object.
   * @param {{mode?:string, notes?:string[]}} [options]
   */
  async function scanOnce(options = {}) {
    const startedAt = performance.now()
    const nowMs = now()
    const notes = [...(options.notes ?? [])]
    const evidence = baseEvidence(nowMs, notes)
    // Single shared notes array so every later push is visible in the evidence.
    evidence.notes = notes
    if (options.mode) evidence.mode = options.mode

    let records = []
    try {
      if (!sessionQuery || typeof sessionQuery.listSessions !== 'function') {
        evidence.ok = false
        notes.push('sessionQuery-unavailable')
      } else {
        records = await sessionQuery.listSessions()
        if (!Array.isArray(records)) {
          evidence.ok = false
          notes.push('listSessions-returned-non-array')
          records = []
        }
      }
    } catch (error) {
      evidence.ok = false
      notes.push(`listSessions-failed: ${String((error && error.message) || error)}`)
      records = []
    }
    evidence.stats.listed = records.length

    const eligible = []
    for (const record of records) {
      try {
        const result = await evaluate(record, nowMs)
        if (result.skip) {
          evidence.skipped.push(result.skip)
          const key = result.skip.reason
          evidence.stats.skippedByReason[key] = (evidence.stats.skippedByReason[key] ?? 0) + 1
          continue
        }
        eligible.push(result)
      } catch (error) {
        // A single bad record must never abort the pass.
        const sessionId = String(record?.header?.id ?? '<unknown>')
        evidence.skipped.push({
          sessionId,
          reason: 'fold-failed',
          detail: String((error && error.message) || error),
        })
        evidence.stats.skippedByReason['fold-failed'] =
          (evidence.stats.skippedByReason['fold-failed'] ?? 0) + 1
      }
    }
    evidence.stats.eligible = eligible.length

    // A large archive of already-consumed sessions must not consume the
    // scanLimit budget and starve sessions that still have new events. Filter
    // stable sessions (per lane watermark) before sorting and slicing.
    const active = []
    for (const entry of eligible) {
      const watermark = store.getWatermark(SHADOW_LANE, entry.sessionId)
      const startSeq = (watermark ? watermark.lastSeq : -1) + 1
      if (entry.folded.lastSeq < startSeq) {
        // No new events since the shadow watermark: idempotent, no DB write.
        evidence.stats.watermarkStable += 1
        continue
      }
      active.push(entry)
    }

    active.sort(
      (left, right) =>
        left.folded.lastEventTime - right.folded.lastEventTime || left.sessionId.localeCompare(right.sessionId),
    )
    if (active.length > scanLimit) {
      notes.push(`scanLimitReached: eligible=${active.length} scanned=${scanLimit}`)
    }
    const toScan = active.slice(0, scanLimit)

    for (const entry of toScan) {
      const { sessionId, folded } = entry

      const cleaned = preclean(folded, { maxMessageChars, maxSessionChars })
      if (cleaned.text.length > 0) {
        evidence.candidates.push(buildCandidate(sessionId, folded, cleaned.text))
        evidence.stats.candidates += 1
      } else {
        notes.push(`candidate-empty:${sessionId}`)
      }

      store.advanceWatermark({
        lane: SHADOW_LANE,
        sessionId,
        lastSeq: folded.lastSeq,
        lastEventTime: folded.lastEventTime,
        now: nowMs,
      })
      evidence.stats.watermarkAdvanced += 1
    }

    evidence.watermarks.shadow = readWatermarks('shadow')
    evidence.watermarks.local = readWatermarks('local')
    evidence.watermarks.remote = readWatermarks('remote')

    if (typeof store.stage2aCounts === 'function') {
      try {
        const counts = store.stage2aCounts()
        evidence.stage2a.seenDigestsRows = counts.seenDigestsRows
        evidence.stage2a.budgetLedgerRows = counts.budgetLedgerRows
      } catch (error) {
        notes.push(`stage2a-counts-failed: ${String((error && error.message) || error)}`)
      }
    }

    evidence.db = readDbFacts()
    evidence.services = availability()
    evidence.timing.scanMs = roundMs(performance.now() - startedAt)
    return evidence
  }

  return { scanOnce, evaluate, buildCandidate }
}
