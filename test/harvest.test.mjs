/**
 * harvest.test.mjs — Stage 2B harvest pass: 2PC, watermarks, reconcile, batch.
 *
 * Everything is synthetic: fake sessionQuery (in-memory fixtures), fake memory
 * facade, temp SQLite in os.tmpdir(), fake clock. No DSH host, no network, no
 * model, no real session or memory store.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore } from '../src/store/store.mjs'
import { runHarvestOnce } from '../src/harvest/harvester.mjs'
import { reconcile } from '../src/harvest/reconcile.mjs'
import {
  FAULT_ENV,
  FAULT_EXIT_CODE,
  createFaultInjector,
  resolveFaultMode,
} from '../src/harvest/fault.mjs'
import {
  contentDigestOf,
  deriveCandidateKey,
  deriveSourceKey,
  extractCandidates,
} from '../src/extract/rules.mjs'
import {
  DEFAULT_EXTRACTOR_VERSION,
  MEMORY_SCOPE,
  MODES,
  evidenceConfig,
  normalizeConfig,
} from '../src/config.mjs'
import { ERROR_CODES } from '../src/host/contract.mjs'
import {
  BASE_TIME,
  SESSION_IDLE_MS,
  appendEvent,
  createFakeClock,
  createFakeSessionQuery,
  event,
  makeSession,
  userMessage,
} from './fixtures/synthetic-sessions.mjs'
import { createFakeMemory } from './fixtures/fake-memory.mjs'

const HARVEST_CONFIG = Object.freeze({
  mode: 'harvest-once',
  idleMs: 120000,
  sessionIdleMs: SESSION_IDLE_MS,
  scanLimit: 200,
  maxMessageChars: 2000,
  maxSessionChars: 8000,
  longTaskMs: 0,
  exitAfterRun: false,
  extractorVersion: DEFAULT_EXTRACTOR_VERSION,
  maxCandidatesPerScan: 5,
  eventLoopResolutionMs: 20,
  memoryScope: MEMORY_SCOPE,
  faultAfterPrepared: false,
  faultAfterWrite: false,
})

const EVIDENCE_KEYS = [
  'ok',
  'mode',
  'at',
  'plugin',
  'version',
  'config',
  'services',
  'reconcile',
  'extraction',
  'watermarks',
  'seen',
  'stage2b',
  'db',
  'timing',
  'eventLoop',
  'notes',
]

/** Completed, idle, human-only session whose user messages are rule inputs. */
function buildRuleSession(options = {}) {
  const { id, texts, now = BASE_TIME, idleMs = SESSION_IDLE_MS, timeSkew = 0 } = options
  const time = now - idleMs - 60000 + timeSkew
  const events = [event('turn/start', 1, time, { turn: 1 })]
  let seq = 2
  texts.forEach((text, index) => {
    events.push(userMessage(seq, time + 1000 * (index + 1), text))
    seq += 1
  })
  events.push(
    event('turn/end', seq, time + 1000 * (texts.length + 1), { turn: 1, reason: { kind: 'completed' } }),
  )
  return makeSession({ id, events })
}

function useStore(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dme-harvester-2b-'))
  const store = openStore({ path: path.join(dir, 'state.sqlite3'), ...options })
  t.after(() => {
    try {
      store.close()
    } catch {
      /* already closed */
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    } catch {
      /* temp cleanup is best effort */
    }
  })
  return store
}

function setupHarvest(t, options = {}) {
  const clock = createFakeClock(BASE_TIME)
  const sessions =
    options.sessions ??
    [
      buildRuleSession({
        id: 'session-2b-alpha',
        texts: ['记住：发布前先备份。', '我习惯用 pnpm 安装依赖。'],
      }),
    ]
  const query = createFakeSessionQuery(sessions, { readErrors: options.readErrors })
  const memory = options.memory ?? createFakeMemory({ now: clock.now })
  const store = useStore(t, { allowStage2B: true, now: clock.now })
  const config = { ...HARVEST_CONFIG, ...(options.config ?? {}) }
  const services = { sessionQuery: true, agents: true, memory: true }
  const runPass = (overrides = {}) =>
    runHarvestOnce({
      sessionQuery: query,
      memory,
      store,
      config,
      now: clock.now,
      logger: () => {},
      services: { ...services },
      env: {},
      ...overrides,
    })
  return { clock, sessions, query, memory, store, config, services, runPass }
}

function localWatermark(store, sessionId) {
  return store.getWatermark('local', sessionId)
}

