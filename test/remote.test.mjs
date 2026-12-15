/**
 * remote.test.mjs — Stage 2C `mode:'remote-once'` orchestration.
 *
 * Everything is synthetic: fake sessionQuery, fake memory facade, fake llm
 * (async generator that records the EXACT options it receives), temp SQLite in
 * os.tmpdir(), fake clock. No DSH host, no network, no real model, no real
 * session or memory store.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openStore } from '../src/store/store.mjs'
import { normalizeConfig } from '../src/config.mjs'
import { ERROR_CODES } from '../src/host/contract.mjs'
import { createCandidateWriter } from '../src/candidate/writer.mjs'
import { contentDigestOf } from '../src/extract/rules.mjs'
import { createRevocationHub, normalizeUsage } from '../src/remote/client.mjs'
import { buildPrompt, parseCandidateOutput } from '../src/remote/prompt.mjs'
import {
  REMOTE_EXTRACTOR_VERSION,
  REMOTE_FAULT_HOOK,
  REMOTE_MODE,
  deriveRemoteCandidateKey,
  deriveRemoteSourceKey,
  evaluateRemoteGate,
  runRemoteOnce,
} from '../src/remote/remote-extract.mjs'
import { FAULT_ENV, FAULT_EXIT_CODE, createFaultInjector, resolveFaultMode } from '../src/harvest/fault.mjs'
import {
  BASE_TIME,
  SESSION_IDLE_MS,
  createFakeClock,
  createFakeSessionQuery,
  event,
  makeSession,
  userMessage,
} from './fixtures/synthetic-sessions.mjs'
import { createFakeMemory } from './fixtures/fake-memory.mjs'
import { createFakeLlm } from './fixtures/fake-llm.mjs'

const PROVIDER = 'dme-mock'
const MODEL = 'dme-mock-model'
const CANDIDATE_OUTPUT =
  '{"candidates":[{"content":"我习惯用 pnpm 安装依赖","ruleKind":"preference"}]}'

/** Evidence key contract (spec §5) — exactly these keys. */
const EVIDENCE_KEYS = [
  'ok',
  'mode',
  'plugin',
  'version',
  'remote',
  'caps',
  'budget',
  'redaction',
  'outcomes',
  'written',
  'watermarks',
  'seen',
  'failure',
  'eventLoop',
  'db',
  'timing',
  'notes',
]

