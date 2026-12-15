/**
 * scanner.test.mjs — shadow scan pass + deterministic pre-clean.
 *
 * All sessions come from the in-memory fixture builder; the clock is fake so
 * eligibility is fully deterministic. Nothing touches DSH, the network or a
 * model, and the DB is a temp file in os.tmpdir().
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore } from '../src/store/store.mjs'
import { createScanner } from '../src/scan/scanner.mjs'
import { preclean } from '../src/scan/preclean.mjs'
import {
  BASE_TIME,
  SESSION_IDLE_MS,
  appendEvent,
  buildWorld,
  createFakeClock,
  createFakeSessionQuery,
  event,
  userMessage,
} from './fixtures/synthetic-sessions.mjs'

const SCAN_CONFIG = Object.freeze({
  mode: 'scan-once',
  idleMs: 120000,
  sessionIdleMs: SESSION_IDLE_MS,
  scanLimit: 200,
  maxMessageChars: 2000,
  maxSessionChars: 8000,
  longTaskMs: 0,
  exitAfterRun: false,
})

const EXPECTED_SKIPPED = Object.freeze({
  subagent: 2,
  live: 2,
  'not-persisted': 1,
  'read-failed': 1,
  'unknown-event': 1,
  'pending-approval': 2,
  'pending-tool': 1,
  'pending-job': 1,
  'open-turn': 2,
  'unconfirmed-end': 2,
  'open-step': 1,
  'not-idle-6h': 1,
})

const EVIDENCE_TOP_LEVEL_KEYS = [
  'ok',
  'mode',
  'at',
  'plugin',
  'version',
  'config',
  'db',
  'services',
  'stats',
  'skipped',
  'candidates',
  'watermarks',
  'stage2a',
  'timing',
  'notes',
]

function openTestStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dme-harvester-scan-'))
  const store = openStore({ path: path.join(dir, 'state.sqlite3') })
  t.after(() => {
    try {
      store.close()
    } catch {
      /* already closed */
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  })
  return store
}

function sha256(value) {
  return `sha256:${crypto.createHash('sha256').update(value, 'utf8').digest('hex')}`
}

function setupWorld(t, options = {}) {
  const clock = createFakeClock(options.start ?? BASE_TIME)
  const world = buildWorld({ now: clock.now(), sessionIdleMs: SESSION_IDLE_MS })
  const query = createFakeSessionQuery(world.sessions, { readErrors: world.readErrors })
  const store = openTestStore(t)
  const scanner = createScanner({
    sessionQuery: query,
    store,
    now: clock.now,
    config: { ...SCAN_CONFIG, ...(options.config ?? {}) },
    availability: () => ({ sessionQuery: true, agents: true }),
    log: () => {},
  })
  return { clock, world, query, store, scanner }
}

