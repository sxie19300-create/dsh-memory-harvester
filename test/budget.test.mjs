/**
 * budget.test.mjs — Stage 2C D6 budget: caps, UTC buckets, reserve/settle.
 *
 * Temp SQLite in os.tmpdir() only; a fake clock drives the UTC day buckets.
 * No DSH host, no network, no model.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ERROR_CODES } from '../src/host/contract.mjs'
import { D6_LIMITS, openStore } from '../src/store/store.mjs'
import {
  D6_CAPS,
  INPUT_BOUND_OVERHEAD,
  USAGE_SOURCES,
  createRemoteLedger,
  effectiveCaps,
  effectiveMaxTokens,
  estimateInputBound,
  utcDateOf,
  utf8ByteLength,
} from '../src/remote/budget.mjs'

const DAY_ONE = '2026-12-11'
const DAY_TWO = '2026-12-12'

function useStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dme-harvester-2c-budget-'))
  const store = openStore({ path: path.join(dir, 'state.sqlite3'), allowStage2B: true })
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

function codeOf(expected) {
  return (error) => {
    assert.equal(error && error.code, expected, `expected ${expected}, got ${error && error.code}`)
    return true
  }
}

/** Reserve + settle one call, so the concurrency cap (1) never blocks the test. */
function reserveAndSettle(store, requestId, inputTokens, options = {}) {
  const reserved = store.reserveRemoteBudget({
    requestId,
    utcDate: options.utcDate ?? DAY_ONE,
    inputTokens,
    outputTokens: options.outputTokens ?? 1300,
    now: options.now,
    caps: options.caps,
  })
  if (options.keepReserved === true) return reserved
  return store.settleRemoteBudget({
    requestId,
    settledInput: options.settledInput ?? inputTokens,
    settledOutput: options.settledOutput ?? 1300,
    now: options.now,
  })
}

test('budget: D6 caps are the frozen constants (config may only lower them)', () => {
  assert.deepEqual(D6_CAPS, {
    dailyCalls: 3,
    dailyInputTokens: 24000,
    dailyOutputTokens: 4000,
    perCallInputTokens: 8000,
    perCallOutputTokens: 1300,
    concurrency: 1,
  })
  // The store keeps its own copy as the last line of defence.
  assert.deepEqual(D6_LIMITS, D6_CAPS)
  assert.deepEqual(effectiveCaps({}), D6_CAPS)
  assert.equal(effectiveMaxTokens({}), 1300)
  assert.equal(effectiveMaxTokens({ maxTokensPerCall: 99 }), 99)
  assert.equal(effectiveMaxTokens({ maxTokensPerCall: 5000 }), 1300)
})

test('budget: effective caps clamp config values that try to raise a D6 limit', () => {
  const warnings = []
  const caps = effectiveCaps(
    {
      dailyCallLimit: 10,
      dailyInputTokenLimit: 999999,
      dailyOutputTokenLimit: 50000,
      perCallInputTokenLimit: 90000,
      perCallOutputTokenLimit: 4000,
      concurrency: 4,
    },
    warnings,
  )
  assert.deepEqual(caps, D6_CAPS)
  assert.equal(warnings.length, 6)
  for (const warning of warnings) assert.match(warning, /^remote-clamped-/)
})

test('budget: effective caps may be lowered (deliberate strictness)', () => {
  const warnings = []
  const caps = effectiveCaps(
    {
      dailyCallLimit: 1,
      dailyInputTokenLimit: 100,
      dailyOutputTokenLimit: 10,
      perCallInputTokenLimit: 50,
      perCallOutputTokenLimit: 5,
      concurrency: 1,
    },
    warnings,
  )
  assert.deepEqual(caps, {
    dailyCalls: 1,
    dailyInputTokens: 100,
    dailyOutputTokens: 10,
    perCallInputTokens: 50,
    perCallOutputTokens: 5,
    concurrency: 1,
  })
  assert.deepEqual(warnings, [])
})

