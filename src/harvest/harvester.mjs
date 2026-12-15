/**
 * Stage 2B harvest pass: scan -> reconcile -> extract -> 2PC -> local watermark.
 *
 * Zero model calls, zero network, zero session writes. The only external writes
 * are (a) harvested candidates through the frozen CandidateWriter, which calls
 * exactly `memory.save` / `memory.getByIds`, and (b) this plugin's own state DB.
 *
 * Per eligible session:
 *   1. startSeq = localWatermark.lastSeq + 1 (idempotent across passes);
 *   2. pre-clean (2A) + deterministic extraction (rules.mjs);
 *   3. per candidate: already-seen -> duplicate-content -> insertPrepared ->
 *      save -> submitted -> verify -> confirmed;
 *   4. advance the local watermark ONLY when every candidate of the session is
 *      durably persisted (no write error, no deferral, no paused/orphaned row).
 *
 * Bounded batch: `maxCandidatesPerScan` caps writes per pass; candidates beyond
 * the cap are reported `deferred` and their session watermark is not advanced.
 * The event loop is yielded between candidates and measured with
 * perf_hooks.monitorEventLoopDelay.
 */
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { evidenceConfig, PLUGIN_NAME, PLUGIN_VERSION } from '../config.mjs'
import { ERROR_CODES, roundMs, toFiniteInt } from '../host/contract.mjs'
import { createScanner } from '../scan/scanner.mjs'
import { preclean } from '../scan/preclean.mjs'
import { createCandidateWriter } from '../candidate/writer.mjs'
import { extractCandidatesWithStats } from '../extract/rules.mjs'
import { reconcile } from './reconcile.mjs'
import { createFaultInjector } from './fault.mjs'

export const HARVEST_MODE = 'harvest-once'
export const LOCAL_LANE = 'local'
export const SHADOW_LANE = 'shadow'
/** Hard per-session extraction ceiling (independent of the write budget). */
export const MAX_EXTRACTED_PER_SESSION = 200
/** Default batch size when the config field is missing. */
export const DEFAULT_MAX_CANDIDATES_PER_SCAN = 5

const SEEN_EVIDENCE_STATUSES = Object.freeze(['prepared', 'submitted', 'confirmed', 'orphaned'])

/** Yield the event loop between candidates so a harvest never starves the host. */
export function yieldToEventLoop() {
  return new Promise((resolve) => {
    setImmediate(resolve)
  })
}

function toMsFromNs(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) return 0
  return Math.round((number / 1e6) * 100) / 100
}

/** Trim the monitor histogram into the evidence shape. */
export function eventLoopEvidence(histogram, resolutionMs) {
  const samples = Number.isFinite(Number(histogram.count)) ? Number(histogram.count) : 0
  if (samples <= 0) {
    return { maxMs: 0, meanMs: 0, p99Ms: 0, samples: 0, resolutionMs }
  }
  return {
    maxMs: toMsFromNs(histogram.max),
    meanMs: toMsFromNs(histogram.mean),
    p99Ms: toMsFromNs(histogram.percentile(99)),
    samples,
    resolutionMs,
  }
}

/**
 * §8 evidence skeleton (also used when the pass cannot run at all).
 * @param {{config?:object, services?:object, notes?:string[], nowMs?:number}} input
 */
export function buildHarvestEvidenceSkeleton(input = {}) {
  const config = input.config ?? {}
  const nowMs = Number.isFinite(input.nowMs) ? input.nowMs : Date.now()
  const resolutionMs = toFiniteInt(config.eventLoopResolutionMs, 20, { min: 1, max: 1000 })
  return {
    ok: true,
    mode: HARVEST_MODE,
    at: new Date(nowMs).toISOString(),
    plugin: PLUGIN_NAME,
    version: PLUGIN_VERSION,
    config: evidenceConfig(config),
    services: input.services ?? { sessionQuery: false, agents: false, memory: false },
    reconcile: { checked: 0, confirmed: 0, orphaned: 0, paused: [] },
    extraction: {
      eligibleSessions: 0,
      candidates: 0,
      written: 0,
      deferred: 0,
      skipped: [],
      writtenRecords: [],
    },
    watermarks: { shadow: [], local: [], remote: [] },
    seen: { prepared: 0, submitted: 0, confirmed: 0, orphaned: 0 },
    stage2b: { remoteAdvanced: 0, formalScopeWrites: 0, autoScanEnabled: false },
    eventLoop: { maxMs: 0, meanMs: 0, p99Ms: 0, samples: 0, resolutionMs },
    db: null,
    timing: { harvestMs: 0, maxOpMs: 0 },
    notes: [...(input.notes ?? [])],
  }
}