test('harvest: first pass writes candidates, advances local only, matches evidence shape', async (t) => {
  const { store, memory, runPass } = setupHarvest(t)

  const evidence = await runPass()

  // --- evidence shape (§8) ------------------------------------------------
  assert.deepEqual(Object.keys(evidence).sort(), [...EVIDENCE_KEYS].sort())
  assert.equal(evidence.ok, true)
  assert.equal(evidence.mode, 'harvest-once')
  assert.equal(evidence.at, new Date(BASE_TIME).toISOString())
  assert.equal(evidence.plugin, 'dme-harvester')
  assert.equal(evidence.version, '0.1.0')
  assert.deepEqual(evidence.services, { sessionQuery: true, agents: true, memory: true })
  assert.equal(evidence.config.extractorVersion, 'stage2b-local-v1')
  assert.equal(evidence.config.maxCandidatesPerScan, 5)
  assert.equal(evidence.config.autoScan, false)

  assert.deepEqual(evidence.reconcile, { checked: 0, confirmed: 0, orphaned: 0, paused: [] })
  assert.equal(evidence.extraction.eligibleSessions, 1)
  assert.equal(evidence.extraction.candidates, 2)
  assert.equal(evidence.extraction.written, 2)
  assert.equal(evidence.extraction.deferred, 0)
  assert.deepEqual(evidence.extraction.skipped, [])
  assert.deepEqual(
    evidence.extraction.writtenRecords.map((entry) => entry.ruleKind),
    ['remember', 'preference'],
  )
  assert.deepEqual(evidence.seen, { prepared: 0, submitted: 0, confirmed: 2, orphaned: 0 })
  assert.deepEqual(evidence.stage2b, { remoteAdvanced: 0, formalScopeWrites: 0, autoScanEnabled: false })
  assert.deepEqual(evidence.watermarks.remote, [])
  assert.equal(evidence.watermarks.local.length, 1)
  assert.equal(evidence.watermarks.shadow.length, 1)
  assert.equal(evidence.db.schemaVersion, 1)
  assert.equal(evidence.db.journalMode, 'wal')
  assert.deepEqual(evidence.db.tables, ['scan_watermarks', 'seen_digests', 'budget_ledger'])
  assert.equal(typeof evidence.eventLoop.maxMs, 'number')
  assert.equal(evidence.eventLoop.resolutionMs, 20)
  assert.equal(typeof evidence.timing.harvestMs, 'number')
  assert.ok(evidence.timing.harvestMs >= 0)
  assert.ok(Array.isArray(evidence.notes))

  // --- memory writes ------------------------------------------------------
  assert.equal(memory.saveCount(), 2)
  assert.deepEqual(memory.contents(), ['发布前先备份。', '我习惯用 pnpm 安装依赖'])
  for (const payload of memory.calls.save) {
    assert.equal(payload.scope, 'custom:harvest-inbox')
    assert.equal(payload.kind, 'note')
    assert.equal(payload.tags.includes('harvested'), true)
    assert.equal(payload.tags.includes('pending-review'), true)
    assert.equal(payload.importance, 0.5)
  }

  // --- DB side effects ----------------------------------------------------
  const sessionId = evidence.watermarks.local[0].sessionId
  const row = localWatermark(store, sessionId)
  assert.equal(row.lastSeq, 4)
  assert.deepEqual(store.listWatermarks('remote'), [])
  assert.equal(store.prepare('SELECT COUNT(*) AS n FROM budget_ledger').get().n, 0)
  const seenRow = store.listSeenDigests({ status: 'confirmed' })
  assert.equal(seenRow.length, 2)
  for (const entry of seenRow) {
    assert.equal(typeof entry.memory_record_id, 'string')
    assert.equal(entry.extractor_version, 'stage2b-local-v1')
  }
})

test('harvest: second pass is an idempotent no-op (0 writes, watermark stable)', async (t) => {
  const { store, memory, runPass } = setupHarvest(t)
  const first = await runPass()
  assert.equal(first.extraction.written, 2)
  const before = { ...localWatermark(store, first.watermarks.local[0].sessionId) }

  const second = await runPass()
  assert.equal(second.ok, true)
  assert.equal(second.extraction.written, 0)
  assert.equal(second.extraction.deferred, 0)
  assert.deepEqual(second.extraction.writtenRecords, [])
  assert.equal(memory.saveCount(), 2)
  assert.equal(second.seen.confirmed, 2)

  const after = localWatermark(store, before.sessionId)
  assert.deepEqual(after, before)
  assert.ok(second.notes.some((note) => note.startsWith('session-stable:')))
  // Reconcile re-verified both confirmed records.
  assert.deepEqual(second.reconcile, { checked: 2, confirmed: 2, orphaned: 0, paused: [] })
})