/** Completed, idle, human-only session with one user message per text. */
function buildRemoteSession(options = {}) {
  const { id, texts, now = BASE_TIME, idleMs = SESSION_IDLE_MS } = options
  const time = now - idleMs - 60000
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

function buildConfig(remoteOverrides = {}, configOverrides = {}) {
  const normalized = normalizeConfig({
    mode: 'remote-once',
    sessionIdleMs: SESSION_IDLE_MS,
    scanLimit: 200,
    maxMessageChars: 2000,
    maxSessionChars: 8000,
    eventLoopResolutionMs: 20,
    ...configOverrides,
    remote: {
      enabled: true,
      authorized: true,
      provider: PROVIDER,
      model: MODEL,
      providerWaitMs: 0,
      timeoutMs: 5000,
      ...remoteOverrides,
    },
  })
  return normalized.config
}

function useStore(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dme-harvester-2c-remote-'))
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

function setupRemote(t, options = {}) {
  const clock = createFakeClock(options.now ?? BASE_TIME)
  const sessions =
    options.sessions ??
    [
      buildRemoteSession({
        id: 'session-2c-alpha',
        texts: ['我习惯用 pnpm 安装依赖。', '记住：发布后检查日志。'],
      }),
    ]
  const query = createFakeSessionQuery(sessions, { readErrors: options.readErrors })
  const memory = options.memory ?? createFakeMemory({ now: clock.now })
  const llm = options.llm ?? createFakeLlm({ providers: options.providers ?? [PROVIDER], script: options.script })
  const store = useStore(t, { allowStage2B: true, now: clock.now })
  const config = options.config ?? buildConfig(options.remote ?? {}, options.configOverrides ?? {})
  const hub = options.revocation ?? createRevocationHub()
  const runPass = (overrides = {}) =>
    runRemoteOnce({
      sessionQuery: query,
      memory,
      llm,
      store,
      config,
      now: clock.now,
      logger: () => {},
      notes: [],
      revocation: hub,
      env: {},
      ...overrides,
    })
  return { clock, sessions, query, memory, llm, store, config, hub, runPass }
}

function remoteWatermark(store, sessionId) {
  return store.getWatermark('remote', sessionId)
}

function budgetRows(store) {
  return store.prepare('SELECT * FROM budget_ledger ORDER BY id ASC').all().map((row) => ({ ...row }))
}

test('remote: config gate — disabled/unauthorized/missing-route make zero calls', async (t) => {
  const scenarios = [
    [{ enabled: false }, 'remote-disabled'],
    [{ authorized: false }, 'remote-not-authorized'],
    [{ provider: '' }, 'remote-missing-route'],
    [{ model: '' }, 'remote-missing-route'],
  ]
  for (const [overrides, reason] of scenarios) {
    const ctx = setupRemote(t, { remote: overrides })
    const evidence = await ctx.runPass()

    assert.equal(evidence.ok, true, `gate ${reason} must not be a failure`)
    assert.equal(evidence.failure, null)
    assert.equal(evidence.remote.skippedAll, true)
    assert.equal(evidence.remote.calls, 0)
    assert.equal(evidence.remote.enabled, overrides.enabled !== false)
    assert.equal(evidence.remote.authorized, overrides.authorized !== false)
    assert.equal(ctx.llm.callCount(), 0, `${reason}: zero llm calls`)
    assert.equal(ctx.memory.saveCount(), 0)
    assert.deepEqual(budgetRows(ctx.store), [])
    assert.deepEqual(ctx.store.listWatermarks('remote'), [])
    assert.ok(evidence.notes.includes(`skip:${reason}`), `expected skip:${reason} in ${evidence.notes}`)
  }
})

test('remote: gate evaluation is explicit and has no fallback route', () => {
  assert.deepEqual(evaluateRemoteGate({}), { ok: false, reason: 'remote-disabled' })
  assert.deepEqual(evaluateRemoteGate({ enabled: true }), { ok: false, reason: 'remote-not-authorized' })
  assert.deepEqual(evaluateRemoteGate({ enabled: true, authorized: true }), {
    ok: false,
    reason: 'remote-missing-route',
  })
  assert.deepEqual(
    evaluateRemoteGate({ enabled: true, authorized: true, provider: 'p', model: '' }),
    { ok: false, reason: 'remote-missing-route' },
  )
  assert.deepEqual(
    evaluateRemoteGate({ enabled: true, authorized: true, provider: 'p', model: 'm' }),
    { ok: true, reason: null },
  )
})

test('remote: provider-unavailable fails closed with zero calls', async (t) => {
  const ctx = setupRemote(t, { providers: ['other-provider'] })
  const evidence = await ctx.runPass()

  assert.equal(evidence.ok, false)
  assert.equal(evidence.failure, 'provider-unavailable')
  assert.equal(evidence.remote.calls, 0)
  assert.equal(ctx.llm.callCount(), 0)
  assert.deepEqual(budgetRows(ctx.store), [])
  assert.equal(typeof evidence.timing.remoteMs, 'number')
})

test('remote: missing llm service fails closed with zero calls', async (t) => {
  const ctx = setupRemote(t)
  const evidence = await ctx.runPass({ llm: null })

  assert.equal(evidence.ok, false)
  assert.equal(evidence.failure, 'llm-unavailable')
  assert.equal(ctx.llm.callCount(), 0)
  assert.deepEqual(budgetRows(ctx.store), [])
})

test('remote: high-confidence secret blocks BEFORE any reservation or call', async (t) => {
  const secret = `sk-${'abcDEF1234567890'.repeat(2)}`
  const ctx = setupRemote(t, {
    sessions: [buildRemoteSession({ id: 'session-2c-secret', texts: [`我的 key 是 ${secret} 别外传`] })],
  })
  const evidence = await ctx.runPass()

  assert.equal(evidence.ok, true)
  assert.equal(ctx.llm.callCount(), 0, 'a blocked message must never reach the model')
  assert.equal(ctx.memory.saveCount(), 0)
  assert.deepEqual(budgetRows(ctx.store), [], 'no budget row may be reserved for a blocked message')
  assert.deepEqual(evidence.budget.reserved, [])
  assert.deepEqual(evidence.budget.settled, [])
  assert.equal(evidence.redaction.scanned, 1)
  assert.equal(evidence.redaction.blocked, 1)
  assert.equal(evidence.outcomes.length, 1)
  assert.equal(evidence.outcomes[0].status, 'blocked-redaction')
  assert.match(evidence.outcomes[0].candidateKey, /^sha256:[0-9a-f]{64}$/)
  assert.match(evidence.outcomes[0].detail, /openai-key/)

  // Never leak the secret into the evidence (counts/categories only).
  const serialized = JSON.stringify(evidence)
  assert.equal(serialized.includes(secret), false)
  assert.equal(serialized.includes('abcDEF1234567890'), false)
})

test('remote: redacted PII is what gets sent, never the raw address/path', async (t) => {
  const ctx = setupRemote(t, {
    sessions: [
      buildRemoteSession({
        id: 'session-2c-pii',
        texts: ['我的邮箱 me@example.com，项目在 C:\\Users\\<user>\\app，我偏好把日志放 logs 目录。'],
      }),
    ],
    script: { text: CANDIDATE_OUTPUT },
  })
  const evidence = await ctx.runPass()

  assert.equal(ctx.llm.callCount(), 1)
  const options = ctx.llm.lastOptions()
  const prompt = options.messages[0].content[0].text
  assert.equal(prompt.includes('me@example.com'), false)
  assert.equal(prompt.includes('alice'), false)
  assert.match(prompt, /<EMAIL>/)
  assert.match(prompt, /<HOME>/)
  assert.equal(evidence.redaction.redacted, 1)
  assert.equal(evidence.redaction.blocked, 0)
})

test('remote: input upper bound above 8000 refuses to send (no reservation, no call)', async (t) => {
  const hugeText = '记'.repeat(3000) // 9000 UTF-8 bytes
  const ctx = setupRemote(t, {
    sessions: [buildRemoteSession({ id: 'session-2c-huge', texts: [hugeText] })],
    configOverrides: { maxMessageChars: 4000, maxSessionChars: 8000 },
  })
  const evidence = await ctx.runPass()

  assert.equal(ctx.llm.callCount(), 0)
  assert.deepEqual(budgetRows(ctx.store), [])
  assert.equal(evidence.outcomes[0].status, 'input-upper-bound-exceeded')
  assert.match(evidence.outcomes[0].detail, /upperBound=9\d{3}/)
  assert.equal(evidence.remote.calls, 0)
})

test('remote: one isolated call with exactly the allowed options; candidate persisted', async (t) => {
  const ctx = setupRemote(t, {
    sessions: [buildRemoteSession({ id: 'session-2c-once', texts: ['我习惯用 pnpm 安装依赖。'] })],
    script: { text: CANDIDATE_OUTPUT, usage: { inputTokens: 14, outputTokens: 8 } },
  })
  const evidence = await ctx.runPass()

  // ---- the exact options contract (§0.3) --------------------------------
  assert.equal(ctx.llm.callCount(), 1)
  const options = ctx.llm.lastOptions()
  assert.deepEqual(Object.keys(options).sort(), ['maxTokens', 'messages', 'model', 'provider', 'signal'])
  assert.equal(options.provider, PROVIDER)
  assert.equal(options.model, MODEL)
  assert.equal(options.maxTokens, 1300)
  assert.ok(options.signal instanceof AbortSignal)
  assert.equal(options.signal.aborted, false)
  for (const forbidden of ['system', 'tools', 'toolHistory', 'sessionId', 'history']) {
    assert.equal(Object.prototype.hasOwnProperty.call(options, forbidden), false, `no ${forbidden}`)
  }
  assert.equal(Array.isArray(options.messages), true)
  assert.equal(options.messages.length, 1)
  assert.deepEqual(Object.keys(options.messages[0]).sort(), ['content', 'role'])
  assert.equal(options.messages[0].role, 'user')
  assert.deepEqual(options.messages[0].content.map((block) => block.type), ['text'])
  assert.match(options.messages[0].content[0].text, /^You extract durable memory candidates/)

  // ---- evidence shape (§5) ----------------------------------------------
  assert.deepEqual(Object.keys(evidence).sort(), [...EVIDENCE_KEYS].sort())
  assert.equal(evidence.ok, true)
  assert.equal(evidence.mode, REMOTE_MODE)
  assert.equal(evidence.plugin, 'dme-harvester')
  assert.equal(evidence.version, '0.1.0')
  assert.deepEqual(evidence.remote, {
    enabled: true,
    authorized: true,
    provider: PROVIDER,
    model: MODEL,
    calls: 1,
    skippedAll: false,
  })
  assert.deepEqual(evidence.caps, {
    dailyCalls: 3,
    dailyInputTokens: 24000,
    dailyOutputTokens: 4000,
    perCallInputTokens: 8000,
    perCallOutputTokens: 1300,
    concurrency: 1,
  })
  assert.equal(evidence.budget.date, '2026-12-11')
  assert.equal(evidence.budget.before.calls, 0)
  assert.equal(evidence.budget.after.calls, 1)
  assert.equal(evidence.budget.after.inputTokens, 14)
  assert.equal(evidence.budget.after.outputTokens, 8)
  assert.equal(evidence.budget.reserved.length, 1)
  assert.equal(evidence.budget.reserved[0].reservedOutput, 1300)
  assert.equal(evidence.budget.settled.length, 1)
  assert.deepEqual(
    {
      input: evidence.budget.settled[0].input,
      output: evidence.budget.settled[0].output,
      usageSource: evidence.budget.settled[0].usageSource,
    },
    { input: 14, output: 8, usageSource: 'reported' },
  )
  assert.deepEqual(evidence.redaction, { scanned: 1, blocked: 0, redacted: 0 })
  assert.equal(evidence.outcomes[0].status, 'written')
  assert.equal(evidence.written.length, 1)
  assert.equal(evidence.written[0].ruleKind, 'preference')
  assert.equal(evidence.seen.confirmed, 1)
  assert.equal(evidence.failure, null)
  assert.equal(evidence.eventLoop.resolutionMs, 20)
  assert.equal(evidence.db.schemaVersion, 1)
  assert.deepEqual(evidence.db.tables, ['scan_watermarks', 'seen_digests', 'budget_ledger'])
  assert.equal(typeof evidence.timing.remoteMs, 'number')

  // ---- the candidate went through the frozen writer ----------------------
  assert.equal(ctx.memory.saveCount(), 1)
  const payload = ctx.memory.calls.save[0]
  assert.equal(payload.scope, 'custom:harvest-inbox')
  assert.equal(payload.kind, 'note')
  assert.equal(payload.importance, 0.5)
  assert.deepEqual(payload.tags, ['harvested', 'pending-review', 'rule:preference', 'origin:remote'])
  assert.equal(ctx.memory.all()[0].id, evidence.written[0].memoryRecordId)

  // ---- watermarks: remote advances, local/shadow untouched --------------
  assert.equal(remoteWatermark(ctx.store, 'session-2c-once').lastSeq, 2)
  assert.deepEqual(ctx.store.listWatermarks('local'), [])
  assert.deepEqual(ctx.store.listWatermarks('shadow'), [])
  assert.equal(evidence.watermarks.localUnchanged, true)
  assert.deepEqual(evidence.watermarks.remote.map((row) => [row.sessionId, row.lastSeq]), [
    ['session-2c-once', 2],
  ])

  // ---- ledger + 2PC -------------------------------------------------------
  const rows = budgetRows(ctx.store)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].lane, 'remote')
  assert.equal(rows[0].status, 'settled')
  assert.equal(rows[0].utc_date, '2026-12-11')
  assert.equal(rows[0].request_id, evidence.outcomes[0].candidateKey)
  const seenRow = ctx.store.getSeenDigestByCandidateKey(evidence.outcomes[0].candidateKey)
  assert.equal(seenRow.status, 'confirmed')
  assert.equal(seenRow.extractor_version, REMOTE_EXTRACTOR_VERSION)
  assert.equal(seenRow.memory_record_id, evidence.written[0].memoryRecordId)
})

