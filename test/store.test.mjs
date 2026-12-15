/**
 * store.test.mjs — own state DB (node:sqlite): pragmas, schema, guards, timing.
 * Uses temp DBs in os.tmpdir() only; no DSH paths, no real state.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ERROR_CODES } from '../src/host/contract.mjs'
import { SCHEMA_VERSION, openStore } from '../src/store/store.mjs'

const EXPECTED_INDEXES = [
  'budget_ledger_request_id',
  'budget_ledger_status',
  'budget_ledger_utc_date',
  'seen_digests_candidate_key',
  'seen_digests_content_digest',
  'seen_digests_memory_record_id',
  'seen_digests_source_key',
  'seen_digests_status',
]

function mkTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dme-harvester-store-'))
}

function rmTempDir(dir, closers = []) {
  for (const close of closers) {
    try {
      close()
    } catch {
      /* already closed */
    }
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  } catch {
    /* temp cleanup is best effort */
  }
}

/** Open a temp store; close + remove the temp dir after the test (Windows-safe order). */
function useStore(t, options = {}) {
  const dir = mkTempDir()
  const file = path.join(dir, options.fileName ?? 'state.sqlite3')
  const store = openStore({ ...options, path: file })
  t.after(() => rmTempDir(dir, [() => store.close()]))
  return { store, dir, file }
}

/** Temp dir with no open store handle. */
function useTempDir(t) {
  const dir = mkTempDir()
  t.after(() => rmTempDir(dir))
  return dir
}

function codeOf(expected) {
  return (error) => {
    assert.equal(error && error.code, expected, `expected code ${expected}, got ${error && error.code}`)
    return true
  }
}

test('store: bootstrap sets WAL/FULL/busy_timeout/foreign_keys and user_version=1', (t) => {
  const { store, file } = useStore(t)

  assert.equal(fs.existsSync(file), true)
  const info = store.schemaInfo()
  assert.equal(info.path, file)
  assert.equal(info.schemaVersion, SCHEMA_VERSION)
  assert.equal(info.schemaVersion, 1)
  assert.equal(info.journalMode, 'wal')
  assert.equal(info.synchronous, 2)
  assert.equal(info.busyTimeout, 5000)
  assert.equal(info.foreignKeys, true)
  assert.deepEqual(info.tables, ['scan_watermarks', 'seen_digests', 'budget_ledger'])

  const rawVersion = store.prepare('PRAGMA user_version').get()
  assert.equal(Number(rawVersion.user_version), 1)
  const rawFk = store.prepare('PRAGMA foreign_keys').get()
  assert.equal(Number(rawFk.foreign_keys), 1)
})

test('store: creates missing parent directories recursively', (t) => {
  const dir = mkTempDir()
  const nested = path.join(dir, 'a', 'b', 'c', 'state.sqlite3')
  const store = openStore({ path: nested })
  t.after(() => rmTempDir(dir, [() => store.close()]))
  assert.equal(fs.existsSync(nested), true)
  assert.equal(store.schemaInfo().schemaVersion, 1)
})

test('store: exactly the 3 business tables and all indexes exist', (t) => {
  const { store } = useStore(t)

  const tables = store
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((row) => row.name)
  assert.deepEqual(tables, ['budget_ledger', 'scan_watermarks', 'seen_digests'])

  const indexes = store
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((row) => row.name)
  assert.deepEqual(indexes, EXPECTED_INDEXES)
})