test('harvest: new content in the same session yields one new candidate', async (t) => {
  const { store, memory, sessions, runPass } = setupHarvest(t)
  const first = await runPass()
  assert.equal(first.extraction.written, 2)

  const session = sessions[0]
  const baseSeq = session.snapshot.events.at(-1).seq
  const baseTime = session.snapshot.events.at(-1).time
  appendEvent(session, event('turn/start', baseSeq + 1, baseTime + 1000, { turn: 2 }))
  appendEvent(session, userMessage(baseSeq + 2, baseTime + 2000, '我偏好把日志放在 logs 目录。'))
  appendEvent(
    session,
    event('turn/end', baseSeq + 3, baseTime + 3000, { turn: 2, reason: { kind: 'completed' } }),
  )

  const second = await runPass()
  assert.equal(second.extraction.written, 1)
  assert.equal(second.extraction.skipped.length, 0)
  assert.deepEqual(second.extraction.writtenRecords.map((entry) => entry.ruleKind), ['preference'])
  assert.equal(memory.saveCount(), 3)
  const sessionId = sessions[0].record.header.id
  assert.equal(localWatermark(store, sessionId).lastSeq, baseSeq + 3)
  assert.equal(second.seen.confirmed, 3)
})

test('harvest: write failure leaves local unadvanced and an orphaned candidate', async (t) => {
  const { store, memory, runPass } = setupHarvest(t, {
    sessions: [buildRuleSession({ id: 'session-2b-fail', texts: ['记住：发布前先备份。'] })],
  })
  memory.state.failNextSave = 'E_SYNTHETIC_MEMORY_SAVE'

  const first = await runPass()
  assert.equal(first.ok, false)
  assert.equal(first.extraction.written, 0)
  assert.equal(first.seen.orphaned, 1)
  assert.equal(first.seen.prepared, 0)
  assert.equal(localWatermark(store, 'session-2b-fail'), null)
  assert.deepEqual(store.listWatermarks('local'), [])
  assert.ok(first.notes.some((note) => note.startsWith('session-failed:session-2b-fail')))
  assert.equal(memory.saveCount(), 1)

  // Second pass: the orphaned row is skipped (already-seen) and never re-written.
  const second = await runPass()
  assert.equal(second.extraction.written, 0)
  assert.equal(memory.saveCount(), 1)
  assert.equal(localWatermark(store, 'session-2b-fail'), null)
  assert.deepEqual(
    second.extraction.skipped.map((entry) => entry.reason),
    ['already-seen'],
  )
  assert.ok(second.notes.some((note) => note.includes('orphaned-leftover')))
})

test('harvest: crash-leftover prepared state is paused and never retried', async (t) => {
  const sessionId = 'session-2b-crash'
  const { store, memory, runPass } = setupHarvest(t, {
    sessions: [buildRuleSession({ id: sessionId, texts: ['记住：发布前先备份。'] })],
  })
  const sourceKey = deriveSourceKey({ sessionId, messageSeq: 2, ruleKind: 'remember' })
  const candidateKey = deriveCandidateKey(sourceKey)
  store.insertPreparedCandidate({
    candidateKey,
    sourceKey,
    contentDigest: contentDigestOf('发布前先备份。'),
    extractorVersion: DEFAULT_EXTRACTOR_VERSION,
    now: BASE_TIME,
  })

  const first = await runPass()
  assert.equal(first.extraction.written, 0)
  assert.equal(memory.saveCount(), 0)
  assert.equal(first.seen.prepared, 1)
  assert.equal(localWatermark(store, sessionId), null)
  assert.equal(first.reconcile.paused.length, 1)
  assert.equal(first.reconcile.paused[0].candidateKey, candidateKey)
  assert.match(first.reconcile.paused[0].reason, /crash-leftover prepared state/)
  assert.deepEqual(
    first.extraction.skipped.map((entry) => entry.reason),
    ['already-seen'],
  )

  // A second pass reports the same pause and still never retries.
  const second = await runPass()
  assert.equal(second.extraction.written, 0)
  assert.equal(memory.saveCount(), 0)
  assert.equal(second.reconcile.paused.length, 1)
  assert.equal(localWatermark(store, sessionId), null)
})