test('budget: UTC day bucket + input upper bound (UTF-8 bytes >=, +64 overhead)', () => {
  assert.equal(utcDateOf(Date.parse('2026-12-11T00:00:00.000Z')), DAY_ONE)
  assert.equal(utcDateOf(Date.parse('2026-12-11T23:59:59.999Z')), DAY_ONE)
  assert.equal(utcDateOf(Date.parse('2026-12-12T00:00:00.000Z')), DAY_TWO)

  assert.equal(utf8ByteLength('abc'), 3)
  assert.equal(utf8ByteLength('记住'), 6) // 3 UTF-8 bytes per CJK char
  assert.equal(utf8ByteLength(undefined), 0)

  const ascii = estimateInputBound('abc', { estimatedTokensPerByte: 1 })
  assert.deepEqual(ascii, { bytes: 3, factor: 1, upperBound: 3 + INPUT_BOUND_OVERHEAD })
  const cjk = estimateInputBound('记住', { estimatedTokensPerByte: 1 })
  assert.equal(cjk.bytes, 6)
  assert.equal(cjk.upperBound, 70)
  // The bound can only grow: a lower factor is not honoured.
  const lowered = estimateInputBound('abc', { estimatedTokensPerByte: 0 })
  assert.equal(lowered.factor, 1)
  assert.ok(lowered.upperBound >= ascii.upperBound)
})

test('budget: daily call cap is transactional (3/day, UTC bucket)', (t) => {
  const store = useStore(t)
  for (let index = 1; index <= 3; index += 1) {
    reserveAndSettle(store, `req-${index}`, 10)
  }
  assert.equal(store.remoteDailyUsage(DAY_ONE).calls, 3)
  assert.throws(() => reserveAndSettle(store, 'req-4', 10), codeOf(ERROR_CODES.BUDGET_DAILY_CALL_CAP))

  // A different UTC day has its own bucket.
  const next = store.reserveRemoteBudget({ requestId: 'req-next-day', utcDate: DAY_TWO, inputTokens: 10 })
  assert.equal(next.usage.calls, 1)
  assert.equal(store.remoteDailyUsage(DAY_ONE).calls, 3)
})

test('budget: daily input and output caps are enforced (config may lower)', (t) => {
  const store = useStore(t)
  const caps = { ...D6_CAPS, dailyInputTokens: 100, dailyOutputTokens: 2000, dailyCalls: 3 }

  reserveAndSettle(store, 'req-a', 60, { caps })
  const usage = store.remoteDailyUsage(DAY_ONE)
  assert.equal(usage.inputTokens, 60)
  assert.equal(usage.outputTokens, 1300)
  assert.throws(
    () => reserveAndSettle(store, 'req-b', 60, { caps }),
    codeOf(ERROR_CODES.BUDGET_DAILY_INPUT_CAP),
  )

  // Output cap: 1300 already committed of 2000 -> the next 1300 does not fit.
  assert.throws(
    () => reserveAndSettle(store, 'req-c', 10, { caps }),
    codeOf(ERROR_CODES.BUDGET_DAILY_OUTPUT_CAP),
  )
})

test('budget: per-call caps reject oversized reservations (no row inserted)', (t) => {
  const store = useStore(t)

  assert.throws(
    () => store.reserveRemoteBudget({ requestId: 'too-big-in', utcDate: DAY_ONE, inputTokens: 8001 }),
    codeOf(ERROR_CODES.BUDGET_PER_CALL_INPUT_CAP),
  )
  assert.throws(
    () =>
      store.reserveRemoteBudget({
        requestId: 'too-big-out',
        utcDate: DAY_ONE,
        inputTokens: 10,
        outputTokens: 1301,
      }),
    codeOf(ERROR_CODES.BUDGET_PER_CALL_OUTPUT_CAP),
  )
  assert.deepEqual(store.remoteDailyUsage(DAY_ONE), {
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    reservedCalls: 0,
    reservedInput: 0,
    reservedOutput: 0,
  })
})