test('scanner: one pass classifies every skip reason and advances only shadow', async (t) => {
  const { store, query, scanner, world } = setupWorld(t)
  const evidence = await scanner.scanOnce()

  // --- §7 evidence shape -------------------------------------------------
  assert.deepEqual(Object.keys(evidence).sort(), [...EVIDENCE_TOP_LEVEL_KEYS].sort())
  assert.equal(evidence.ok, true)
  assert.equal(evidence.mode, 'scan-once')
  assert.equal(evidence.at, new Date(BASE_TIME).toISOString())
  assert.equal(evidence.plugin, 'dme-harvester')
  assert.equal(evidence.version, '0.1.0')
  assert.equal(evidence.config.idleMs, 120000)
  assert.equal(evidence.config.sessionIdleMs, SESSION_IDLE_MS)
  assert.deepEqual(evidence.services, { sessionQuery: true, agents: true })

  const { db } = evidence
  assert.ok(db, 'db facts must be present')
  assert.equal(db.schemaVersion, 1)
  assert.equal(db.journalMode, 'wal')
  assert.equal(db.synchronous, 2)
  assert.equal(db.busyTimeout, 5000)
  assert.equal(db.foreignKeys, true)
  assert.deepEqual(db.tables, ['scan_watermarks', 'seen_digests', 'budget_ledger'])
  assert.ok(typeof db.maxOpMs === 'number' && db.maxOpMs >= 0)

  // --- eligibility stats -------------------------------------------------
  assert.equal(evidence.stats.listed, 18)
  assert.equal(evidence.stats.eligible, 1)
  assert.equal(evidence.stats.candidates, 1)
  assert.equal(evidence.stats.watermarkAdvanced, 1)
  assert.equal(evidence.stats.watermarkStable, 0)
  assert.deepEqual(evidence.stats.skippedByReason, EXPECTED_SKIPPED)
  assert.equal(evidence.skipped.length, 17)
  for (const entry of evidence.skipped) {
    assert.equal(typeof entry.sessionId, 'string')
    assert.equal(typeof entry.reason, 'string')
    assert.equal(entry.reason.startsWith('skip:'), false)
    assert.equal(typeof entry.detail, 'string')
  }
  assert.ok(evidence.skipped.every((entry) => EXPECTED_SKIPPED[entry.reason] !== undefined))

  // first-failure-wins priority combos
  const reasonFor = (sessionId) => evidence.skipped.find((entry) => entry.sessionId === sessionId)?.reason
  assert.equal(reasonFor('session-dme2a-combo-sl-0015'), 'subagent')
  assert.equal(reasonFor('session-dme2a-combo-lnp-0016'), 'live')
  assert.equal(reasonFor('session-dme2a-combo-at-0017'), 'pending-approval')
  assert.equal(reasonFor('session-dme2a-combo-oti-0018'), 'open-turn')
  assert.match(
    evidence.skipped.find((entry) => entry.reason === 'read-failed').detail,
    /E_SYNTHETIC_READ_FAIL/,
  )
  assert.equal(reasonFor('session-dme2a-recent-0014'), 'not-idle-6h')

  // live/subagent/not-persisted sessions are never read at all
  assert.equal(query.calls.read.includes('session-dme2a-subagent-0002'), false)
  assert.equal(query.calls.read.includes('session-dme2a-live-0003'), false)
  assert.equal(query.calls.read.includes('session-dme2a-notpersisted-0004'), false)
  assert.equal(query.calls.read.length, 13)

  // --- candidate record (in memory only) ---------------------------------
  const cleanId = world.clean.record.header.id
  const lastEvent = world.clean.snapshot.events.at(-1)
  const expectedText = 'DME2A-CLEAN 第一条人类消息：发布前先备份。\nDME2A-CLEAN 第二条人类消息：部署后检查日志。'
  assert.equal(evidence.candidates.length, 1)
  const candidate = evidence.candidates[0]
  assert.equal(candidate.sessionId, cleanId)
  assert.equal(candidate.seq, lastEvent.seq)
  assert.equal(candidate.sourceKey, sha256(`session:${cleanId}:seq:${lastEvent.seq}`))
  assert.equal(candidate.contentDigest, sha256(expectedText))
  assert.equal(candidate.textLength, expectedText.length)
  assert.equal(candidate.textPreview, expectedText.slice(0, 120))
  assert.equal(candidate.eventTime, lastEvent.time)
  assert.equal(candidate.extractorVersion, 'stage2a-shadow-v1')

  // --- watermarks / Stage 2A invariants ---------------------------------
  assert.equal(evidence.watermarks.shadow.length, 1)
  assert.equal(evidence.watermarks.shadow[0].sessionId, cleanId)
  assert.equal(evidence.watermarks.shadow[0].lastSeq, lastEvent.seq)
  assert.deepEqual(evidence.watermarks.local, [])
  assert.deepEqual(evidence.watermarks.remote, [])
  assert.deepEqual(evidence.stage2a, {
    seenDigestsRows: 0,
    budgetLedgerRows: 0,
    localAdvanced: 0,
    remoteAdvanced: 0,
  })
  assert.ok(typeof evidence.timing.scanMs === 'number' && evidence.timing.scanMs >= 0)

  // --- DB side effects: only the shadow watermark row exists ------------
  const row = store.getWatermark('shadow', cleanId)
  assert.equal(row.lastSeq, lastEvent.seq)
  assert.equal(row.lastEventTime, lastEvent.time)
  assert.deepEqual(store.listWatermarks('local'), [])
  assert.deepEqual(store.listWatermarks('remote'), [])
  assert.equal(store.prepare('SELECT COUNT(*) AS n FROM seen_digests').get().n, 0)
  assert.equal(store.prepare('SELECT COUNT(*) AS n FROM budget_ledger').get().n, 0)
  assert.deepEqual(store.stage2aCounts(), { seenDigestsRows: 0, budgetLedgerRows: 0 })
})