test('harvest: confirmed record deleted -> orphaned on reconcile, never rewritten', async (t) => {
  const { store, memory, sessions, runPass } = setupHarvest(t, {
    sessions: [buildRuleSession({ id: 'session-2b-deleted', texts: ['记住：发布前先备份。'] })],
  })
  await runPass()
  const record = memory.all()[0]
  assert.ok(record)
  assert.equal(store.listSeenDigests({ status: 'confirmed' }).length, 1)

  memory.drop(record.id)

  const second = await runPass()
  assert.equal(second.reconcile.checked, 1)
  assert.equal(second.reconcile.confirmed, 0)
  assert.equal(second.reconcile.orphaned, 1)
  assert.equal(second.seen.orphaned, 1)
  assert.equal(second.seen.confirmed, 0)
  assert.equal(memory.saveCount(), 1, 'a missing record must never be re-written')
  assert.ok(second.notes.some((note) => note.startsWith('reconcile-orphaned:')))

  // The local watermark stays where it was; the orphaned message is not retried.
  assert.ok(localWatermark(store, 'session-2b-deleted'))
  assert.equal(store.listSeenDigests({ status: 'orphaned' }).length, 1)
  assert.equal(sessions.length, 1)
})

test('harvest: extractor bump + content rewrite maps to the same candidate (no new write)', async (t) => {
  const sessionId = 'session-2b-version'
  const { store, memory, sessions, config, runPass } = setupHarvest(t, {
    sessions: [
      buildRuleSession({
        id: sessionId,
        texts: ['记住：发布前先备份。', '我习惯用 pnpm 安装依赖。'],
      }),
    ],
    config: { maxCandidatesPerScan: 1 },
  })

  const first = await runPass()
  assert.equal(first.extraction.written, 1)
  assert.equal(first.extraction.deferred, 1)
  assert.equal(localWatermark(store, sessionId), null)

  // Rewrite the first message body (same seq => same identity) and bump the
  // extractor version: 2B must skip it as already-seen instead of re-writing.
  const originalText = sessions[0].snapshot.events[1].data.content[0].text
  assert.equal(originalText, '记住：发布前先备份。')
  sessions[0].snapshot.events[1].data.content[0].text = '记住：发布后要检查日志。'

  const second = await runPass({
    config: { ...config, extractorVersion: 'stage2b-local-v2', maxCandidatesPerScan: 2 },
  })
  assert.equal(second.extraction.written, 1)
  assert.equal(second.extraction.writtenRecords[0].ruleKind, 'preference')
  assert.equal(memory.saveCount(), 2)
  assert.deepEqual(memory.contents(), ['发布前先备份。', '我习惯用 pnpm 安装依赖'])
  assert.ok(second.extraction.skipped.some((entry) => entry.reason === 'already-seen'))
  assert.ok(localWatermark(store, sessionId).lastSeq > 0)
})

test('harvest: maxCandidatesPerScan defers work and blocks the watermark until drained', async (t) => {
  const sessionId = 'session-2b-batch'
  const { store, memory, runPass } = setupHarvest(t, {
    sessions: [
      buildRuleSession({
        id: sessionId,
        texts: ['记住：第一条要求。', '记住：第二条要求。', '记住：第三条要求。'],
      }),
    ],
    config: { maxCandidatesPerScan: 2 },
  })

  const first = await runPass()
  assert.equal(first.extraction.candidates, 3)
  assert.equal(first.extraction.written, 2)
  assert.equal(first.extraction.deferred, 1)
  assert.equal(localWatermark(store, sessionId), null)
  assert.ok(first.notes.some((note) => note.includes('deferred:1')))

  const second = await runPass()
  assert.equal(second.extraction.written, 1)
  assert.equal(second.extraction.deferred, 0)
  assert.equal(memory.saveCount(), 3)
  assert.ok(localWatermark(store, sessionId))
  assert.ok(second.extraction.skipped.some((entry) => entry.reason === 'already-seen'))
})