test('remote: identity model — dme2c source/candidate keys, one candidate per message', async (t) => {
  const sessionId = 'session-2c-identity'
  const ctx = setupRemote(t, {
    sessions: [buildRemoteSession({ id: sessionId, texts: ['我习惯用 pnpm 安装依赖。'] })],
    script: { text: CANDIDATE_OUTPUT },
  })
  await ctx.runPass()

  const sourceKey = deriveRemoteSourceKey({ sessionId, messageSeq: 2 })
  const candidateKey = deriveRemoteCandidateKey(sourceKey)
  assert.match(sourceKey, /^sha256:[0-9a-f]{64}$/)
  assert.match(candidateKey, /^sha256:[0-9a-f]{64}$/)
  assert.notEqual(sourceKey, candidateKey)
  const row = ctx.store.getSeenDigestByCandidateKey(candidateKey)
  assert.equal(row.source_key, sourceKey)
  // Identity is independent of the body: rewriting the message text keeps the key.
  const rewritten = deriveRemoteCandidateKey(deriveRemoteSourceKey({ sessionId, messageSeq: 2 }))
  assert.equal(rewritten, candidateKey)

  // The writer forces the scope/kind/tags; the model only supplies content/ruleKind.
  assert.equal(ctx.memory.calls.save[0].scope, 'custom:harvest-inbox')
})

test('remote: missing usage chunk settles at the reservation (reserved-fallback)', async (t) => {
  const ctx = setupRemote(t, {
    sessions: [buildRemoteSession({ id: 'session-2c-nousage', texts: ['我偏好把日志放在 logs 目录。'] })],
    script: { text: CANDIDATE_OUTPUT, omitUsage: true },
  })
  const evidence = await ctx.runPass()

  assert.equal(evidence.ok, true)
  assert.equal(evidence.budget.settled.length, 1)
  const settled = evidence.budget.settled[0]
  assert.equal(settled.usageSource, 'reserved-fallback')
  assert.equal(settled.output, 1300)
  assert.equal(settled.input, evidence.budget.reserved[0].reservedInput)
  const row = budgetRows(ctx.store)[0]
  assert.equal(row.status, 'settled')
  assert.equal(row.settled_input, row.reserved_input)
  assert.equal(row.settled_output, 1300)
})

