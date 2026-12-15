/**
 * Stage 2C -remote extraction orchestration (`mode:'remote-once'`).
 *
 * One pass = at most `caps.dailyCalls` isolated model calls, each on exactly one
 * user message, each preceded by local redaction and a transactional D6 budget
 * reservation, and each followed by a fail-closed settlement.
 *
 * Invariants enforced here:
 *   1. zero `ctx.llm` calls unless enabled + authorized + explicit provider/model
 *      (missing any -> `remote-disabled` / `remote-not-authorized` /
 *      `remote-missing-route`, `skippedAll:true`, no fallback of any kind);
 *   2. redaction runs BEFORE any reservation and any network action; a
 *      high-confidence credential refuses the message (`blocked-redaction`),
 *      nothing is reserved and no raw text ever reaches the prompt;
 *   3. exactly one isolated call per message (`provider`/`model` from config,
 *      single user message, `maxTokens<=1300`, fresh signal, nothing else);
 *   4. budget: reserve first (input upper bound = UTF-8 bytes + 64 at minimum),
 *      settle always (reported usage, else the reservation; failures keep the
 *      reservation and are never refunded or retried);
 *   5. the `remote` watermark is the ONLY watermark advanced, and only after a
 *      message reached a definitive outcome (written / no-candidate /
 *      parse-failed / already-seen / dismissed by policy). Failures and pause
 *      states never advance it; `local`/`shadow` are never touched;
 *   6. a crash leftover reservation (status `reserved`) pauses the pass: it is
 *      reported and never retried automatically.
 *
 * The writer is the SAME frozen `CandidateWriter` as Stage 2B, so scope/kind/tags
 * are forced (`custom:harvest-inbox` / `note` / `harvested,pending-review` +
 * `rule:<kind>` + `origin:remote`).
 */
import crypto from 'node:crypto'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import {
  ERROR_CODES,
  roundMs,
  toFiniteInt,
} from '../host/contract.mjs'
import { PLUGIN_NAME, PLUGIN_VERSION } from '../config.mjs'
import { createScanner } from '../scan/scanner.mjs'
import { preclean } from '../scan/preclean.mjs'
import { createCandidateWriter } from '../candidate/writer.mjs'
import { contentDigestOf } from '../extract/rules.mjs'
import { createFaultInjector } from '../harvest/fault.mjs'
import { eventLoopEvidence, yieldToEventLoop } from '../harvest/harvester.mjs'
import {
  createRemoteLedger,
  effectiveCaps,
  effectiveMaxTokens,
  estimateInputBound,
  isBudgetCapError,
  utcDateOf,
} from './budget.mjs'
import { redactMessage } from './redact.mjs'
import { buildPrompt, parseCandidateOutput } from './prompt.mjs'
import { createRevocationHub, runIsolatedCall, waitForProvider } from './client.mjs'

export const REMOTE_MODE = 'remote-once'
export const REMOTE_LANE = 'remote'
export const LOCAL_LANE = 'local'
/** Labels the remote rows in `seen_digests` (never part of candidate identity). */
export const REMOTE_EXTRACTOR_VERSION = 'stage2c-remote-v1'
export const REMOTE_ORIGIN_TAG = 'origin:remote'
/** Test-only crash hook, fired right AFTER the reservation is committed. */
export const REMOTE_FAULT_HOOK = 'remote-after-reserve'
export const DEFAULT_PROVIDER_POLL_MS = 100

/** Outcome statuses reported per message (spec §5). */
export const OUTCOME_STATUSES = Object.freeze([
  'written',
  'already-seen',
  'pending-reservation',
  'blocked-redaction',
  'input-upper-bound-exceeded',
  'parse-failed',
  'failure',
  'no-candidate',
])

/** Gate reasons (reported in `notes`, `skippedAll:true`, zero llm calls). */
export const GATE_REASONS = Object.freeze([
  'remote-disabled',
  'remote-not-authorized',
  'remote-missing-route',
])