test('budget: concurrency 1 blocks a second outstanding reservation', (t) => {
  const store = useStore(t)
  store.reserveRemoteBudget({ requestId: 'req-open', utcDate: DAY_ONE, inputTokens: 10 })
  assert.throws(
    () => store.reserveRemoteBudget({ requestId: 'req-second', utcDate: DAY_ONE, inputTokens: 10 }),
    codeOf(ERROR_CODES.BUDGET_CONCURRENCY),
  )
  // Even with a lowered concurrency the cap can only get stricter, never looser.
  assert.throws(
    () => store.reserveRemoteBudget({ requestId: 'req-third', utcDate: DAY_ONE, inputTokens: 10, caps: { concurrency: 5 } }),
    codeOf(ERROR_CODES.BUDGET_CONCURRENCY),
  )
})

test('budget: duplicate request id is rejected (candidate identity is unique)', (t) => {
  const store = useStore(t)
  reserveAndSettle(store, 'req-dup', 10)
  assert.throws(
    () => store.reserveRemoteBudget({ requestId: 'req-dup', utcDate: DAY_ONE, inputTokens: 10 }),
    codeOf(ERROR_CODES.DUPLICATE_REQUEST_ID),
  )
})

test('budget: reserved rows count towards usage and are listed as outstanding', (t) => {
  const store = useStore(t)
  const { row, usage } = store.reserveRemoteBudget({
    requestId: 'req-reserved',
    utcDate: DAY_ONE,
    inputTokens: 120,
    outputTokens: 1300,
    now: 1000,
  })
  assert.equal(row.status, 'reserved')
  assert.equal(row.lane, 'remote')
  assert.equal(row.reserved_input, 120)
  assert.equal(row.reserved_output, 1300)
  assert.equal(row.settled_input, null)
  assert.equal(usage.calls, 1)
  assert.equal(usage.inputTokens, 120)
  assert.equal(usage.outputTokens, 1300)
  assert.equal(usage.reservedCalls, 1)
  assert.equal(usage.reservedInput, 120)
  assert.equal(usage.reservedOutput, 1300)

  assert.deepEqual(
    store.listReservedBudgets().map((entry) => entry.request_id),
    ['req-reserved'],
  )
  assert.equal(store.getReservedBudget('req-reserved').request_id, 'req-reserved')
  assert.equal(store.getReservedBudget('missing'), null)
})

test('budget: settlement after UTC midnight stays on the reservation day', (t) => {
  const store = useStore(t)
  store.reserveRemoteBudget({ requestId: 'req-midnight', utcDate: DAY_ONE, inputTokens: 100, now: 1 })
  const settled = store.settleRemoteBudget({
    requestId: 'req-midnight',
    settledInput: 14,
    settledOutput: 8,
    usageSource: 'reported',
    now: Date.parse('2026-12-12T00:05:00.000Z'),
  })
  assert.equal(settled.utc_date, DAY_ONE)
  assert.equal(settled.settled_input, 14)
  assert.equal(settled.settled_output, 8)
  assert.equal(settled.usageSource, 'reported')
  const dayOne = store.remoteDailyUsage(DAY_ONE)
  assert.equal(dayOne.calls, 1)
  assert.equal(dayOne.inputTokens, 14)
  assert.equal(dayOne.outputTokens, 8)
  assert.equal(dayOne.reservedCalls, 0)
  assert.deepEqual(store.remoteDailyUsage(DAY_TWO), {
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    reservedCalls: 0,
    reservedInput: 0,
    reservedOutput: 0,
  })
})