test('remote: stream error — no advance, failure settled, rejected, never retried', async (t) => {
  const sessionId = 'session-2c-error'
  const ctx = setupRemote(t, {
    sessions: [buildRemoteSession({ id: sessionId, texts: ['我习惯用 pnpm 安装依赖。'] })],
    script: { text: CANDIDATE_OUTPUT, throwAfterText: 'E_FAKE_STREAM' },
  })
  const first = await ctx.runPass()

  assert.equal(first.ok, false)
  assert.match(String(first.failure), /^stream-failed/)
  assert.equal(first.remote.calls, 1)
  assert.equal(first.written.length, 0)
  assert.equal(first.outcomes[0].status, 'failure')
  assert.equal(first.budget.settled[0].usageSource, 'failure-fallback')
  assert.equal(first.budget.settled[0].output, 1300)
  assert.equal(ctx.memory.saveCount(), 0)
  assert.equal(remoteWatermark(ctx.store, sessionId), null)
  const rejected = ctx.store.listSeenDigests({ status: 'rejected' })
  assert.equal(rejected.length, 1)
  assert.equal(rejected[0].candidate_key, deriveRemoteCandidateKey(deriveRemoteSourceKey({ sessionId, messageSeq: 2 })))
  assert.ok(first.notes.some((note) => note.startsWith('rejected:')))

  // Second pass: the failed message is skipped as already-seen, no second call.
  const second = await ctx.runPass()
  assert.equal(ctx.llm.callCount(), 1)
  assert.equal(second.remote.calls, 0)
  assert.equal(second.outcomes[0].status, 'already-seen')
  assert.equal(second.outcomes[0].detail, 'status=rejected')
  // The rejected message is a definitive outcome: the lane may move past it now
  // (the first pass itself never advanced it).
  assert.equal(remoteWatermark(ctx.store, sessionId).lastSeq, 2)
})

test('remote: invalid finish reason is a failure (no advance, no write)', async (t) => {
  const ctx = setupRemote(t, {
    sessions: [buildRemoteSession({ id: 'session-2c-finish', texts: ['我习惯用 pnpm 安装依赖。'] })],
    script: { text: CANDIDATE_OUTPUT, finish: 'length' },
  })
  const evidence = await ctx.runPass()

  assert.equal(evidence.ok, false)
  assert.match(String(evidence.failure), /^invalid-finish/)
  assert.equal(evidence.outcomes[0].status, 'failure')
  assert.equal(ctx.memory.saveCount(), 0)
  assert.equal(remoteWatermark(ctx.store, 'session-2c-finish'), null)
})

test('remote: unparsable model output is parse-failed and advances past the message', async (t) => {
  const ctx = setupRemote(t, {
    sessions: [buildRemoteSession({ id: 'session-2c-parse', texts: ['我习惯用 pnpm 安装依赖。'] })],
    script: { text: 'sure! here is the JSON {"candidates":[{"content":"x","ruleKind":"preference"},{"content":"y","ruleKind":"remember"}]}' },
  })
  const evidence = await ctx.runPass()

  assert.equal(evidence.ok, true)
  assert.equal(ctx.memory.saveCount(), 0)
  assert.equal(evidence.outcomes[0].status, 'parse-failed')
  assert.equal(evidence.outcomes[0].detail, 'too-many-candidates')
  assert.equal(evidence.budget.settled[0].usageSource, 'reported')
  // The message was fully processed (budget settled), so the remote lane moves.
  assert.equal(remoteWatermark(ctx.store, 'session-2c-parse').lastSeq, 2)
})

test('remote: no candidate output advances the remote lane after settlement', async (t) => {
  const ctx = setupRemote(t, {
    sessions: [buildRemoteSession({ id: 'session-2c-empty', texts: ['今天天气不错。'] })],
    script: { text: '{"candidates":[]}' },
  })
  const evidence = await ctx.runPass()

  assert.equal(evidence.ok, true)
  assert.equal(evidence.outcomes[0].status, 'no-candidate')
  assert.equal(evidence.budget.settled[0].usageSource, 'reported')
  assert.equal(remoteWatermark(ctx.store, 'session-2c-empty').lastSeq, 2)
  assert.equal(ctx.memory.saveCount(), 0)
})

test('remote: crash-leftover reservation pauses the pass without any call', async (t) => {
  const sessionId = 'session-2c-leftover'
  const ctx = setupRemote(t, {
    sessions: [buildRemoteSession({ id: sessionId, texts: ['我习惯用 pnpm 安装依赖。'] })],
    script: { text: CANDIDATE_OUTPUT },
  })
  const candidateKey = deriveRemoteCandidateKey(deriveRemoteSourceKey({ sessionId, messageSeq: 2 }))
  ctx.store.reserveRemoteBudget({
    requestId: candidateKey,
    utcDate: '2026-12-11',
    inputTokens: 120,
    now: BASE_TIME,
  })

  const evidence = await ctx.runPass()
  assert.equal(evidence.ok, true)
  assert.equal(evidence.remote.calls, 0)
  assert.equal(ctx.llm.callCount(), 0)
  assert.equal(evidence.outcomes.length, 1)
  assert.equal(evidence.outcomes[0].status, 'pending-reservation')
  assert.equal(evidence.outcomes[0].candidateKey, candidateKey)
  assert.ok(evidence.notes.some((note) => note.startsWith('paused:pending-reservation')))
  // The leftover row is untouched (never retried, never refunded).
  assert.equal(ctx.store.getReservedBudget(candidateKey).request_id, candidateKey)
  assert.equal(remoteWatermark(ctx.store, sessionId), null)
  assert.equal(ctx.memory.saveCount(), 0)
})

test('remote: fault hook after reserve exits before the provider call', async (t) => {
  const sessionId = 'session-2c-fault'
  const ctx = setupRemote(t, {
    sessions: [buildRemoteSession({ id: sessionId, texts: ['我习惯用 pnpm 安装依赖。'] })],
    script: { text: CANDIDATE_OUTPUT },
  })
  const fault = {
    mode: REMOTE_FAULT_HOOK,
    armed: true,
    warnings: [],
    at(hook) {
      if (hook === REMOTE_FAULT_HOOK) throw new Error('E_SYNTHETIC_CRASH_AFTER_RESERVE')
    },
  }

  await assert.rejects(ctx.runPass({ fault }), /E_SYNTHETIC_CRASH_AFTER_RESERVE/)
  assert.equal(ctx.llm.callCount(), 0, 'the crash happens before the provider call')
  const rows = budgetRows(ctx.store)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'reserved')
  assert.equal(remoteWatermark(ctx.store, sessionId), null)
  assert.equal(ctx.memory.saveCount(), 0)

  // Recovery pass: paused, no retry.
  const recovered = await ctx.runPass()
  assert.equal(recovered.remote.calls, 0)
  assert.equal(recovered.outcomes[0].status, 'pending-reservation')
  assert.equal(ctx.llm.callCount(), 0)
})