test('harvest: session char cap advances the watermark only past consumed messages', async (t) => {
  const sessionId = 'session-2b-window'
  const { store, memory, runPass } = setupHarvest(t, {
    sessions: [
      buildRuleSession({
        id: sessionId,
        texts: ['记住：AAABBB', '记住：CCCDDD', '记住：EEEFFF'],
      }),
    ],
    // Three 9-char messages: the cap keeps two and drops the third.
    config: { maxSessionChars: 19, maxMessageChars: 2000 },
  })

  const first = await runPass()
  assert.equal(first.extraction.candidates, 2)
  assert.equal(first.extraction.written, 2)
  // Message seq 4 was dropped by the window cap: stop at seq 3 to drain later.
  assert.equal(localWatermark(store, sessionId).lastSeq, 3)
  assert.ok(first.notes.some((note) => note.startsWith('session-partial-window:')))

  const second = await runPass()
  assert.equal(second.extraction.written, 1)
  assert.equal(localWatermark(store, sessionId).lastSeq, 5)
  assert.equal(memory.saveCount(), 3)
  assert.ok(second.notes.some((note) => note.startsWith('session-advanced:')))
})

test('harvest: identical content in another session is skipped as duplicate-content', async (t) => {
  const older = buildRuleSession({ id: 'session-2b-dup-a', texts: ['记住：发布前先备份。'], timeSkew: -5000 })
  const newer = buildRuleSession({ id: 'session-2b-dup-b', texts: ['记住：发布前先备份。'] })
  const { store, memory, runPass } = setupHarvest(t, { sessions: [newer, older] })

  const evidence = await runPass()
  assert.equal(evidence.extraction.written, 1)
  assert.equal(evidence.extraction.skipped.length, 1)
  assert.equal(evidence.extraction.skipped[0].reason, 'duplicate-content')
  assert.equal(memory.saveCount(), 1)
  assert.equal(store.listSeenDigests({ status: 'confirmed' }).length, 1)
  // Both sessions finish (the duplicate is skipped, not deferred) and advance.
  assert.equal(evidence.watermarks.local.length, 2)
})

test('harvest: remote lane is forbidden and only local is ever advanced', async (t) => {
  const { store, runPass } = setupHarvest(t)

  assert.throws(
    () => store.advanceLocalWatermark({ lane: 'remote', sessionId: 'session-x', lastSeq: 1 }),
    (error) => error && error.code === ERROR_CODES.LANE_NOT_AUTHORIZED_IN_STAGE_2B,
  )
  assert.throws(
    () => store.advanceLocalWatermark({ lane: 'shadow', sessionId: 'session-x', lastSeq: 1 }),
    (error) => error && error.code === ERROR_CODES.INVALID_LANE,
  )

  const evidence = await runPass()
  assert.equal(evidence.stage2b.remoteAdvanced, 0)
  assert.deepEqual(evidence.watermarks.remote, [])
  assert.equal(evidence.watermarks.local.length, 1)

  // A store without allowStage2B keeps the Stage 2A guard.
  const lockedStore = useStore(t)
  assert.throws(
    () => lockedStore.advanceLocalWatermark({ sessionId: 'session-x', lastSeq: 1 }),
    (error) => error && error.code === ERROR_CODES.NOT_AUTHORIZED_IN_STAGE_2A,
  )
  assert.throws(
    () => lockedStore.listSeenDigests({ status: 'prepared' }),
    (error) => error && error.code === ERROR_CODES.NOT_AUTHORIZED_IN_STAGE_2A,
  )
})

test('harvest: missing memory service reports failure and writes nothing', async (t) => {
  const { store, memory, runPass } = setupHarvest(t)
  const evidence = await runPass({ memory: null, services: { sessionQuery: true, agents: true, memory: false } })

  assert.equal(evidence.ok, false)
  assert.ok(evidence.notes.includes('memory-unavailable'))
  assert.equal(evidence.extraction.written, 0)
  assert.deepEqual(store.listWatermarks('local'), [])
  assert.equal(memory.saveCount(), 0)
})

test('harvest: writer response mismatch marks the candidate orphaned, no advance', async (t) => {
  const { store, memory, runPass } = setupHarvest(t, {
    sessions: [buildRuleSession({ id: 'session-2b-mismatch', texts: ['记住：发布前先备份。'] })],
  })
  memory.state.mutateScope = 'global'

  const evidence = await runPass()
  assert.equal(evidence.ok, false)
  assert.equal(evidence.extraction.written, 0)
  assert.equal(evidence.seen.orphaned, 1)
  assert.equal(localWatermark(store, 'session-2b-mismatch'), null)
  assert.ok(evidence.notes.some((note) => note.includes('WRITER_RESPONSE_MISMATCH')))
  assert.equal(memory.saveCount(), 1)
})