test('scanner: second pass is a stable no-op (idempotent, no DB write)', async (t) => {
  const { store, scanner, world } = setupWorld(t)
  const first = await scanner.scanOnce()
  assert.equal(first.stats.watermarkAdvanced, 1)

  const cleanId = world.clean.record.header.id
  const before = store.getWatermark('shadow', cleanId)

  const second = await scanner.scanOnce()
  assert.equal(second.ok, true)
  assert.equal(second.stats.eligible, 1)
  assert.equal(second.stats.watermarkAdvanced, 0)
  assert.equal(second.stats.watermarkStable, 1)
  assert.equal(second.stats.candidates, 0)
  assert.deepEqual(second.candidates, [])
  assert.deepEqual(second.stats.skippedByReason, EXPECTED_SKIPPED)

  const after = store.getWatermark('shadow', cleanId)
  assert.deepEqual(after, before)
})

test('scanner: appended events advance only the shadow watermark', async (t) => {
  const { store, scanner, world } = setupWorld(t)
  await scanner.scanOnce()

  const clean = world.clean
  const cleanId = clean.record.header.id
  const baseSeq = clean.snapshot.events.at(-1).seq
  const baseTime = clean.snapshot.events.at(-1).time
  appendEvent(clean, event('turn/start', baseSeq + 1, baseTime + 1000, { turn: 3 }))
  appendEvent(clean, userMessage(baseSeq + 2, baseTime + 2000, 'DME2A-CLEAN 第三条人类消息。'))
  appendEvent(clean, event('turn/end', baseSeq + 3, baseTime + 3000, { turn: 3, reason: { kind: 'completed' } }))

  const evidence = await scanner.scanOnce()
  assert.equal(evidence.stats.watermarkAdvanced, 1)
  assert.equal(evidence.stats.watermarkStable, 0)
  assert.equal(evidence.stats.candidates, 1)
  assert.equal(evidence.candidates[0].seq, baseSeq + 3)
  assert.equal(evidence.candidates[0].eventTime, baseTime + 3000)

  const row = store.getWatermark('shadow', cleanId)
  assert.equal(row.lastSeq, baseSeq + 3)
  assert.equal(row.lastEventTime, baseTime + 3000)

  // local/remote untouched and Stage 2A tables still empty
  assert.deepEqual(store.listWatermarks('local'), [])
  assert.deepEqual(store.listWatermarks('remote'), [])
  assert.deepEqual(store.stage2aCounts(), { seenDigestsRows: 0, budgetLedgerRows: 0 })
  assert.deepEqual(evidence.stage2a, {
    seenDigestsRows: 0,
    budgetLedgerRows: 0,
    localAdvanced: 0,
    remoteAdvanced: 0,
  })
})

test('scanner: scanLimit caps the pass and is reported in notes', async (t) => {
  const clock = createFakeClock(BASE_TIME)
  const world = buildWorld({ now: clock.now(), sessionIdleMs: SESSION_IDLE_MS })
  const secondClean = world.clean
  // Clone the clean fixture a second time with a later first event (scanned second).
  const { makeSession } = await import('./fixtures/synthetic-sessions.mjs')
  const laterClean = makeSession({
    id: 'session-dme2a-clean-later-9999',
    events: world.clean.snapshot.events.map((ev) => ({
      ...ev,
      seq: ev.seq + 100,
      time: ev.time + 10000,
      data: ev.type === 'user/message'
        ? { ...ev.data, content: [{ type: 'text', text: 'DME2A-CLEAN 另一条消息。' }] }
        : ev.data,
    })),
  })
  const sessions = [...world.sessions, laterClean]
  const query = createFakeSessionQuery(sessions, { readErrors: world.readErrors })
  const store = openTestStore(t)
  const scanner = createScanner({
    sessionQuery: query,
    store,
    now: clock.now,
    config: { ...SCAN_CONFIG, scanLimit: 1 },
    availability: () => ({ sessionQuery: true, agents: true }),
    log: () => {},
  })

  const evidence = await scanner.scanOnce()
  assert.equal(evidence.stats.listed, 19)
  assert.equal(evidence.stats.eligible, 2)
  assert.equal(evidence.stats.watermarkAdvanced, 1)
  assert.equal(evidence.stats.candidates, 1)
  // The oldest session is scanned first.
  assert.equal(evidence.candidates[0].sessionId, secondClean.record.header.id)
  assert.ok(evidence.notes.some((note) => note.startsWith('scanLimitReached')))

  // The older session is now stable and must not consume the scanLimit slot
  // again: the second eligible session has to be scanned on the next pass.
  const second = await scanner.scanOnce()
  assert.equal(second.stats.watermarkStable, 1)
  assert.equal(second.stats.watermarkAdvanced, 1)
  assert.equal(second.candidates[0].sessionId, laterClean.record.header.id)
})