test('store: shadow watermark advance works and is monotonic', (t) => {
  const { store } = useStore(t)

  assert.equal(store.getWatermark('shadow', 'session-1'), null)

  const created = store.advanceWatermark({
    lane: 'shadow',
    sessionId: 'session-1',
    lastSeq: 4,
    lastEventTime: 1000,
    now: 5000,
  })
  assert.deepEqual(created, {
    lane: 'shadow',
    sessionId: 'session-1',
    lastSeq: 4,
    lastEventTime: 1000,
    updatedAt: 5000,
  })

  // A stale advance must not move the watermark backwards.
  const stale = store.advanceWatermark({
    lane: 'shadow',
    sessionId: 'session-1',
    lastSeq: 2,
    lastEventTime: 900,
    now: 6000,
  })
  assert.equal(stale.lastSeq, 4)
  assert.equal(stale.lastEventTime, 1000)
  assert.equal(stale.updatedAt, 6000)

  store.advanceWatermark({ lane: 'shadow', sessionId: 'session-0', lastSeq: 2, lastEventTime: 10, now: 7000 })
  assert.deepEqual(
    store.listWatermarks('shadow').map((row) => row.sessionId),
    ['session-0', 'session-1'],
  )
})

test('store: advancing local/remote is a hard Stage 2A failure', (t) => {
  const { store } = useStore(t)

  for (const lane of ['local', 'remote']) {
    assert.throws(
      () => store.advanceWatermark({ lane, sessionId: 'session-1', lastSeq: 1, lastEventTime: 1 }),
      codeOf(ERROR_CODES.LANE_NOT_AUTHORIZED_IN_STAGE_2A),
    )
  }
  assert.throws(
    () => store.advanceWatermark({ lane: 'bogus', sessionId: 'session-1', lastSeq: 1, lastEventTime: 1 }),
    codeOf(ERROR_CODES.INVALID_LANE),
  )
  assert.deepEqual(store.listWatermarks('local'), [])
  assert.deepEqual(store.listWatermarks('remote'), [])
  assert.equal(store.getWatermark('shadow', 'session-1'), null)
})

test('store: seen_digests/budget guards throw without allowStage2B', (t) => {
  const { store } = useStore(t)

  const digestArgs = {
    candidateKey: 'candidate-1',
    sourceKey: 'sha256:source',
    contentDigest: 'sha256:content',
    extractorVersion: 'stage2a-shadow-v1',
  }
  assert.throws(() => store.insertSeenDigest(digestArgs), codeOf(ERROR_CODES.NOT_AUTHORIZED_IN_STAGE_2A))
  assert.throws(
    () => store.getSeenDigestByCandidateKey('candidate-1'),
    codeOf(ERROR_CODES.NOT_AUTHORIZED_IN_STAGE_2A),
  )
  assert.throws(
    () => store.reserveBudget({ utcDate: '2026-12-11', requestId: 'req-1' }),
    codeOf(ERROR_CODES.NOT_AUTHORIZED_IN_STAGE_2A),
  )
  assert.throws(
    () => store.settleBudget({ requestId: 'req-1' }),
    codeOf(ERROR_CODES.NOT_AUTHORIZED_IN_STAGE_2A),
  )
  assert.deepEqual(store.stage2aCounts(), { seenDigestsRows: 0, budgetLedgerRows: 0 })
})

test('store: Stage 2B repositories work against an explicit temp DB (tests only)', (t) => {
  const { store } = useStore(t, { allowStage2B: true })

  const inserted = store.insertSeenDigest({
    candidateKey: 'candidate-1',
    sourceKey: 'sha256:source',
    contentDigest: 'sha256:content',
    extractorVersion: 'stage2a-shadow-v1',
    now: 1000,
  })
  assert.equal(inserted.id, 1)
  const found = store.getSeenDigestByCandidateKey('candidate-1')
  assert.equal(found.candidate_key, 'candidate-1')
  assert.equal(found.status, 'prepared')

  // Unique candidate_key is enforced by the schema.
  assert.throws(
    () =>
      store.insertSeenDigest({
        candidateKey: 'candidate-1',
        sourceKey: 'sha256:source-2',
        contentDigest: 'sha256:content-2',
        extractorVersion: 'stage2a-shadow-v1',
      }),
    codeOf(ERROR_CODES.DUPLICATE_CANDIDATE_KEY),
  )

  const reserved = store.reserveBudget({
    utcDate: '2026-12-11',
    requestId: 'req-1',
    lane: 'local',
    reservedInput: 100,
    reservedOutput: 50,
    now: 1000,
  })
  assert.equal(reserved.id, 1)
  assert.throws(
    () => store.reserveBudget({ utcDate: '2026-12-11', requestId: 'req-1' }),
    codeOf(ERROR_CODES.DUPLICATE_REQUEST_ID),
  )

  const settled = store.settleBudget({
    requestId: 'req-1',
    settledInput: 90,
    settledOutput: 40,
    now: 2000,
  })
  assert.equal(settled.status, 'settled')
  assert.equal(settled.settled_input, 90)
  assert.equal(settled.settled_output, 40)
  assert.equal(settled.settled_at, 2000)
  assert.throws(() => store.settleBudget({ requestId: 'missing' }), codeOf(ERROR_CODES.BUDGET_ENTRY_NOT_FOUND))

  assert.deepEqual(store.stage2aCounts(), { seenDigestsRows: 1, budgetLedgerRows: 1 })
})