test('harvest: event-loop delay is measured around the pass', async (t) => {
  const session = buildRuleSession({
    id: 'session-2b-perf',
    texts: ['记住：第一条要求。', '记住：第二条要求。', '记住：第三条要求。'],
  })
  const { memory, config, runPass } = setupHarvest(t, {
    sessions: [session],
    config: { eventLoopResolutionMs: 1 },
  })
  memory.state.saveDelayMs = 3

  const evidence = await runPass()
  assert.equal(evidence.eventLoop.resolutionMs, 1)
  for (const field of ['maxMs', 'meanMs', 'p99Ms']) {
    assert.equal(typeof evidence.eventLoop[field], 'number')
    assert.ok(evidence.eventLoop[field] >= 0)
  }
  assert.equal(Number.isInteger(evidence.eventLoop.samples), true)
  assert.equal(config.mode, 'harvest-once')
  assert.equal(evidence.extraction.written, 3)
})

test('harvest: reconcile never mutates memory and only reads through getByIds', async (t) => {
  const { store, memory, runPass } = setupHarvest(t)
  await runPass()
  const before = memory.all().map((record) => record.id)

  const result = await reconcile({ store, memory, now: () => BASE_TIME })
  assert.equal(result.ok, true)
  assert.equal(result.checked, 2)
  assert.equal(result.confirmed, 2)
  assert.equal(result.orphaned, 0)
  assert.deepEqual(result.paused, [])
  assert.deepEqual(memory.all().map((record) => record.id), before)
  assert.equal(memory.saveCount(), 2)
  for (const call of memory.calls.getByIds) assert.equal(Array.isArray(call), true)
})

test('config: Stage 2B fields, defaults and override rules', () => {
  assert.equal(MODES.includes('harvest-once'), true)
  const normalized = normalizeConfig({})
  assert.equal(normalized.config.mode, 'off') // default stays off: no auto scan
  assert.equal(normalized.config.extractorVersion, 'stage2b-local-v1')
  assert.equal(normalized.config.maxCandidatesPerScan, 5)
  assert.equal(normalized.config.eventLoopResolutionMs, 20)
  assert.equal(normalized.config.memoryScope, MEMORY_SCOPE)
  assert.equal(normalized.config.faultAfterPrepared, false)
  assert.equal(normalized.config.faultAfterWrite, false)
  assert.deepEqual(normalized.warnings, [])

  const harvest = normalizeConfig({
    mode: 'harvest-once',
    extractorVersion: 'custom-v9',
    maxCandidatesPerScan: 7,
    eventLoopResolutionMs: 5,
    memoryScope: 'global',
    faultAfterPrepared: true,
  })
  assert.equal(harvest.config.mode, 'harvest-once')
  assert.equal(harvest.config.extractorVersion, 'custom-v9')
  assert.equal(harvest.config.maxCandidatesPerScan, 7)
  assert.equal(harvest.config.eventLoopResolutionMs, 5)
  // Internal constant wins; the override attempt is reported and ignored.
  assert.equal(harvest.config.memoryScope, 'custom:harvest-inbox')
  assert.ok(harvest.warnings.some((warning) => warning.startsWith('config:memoryScope-not-overridable')))
  assert.equal(harvest.config.faultAfterPrepared, true)

  const invalid = normalizeConfig({
    mode: 'harvest-always',
    maxCandidatesPerScan: 0,
    eventLoopResolutionMs: 0,
    extractorVersion: 'x'.repeat(80),
  })
  assert.equal(invalid.config.mode, 'off')
  assert.equal(invalid.config.maxCandidatesPerScan, 5)
  assert.equal(invalid.config.eventLoopResolutionMs, 20)
  assert.equal(invalid.config.extractorVersion, 'stage2b-local-v1')
  assert.ok(invalid.warnings.some((warning) => warning.startsWith('config:invalid-mode')))
  assert.ok(invalid.warnings.some((warning) => warning.startsWith('config:invalid-maxCandidatesPerScan')))
  assert.ok(invalid.warnings.some((warning) => warning.startsWith('config:invalid-eventLoopResolutionMs')))
  assert.ok(invalid.warnings.some((warning) => warning.startsWith('config:invalid-extractorVersion')))

  const tooBig = normalizeConfig({ maxCandidatesPerScan: 51 })
  assert.equal(tooBig.config.maxCandidatesPerScan, 5)
  assert.ok(tooBig.warnings.some((warning) => warning.startsWith('config:invalid-maxCandidatesPerScan')))

  const evidence = evidenceConfig(harvest.config)
  assert.equal(evidence.extractorVersion, 'custom-v9')
  assert.equal(evidence.maxCandidatesPerScan, 7)
  assert.equal(evidence.autoScan, false)
})