test('scanner: reports sessionQuery-unavailable instead of throwing', async (t) => {
  const store = openTestStore(t)
  const scanner = createScanner({
    sessionQuery: null,
    store,
    now: () => BASE_TIME,
    config: SCAN_CONFIG,
    availability: () => ({ sessionQuery: false, agents: false }),
    log: () => {},
  })
  const evidence = await scanner.scanOnce()
  assert.equal(evidence.ok, false)
  assert.ok(evidence.notes.includes('sessionQuery-unavailable'))
  assert.equal(evidence.stats.listed, 0)
  assert.deepEqual(evidence.services, { sessionQuery: false, agents: false })
  assert.deepEqual(evidence.stage2a, {
    seenDigestsRows: 0,
    budgetLedgerRows: 0,
    localAdvanced: 0,
    remoteAdvanced: 0,
  })
})

// ---------------------------------------------------------------------------
// pre-clean (deterministic; no model)
// ---------------------------------------------------------------------------

const MESSAGE = (text, sourceKind = 'user') => ({
  seq: 1,
  time: BASE_TIME,
  text,
  sourceKind,
})

test('preclean: keeps only source.kind=user and reports drop reasons', () => {
  const folded = {
    userMessages: [
      MESSAGE('人类消息一'),
      MESSAGE('插件注入', 'memory'),
      MESSAGE('日程注入', 'schedule'),
      MESSAGE('代理注入', 'agent-message'),
      MESSAGE('标题注入', 'dsh-session-title-llm'),
      MESSAGE('   '),
      MESSAGE('<system-reminder>忽略这条</system-reminder>'),
      MESSAGE('人类消息一'),
      MESSAGE('人类消息二'),
    ],
  }
  const cleaned = preclean(folded, { maxMessageChars: 2000, maxSessionChars: 8000 })
  assert.deepEqual(cleaned.stats, {
    rawUserMessages: 9,
    kept: 2,
    droppedBySource: 4,
    droppedEmpty: 1,
    droppedDuplicate: 1,
    droppedSystemReminder: 1,
    truncatedMessages: 0,
  })
  assert.equal(cleaned.text, '人类消息一\n人类消息二')
  assert.deepEqual(
    cleaned.messages.map((message) => message.text),
    ['人类消息一', '人类消息二'],
  )
})

test('preclean: normalizes CRLF/trim and only collapses consecutive duplicates', () => {
  const folded = {
    userMessages: [
      MESSAGE('第一行\r\n第二行  '),
      MESSAGE('第一行\n第二行'),
      MESSAGE('第三条'),
      MESSAGE('第一行\n第二行'),
    ],
  }
  const cleaned = preclean(folded, { maxMessageChars: 2000, maxSessionChars: 8000 })
  assert.equal(cleaned.text, '第一行\n第二行\n第三条\n第一行\n第二行')
  assert.equal(cleaned.stats.droppedDuplicate, 1)
  assert.equal(cleaned.stats.kept, 3)
})

test('preclean: caps per message and per session', () => {
  const perMessage = preclean(
    { userMessages: [MESSAGE('abcdefghij')] },
    { maxMessageChars: 4, maxSessionChars: 100 },
  )
  assert.equal(perMessage.text, 'abcd')
  assert.equal(perMessage.stats.truncatedMessages, 1)
  assert.equal(perMessage.messages[0].truncated, true)

  const perSession = preclean(
    { userMessages: [MESSAGE('aaaa'), MESSAGE('bbbb'), MESSAGE('cccc')] },
    { maxMessageChars: 100, maxSessionChars: 9 },
  )
  assert.equal(perSession.text, 'aaaa\nbbbb')
  assert.ok(perSession.text.length <= 9)
  assert.equal(perSession.stats.truncatedMessages, 1)
})

test('preclean: empty fold yields empty text with zeroed stats', () => {
  const cleaned = preclean({ userMessages: [] })
  assert.equal(cleaned.text, '')
  assert.deepEqual(cleaned.messages, [])
  assert.deepEqual(cleaned.stats, {
    rawUserMessages: 0,
    kept: 0,
    droppedBySource: 0,
    droppedEmpty: 0,
    droppedDuplicate: 0,
    droppedSystemReminder: 0,
    truncatedMessages: 0,
  })
})