function sha256(value) {
  return `sha256:${crypto.createHash('sha256').update(String(value), 'utf8').digest('hex')}`
}

/** `sha256('dme2c:source:'+sessionId+':seq:'+messageSeq+':remote')` */
export function deriveRemoteSourceKey({ sessionId, messageSeq }) {
  return sha256(`dme2c:source:${String(sessionId)}:seq:${String(messageSeq)}:remote`)
}

/** `sha256('dme2c:candidate:'+sourceKey)` -no version/content/time. */
export function deriveRemoteCandidateKey(sourceKey) {
  return sha256(`dme2c:candidate:${String(sourceKey)}`)
}

/**
 * Evaluate the three hard remote gates. No fallback of any kind: all four
 * conditions must hold for a call to be possible.
 * @param {object} remoteConfig `config.remote`
 * @returns {{ok:boolean, reason:string|null}}
 */
export function evaluateRemoteGate(remoteConfig = {}) {
  const config = remoteConfig && typeof remoteConfig === 'object' ? remoteConfig : {}
  if (config.enabled !== true) return { ok: false, reason: 'remote-disabled' }
  if (config.authorized !== true) return { ok: false, reason: 'remote-not-authorized' }
  const provider = typeof config.provider === 'string' ? config.provider.trim() : ''
  const model = typeof config.model === 'string' ? config.model.trim() : ''
  if (!provider || !model) return { ok: false, reason: 'remote-missing-route' }
  return { ok: true, reason: null }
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
    if (!store || typeof store.listWatermarks !== 'function') return []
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
 * §5 evidence skeleton (also used when the pass cannot run at all).
 * @param {{config?:object, caps?:object, notes?:string[], provider?:string,
 *          model?:string, enabled?:boolean, authorized?:boolean}} input
 */
export function buildRemoteEvidenceSkeleton(input = {}) {
  const config = input.config ?? {}
  const caps = input.caps ?? effectiveCaps(config.remote ?? {})
  const resolutionMs = toFiniteInt(config.eventLoopResolutionMs, 20, { min: 1, max: 1000 })
  return {
    ok: true,
    mode: REMOTE_MODE,
    plugin: PLUGIN_NAME,
    version: PLUGIN_VERSION,
    remote: {
      enabled: input.enabled === true,
      authorized: input.authorized === true,
      provider: typeof input.provider === 'string' ? input.provider : '',
      model: typeof input.model === 'string' ? input.model : '',
      calls: 0,
      skippedAll: false,
    },
    caps: {
      dailyCalls: caps.dailyCalls,
      dailyInputTokens: caps.dailyInputTokens,
      dailyOutputTokens: caps.dailyOutputTokens,
      perCallInputTokens: caps.perCallInputTokens,
      perCallOutputTokens: caps.perCallOutputTokens,
      concurrency: caps.concurrency,
    },
    budget: { date: null, before: null, after: null, reserved: [], settled: [] },
    redaction: { scanned: 0, blocked: 0, redacted: 0 },
    outcomes: [],
    written: [],
    watermarks: { remote: [], localUnchanged: true },
    seen: { prepared: 0, submitted: 0, confirmed: 0, orphaned: 0 },
    failure: null,
    eventLoop: { maxMs: 0, meanMs: 0, p99Ms: 0, samples: 0, resolutionMs },
    db: null,
    timing: { remoteMs: 0, maxOpMs: 0 },
    notes: [...(input.notes ?? [])],
  }
}

/**
 * Run one bounded remote pass.
 *
 * @param {object} deps
 * @param {{listSessions:Function, readSession:Function}|null} deps.sessionQuery
 * @param {{save:Function, getByIds:Function}|null} deps.memory
 * @param {object|null} deps.llm ctx.llm (only `stream` is used for model traffic)
 * @param {object} deps.store StateStore opened with allowStage2B:true
 * @param {object} [deps.writer] frozen CandidateWriter (created from memory otherwise)
 * @param {object} [deps.config] full plugin config
 * @param {()=>number} [deps.now]
 * @param {(line:string)=>void} [deps.logger]
 * @param {object} [deps.revocation] revocation hub (createRevocationHub)
 * @param {object} [deps.fault] injected fault recorder (tests)
 * @param {object} [deps.env] env for the test-only fault hook
 * @param {AbortSignal} [deps.signal] external abort (pass level)
 * @param {(options:object)=>void} [deps.onOptions] test hook: exact stream options
 * @returns {Promise<object>} §5 evidence
 */
export async function runRemoteOnce(deps = {}) {
  const startedAt = performance.now()
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const config = deps.config ?? {}
  const remoteConfig = config.remote && typeof config.remote === 'object' ? config.remote : {}
  const notes = [...(deps.notes ?? [])]
  const logger = typeof deps.logger === 'function' ? deps.logger : () => {}
  const store = deps.store ?? null
  const memory = deps.memory ?? null
  const llm = deps.llm ?? null
  const sessionQuery = deps.sessionQuery ?? null
  const signal = deps.signal ?? null
  const hub =
    deps.revocation && typeof deps.revocation.attach === 'function'
      ? deps.revocation
      : createRevocationHub()
  const capsWarnings = []
  const caps = effectiveCaps(remoteConfig, capsWarnings)
  const provider = typeof remoteConfig.provider === 'string' ? remoteConfig.provider.trim() : ''
  const model = typeof remoteConfig.model === 'string' ? remoteConfig.model.trim() : ''
  const enabled = remoteConfig.enabled === true
  const authorized = remoteConfig.authorized === true
  const evidence = buildRemoteEvidenceSkeleton({
    config,
    caps,
    notes,
    provider,
    model,
    enabled,
    authorized,
  })
  // Single shared notes array so every later push is visible in the evidence.
  evidence.notes = notes
  for (const warning of capsWarnings) notes.push(`caps:${warning}`)

  const resolutionMs = toFiniteInt(config.eventLoopResolutionMs, 20, { min: 1, max: 1000 })
  const histogram = monitorEventLoopDelay({ resolution: resolutionMs })
  let histogramEnabled = false
  const t0 = now()
  const todayUtc = utcDateOf(t0)
  evidence.budget.date = todayUtc
  const localBefore = readWatermarks(store, LOCAL_LANE)
  let stopReason = null
  let callsThisPass = 0
  let seenCounts = null

  const failPass = (reason, detail) => {
    evidence.ok = false
    evidence.failure = detail ? `${reason}:${detail}` : reason
    notes.push(`failure:${evidence.failure}`)
  }

  const pushOutcome = (sessionId, seq, candidateKey, status, detail) => {
    if (!OUTCOME_STATUSES.includes(status)) throw new Error(`unknown outcome status: ${status}`)
    evidence.outcomes.push({
      sessionId,
      seq,
      candidateKey,
      status,
      detail: detail === undefined || detail === null ? '' : String(detail),
    })
  }

  try {
    // ---------------------------------------------------------------- 1. gate
    const gate = evaluateRemoteGate(remoteConfig)
    if (!gate.ok) {
      evidence.remote.skippedAll = true
      notes.push(`skip:${gate.reason}`)
      if (gate.reason === 'remote-missing-route') {
        notes.push(`missing-route:provider=${provider || '<empty>'},model=${model || '<empty>'}`)
      }
      return evidence
    }

    // ------------------------------------------------------- 2. state DB gate
    if (!store || typeof store.remoteDailyUsage !== 'function') {
      failPass('state-db-unavailable')
      return evidence
    }
    try {
      evidence.budget.before = store.remoteDailyUsage(todayUtc)
    } catch (error) {
      failPass('state-db-unavailable', String((error && error.message) || error))
      return evidence
    }

    // ------------------------------------------- 3. local service requirements
    if (!memory || typeof memory.save !== 'function' || typeof memory.getByIds !== 'function') {
      failPass('memory-unavailable')
      return evidence
    }
    if (!llm || typeof llm.stream !== 'function') {
      failPass('llm-unavailable')
      return evidence
    }
    const readiness = await waitForProvider({
      llm,
      provider,
      waitMs: remoteConfig.providerWaitMs,
      pollMs: DEFAULT_PROVIDER_POLL_MS,
      signal,
    })
    if (!readiness.ok) {
      failPass(readiness.reason)
      return evidence
    }

    const writer =
      deps.writer ??
      createCandidateWriter({
        memory,
        logger: {
          warn: (line) => logger(`warn: ${line}`),
          info: (line) => logger(line),
        },
      })
    const ledger = createRemoteLedger({ store, caps, now })

    // ------------------------------------------------ 4. outstanding leftovers
    let outstanding = []
    try {
      outstanding = typeof store.listReservedBudgets === 'function' ? store.listReservedBudgets() : []
    } catch (error) {
      failPass('state-db-unavailable', String((error && error.message) || error))
      return evidence
    }
    const outstandingKeys = new Set(outstanding.map((row) => row.request_id))
    if (outstanding.length > 0) {
      for (const row of outstanding) {
        pushOutcome(
          null,
          null,
          row.request_id,
          'pending-reservation',
          `crash-leftover reservation utc_date=${String(row.utc_date)}; manual review required, no retry`,
        )
      }
      notes.push(`paused:pending-reservation:${outstanding.length}`)
      // D6 concurrency is 1: an outstanding reservation makes every new
      // reservation impossible, so the pass pauses instead of burning calls.
      if (outstanding.length >= caps.concurrency) return evidence
    }

    // ---------------------------------------------------------- 5. day budget
    const before = evidence.budget.before
    if (before.calls >= caps.dailyCalls) {
      notes.push(`stop:daily-call-cap:${before.calls}/${caps.dailyCalls}`)
      return evidence
    }

    // ------------------------------------------------------- 6. eligible work
    if (!sessionQuery || typeof sessionQuery.listSessions !== 'function') {
      failPass('sessionQuery-unavailable')
      return evidence
    }
    let records
    try {
      records = await sessionQuery.listSessions()
    } catch (error) {
      failPass('listSessions-failed', String((error && error.message) || error))
      return evidence
    }
    if (!Array.isArray(records)) {
      failPass('listSessions-returned-non-array')
      return evidence
    }

    const scanner = createScanner({
      sessionQuery,
      store,
      now,
      config,
      availability: () => ({ sessionQuery: true, agents: false }),
      log: () => {},
    })
    const nowMs = now()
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
    eligible.sort(
      (left, right) =>
        left.folded.lastEventTime - right.folded.lastEventTime || left.sessionId.localeCompare(right.sessionId),
    )
    // Filter stable sessions before applying scanLimit, otherwise already
    // consumed sessions would fill the budget and starve new ones forever.
    const active = []
    for (const entry of eligible) {
      const { sessionId, folded } = entry
      let remoteWatermark = null
      try {
        remoteWatermark = store.getWatermark(REMOTE_LANE, sessionId)
      } catch (error) {
        notes.push(`remote-watermark-read-failed:${sessionId}:${String((error && error.message) || error)}`)
        continue
      }
      const startSeq = (remoteWatermark ? remoteWatermark.lastSeq : -1) + 1
      if (folded.lastSeq < startSeq) {
        notes.push(`session-stable:${sessionId}`)
        continue
      }
      active.push({ ...entry, startSeq })
    }
    const scanLimit = toFiniteInt(config.scanLimit, 200, { min: 0 })
    if (active.length > scanLimit) {
      notes.push(`scanLimitReached: eligible=${active.length} scanned=${scanLimit}`)
    }
    const toScan = active.slice(0, scanLimit)
    const maxMessageChars = toFiniteInt(config.maxMessageChars, 2000, { min: 1 })
    const maxSessionChars = toFiniteInt(config.maxSessionChars, 8000, { min: 1 })
    // `maxTokens` must never exceed what the budget reserved per call (D6 1300),
    // whatever the per-call config knobs say.
    const maxTokens = Math.min(effectiveMaxTokens(remoteConfig), caps.perCallOutputTokens)
    const timeoutMs = toFiniteInt(remoteConfig.timeoutMs, 60000, { min: 1, max: 600000 })

    histogram.enable()
    histogramEnabled = true

    const fault =
      deps.fault ??
      createFaultInjector({
        env: deps.env,
        config,
        log: (line) => logger(line),
      })
    for (const warning of fault.warnings ?? []) notes.push(warning)

    const markOrphaned = (candidateKey, reason) => {
      try {
        store.markOrphaned(candidateKey, reason, now())
      } catch (error) {
        notes.push(`mark-orphaned-failed:${candidateKey}:${String((error && error.message) || error)}`)
      }
    }

    /**
     * Terminal fail-closed bookkeeping for a failed / aborted call: a `rejected`
     * seen_digests row makes the next pass skip the message as `already-seen`
     * instead of silently retrying it (the reservation is already consumed and
     * never refunded). No candidate body is stored and no watermark moves.
     */
    const markRejected = (candidateKey, sourceKey, reason) => {
      try {
        store.insertSeenDigest({
          candidateKey,
          sourceKey,
          contentDigest: contentDigestOf(`remote-rejected:${candidateKey}`),
          extractorVersion: REMOTE_EXTRACTOR_VERSION,
          status: 'rejected',
          now: now(),
        })
        notes.push(`rejected:${candidateKey}:${reason}`)
      } catch (error) {
        if (!(error && error.code === ERROR_CODES.DUPLICATE_CANDIDATE_KEY)) {
          notes.push(`rejected-insert-failed:${candidateKey}:${String((error && error.message) || error)}`)
        }
      }
    }

    const advanceRemote = (sessionId, seq, eventTime) => {
      try {
        store.advanceRemoteWatermark({
          sessionId,
          lastSeq: seq,
          lastEventTime: eventTime,
          now: now(),
        })
        return true
      } catch (error) {
        failPass('watermark-failed', `${sessionId}:${String((error && error.message) || error)}`)
        stopReason = 'watermark-failed'
        return false
      }
    }

    outer: for (const entry of toScan) {
      if (stopReason) break
      if (hub.isRevoked()) {
        stopReason = 'revoked'
        failPass('revoked')
        break
      }
      if (signal && signal.aborted) {
        stopReason = 'aborted'
        failPass('aborted')
        break
      }
      const { sessionId, folded } = entry
      const { startSeq } = entry
      // The remote lane only consumes the new window (seq >= startSeq).
      const windowMessages = folded.userMessages.filter(
        (message) => Number.isFinite(message.seq) && message.seq >= startSeq,
      )
      if (windowMessages.length === 0) {
        notes.push(`session-empty-window:${sessionId}`)
        // There is no user message left to send in this window; settle the
        // remote lane at the session tail so later passes see it as stable.
        if (!advanceRemote(sessionId, folded.lastSeq, folded.lastEventTime)) break
        continue
      }
      const cleaned = preclean({ userMessages: windowMessages }, { maxMessageChars, maxSessionChars })
      if (cleaned.messages.length === 0) {
        notes.push(`session-cleaned-empty:${sessionId}`)
        if (!advanceRemote(sessionId, folded.lastSeq, folded.lastEventTime)) break
        continue
      }

      for (const message of cleaned.messages) {
        if (stopReason) break outer
        if (hub.isRevoked()) {
          stopReason = 'revoked'
          failPass('revoked')
          break outer
        }
        if (signal && signal.aborted) {
          stopReason = 'aborted'
          failPass('aborted')
          break outer
        }
        await yieldToEventLoop()

        const messageSeq = Number.isFinite(message.seq) && message.seq >= 0 ? Math.trunc(message.seq) : null
        if (messageSeq === null) {
          notes.push(`skip-message-without-seq:${sessionId}`)
          continue
        }
        // Watermark event-time: the message's own event time, else the session's.
        const messageEventTime = Number.isFinite(message.time) ? message.time : folded.lastEventTime
        const sourceKey = deriveRemoteSourceKey({ sessionId, messageSeq })
        const candidateKey = deriveRemoteCandidateKey(sourceKey)

        // (a) already seen: never retried, whatever the stored status.
        let existing = null
        try {
          existing = store.getSeenDigestByCandidateKey(candidateKey)
        } catch (error) {
          failPass('seen-lookup-failed', String((error && error.message) || error))
          break outer
        }
        if (existing) {
          pushOutcome(sessionId, messageSeq, candidateKey, 'already-seen', `status=${existing.status}`)
          // prepared / submitted / orphaned are not terminal outcomes: a crash or
          // failed write may have left a paid candidate missing or unconfirmed.
          // Pause here (never retry automatically) instead of walking past it.
          if (existing.status === 'prepared' || existing.status === 'submitted' || existing.status === 'orphaned') {
            notes.push(`session-paused:${sessionId}:${existing.status}-leftover`)
            stopReason = `${existing.status}-leftover`
            break outer
          }
          if (!advanceRemote(sessionId, messageSeq, messageEventTime)) break outer
          continue
        }
        // (a2) crash leftover: paused, never retried, never advanced past.
        if (outstandingKeys.has(candidateKey)) {
          pushOutcome(
            sessionId,
            messageSeq,
            candidateKey,
            'pending-reservation',
            'reservation still reserved; manual review required',
          )
          notes.push(`session-paused:${sessionId}:pending-reservation`)
          stopReason = 'pending-reservation'
          break outer
        }
        // (a3) remaining day budget (before spending anything).
        // Recompute the UTC day at reservation time: a pass that crosses UTC
        // midnight must charge the new day, not the day it started on.
        const reserveUtcDate = utcDateOf(now())
        let usageNow = null
        try {
          usageNow = ledger.usage(reserveUtcDate)
        } catch (error) {
          failPass('state-db-unavailable', String((error && error.message) || error))
          break outer
        }
        if (usageNow.calls >= caps.dailyCalls) {
          notes.push(`stop:daily-call-cap:${usageNow.calls}/${caps.dailyCalls}`)
          stopReason = 'daily-call-cap'
          break outer
        }

        // (b) redaction FIRST: before any reservation, before any network action.
        const redaction = redactMessage(message.text)
        evidence.redaction.scanned += 1
        if (redaction.blocked) {
          evidence.redaction.blocked += 1
          pushOutcome(
            sessionId,
            messageSeq,
            candidateKey,
            'blocked-redaction',
            redaction.blockCategories.map((hit) => `${hit.category}x${hit.count}`).join(','),
          )
          notes.push(
            `blocked-redaction:${sessionId}:seq=${messageSeq}:` +
              redaction.blockCategories.map((hit) => `${hit.category}x${hit.count}`).join(','),
          )
          // Deterministic refusal: this message can never be sent, so the window
          // may move past it (documented interpretation, no data is written).
          if (!advanceRemote(sessionId, messageSeq, messageEventTime)) break outer
          continue
        }
        if (redaction.redacted) {
          evidence.redaction.redacted += 1
          notes.push(
            `redacted-pii:${sessionId}:seq=${messageSeq}:` +
              `home=${redaction.replacements.home},email=${redaction.replacements.email}`,
          )
        }

        // (c) input upper bound (UTF-8 bytes * factor + 64).
        const prompt = buildPrompt(redaction.text)
        const bound = estimateInputBound(prompt, remoteConfig)
        if (bound.upperBound > caps.perCallInputTokens) {
          pushOutcome(
            sessionId,
            messageSeq,
            candidateKey,
            'input-upper-bound-exceeded',
            `upperBound=${bound.upperBound} cap=${caps.perCallInputTokens}`,
          )
          notes.push(`input-upper-bound-exceeded:${sessionId}:seq=${messageSeq}:${bound.upperBound}`)
          if (!advanceRemote(sessionId, messageSeq, messageEventTime)) break outer
          continue
        }

        // (d) transactional reservation (D6 caps enforced inside the store).
        let reservation
        try {
          reservation = ledger.reserve({
            requestId: candidateKey,
            utcDate: reserveUtcDate,
            inputUpperBound: bound.upperBound,
          })
        } catch (error) {
          if (error && error.code === ERROR_CODES.DUPLICATE_REQUEST_ID) {
            // The same request id was already reserved/settled by an earlier pass,
            // but no seen_digests row records that outcome (crash between settle
            // and the terminal write). The call was already paid for: never retry
            // it, never spin on DUPLICATE_REQUEST_ID forever; treat it as a
            // definitive already-seen outcome and let the remote lane move on.
            notes.push(`already-settled-budget:${candidateKey}`)
            pushOutcome(sessionId, messageSeq, candidateKey, 'already-seen', 'budget-settled-without-seen')
            if (!advanceRemote(sessionId, messageSeq, messageEventTime)) break outer
            continue
          }
          if (isBudgetCapError(error)) {
            notes.push(`stop:${String(error.code)}:${String(error.message || '')}`)
            stopReason = `cap:${String(error.code)}`
            break outer
          }
          failPass('reserve-failed', String((error && error.message) || error))
          break outer
        }
        callsThisPass += 1
        evidence.budget.reserved.push({
          requestId: candidateKey,
          reservedInput: Number(reservation.row.reserved_input),
          reservedOutput: Number(reservation.row.reserved_output),
        })

        // (e) test-only crash injection, after the reservation is committed.
        fault.at(REMOTE_FAULT_HOOK)

        // (f) exactly one isolated call.
        evidence.remote.calls += 1
        const callResult = await runIsolatedCall({
          llm,
          provider,
          model,
          prompt,
          maxTokens,
          timeoutMs,
          revocation: hub,
          signal,
          onOptions: deps.onOptions,
        })

        // (g) settle always: reported usage, else the reservation (no refunds).
        let settled = null
        try {
          settled = ledger.settle({
            requestId: candidateKey,
            row: reservation.row,
            usage: callResult.ok ? callResult.usage : null,
            failed: !callResult.ok,
          })
        } catch (error) {
          failPass('settle-failed', String((error && error.message) || error))
          break outer
        }
        evidence.budget.settled.push({
          requestId: candidateKey,
          input: Number(settled.settled_input),
          output: Number(settled.settled_output),
          usageSource: settled.usageSource,
        })
        if (settled.clamped) {
          notes.push(`usage-clamped-to-reservation:${candidateKey}`)
        }

        if (!callResult.ok) {
          const reason = callResult.reason ?? 'stream-failed'
          pushOutcome(sessionId, messageSeq, candidateKey, 'failure', reason)
          // Fail-closed: never refund, never advance, never retry automatically.
          markRejected(candidateKey, sourceKey, reason)
          failPass(reason, callResult.detail)
          stopReason = `failure:${reason}`
          break outer
        }

        // (h) strict parse: a malformed answer is a definitive outcome.
        const parsed = parseCandidateOutput(callResult.text)
        if (!parsed.ok) {
          pushOutcome(sessionId, messageSeq, candidateKey, 'parse-failed', parsed.reason)
          notes.push(`parse-failed:${sessionId}:seq=${messageSeq}:${parsed.reason}`)
          if (!advanceRemote(sessionId, messageSeq, messageEventTime)) break outer
          continue
        }
        if (parsed.candidates.length === 0) {
          pushOutcome(sessionId, messageSeq, candidateKey, 'no-candidate', 'model returned no candidate')
          if (!advanceRemote(sessionId, messageSeq, messageEventTime)) break outer
          continue
        }

        // (i) 2PC through the frozen writer, then advance the remote watermark.
        const candidate = parsed.candidates[0]
        try {
          store.insertPreparedCandidate({
            candidateKey,
            sourceKey,
            contentDigest: contentDigestOf(candidate.content),
            extractorVersion: REMOTE_EXTRACTOR_VERSION,
            now: now(),
          })
        } catch (error) {
          if (error && error.code === ERROR_CODES.CANDIDATE_ALREADY_EXISTS) {
            pushOutcome(sessionId, messageSeq, candidateKey, 'already-seen', 'insert raced with an existing row')
            if (!advanceRemote(sessionId, messageSeq, messageEventTime)) break outer
            continue
          }
          failPass('prepare-failed', String((error && error.message) || error))
          pushOutcome(sessionId, messageSeq, candidateKey, 'failure', 'prepare-failed')
          break outer
        }
        let record = null
        try {
          record = await writer.write({ content: candidate.content, ruleKind: candidate.ruleKind, origin: 'remote' })
        } catch (error) {
          markOrphaned(candidateKey, 'write-failed')
          pushOutcome(sessionId, messageSeq, candidateKey, 'failure', 'write-failed')
          failPass('write-failed', String((error && error.code) || 'WRITER_ERROR'))
          break outer
        }
        try {
          store.markSubmitted(candidateKey, record.id, now())
        } catch (error) {
          markOrphaned(candidateKey, 'submit-failed')
          pushOutcome(sessionId, messageSeq, candidateKey, 'failure', 'submit-failed')
          failPass('submit-failed', String((error && error.message) || error))
          break outer
        }
        try {
          store.markConfirmed(candidateKey, now())
        } catch (error) {
          pushOutcome(sessionId, messageSeq, candidateKey, 'failure', 'confirm-failed')
          failPass('confirm-failed', String((error && error.message) || error))
          break outer
        }
        evidence.written.push({
          candidateKey,
          memoryRecordId: record.id,
          ruleKind: candidate.ruleKind,
        })
        pushOutcome(sessionId, messageSeq, candidateKey, 'written', `memoryRecordId=${record.id}`)
        if (!advanceRemote(sessionId, messageSeq, messageEventTime)) break outer
      }

      if (stopReason) break
      notes.push(`session-processed:${sessionId}`)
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
    // Budget after-state: never throws out of evidence collection.
    try {
      if (store && typeof store.remoteDailyUsage === 'function') {
        evidence.budget.after = store.remoteDailyUsage(utcDateOf(now()))
      }
    } catch (error) {
      notes.push(`budget-after-failed:${String((error && error.message) || error)}`)
    }
    evidence.watermarks.remote = readWatermarks(store, REMOTE_LANE)
    const localAfter = readWatermarks(store, LOCAL_LANE)
    evidence.watermarks.localUnchanged = JSON.stringify(localBefore) === JSON.stringify(localAfter)
    try {
      if (store && typeof store.countSeenDigestsByStatus === 'function') {
        const counts = store.countSeenDigestsByStatus()
        seenCounts = {
          prepared: Number(counts.prepared ?? 0),
          submitted: Number(counts.submitted ?? 0),
          confirmed: Number(counts.confirmed ?? 0),
          orphaned: Number(counts.orphaned ?? 0),
        }
      }
    } catch (error) {
      notes.push(`seen-counts-failed:${String((error && error.message) || error)}`)
    }
    evidence.seen = seenCounts ?? evidence.seen
    evidence.db = readDbFacts(store)
    const timing = store && typeof store.timingSnapshot === 'function' ? store.timingSnapshot() : null
    evidence.timing = {
      remoteMs: roundMs(performance.now() - startedAt),
      maxOpMs: timing ? timing.maxOpMs : 0,
    }
    if (stopReason) notes.push(`pass-stopped:${stopReason}`)
    if (!evidence.ok) evidence.remote.skippedAll = false
  }

  return evidence
}