test('fault: env resolution is inert outside harvest-once and exits only at the hook', () => {
  assert.deepEqual(resolveFaultMode({ env: {}, config: { mode: 'harvest-once' } }), {
    mode: null,
    warning: null,
  })
  assert.equal(
    resolveFaultMode({ env: { [FAULT_ENV]: 'after-write' }, config: { mode: 'off' } }).mode,
    null,
  )
  assert.match(
    resolveFaultMode({ env: { [FAULT_ENV]: 'after-write' }, config: { mode: 'off' } }).warning,
    /fault-env-ignored-outside-harvest-once/,
  )
  assert.equal(
    resolveFaultMode({ env: { [FAULT_ENV]: 'after-prepared' }, config: { mode: 'harvest-once' } }).mode,
    'after-prepared',
  )
  assert.match(
    resolveFaultMode({ env: { [FAULT_ENV]: 'during-nap' }, config: { mode: 'harvest-once' } }).warning,
    /fault-env-unknown/,
  )

  const exits = []
  const injector = createFaultInjector({
    env: { [FAULT_ENV]: 'after-write' },
    config: { mode: 'harvest-once' },
    exit: (code) => exits.push(code),
  })
  injector.at('after-prepared')
  assert.deepEqual(exits, [])
  injector.at('after-write')
  assert.deepEqual(exits, [FAULT_EXIT_CODE])

  // Test-only config flags arm the same hooks (outside harvest-once: ignored).
  assert.equal(
    createFaultInjector({
      env: {},
      config: { mode: 'harvest-once', faultAfterPrepared: true },
    }).mode,
    'after-prepared',
  )
  const ignored = createFaultInjector({
    env: {},
    config: { mode: 'scan-once', faultAfterWrite: true },
  })
  assert.equal(ignored.armed, false)
  assert.match(ignored.warnings[0], /fault-config-ignored-outside-harvest-once/)
})

test('fault: injected after-write abort leaves an unconfirmed record that is never rewritten', async (t) => {
  const sessionId = 'session-2b-fault-write'
  const { store, memory, runPass } = setupHarvest(t, {
    sessions: [buildRuleSession({ id: sessionId, texts: ['记住：发布后要检查日志。'] })],
  })
  const fault = {
    mode: 'after-write',
    armed: true,
    warnings: [],
    at(hook) {
      if (hook === 'after-write') throw new Error('E_SYNTHETIC_CRASH_AFTER_WRITE')
    },
  }

  await assert.rejects(runPass({ fault }), /E_SYNTHETIC_CRASH_AFTER_WRITE/)
  // The candidate reached memory but the 2PC never left `prepared`.
  assert.equal(memory.saveCount(), 1)
  assert.equal(memory.records.size, 1)
  assert.equal(store.listSeenDigests({ status: 'prepared' }).length, 1)
  assert.equal(store.listSeenDigests({ status: 'confirmed' }).length, 0)
  assert.equal(localWatermark(store, sessionId), null)

  // Recovery: paused + reported, no second write, watermark still frozen.
  const recovered = await runPass()
  assert.equal(recovered.extraction.written, 0)
  assert.equal(memory.saveCount(), 1)
  assert.equal(recovered.reconcile.paused.length, 1)
  assert.match(recovered.reconcile.paused[0].reason, /crash-leftover prepared state/)
  assert.equal(localWatermark(store, sessionId), null)
})

test('fault: injected after-prepared abort leaves a prepared row that is only ever paused', async (t) => {
  const sessionId = 'session-2b-fault'
  const { store, memory, runPass } = setupHarvest(t, {
    sessions: [buildRuleSession({ id: sessionId, texts: ['记住：发布前先备份。'] })],
  })
  const fault = {
    mode: 'after-prepared',
    armed: true,
    warnings: [],
    at(hook) {
      if (hook === 'after-prepared') throw new Error('E_SYNTHETIC_CRASH')
    },
  }

  await assert.rejects(runPass({ fault }), /E_SYNTHETIC_CRASH/)
  assert.equal(memory.saveCount(), 0)
  assert.equal(store.listSeenDigests({ status: 'prepared' }).length, 1)
  assert.equal(localWatermark(store, sessionId), null)

  // Fresh pass, no fault: the leftover is paused, not retried.
  const recovered = await runPass()
  assert.equal(recovered.extraction.written, 0)
  assert.equal(memory.saveCount(), 0)
  assert.equal(recovered.reconcile.paused.length, 1)
  assert.equal(localWatermark(store, sessionId), null)
})