test('remote: state DB unavailable makes zero calls', async (t) => {
  const ctx = setupRemote(t)
  const closed = useStore(t, { allowStage2B: true })
  closed.close()

  const evidence = await ctx.runPass({ store: closed })
  assert.equal(evidence.ok, false)
  assert.match(String(evidence.failure), /^state-db-unavailable/)
  assert.equal(ctx.llm.callCount(), 0)
  assert.equal(ctx.memory.saveCount(), 0)
})

test('remote: revocation aborts an in-flight stream immediately, no write/advance', async (t) => {
  const sessionId = 'session-2c-revoke'
  const ctx = setupRemote(t, {
    sessions: [buildRemoteSession({ id: sessionId, texts: ['我习惯用 pnpm 安装依赖。'] })],
    script: { text: CANDIDATE_OUTPUT, blockUntilAbort: true },
  })

  const startedAt = Date.now()
  const pending = ctx.runPass()
  const timer = setTimeout(() => ctx.hub.revoke('revoked'), 30)
  t.after(() => clearTimeout(timer))
  const evidence = await pending
  const elapsed = Date.now() - startedAt

  assert.ok(elapsed < 2000, `abort must be immediate, took ${elapsed}ms`)
  assert.equal(ctx.llm.callCount(), 1)
  assert.equal(ctx.hub.isRevoked(), true)
  assert.equal(evidence.ok, false)
  assert.match(String(evidence.failure), /^revoked/)
  assert.equal(evidence.outcomes[0].status, 'failure')
  assert.equal(evidence.budget.settled[0].usageSource, 'failure-fallback')
  assert.equal(ctx.memory.saveCount(), 0)
  assert.equal(remoteWatermark(ctx.store, sessionId), null)
  assert.equal(ctx.store.listSeenDigests({ status: 'rejected' }).length, 1)
})

test('remote: daily call cap stops the pass before a second message is attempted', async (t) => {
  const ctx = setupRemote(t, {
    sessions: [
      buildRemoteSession({
        id: 'session-2c-cap',
        texts: ['我习惯用 pnpm 安装依赖。', '记住：发布后检查日志。', '我偏好把日志放 logs 目录。'],
      }),
    ],
    script: { text: CANDIDATE_OUTPUT },
    remote: { dailyCallLimit: 1 },
  })
  const evidence = await ctx.runPass()

  assert.equal(evidence.caps.dailyCalls, 1)
  assert.equal(ctx.llm.callCount(), 1)
  assert.equal(evidence.remote.calls, 1)
  assert.ok(evidence.notes.some((note) => note.startsWith('stop:daily-call-cap')))
  assert.equal(evidence.written.length, 1)
  // Only the consumed message moved the lane; the rest of the window is intact.
  assert.equal(remoteWatermark(ctx.store, 'session-2c-cap').lastSeq, 2)
  assert.equal(ctx.store.listSeenDigests({ status: 'prepared' }).length, 0)
})

test('remote: writer failure marks the candidate orphaned and never advances', async (t) => {
  const sessionId = 'session-2c-writefail'
  const ctx = setupRemote(t, {
    sessions: [buildRemoteSession({ id: sessionId, texts: ['我习惯用 pnpm 安装依赖。'] })],
    script: { text: CANDIDATE_OUTPUT },
  })
  ctx.memory.state.failNextSave = 'E_SYNTHETIC_MEMORY_SAVE'

  const evidence = await ctx.runPass()
  assert.equal(evidence.ok, false)
  assert.match(String(evidence.failure), /^write-failed/)
  assert.equal(evidence.seen.orphaned, 1)
  assert.equal(evidence.seen.confirmed, 0)
  assert.equal(remoteWatermark(ctx.store, sessionId), null)
  assert.equal(ctx.memory.saveCount(), 1)
  // The budget was settled before the write (no refund).
  assert.equal(evidence.budget.settled[0].usageSource, 'reported')
})

test('remote: rejects a non-remote-mode fault value (mode isolation)', () => {
  assert.deepEqual(
    resolveFaultMode({ env: { [FAULT_ENV]: REMOTE_FAULT_HOOK }, config: { mode: 'remote-once' } }),
    { mode: REMOTE_FAULT_HOOK, warning: null },
  )
  assert.equal(
    resolveFaultMode({ env: { [FAULT_ENV]: REMOTE_FAULT_HOOK }, config: { mode: 'harvest-once' } }).mode,
    null,
  )
  assert.match(
    resolveFaultMode({ env: { [FAULT_ENV]: REMOTE_FAULT_HOOK }, config: { mode: 'harvest-once' } }).warning,
    /fault-env-wrong-mode/,
  )
  assert.equal(
    resolveFaultMode({ env: { [FAULT_ENV]: 'after-write' }, config: { mode: 'remote-once' } }).mode,
    null,
  )

  // The env hook really exits with code 9, and only at the remote hook.
  const exits = []
  const injector = createFaultInjector({
    env: { [FAULT_ENV]: REMOTE_FAULT_HOOK },
    config: { mode: 'remote-once' },
    exit: (code) => exits.push(code),
  })
  assert.equal(injector.armed, true)
  assert.equal(injector.mode, REMOTE_FAULT_HOOK)
  injector.at('after-prepared')
  injector.at('after-write')
  assert.deepEqual(exits, [])
  injector.at(REMOTE_FAULT_HOOK)
  assert.deepEqual(exits, [FAULT_EXIT_CODE])
})