test('budget: only reserved rows can be settled (and only once)', (t) => {
  const store = useStore(t)
  store.reserveRemoteBudget({ requestId: 'req-once', utcDate: DAY_ONE, inputTokens: 10 })
  store.settleRemoteBudget({ requestId: 'req-once', settledInput: 5, settledOutput: 2 })
  assert.throws(
    () => store.settleRemoteBudget({ requestId: 'req-once', settledInput: 5, settledOutput: 2 }),
    codeOf(ERROR_CODES.BUDGET_NOT_RESERVED),
  )
  assert.throws(
    () => store.settleRemoteBudget({ requestId: 'missing', settledInput: 1, settledOutput: 1 }),
    codeOf(ERROR_CODES.BUDGET_ENTRY_NOT_FOUND),
  )
  assert.throws(
    () =>
      store.settleRemoteBudget({ requestId: 'req-once', settledInput: 1, settledOutput: 1, usageSource: 'bogus' }),
    codeOf(ERROR_CODES.BUDGET_USAGE_SOURCE_INVALID),
  )
  assert.deepEqual([...USAGE_SOURCES], ['reported', 'reserved-fallback', 'failure-fallback'])
})

test('budget: ledger settles reported usage, falls back to reserved, clamps anomalies', (t) => {
  const store = useStore(t)
  const ledger = createRemoteLedger({ store, caps: D6_CAPS, now: () => 1000 })
  // The daily call cap (3) is a constant, so each scenario uses its own UTC day.
  const days = ['2026-12-11', '2026-12-12', '2026-12-13', '2026-12-14']

  // 1) reported usage is recorded as-is.
  const first = ledger.reserve({ requestId: 'ledger-1', utcDate: days[0], inputUpperBound: 100 })
  const settledFirst = ledger.settle({
    requestId: 'ledger-1',
    row: first.row,
    usage: { input: 40, output: 12 },
  })
  assert.equal(settledFirst.usageSource, 'reported')
  assert.equal(settledFirst.settled_input, 40)
  assert.equal(settledFirst.settled_output, 12)
  assert.equal(settledFirst.clamped, false)

  // 2) missing usage -> the reservation is the settlement.
  const second = ledger.reserve({ requestId: 'ledger-2', utcDate: days[1], inputUpperBound: 100 })
  const settledSecond = ledger.settle({ requestId: 'ledger-2', row: second.row, usage: null })
  assert.equal(settledSecond.usageSource, 'reserved-fallback')
  assert.equal(settledSecond.settled_input, 100)
  assert.equal(settledSecond.settled_output, 1300)

  // 3) failure keeps the reservation (no refund) with the failure source.
  const third = ledger.reserve({ requestId: 'ledger-3', utcDate: days[2], inputUpperBound: 100 })
  const settledThird = ledger.settle({ requestId: 'ledger-3', row: third.row, usage: { input: 5, output: 5 }, failed: true })
  assert.equal(settledThird.usageSource, 'failure-fallback')
  assert.equal(settledThird.settled_input, 100)
  assert.equal(settledThird.settled_output, 1300)

  // 4) an over-report is clamped to the reservation (D6 can never be exceeded).
  const fourth = ledger.reserve({ requestId: 'ledger-4', utcDate: days[3], inputUpperBound: 100 })
  const settledFourth = ledger.settle({
    requestId: 'ledger-4',
    row: fourth.row,
    usage: { input: 99999, output: 99999 },
  })
  assert.equal(settledFourth.usageSource, 'reported')
  assert.equal(settledFourth.clamped, true)
  assert.equal(settledFourth.settled_input, 100)
  assert.equal(settledFourth.settled_output, 1300)
  assert.ok(ledger.warnings.some((warning) => warning.startsWith('usage-exceeds-reservation')))
})

test('budget: daily totals sum settled values, not reservations', (t) => {
  const store = useStore(t)
  const ledger = createRemoteLedger({ store, caps: D6_CAPS, now: () => 1000 })
  for (const [index, usage] of [
    [1, { input: 40, output: 12 }],
    [2, { input: 60, output: 20 }],
  ]) {
    const reserved = ledger.reserve({ requestId: `sum-${index}`, utcDate: DAY_ONE, inputUpperBound: 100 })
    ledger.settle({ requestId: `sum-${index}`, row: reserved.row, usage })
  }
  assert.deepEqual(store.remoteDailyUsage(DAY_ONE), {
    calls: 2,
    inputTokens: 100,
    outputTokens: 32,
    reservedCalls: 0,
    reservedInput: 0,
    reservedOutput: 0,
  })
})