test('harvest: stable old sessions do not starve new sessions under scanLimit=1', async (t) => {
  const oldSession = buildRuleSession({
    id: 'session-2b-starve-old',
    texts: ['记住：发布前先备份。'],
    timeSkew: -5000,
  })
  const newSession = buildRuleSession({
    id: 'session-2b-starve-new',
    texts: ['记住：部署后先检查日志。'],
    timeSkew: 0,
  })
  const { memory, store, runPass } = setupHarvest(t, {
    sessions: [oldSession, newSession],
    config: { scanLimit: 1 },
  })
  const first = await runPass()
  assert.equal(first.extraction.written, 1)
  assert.equal(memory.saveCount(), 1)
  const second = await runPass()
  assert.equal(second.extraction.written, 1)
  assert.equal(memory.saveCount(), 2)
  assert.notEqual(localWatermark(store, 'session-2b-starve-old'), null)
  assert.notEqual(localWatermark(store, 'session-2b-starve-new'), null)
  assert.ok(second.notes.some((note) => note.startsWith('session-stable:session-2b-starve-old')))
})

test('harvest: more than 200 candidates in one window drain across passes, never skipped', async (t) => {
  const texts = Array.from({ length: 201 }, (_value, index) => '记住：第' + (index + 1) + '条长期规则需要保留。')
  // Keep the last event older than the 6h idle threshold: 201 messages add
  // 201 seconds to buildRuleSession's synthetic timeline.
  const session = buildRuleSession({ id: 'session-2b-cap201', texts, now: BASE_TIME - 143000 })
  const { memory, store, runPass } = setupHarvest(t, {
    sessions: [session],
    config: { maxCandidatesPerScan: 50 },
  })
  const first = await runPass()
  assert.equal(first.extraction.written, 50)
  assert.ok(first.notes.some((note) => note.startsWith('extraction-capped:session-2b-cap201')))
  // The write budget deferred the rest: the local watermark must not move.
  assert.equal(localWatermark(store, 'session-2b-cap201'), null)
  let last = first
  for (let pass = 2; pass <= 5; pass += 1) last = await runPass()
  assert.equal(memory.saveCount(), 201)
  assert.equal(localWatermark(store, 'session-2b-cap201').lastSeq, session.snapshot.events.at(-1).seq)
  assert.equal(last.extraction.written, 1)
})

test('harvest: prepared leftover content blocks another session from duplicating it', async (t) => {
  const text = '记住：发布前先备份。'
  const older = buildRuleSession({ id: 'session-2b-prep-a', texts: [text], timeSkew: -5000 })
  const newer = buildRuleSession({ id: 'session-2b-prep-b', texts: [text], timeSkew: 0 })
  const { memory, store, runPass } = setupHarvest(t, { sessions: [older, newer] })
  const candidate = extractCandidates(
    [{ seq: 2, time: BASE_TIME, text, sourceKind: 'user' }],
    { sessionId: 'session-2b-prep-a' },
  )[0]
  store.insertPreparedCandidate({
    candidateKey: candidate.candidateKey,
    sourceKey: candidate.sourceKey,
    contentDigest: candidate.contentDigest,
    extractorVersion: 'stage2b-local-v1',
    now: BASE_TIME,
  })
  const evidence = await runPass()
  assert.equal(memory.saveCount(), 0)
  assert.equal(localWatermark(store, 'session-2b-prep-a'), null)
  assert.equal(localWatermark(store, 'session-2b-prep-b'), null)
  assert.ok(evidence.extraction.skipped.some((entry) => entry.reason === 'duplicate-prepared-leftover'))
})

test('harvest: reconciling already-confirmed rows does not rewrite updated_at', async (t) => {
  const { store, runPass, clock } = setupHarvest(t)
  await runPass()
  const before = store.listSeenDigests({ status: 'confirmed' })
  assert.equal(before.length, 2)
  clock.advance(60000)
  const second = await runPass()
  assert.equal(second.reconcile.checked, 2)
  assert.equal(second.reconcile.confirmed, 2)
  const after = store.listSeenDigests({ status: 'confirmed' })
  assert.deepEqual(after.map((row) => row.updated_at), before.map((row) => row.updated_at))
})