test('remote: prompt builder is deterministic and the parser is strict', () => {
  const prompt = buildPrompt('我习惯用 pnpm 安装依赖。')
  assert.equal(prompt, buildPrompt('我习惯用 pnpm 安装依赖。'))
  assert.match(prompt, /At most ONE candidate/)
  assert.match(prompt, /<<<\n我习惯用 pnpm 安装依赖。\n>>>/)

  const valid = parseCandidateOutput('prefix {"candidates":[{"content":" 记住：发布前备份。 ","ruleKind":"REMEMBER"}]} suffix')
  assert.equal(valid.ok, true)
  assert.deepEqual(valid.candidates, [{ content: '记住：发布前备份。', ruleKind: 'remember' }])

  const empty = parseCandidateOutput('{"candidates":[]}')
  assert.deepEqual(empty, { ok: true, candidates: [] })

  // Braces inside strings must not confuse the balanced-object scanner.
  const nested = parseCandidateOutput('{"candidates":[{"content":"a {b} c","ruleKind":"decision"}]}')
  assert.equal(nested.ok, true)
  assert.equal(nested.candidates[0].content, 'a {b} c')

  const invalid = [
    ['', 'empty-output'],
    ['no json here', 'no-json'],
    ['{not json}', 'json-parse-failed'],
    ['{"candidates":"nope"}', 'invalid-shape'],
    ['[]', 'no-json'],
    ['{"candidates":[{"content":"a","ruleKind":"preference"},{"content":"b","ruleKind":"remember"}]}', 'too-many-candidates'],
    ['{"candidates":[{"content":"","ruleKind":"preference"}]}', 'invalid-content'],
    [`{"candidates":[{"content":"${'x'.repeat(481)}","ruleKind":"preference"}]}`, 'invalid-content'],
    ['{"candidates":[{"content":"a","ruleKind":"summary"}]}', 'invalid-rule-kind'],
  ]
  for (const [output, reason] of invalid) {
    const result = parseCandidateOutput(output)
    assert.equal(result.ok, false, `expected failure for: ${output.slice(0, 40)}`)
    assert.equal(result.reason, reason, `reason for: ${output.slice(0, 40)}`)
  }
})

test('remote: writer accepts origin:remote but rejects any other origin', () => {
  const writer = createCandidateWriter({ memory: createFakeMemory() })
  const payload = writer.validateCandidate({ content: '记住：发布前先备份。', origin: 'remote' })
  assert.deepEqual(payload.tags, ['harvested', 'pending-review', 'origin:remote'])
  assert.throws(
    () => writer.validateCandidate({ content: '记住：发布前先备份。', origin: 'local' }),
    (error) => error && error.code === 'INVALID_ORIGIN',
  )
  assert.throws(
    () => writer.validateCandidate({ content: '记住：发布前先备份。', origin: 'production' }),
    (error) => error && error.code === 'INVALID_ORIGIN',
  )
})

test('remote: prepared-race during write is reported instead of retried', async (t) => {
  const sessionId = 'session-2c-race'
  const ctx = setupRemote(t, {
    sessions: [buildRemoteSession({ id: sessionId, texts: ['我习惯用 pnpm 安装依赖。'] })],
    script: { text: CANDIDATE_OUTPUT },
  })
  const candidateKey = deriveRemoteCandidateKey(deriveRemoteSourceKey({ sessionId, messageSeq: 2 }))
  // Simulate a concurrent writer leaving a prepared row for the same identity.
  ctx.store.insertPreparedCandidate({
    candidateKey,
    sourceKey: deriveRemoteSourceKey({ sessionId, messageSeq: 2 }),
    contentDigest: contentDigestOf('我习惯用 pnpm 安装依赖'),
    extractorVersion: REMOTE_EXTRACTOR_VERSION,
    now: BASE_TIME,
  })
  const evidence = await ctx.runPass()

  // already-seen short-circuits before any call/reservation.
  assert.equal(ctx.llm.callCount(), 0)
  assert.equal(evidence.outcomes[0].status, 'already-seen')
  assert.equal(evidence.seen.prepared, 1)
  assert.equal(remoteWatermark(ctx.store, sessionId), null)
  assert.ok(evidence.notes.some((note) => note.startsWith('session-paused:')))
})

test('remote: blocked-redaction is a definitive outcome (lane advances past it)', async (t) => {
  const sessionId = 'session-2c-blocked-advance'
  const secret = `ghp_${'abcdefghijklmnopqrstuvwx'}` // ghp_ + 24 chars
  const ctx = setupRemote(t, {
    sessions: [buildRemoteSession({ id: sessionId, texts: [`token ${secret}`, '我习惯用 pnpm 安装依赖。'] })],
    script: { text: CANDIDATE_OUTPUT },
  })
  const evidence = await ctx.runPass()

  assert.equal(evidence.redaction.blocked, 1)
  // The second (clean) message still gets processed exactly once.
  assert.equal(ctx.llm.callCount(), 1)
  assert.deepEqual(
    evidence.outcomes.map((outcome) => outcome.status),
    ['blocked-redaction', 'written'],
  )
  // Fixture seqs: turn/start=1, message=2, message=3, turn/end=4.
  assert.equal(remoteWatermark(ctx.store, sessionId).lastSeq, 3)
})

test('remote: caps config can only lower D6 (config clamp + evidence)', async (t) => {
  const normalized = normalizeConfig({
    mode: 'remote-once',
    remote: {
      enabled: true,
      authorized: true,
      provider: PROVIDER,
      model: MODEL,
      dailyCallLimit: 9,
      perCallInputTokenLimit: 99999,
      concurrency: 5,
    },
  })
  assert.equal(normalized.config.remote.dailyCallLimit, 3)
  assert.equal(normalized.config.remote.perCallInputTokenLimit, 8000)
  assert.equal(normalized.config.remote.concurrency, 1)
  assert.ok(normalized.warnings.some((warning) => warning.startsWith('config:remote-clamped-dailyCallLimit')))

  const ctx = setupRemote(t)
  const evidence = await ctx.runPass({ config: normalized.config })
  assert.deepEqual(evidence.caps, {
    dailyCalls: 3,
    dailyInputTokens: 24000,
    dailyOutputTokens: 4000,
    perCallInputTokens: 8000,
    perCallOutputTokens: 1300,
    concurrency: 1,
  })
  assert.deepEqual(evidence.remote.provider, PROVIDER)
  // D6 caps still hold the line: at most 3 calls for the fixture.
  assert.ok(ctx.llm.callCount() <= 3)
})