test('store: reopening preserves watermarks and keeps schema version 1', (t) => {
  const dir = mkTempDir()
  const file = path.join(dir, 'state.sqlite3')
  let first = openStore({ path: file })
  first.advanceWatermark({
    lane: 'shadow',
    sessionId: 'session-keep',
    lastSeq: 11,
    lastEventTime: 123456,
    now: 9000,
  })
  first.close()

  first = null
  const second = openStore({ path: file })
  t.after(() => rmTempDir(dir, [() => second.close()]))
  assert.equal(second.schemaInfo().schemaVersion, 1)
  assert.deepEqual(second.getWatermark('shadow', 'session-keep'), {
    lane: 'shadow',
    sessionId: 'session-keep',
    lastSeq: 11,
    lastEventTime: 123456,
    updatedAt: 9000,
  })
})

test('store: timing is recorded per public call and stays short', (t) => {
  const { store } = useStore(t)

  for (let index = 0; index < 5; index += 1) {
    store.getWatermark('shadow', `session-${index}`)
  }
  store.listWatermarks('shadow')
  store.schemaInfo()

  const timing = store.timingSnapshot()
  assert.ok(timing.calls >= 7, `expected several measured calls, got ${timing.calls}`)
  assert.ok(timing.maxOpMs >= 0)
  assert.ok(timing.maxOpMs < 1000, `single op should be short, got ${timing.maxOpMs}ms`)
  assert.ok(timing.totalOpMs >= timing.maxOpMs)
})

test('store: future schema version is rejected', (t) => {
  const dir = useTempDir(t)
  const file = path.join(dir, 'future.sqlite3')
  const store = openStore({ path: file })
  store.exec('PRAGMA user_version = 2')
  store.close()

  assert.throws(() => openStore({ path: file }), codeOf(ERROR_CODES.STATE_DB_FUTURE_VERSION))
})

test('store: user_version=1 with a broken schema is rejected', (t) => {
  const dir = useTempDir(t)
  const file = path.join(dir, 'broken.sqlite3')
  const raw = new DatabaseSync(file)
  raw.exec('PRAGMA user_version = 1')
  raw.exec('CREATE TABLE unrelated (id INTEGER)')
  raw.close()

  assert.throws(() => openStore({ path: file }), codeOf(ERROR_CODES.STATE_DB_INVALID_SCHEMA))
})

test('store: invalid path / closed store are reported, not thrown silently', (t) => {
  assert.throws(() => openStore({ path: '' }), codeOf(ERROR_CODES.DB_PATH_REQUIRED))

  const { store } = useStore(t)
  store.close()
  store.close() // idempotent
  assert.throws(() => store.getWatermark('shadow', 'session-1'), codeOf(ERROR_CODES.STORE_CLOSED))
  assert.throws(() => store.exec('SELECT 1'), codeOf(ERROR_CODES.STORE_CLOSED))
})