function readDbFacts(store) {
  try {
    if (!store || typeof store.schemaInfo !== 'function') return null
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
  } catch {
    return null
  }
}

function readWatermarks(store, lane) {
  try {
    return store.listWatermarks(lane).map((row) => ({
      sessionId: row.sessionId,
      lastSeq: row.lastSeq,
      lastEventTime: row.lastEventTime,
    }))
  } catch {
    return []
  }
}

/**
 * Run one bounded harvest pass.
 * @param {object} deps
 * @param {{listSessions:Function, readSession:Function}|null} deps.sessionQuery
 * @param {{save:Function, getByIds:Function}|null} deps.memory
 * @param {object} deps.store StateStore (allowStage2B:true)
 * @param {object} [deps.config]
 * @param {()=>number} [deps.now]
 * @param {(line:string)=>void} [deps.logger]
 * @param {{sessionQuery:boolean, agents:boolean, memory:boolean}} [deps.services]
 * @param {object} [deps.fault] injected fault recorder (tests)
 * @param {object} [deps.env] environment for fault injection
 * @returns {Promise<object>} §8 evidence
 */
export async function runHarvestOnce(deps = {}) {
  const startedAt = performance.now()
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const config = deps.config ?? {}
  const store = deps.store
  const memory = deps.memory ?? null
  const sessionQuery = deps.sessionQuery ?? null
  const logger = typeof deps.logger === 'function' ? deps.logger : () => {}
  const notes = [...(deps.notes ?? [])]
  const nowMs = now()
  const scanLimit = toFiniteInt(config.scanLimit, 200, { min: 0 })
  const maxCandidatesPerScan = toFiniteInt(config.maxCandidatesPerScan, DEFAULT_MAX_CANDIDATES_PER_SCAN, {
    min: 1,
    max: 50,
  })
  const resolutionMs = toFiniteInt(config.eventLoopResolutionMs, 20, { min: 1, max: 1000 })
  const services = deps.services ?? {
    sessionQuery: Boolean(sessionQuery && typeof sessionQuery.listSessions === 'function'),
    agents: false,
    memory: Boolean(memory && typeof memory.save === 'function'),
  }
  const evidence = buildHarvestEvidenceSkeleton({ config, services, notes, nowMs })
  // Keep the single shared notes array so every later push is visible.
  evidence.notes = notes
  evidence.services = services

  const fatal = []
  const histogram = monitorEventLoopDelay({ resolution: resolutionMs })
  let histogramEnabled = false
  let writeBudget = maxCandidatesPerScan
  const extraction = evidence.extraction
  let pausedSourceKeys = new Set()

  const failPass = (message) => {
    fatal.push(message)
    notes.push(message)
    evidence.ok = false
  }

  try {
    if (!store) {
      failPass('state-store-unavailable')
      return evidence
    }
    if (!memory || typeof memory.save !== 'function' || typeof memory.getByIds !== 'function') {
      failPass('memory-unavailable')
      return evidence
    }

    const writer = createCandidateWriter({
      memory,
      logger: {
        warn: (line) => logger(`warn: ${line}`),
        info: (line) => logger(line),
      },
    })
    const scanner = createScanner({
      sessionQuery,
      store,
      now,
      config,
      availability: () => services,
      log: () => {},
    })
    const fault =
      deps.fault ??
      createFaultInjector({
        env: deps.env,
        config,
        log: (line) => logger(line),
      })
    for (const warning of fault.warnings ?? []) notes.push(warning)

    histogram.enable()
    histogramEnabled = true

    // ---- 1. reconcile FIRST (never retries, never rewrites) ----------------
    const reconcileResult = await reconcile({ store, memory, now, logger })
    evidence.reconcile = {
      checked: reconcileResult.checked,
      confirmed: reconcileResult.confirmed,
      orphaned: reconcileResult.orphaned,
      paused: reconcileResult.paused,
    }
    if (!reconcileResult.ok) {
      for (const error of reconcileResult.errors) {
        failPass(`reconcile-error:${String(error.reason ?? 'unknown')}`)
      }
    }
    for (const record of reconcileResult.orphanedRecords ?? []) {
      notes.push(`reconcile-orphaned:${record.candidateKey}:${record.reason}`)
    }
    pausedSourceKeys = new Set(
      (reconcileResult.paused ?? []).map((entry) => entry.sourceKey).filter((key) => typeof key === 'string'),
    )

    // ---- 2. list + eligibility (2A scanner rules, read-only) --------------
    let records = []
    try {
      if (!sessionQuery || typeof sessionQuery.listSessions !== 'function') {
        failPass('sessionQuery-unavailable')
        return evidence
      }
      records = await sessionQuery.listSessions()
      if (!Array.isArray(records)) {
        failPass('listSessions-returned-non-array')
        return evidence
      }
    } catch (error) {
      failPass(`listSessions-failed: ${String((error && error.message) || error)}`)
      return evidence
    }

    const eligible = []
    for (const record of records) {
      try {
        const result = await scanner.evaluate(record, nowMs)
        if (result.skip) {
          notes.push(`skip:${result.skip.sessionId}:${result.skip.reason}`)
          continue
        }
        eligible.push(result)
      } catch (error) {
        notes.push(`eligibility-failed:${String((error && error.message) || error)}`)
      }
    }
    evidence.extraction.eligibleSessions = eligible.length
    // Filter stable sessions BEFORE slicing: otherwise an archive larger than
    // scanLimit full of already-consumed sessions starves new work forever.
    const active = []
    for (const entry of eligible) {
      const { sessionId, folded } = entry
      let localWatermark = null
      try {
        localWatermark = store.getWatermark(LOCAL_LANE, sessionId)
      } catch (error) {
        notes.push(`local-watermark-read-failed:${sessionId}:${String((error && error.message) || error)}`)
        continue
      }
      const startSeq = (localWatermark ? localWatermark.lastSeq : -1) + 1
      if (folded.lastSeq < startSeq) {
        notes.push(`session-stable:${sessionId}`)
        continue
      }
      active.push({ ...entry, startSeq })
    }
    active.sort(
      (left, right) =>
        left.folded.lastEventTime - right.folded.lastEventTime ||
        left.sessionId.localeCompare(right.sessionId),
    )
    if (active.length > scanLimit) {
      notes.push(`scanLimitReached: eligible=${active.length} scanned=${scanLimit}`)
    }
    const toScan = active.slice(0, scanLimit)
    const extractorVersion = typeof config.extractorVersion === 'string' && config.extractorVersion
      ? config.extractorVersion
      : 'stage2b-local-v1'
    const maxMessageChars = toFiniteInt(config.maxMessageChars, 2000, { min: 1 })
    const maxSessionChars = toFiniteInt(config.maxSessionChars, 8000, { min: 1 })

    const markOrphaned = (candidateKey, reason) => {
      try {
        store.markOrphaned(candidateKey, reason, now())
      } catch (error) {
        notes.push(`mark-orphaned-failed:${candidateKey}:${String((error && error.message) || error)}`)
      }
    }

    for (const entry of toScan) {
      const { sessionId, folded, startSeq } = entry

      // Pre-clean the *new window only* (seq >= startSeq): otherwise the session
      // char cap would keep truncating the same head every pass and the tail
      // could never be harvested. `messages` therefore contains exactly the
      // messages this pass is allowed to consider.
      const windowMessages = folded.userMessages.filter(
        (message) => Number.isFinite(message.seq) && message.seq >= startSeq,
      )
      const cleaned = preclean({ userMessages: windowMessages }, { maxMessageChars, maxSessionChars })
      const messages = cleaned.messages
      const extractionResult = extractCandidatesWithStats(
        { messages },
        { sessionId, maxCandidates: MAX_EXTRACTED_PER_SESSION },
      )
      const candidates = extractionResult.candidates
      extraction.candidates += candidates.length
      if (extractionResult.stats.capped > 0) {
        notes.push(
          `extraction-capped:${sessionId}:kept=${candidates.length}:capped=${extractionResult.stats.capped}`,
        )
      }

      // Where may the local watermark move? Only past messages this pass really
      // consumed. If the char cap dropped the window tail, stop before it so the
      // next pass drains the rest instead of silently skipping it forever.
      const lastWindowSeq = windowMessages.length > 0 ? windowMessages.at(-1).seq : null
      const lastKeptSeq = messages.length > 0 ? messages.at(-1).seq : null
      const tailCovered = lastWindowSeq === null || lastKeptSeq === null || lastKeptSeq >= lastWindowSeq
      let watermarkSeq = tailCovered ? folded.lastSeq : lastKeptSeq
      if (extractionResult.stats.capped > 0 && extractionResult.lastProcessedSeq >= 0) {
        // Stop at the last message this pass actually examined. The remaining
        // messages beyond the per-session extraction cap are picked up by the
        // next pass instead of being skipped forever.
        watermarkSeq = extractionResult.lastProcessedSeq
      }

      const pauseReasons = new Set()
      if (candidates.some((candidate) => pausedSourceKeys.has(candidate.sourceKey))) {
        pauseReasons.add('prepared-leftover-reconcile')
      }
      let failed = null
      let sessionDeferred = 0

      for (const candidate of candidates) {
        if (failed) break
        await yieldToEventLoop()

        // (a) already seen: never retried, whatever its status.
        let existing = null
        try {
          existing = store.getSeenDigestByCandidateKey(candidate.candidateKey)
        } catch (error) {
          failed = `seen-lookup-failed:${String((error && error.message) || error)}`
          break
        }
        if (existing) {
          extraction.skipped.push({
            candidateKey: candidate.candidateKey,
            sourceKey: candidate.sourceKey,
            reason: 'already-seen',
          })
          if (existing.status === 'prepared') pauseReasons.add('prepared-leftover')
          if (existing.status === 'orphaned') pauseReasons.add('orphaned-leftover')
          continue
        }

        // (b) same body already persisted elsewhere: never duplicate content.
        let duplicate = null
        try {
          duplicate = store.getSeenDigestByContentDigest(candidate.contentDigest, [
            'prepared',
            'submitted',
            'confirmed',
          ])
        } catch (error) {
          failed = `content-lookup-failed:${String((error && error.message) || error)}`
          break
        }
        if (duplicate) {
          const duplicateReason =
            duplicate.status === 'prepared' ? 'duplicate-prepared-leftover' : 'duplicate-content'
          extraction.skipped.push({
            candidateKey: candidate.candidateKey,
            sourceKey: candidate.sourceKey,
            reason: duplicateReason,
          })
          // A prepared duplicate may already exist in memory (crash after
          // write) or not (crash before write): never duplicate it, and pause
          // this session for manual review instead of silently moving on.
          if (duplicate.status === 'prepared') pauseReasons.add('prepared-content-duplicate')
          continue
        }

        // (c) bounded batch: over the write budget -> deferred, no watermark move.
        if (writeBudget <= 0) {
          extraction.deferred += 1
          sessionDeferred += 1
          continue
        }

        // (d) 2PC step 1: prepared.
        try {
          store.insertPreparedCandidate({
            candidateKey: candidate.candidateKey,
            sourceKey: candidate.sourceKey,
            contentDigest: candidate.contentDigest,
            extractorVersion,
            now: now(),
          })
        } catch (error) {
          if (error && error.code === ERROR_CODES.CANDIDATE_ALREADY_EXISTS) {
            extraction.skipped.push({
              candidateKey: candidate.candidateKey,
              sourceKey: candidate.sourceKey,
              reason: 'already-seen',
            })
            pauseReasons.add('prepared-leftover')
            continue
          }
          failed = `prepare-failed:${String((error && error.message) || error)}`
          break
        }
        // (e) fault hook: crash between prepared and write.
        fault.at('after-prepared')

        // (f) write through the frozen candidate writer.
        writeBudget -= 1
        let record = null
        try {
          record = await writer.write({ content: candidate.content, ruleKind: candidate.ruleKind })
        } catch (error) {
          markOrphaned(candidate.candidateKey, 'write-failed')
          failed = `write-failed:${String((error && error.code) || 'WRITER_ERROR')}:${String((error && error.message) || error)}`
          break
        }
        // (g) fault hook: crash after the memory write, before submitted.
        fault.at('after-write')

        // (h) 2PC step 2: submitted.
        try {
          store.markSubmitted(candidate.candidateKey, record.id, now())
        } catch (error) {
          markOrphaned(candidate.candidateKey, 'submit-failed')
          failed = `submit-failed:${String((error && error.code) || 'STORE_ERROR')}:${String((error && error.message) || error)}`
          break
        }

        // (i) verify through memory.getByIds, then 2PC step 3: confirmed.
        let verified = null
        try {
          verified = await writer.getById(record.id)
        } catch (error) {
          markOrphaned(candidate.candidateKey, 'verify-failed')
          failed = `verify-failed:${String((error && error.code) || 'READ_ERROR')}:${String((error && error.message) || error)}`
          break
        }
        if (!verified) {
          markOrphaned(candidate.candidateKey, 'submitted-not-visible')
          failed = 'submitted-not-visible'
          break
        }
        try {
          store.markConfirmed(candidate.candidateKey, now())
        } catch (error) {
          failed = `confirm-failed:${String((error && error.message) || error)}`
          break
        }
        extraction.written += 1
        extraction.writtenRecords.push({
          candidateKey: candidate.candidateKey,
          memoryRecordId: record.id,
          ruleKind: candidate.ruleKind,
        })
      }

      const blocked = Boolean(failed) || sessionDeferred > 0 || pauseReasons.size > 0
      if (blocked) {
        if (failed) {
          failPass(`session-failed:${sessionId}:${failed}`)
        } else {
          const reasons = [...pauseReasons]
          if (sessionDeferred > 0) reasons.push(`deferred:${sessionDeferred}`)
          notes.push(`session-blocked:${sessionId}:${reasons.join('+')}`)
        }
        continue
      }

      // ---- local watermark only after every candidate is durably persisted --
      try {
        store.advanceLocalWatermark({
          sessionId,
          lastSeq: watermarkSeq,
          lastEventTime: folded.lastEventTime,
          now: now(),
        })
        store.advanceWatermark({
          lane: SHADOW_LANE,
          sessionId,
          lastSeq: watermarkSeq,
          lastEventTime: folded.lastEventTime,
          now: now(),
        })
      } catch (error) {
        failPass(`watermark-failed:${sessionId}:${String((error && error.message) || error)}`)
        continue
      }
      if (watermarkSeq === folded.lastSeq) {
        notes.push(`session-advanced:${sessionId}:seq=${watermarkSeq}`)
      } else {
        // Only part of the session window was consumed: the next pass continues
        // from `watermarkSeq + 1` (no message is silently skipped).
        notes.push(`session-partial-window:${sessionId}:advanced-to=${watermarkSeq}:lastEventSeq=${folded.lastSeq}`)
      }
    }
  } finally {
    if (histogramEnabled) {
      try {
        histogram.disable()
      } catch {
        /* best effort */
      }
      evidence.eventLoop = eventLoopEvidence(histogram, resolutionMs)
    }
    evidence.watermarks.shadow = readWatermarks(store, SHADOW_LANE)
    evidence.watermarks.local = readWatermarks(store, LOCAL_LANE)
    evidence.watermarks.remote = readWatermarks(store, 'remote')
    try {
      const counts = store && typeof store.countSeenDigestsByStatus === 'function'
        ? store.countSeenDigestsByStatus()
        : {}
      evidence.seen = Object.fromEntries(
        SEEN_EVIDENCE_STATUSES.map((status) => [status, Number(counts[status] ?? 0)]),
      )
    } catch (error) {
      notes.push(`seen-counts-failed:${String((error && error.message) || error)}`)
    }
    evidence.db = readDbFacts(store)
    const timing = store && typeof store.timingSnapshot === 'function' ? store.timingSnapshot() : null
    evidence.timing = {
      harvestMs: roundMs(performance.now() - startedAt),
      maxOpMs: timing ? timing.maxOpMs : 0,
    }
    evidence.ok = fatal.length === 0 && evidence.ok !== false
    if (!evidence.ok) {
      for (const message of fatal) notes.push(`fatal:${message}`)
    }
  }

  return evidence
}