test('remote: missing memory service fails closed before any call', async (t) => {
  const ctx = setupRemote(t)
  const evidence = await ctx.runPass({ memory: null })

  assert.equal(evidence.ok, false)
  assert.equal(evidence.failure, 'memory-unavailable')
  assert.equal(ctx.llm.callCount(), 0)
})

test('remote: plugin — remote-once mode wires evidence, listener and revocation hook', async (t) => {
  const clock = createFakeClock(BASE_TIME)
  const sessions = [buildRemoteSession({ id: 'session-2c-plugin', texts: ['我习惯用 pnpm 安装依赖。'] })]
  const { apply, REVOKE_EVENT, REVOKE_AFTER_MS_ENV } = await import('../src/plugin.mjs')
  const { waitFor } = await import('./fixtures/synthetic-sessions.mjs')

  function makePluginWorld(options = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dme-harvester-2c-plugin-'))
    const services = {
      sessionQuery: createFakeSessionQuery(options.sessions ?? sessions),
      agents: { list: () => [] },
      memory: createFakeMemory({ now: clock.now }),
      llm: createFakeLlm({ providers: [PROVIDER], script: options.script ?? { text: CANDIDATE_OUTPUT } }),
    }
    const listeners = new Map()
    const ctx = {
      on(eventName, handler) {
        const list = listeners.get(eventName) ?? []
        list.push(handler)
        listeners.set(eventName, list)
        return () => {}
      },
      get(name) {
        return services[name]
      },
      emit(eventName, ...args) {
        for (const handler of [...(listeners.get(eventName) ?? [])]) handler(...args)
      },
      listenerCount(eventName) {
        return (listeners.get(eventName) ?? []).length
      },
    }
    const evidenceFile = path.join(dir, 'evidence.json')
    const config = {
      mode: 'remote-once',
      dbPath: path.join(dir, 'state.sqlite3'),
      evidenceFile,
      sessionIdleMs: SESSION_IDLE_MS,
      scanLimit: 10,
      remote: {
        enabled: true,
        authorized: true,
        provider: PROVIDER,
        model: MODEL,
        providerWaitMs: 0,
        timeoutMs: 5000,
      },
    }
    t.after(() => {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
      } catch {
        /* best effort */
      }
    })
    return { ctx, services, evidenceFile, config }
  }

  // ---- 1. a normal pass writes the evidence file ------------------------
  const world = makePluginWorld()
  apply(world.ctx, world.config)
  assert.equal(world.ctx.listenerCount(REVOKE_EVENT), 1, 'the revoke listener must be registered')
  await waitFor(() => fs.existsSync(world.evidenceFile), { timeoutMs: 5000 })
  const evidence = JSON.parse(fs.readFileSync(world.evidenceFile, 'utf8'))
  assert.equal(evidence.ok, true)
  assert.equal(evidence.mode, 'remote-once')
  assert.equal(evidence.remote.calls, 1)
  assert.equal(evidence.written.length, 1)
  assert.equal(world.services.llm.callCount(), 1)
  assert.equal(world.services.memory.saveCount(), 1)

  // ---- 2. the documented test hook revokes through the real event path --
  const revokeWorld = makePluginWorld({ script: { text: CANDIDATE_OUTPUT, blockUntilAbort: true } })
  process.env[REVOKE_AFTER_MS_ENV] = '60'
  t.after(() => {
    delete process.env[REVOKE_AFTER_MS_ENV]
  })
  apply(revokeWorld.ctx, revokeWorld.config)
  await waitFor(() => fs.existsSync(revokeWorld.evidenceFile), { timeoutMs: 5000 })
  const revoked = JSON.parse(fs.readFileSync(revokeWorld.evidenceFile, 'utf8'))
  assert.equal(revoked.ok, false)
  assert.match(String(revoked.failure), /^revoked/)
  assert.equal(revokeWorld.services.llm.callCount(), 1)
  assert.equal(revokeWorld.services.memory.saveCount(), 0)
  // The hook was armed and delivered through the plugin event path (the abort
  // itself is proven by failure='revoked' while the stream was held open).
  assert.ok(
    revoked.notes.some((note) => note.startsWith('test-hook:DME_HARVESTER_REVOKE_AFTER_MS')),
    `expected the revoke hook note, got ${JSON.stringify(revoked.notes)}`,
  )
})

test('remote: maxTokens is clamped to the per-call output reservation', async (t) => {
  const ctx = setupRemote(t, {
    sessions: [buildRemoteSession({ id: 'session-2c-maxtokens', texts: ['我习惯用 pnpm 安装依赖。'] })],
    script: { text: '{"candidates":[]}' },
    remote: { perCallOutputTokenLimit: 300 },
  })
  const evidence = await ctx.runPass()

  assert.equal(evidence.caps.perCallOutputTokens, 300)
  assert.equal(ctx.llm.lastOptions().maxTokens, 300, 'maxTokens can never exceed the reserved output cap')
  assert.equal(evidence.budget.reserved[0].reservedOutput, 300)
})

test('remote: remote-watermark advancement rejects local/shadow lanes', (t) => {
  const ctx = setupRemote(t)
  assert.throws(
    () => ctx.store.advanceRemoteWatermark({ lane: 'local', sessionId: 's', lastSeq: 1 }),
    (error) => error && error.code === ERROR_CODES.LANE_NOT_AUTHORIZED_IN_STAGE_2C,
  )
  assert.throws(
    () => ctx.store.advanceRemoteWatermark({ lane: 'shadow', sessionId: 's', lastSeq: 1 }),
    (error) => error && error.code === ERROR_CODES.LANE_NOT_AUTHORIZED_IN_STAGE_2C,
  )
  assert.throws(
    () => ctx.store.advanceLocalWatermark({ lane: 'remote', sessionId: 's', lastSeq: 1 }),
    (error) => error && error.code === ERROR_CODES.LANE_NOT_AUTHORIZED_IN_STAGE_2B,
  )
})

test('remote: normalizeUsage requires both sides and ignores zero aliases', () => {
  assert.equal(normalizeUsage({ outputTokens: 8 }), null)
  assert.equal(normalizeUsage({ inputTokens: 8 }), null)
  assert.deepEqual(normalizeUsage({ inputTokens: 0, promptTokens: 100, outputTokens: 5 }), { input: 100, output: 5 })
  assert.deepEqual(normalizeUsage({ input_tokens: 12, completion_tokens: 4 }), { input: 12, output: 4 })
  assert.equal(normalizeUsage(null), null)
})