test('budget: markBudgetFailed keeps the reservation as settled, no refund', (t) => {
  const store = useStore(t)
  store.reserveRemoteBudget({ requestId: 'req-fail', utcDate: DAY_ONE, inputTokens: 120 })
  const failed = store.markBudgetFailed('req-fail', 'stream-error', 2000)
  assert.equal(failed.status, 'settled')
  assert.equal(failed.settled_input, 120)
  assert.equal(failed.settled_output, 1300)
  assert.equal(failed.usageSource, 'failure-fallback')
  assert.equal(failed.failureReason, 'stream-error')
  assert.deepEqual(store.listReservedBudgets(), [])
  // Idempotent: a second failure marking does not change the row.
  assert.equal(store.markBudgetFailed('req-fail', 'again', 3000).settled_input, 120)
})

test('budget: remote APIs keep the Stage 2A guard on a non-writable store', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dme-harvester-2c-locked-'))
  const store = openStore({ path: path.join(dir, 'state.sqlite3') })
  t.after(() => {
    try {
      store.close()
    } catch {
      /* already closed */
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    } catch {
      /* best effort */
    }
  })
  assert.throws(
    () => store.reserveRemoteBudget({ requestId: 'x', utcDate: DAY_ONE, inputTokens: 1 }),
    codeOf(ERROR_CODES.NOT_AUTHORIZED_IN_STAGE_2A),
  )
  assert.throws(() => store.remoteDailyUsage(DAY_ONE), codeOf(ERROR_CODES.NOT_AUTHORIZED_IN_STAGE_2A))
  assert.throws(() => store.listReservedBudgets(), codeOf(ERROR_CODES.NOT_AUTHORIZED_IN_STAGE_2A))
  assert.throws(
    () => store.advanceRemoteWatermark({ sessionId: 's', lastSeq: 1 }),
    codeOf(ERROR_CODES.NOT_AUTHORIZED_IN_STAGE_2A),
  )
})

test('budget: no schema change — still 3 business tables and user_version 1', (t) => {
  const store = useStore(t)
  store.reserveRemoteBudget({ requestId: 'schema-check', utcDate: DAY_ONE, inputTokens: 10 })
  const info = store.schemaInfo()
  assert.equal(info.schemaVersion, 1)
  assert.deepEqual(info.tables, ['scan_watermarks', 'seen_digests', 'budget_ledger'])
  const ledgerColumns = store
    .prepare('PRAGMA table_info(budget_ledger)')
    .all()
    .map((row) => row.name)
  assert.deepEqual(ledgerColumns, [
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
  ])
})

test('budget: invalid or zero caps never fail open to the hard cap', () => {
  const warnings = []
  const caps = effectiveCaps(
    { dailyCallLimit: 0, dailyInputTokenLimit: 'abc', perCallOutputTokenLimit: -5 },
    warnings,
  )
  assert.equal(caps.dailyCalls, 1)
  assert.equal(caps.dailyInputTokens, D6_CAPS.dailyInputTokens)
  assert.equal(caps.perCallOutputTokens, 1)
  assert.ok(warnings.some((warning) => warning.startsWith('remote-floor-dailyCallLimit')))
  assert.ok(warnings.some((warning) => warning.startsWith('remote-invalid-dailyInputTokenLimit')))
  assert.ok(warnings.some((warning) => warning.startsWith('remote-floor-perCallOutputTokenLimit')))
})

test('budget: fractional estimatedTokensPerByte keeps an integer upper bound', () => {
  const bound = estimateInputBound('abc', { estimatedTokensPerByte: 1.5 })
  assert.equal(bound.factor, 1.5)
  assert.equal(bound.upperBound, Math.ceil(3 * 1.5) + INPUT_BOUND_OVERHEAD)
})