test('remote: one-sided usage settles at the reservation, never at zero for the missing side', async (t) => {
  const ctx = setupRemote(t, {
    sessions: [buildRemoteSession({ id: 'session-2c-one-sided', texts: ['我习惯用 pnpm 安装依赖。'] })],
    script: { text: CANDIDATE_OUTPUT, usage: { outputTokens: 8 } },
  })
  const evidence = await ctx.runPass()
  assert.equal(evidence.ok, true)
  assert.equal(ctx.llm.callCount(), 1)
  assert.equal(evidence.budget.settled[0].usageSource, 'reserved-fallback')
  assert.ok(evidence.budget.settled[0].input > 8)
})

test('remote: missing finish and tool-calls finish are invalid (fail closed, no write)', async (t) => {
  for (const finish of [null, 'tool-calls']) {
    const ctx = setupRemote(t, {
      sessions: [buildRemoteSession({ id: 'session-2c-strict-finish', texts: ['我习惯用 pnpm 安装依赖。'] })],
      script: { text: CANDIDATE_OUTPUT, finish },
    })
    const evidence = await ctx.runPass()
    assert.equal(evidence.ok, false, 'finish=' + String(finish))
    assert.match(String(evidence.failure), /^invalid-finish/)
    assert.equal(ctx.memory.saveCount(), 0)
    assert.equal(remoteWatermark(ctx.store, 'session-2c-strict-finish'), null)
  }
})

test('remote: settled ledger without a seen_digest does not retry or stall forever', async (t) => {
  const sessionId = 'session-2c-settled-ledger'
  const ctx = setupRemote(t, {
    sessions: [buildRemoteSession({ id: sessionId, texts: ['我习惯用 pnpm 安装依赖。'] })],
    script: { text: CANDIDATE_OUTPUT },
  })
  const candidateKey = deriveRemoteCandidateKey(deriveRemoteSourceKey({ sessionId, messageSeq: 2 }))
  ctx.store.reserveRemoteBudget({
    requestId: candidateKey,
    utcDate: '2026-12-11',
    inputTokens: 120,
    now: BASE_TIME,
  })
  ctx.store.settleRemoteBudget({
    requestId: candidateKey,
    settledInput: 120,
    settledOutput: 1300,
    usageSource: 'reported',
    now: BASE_TIME,
  })
  const evidence = await ctx.runPass()
  assert.equal(evidence.ok, true)
  assert.equal(ctx.llm.callCount(), 0)
  assert.equal(evidence.outcomes[0].status, 'already-seen')
  assert.equal(evidence.outcomes[0].detail, 'budget-settled-without-seen')
  assert.equal(remoteWatermark(ctx.store, sessionId).lastSeq, 2)
  assert.ok(evidence.notes.some((note) => note.startsWith('already-settled-budget:')))
})

test('remote: empty trailing window advances to session tail, then the session is stable', async (t) => {
  const sessionId = 'session-2c-tail'
  const ctx = setupRemote(t, {
    sessions: [buildRemoteSession({ id: sessionId, texts: ['我习惯用 pnpm 安装依赖。'] })],
    script: { text: CANDIDATE_OUTPUT },
  })
  const first = await ctx.runPass()
  assert.equal(first.written.length, 1)
  assert.equal(remoteWatermark(ctx.store, sessionId).lastSeq, 2)
  const second = await ctx.runPass()
  assert.equal(ctx.llm.callCount(), 1)
  assert.equal(remoteWatermark(ctx.store, sessionId).lastSeq, 3)
  assert.ok(second.notes.some((note) => note.startsWith('session-empty-window:')))
  const third = await ctx.runPass()
  assert.equal(ctx.llm.callCount(), 1)
  assert.ok(third.notes.some((note) => note.startsWith('session-stable:')))
})

test('remote: stable sessions under scanLimit=1 do not starve new work', async (t) => {
  const ctx = setupRemote(t, {
    sessions: [
      buildRemoteSession({ id: 'session-2c-starve-a', texts: ['我习惯用 pnpm 安装依赖。'] }),
      buildRemoteSession({ id: 'session-2c-starve-b', texts: ['记住：发布后检查日志。'] }),
    ],
    configOverrides: { scanLimit: 1 },
    script: { text: CANDIDATE_OUTPUT },
  })
  for (let pass = 0; pass < 3; pass += 1) await ctx.runPass()
  assert.equal(ctx.llm.callCount(), 2)
  assert.equal(ctx.memory.saveCount(), 2)
})

test('remote: budget day is recomputed at reservation time across UTC midnight', async (t) => {
  const beforeMidnight = Date.parse('2026-12-11T23:59:59.500Z')
  const ctx = setupRemote(t, {
    now: beforeMidnight,
    sessions: [buildRemoteSession({ id: 'session-2c-midnight', texts: ['我习惯用 pnpm 安装依赖。', '记住：发布后检查日志。'] })],
    remote: { dailyCallLimit: 1 },
    script: { text: CANDIDATE_OUTPUT },
  })
  let moved = false
  const evidence = await ctx.runPass({
    onOptions: () => {
      if (!moved) {
        moved = true
        ctx.clock.set(Date.parse('2026-12-12T00:00:00.500Z'))
      }
    },
  })
  assert.equal(evidence.ok, true)
  assert.equal(ctx.llm.callCount(), 2)
  assert.deepEqual(
    budgetRows(ctx.store).map((row) => row.utc_date),
    ['2026-12-11', '2026-12-12'],
  )
})

test('remote: invalid or zero limit config warns and clamps to the floor (never hard cap)', () => {
  const normalized = normalizeConfig({
    mode: 'remote-once',
    remote: {
      enabled: true,
      authorized: true,
      provider: 'p',
      model: 'm',
      dailyCallLimit: 0,
      dailyInputTokenLimit: 'abc',
    },
  })
  assert.equal(normalized.config.remote.dailyCallLimit, 1)
  assert.equal(normalized.config.remote.dailyInputTokenLimit, 24000)
  assert.ok(normalized.warnings.some((warning) => warning.includes('remote-floor-dailyCallLimit')))
  assert.ok(normalized.warnings.some((warning) => warning.includes('remote-invalid-dailyInputTokenLimit')))
})
