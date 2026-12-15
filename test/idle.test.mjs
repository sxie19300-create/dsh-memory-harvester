/**
 * idle.test.mjs — idle gate state machine with a fake clock and fake event bus.
 * No DSH host, no network, no model; timers are real but tiny/unref'd.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  ERROR_CODES,
} from '../src/host/contract.mjs'
import {
  createEvidenceLog,
  createIdleTracker,
  sleep,
} from '../src/idle/tracker.mjs'
import {
  createFakeAgents,
  createFakeBus,
  createFakeClock,
  waitFor,
} from './fixtures/synthetic-sessions.mjs'

const IDLE_MS = 120000

function fakeSessionQuery() {
  return {
    async listSessions() {
      return []
    },
    async readSession() {
      return { session: { id: 's' }, inheritedEventCount: 0, events: [] }
    },
  }
}

function makeTracker(t, options = {}) {
  const bus = options.bus ?? createFakeBus()
  const ctx = {
    on: bus.on,
    sessionQuery: options.sessionQuery === null ? undefined : (options.sessionQuery ?? fakeSessionQuery()),
    agents: options.agents === undefined ? createFakeAgents([]) : options.agents,
  }
  const tracker = createIdleTracker({
    ctx,
    config: { idleMs: options.idleMs ?? IDLE_MS },
    now: options.now,
    evidenceLog: options.evidenceLog,
  })
  t.after(() => tracker.dispose())
  return { tracker, bus, ctx }
}

function codeOf(expected) {
  return (error) => {
    assert.equal(error && error.code, expected, `expected code ${expected}, got ${error && error.code}`)
    return true
  }
}

test('idle: tracker is unavailable without the agents service', async (t) => {
  const bus = createFakeBus()
  const bare = createIdleTracker({
    ctx: { on: bus.on, sessionQuery: fakeSessionQuery() },
    config: { idleMs: IDLE_MS },
    now: createFakeClock(0).now,
  })
  t.after(() => bare.dispose())

  assert.equal(bare.available, false)
  assert.equal(bare.state, 'unavailable')
  const snapshot = bare.snapshot()
  assert.equal(snapshot.state, 'unavailable')
  assert.equal(snapshot.canStart, false)
  assert.ok(snapshot.reliability.reasons.includes('agents-missing'))
  await assert.rejects(() => bare.runWhenIdle(async () => {}), codeOf(ERROR_CODES.TRACKER_UNAVAILABLE))
  assert.ok(bare.evidenceLog.kinds().includes('skip'))
})

test('idle: tracker is unavailable without sessionQuery', async (t) => {
  const { tracker } = makeTracker(t, { sessionQuery: null })
  assert.equal(tracker.available, false)
  assert.equal(tracker.snapshot().state, 'unavailable')
  assert.ok(tracker.snapshot().reliability.reasons.includes('sessionQuery-missing'))
})

test('idle: agents.list() failure keeps the tracker unavailable (no guessing)', async (t) => {
  const bus = createFakeBus()
  const tracker = createIdleTracker({
    ctx: {
      on: bus.on,
      sessionQuery: fakeSessionQuery(),
      agents: {
        list() {
          throw new Error('E_AGENTS_LIST_BOOM')
        },
      },
    },
    config: { idleMs: IDLE_MS },
    now: createFakeClock(0).now,
  })
  t.after(() => tracker.dispose())
  assert.equal(tracker.available, false)
  assert.equal(tracker.snapshot().reliability.agentsListError, 'E_AGENTS_LIST_BOOM')
})

test('idle: quiet window — 119s does not start, 120s does', (t) => {
  const clock = createFakeClock(0)
  const { tracker } = makeTracker(t, { now: clock.now })

  clock.advance(119000)
  let snapshot = tracker.check()
  assert.equal(snapshot.state, 'waiting')
  assert.equal(snapshot.canStart, false)

  clock.advance(1000)
  snapshot = tracker.check()
  assert.equal(snapshot.state, 'idle-ready')
  assert.equal(snapshot.canStart, true)
  assert.equal(snapshot.lastInteractionAt, 0)
  assert.equal(snapshot.idleMs, IDLE_MS)
  assert.deepEqual(snapshot.busyAgents, [])
  assert.deepEqual(snapshot.pendingApprovals, [])
})

test('idle: interaction while waiting restarts the quiet window', (t) => {
  const clock = createFakeClock(0)
  const { tracker, bus } = makeTracker(t, { now: clock.now })

  clock.advance(60000)
  assert.equal(tracker.check().canStart, false)

  // interaction at t=60s restarts the window from t=60s
  bus.emit('session/event', { id: 's1' }, { type: 'turn/start', seq: 1, data: { turn: 1 } })
  clock.advance(60000) // t=120s, only 60s since interaction
  assert.equal(tracker.check().canStart, false)
  assert.equal(tracker.snapshot().state, 'waiting')
  assert.equal(tracker.snapshot().lastInteractionAt, 60000)

  clock.advance(60000) // t=180s -> 120s quiet
  assert.equal(tracker.check().canStart, true)
  assert.equal(tracker.snapshot().state, 'idle-ready')
  assert.ok(tracker.evidenceLog.kinds().includes('interaction'))
})

test('idle: pending approval blocks the gate until decided', (t) => {
  const clock = createFakeClock(0)
  const { tracker, bus } = makeTracker(t, { now: clock.now })

  bus.emit('session/event', { id: 's1' }, { type: 'approval/asked', seq: 1, data: { id: 'appr-1' } })
  clock.advance(10 * IDLE_MS)
  let snapshot = tracker.check()
  assert.equal(snapshot.state, 'busy')
  assert.equal(snapshot.canStart, false)
  assert.deepEqual(snapshot.pendingApprovals, ['appr-1'])

  bus.emit('session/event', { id: 's1' }, { type: 'approval/decided', seq: 2, data: { id: 'appr-1' } })
  clock.advance(IDLE_MS)
  snapshot = tracker.check()
  assert.deepEqual(snapshot.pendingApprovals, [])
  assert.equal(snapshot.canStart, true)
})

test('idle: busy agent from agents.list() blocks, agent/status idle releases', (t) => {
  const clock = createFakeClock(0)
  const agents = createFakeAgents([{ id: 'agent-1', status: 'running' }])
  const { tracker, bus } = makeTracker(t, { now: clock.now, agents })

  let snapshot = tracker.check()
  assert.equal(snapshot.state, 'busy')
  assert.deepEqual(snapshot.busyAgents, ['agent-1'])
  assert.equal(snapshot.canStart, false)

  bus.emit('agent/status', { status: 'idle', agent: { id: 'agent-1', status: 'idle' } })
  clock.advance(IDLE_MS)
  snapshot = tracker.check()
  assert.deepEqual(snapshot.busyAgents, [])
  assert.equal(snapshot.canStart, true)
})

test('idle: task only starts once the gate opens (busy agent case)', async (t) => {
  const clock = createFakeClock(0)
  const agents = createFakeAgents([{ id: 'agent-1', status: 'running' }])
  const { tracker, bus } = makeTracker(t, { now: clock.now, agents })

  let started = 0
  const task = tracker.runWhenIdle(async () => {
    started += 1
    return 'done'
  })
  clock.advance(10 * IDLE_MS)
  tracker.check()
  assert.equal(started, 0)
  assert.equal(tracker.stats.starts, 0)

  bus.emit('agent/status', { status: 'idle', agent: { id: 'agent-1', status: 'idle' } })
  clock.advance(IDLE_MS)
  tracker.check()
  assert.equal(await task, 'done')
  assert.equal(started, 1)
  assert.equal(tracker.stats.starts, 1)
  assert.ok(tracker.evidenceLog.kinds().includes('finish'))
})

test('idle: interaction during a task aborts it via AbortSignal', async (t) => {
  const bus = createFakeBus()
  const tracker = createIdleTracker({
    ctx: { on: bus.on, sessionQuery: fakeSessionQuery(), agents: createFakeAgents([]) },
    config: { idleMs: 10 },
    now: () => Date.now(),
  })
  t.after(() => tracker.dispose())

  let seenSignal = null
  const task = tracker.runWhenIdle(async ({ signal }) => {
    seenSignal = signal
    await sleep(5000, { signal })
    return 'should-not-finish'
  })

  await waitFor(() => tracker.state === 'task-running')
  assert.ok(seenSignal, 'task must receive an AbortSignal')
  assert.equal(seenSignal.aborted, false)

  bus.emit('session/event', { id: 's1' }, { type: 'user/message', seq: 1, data: {} })
  await assert.rejects(task, (error) => {
    assert.equal(error.name, 'AbortError')
    assert.equal(error.code, ERROR_CODES.TASK_ABORTED)
    return true
  })
  assert.equal(seenSignal.aborted, true)
  assert.equal(seenSignal.reason, 'interaction')
  assert.equal(tracker.stats.aborts, 1)

  const kinds = tracker.evidenceLog.kinds()
  assert.ok(kinds.includes('start'))
  assert.ok(kinds.includes('abort'))
  assert.ok(kinds.indexOf('start') < kinds.indexOf('abort'))
  assert.equal(tracker.snapshot().state, 'aborted')
})

test('idle: normal task completion logs start + finish', async (t) => {
  const bus = createFakeBus()
  const tracker = createIdleTracker({
    ctx: { on: bus.on, sessionQuery: fakeSessionQuery(), agents: createFakeAgents([]) },
    config: { idleMs: 10 },
    now: () => Date.now(),
  })
  t.after(() => tracker.dispose())

  const result = await tracker.runWhenIdle(async ({ signal }) => {
    assert.equal(signal.aborted, false)
    return 42
  })
  assert.equal(result, 42)
  const kinds = tracker.evidenceLog.kinds()
  assert.ok(kinds.includes('start'))
  assert.ok(kinds.includes('finish'))
  assert.equal(tracker.stats.starts, 1)
  assert.equal(tracker.stats.aborts, 0)
})

test('idle: session lifecycle events and reliability counters are tracked', (t) => {
  const clock = createFakeClock(0)
  const { tracker, bus } = makeTracker(t, { now: clock.now })

  bus.emit('session/created', { id: 'session-a' })
  bus.emit('session/created', { header: { id: 'session-b' } })
  assert.equal(tracker.snapshot().reliability.liveSessions, 2)

  bus.emit('session/disposed', { id: 'session-a' })
  assert.equal(tracker.snapshot().reliability.liveSessions, 1)
  assert.ok(tracker.snapshot().reliability.observedSessionEvents >= 0)

  bus.emit('agent/status', { status: 'running', agent: { id: 'agent-x', status: 'running' } })
  assert.deepEqual(tracker.snapshot().busyAgents, ['agent-x'])
  bus.emit('agent/disposed', { agent: { id: 'agent-x' } })
  assert.deepEqual(tracker.snapshot().busyAgents, [])
  assert.ok(tracker.snapshot().reliability.observedAgentStatusEvents >= 1)
})

test('idle: snapshot exposes the documented fields', (t) => {
  const { tracker } = makeTracker(t)
  const snapshot = tracker.snapshot()
  for (const key of ['state', 'lastInteractionAt', 'busyAgents', 'pendingApprovals', 'idleMs', 'canStart', 'reliability']) {
    assert.ok(Object.prototype.hasOwnProperty.call(snapshot, key), `missing snapshot field ${key}`)
  }
  assert.equal(typeof snapshot.canStart, 'boolean')
  assert.equal(typeof snapshot.reliability.sessionQuery, 'boolean')
  assert.equal(typeof snapshot.reliability.agents, 'string')
})

test('idle: evidence log flushes to JSON with §7 idle-watch fields', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dme-harvester-idle-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const clock = createFakeClock(0)
  const { tracker } = makeTracker(t, { now: clock.now })

  const file = path.join(dir, 'idle-evidence.json')
  const written = tracker.flush(file)
  assert.equal(written, file)
  const evidence = JSON.parse(fs.readFileSync(file, 'utf8'))

  for (const key of ['ok', 'mode', 'at', 'plugin', 'version', 'events', 'final', 'stats', 'notes']) {
    assert.ok(Object.prototype.hasOwnProperty.call(evidence, key), `missing evidence field ${key}`)
  }
  assert.equal(evidence.mode, 'idle-watch')
  assert.equal(evidence.plugin, 'dme-harvester')
  assert.equal(evidence.version, '0.1.0')
  assert.equal(evidence.ok, true)
  assert.equal(evidence.final.state, 'waiting')
  assert.equal(evidence.final.canStart, false)
  assert.deepEqual(evidence.stats, { starts: 0, aborts: 0, interactions: 0, events: 0 })
  assert.ok(Array.isArray(evidence.events))
  for (const entry of evidence.events) {
    for (const key of ['at', 'kind', 'state', 'detail']) {
      assert.ok(Object.prototype.hasOwnProperty.call(entry, key), `missing event field ${key}`)
    }
    assert.ok(['state', 'interaction', 'start', 'abort', 'finish', 'skip'].includes(entry.kind))
  }
})

test('idle: dispose clears timers/listeners and rejects pending work', async (t) => {
  const bus = createFakeBus()
  const tracker = createIdleTracker({
    ctx: { on: bus.on, sessionQuery: fakeSessionQuery(), agents: createFakeAgents([]) },
    config: { idleMs: 600000 },
    now: () => Date.now(),
  })
  assert.equal(bus.listenerCount('session/event'), 1)
  assert.equal(bus.listenerCount('agent/status'), 1)

  const pending = tracker.runWhenIdle(async () => 'never')
  tracker.dispose()
  await assert.rejects(pending, codeOf(ERROR_CODES.TRACKER_STOPPED))
  assert.equal(bus.listenerCount('session/event'), 0)
  assert.equal(bus.listenerCount('agent/status'), 0)
  await assert.rejects(() => tracker.runWhenIdle(async () => 'never'), codeOf(ERROR_CODES.TRACKER_STOPPED))
  tracker.dispose() // idempotent
})

test('idle: custom evidence log is used when provided', (t) => {
  const log = createEvidenceLog({ limit: 10, now: () => 0 })
  const { tracker, bus } = makeTracker(t, { evidenceLog: log, now: createFakeClock(0).now })
  bus.emit('session/event', { id: 's1' }, { type: 'turn/start', seq: 1, data: { turn: 1 } })
  assert.ok(log.size() > 0)
  assert.equal(tracker.evidenceLog, log)
  assert.equal(log.snapshot()[0].at, new Date(0).toISOString())
})

test('idle: async agents.list() stays unavailable until resolved and never starts on rejection', async (t) => {
  const bus = createFakeBus()
  let rejectList
  const tracker = createIdleTracker({
    ctx: {
      on: bus.on,
      sessionQuery: fakeSessionQuery(),
      agents: {
        list() {
          return new Promise((_resolve, reject) => {
            rejectList = reject
          })
        },
      },
    },
    config: { idleMs: IDLE_MS },
    now: createFakeClock(0).now,
  })
  t.after(() => tracker.dispose())
  assert.equal(tracker.available, false)
  assert.equal(tracker.state, 'unavailable')
  assert.ok(tracker.snapshot().reliability.reasons.includes('agents-list-pending'))
  await assert.rejects(() => tracker.runWhenIdle(async () => {}), codeOf(ERROR_CODES.TRACKER_UNAVAILABLE))
  rejectList(new Error('E_ASYNC_AGENTS'))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(tracker.available, false)
  assert.equal(tracker.state, 'unavailable')
  assert.equal(tracker.snapshot().reliability.agentsListError, 'E_ASYNC_AGENTS')
  assert.equal(tracker.snapshot().canStart, false)
})

test('idle: async agents.list() success becomes available and reports running agents', async (t) => {
  const bus = createFakeBus()
  let resolveList
  const tracker = createIdleTracker({
    ctx: {
      on: bus.on,
      sessionQuery: fakeSessionQuery(),
      agents: {
        list() {
          return new Promise((resolve) => {
            resolveList = resolve
          })
        },
      },
    },
    config: { idleMs: IDLE_MS },
    now: () => 0,
  })
  t.after(() => tracker.dispose())
  assert.equal(tracker.available, false)
  resolveList([{ id: 'agent-running', status: 'running' }])
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(tracker.available, true)
  assert.deepEqual(tracker.snapshot().busyAgents, ['agent-running'])
  assert.equal(tracker.snapshot().state, 'busy')
})

test('idle: evidence ring buffer keeps chronological order at capacity', () => {
  const log = createEvidenceLog({ limit: 3 })
  for (let i = 0; i < 6; i += 1) log.push('event', 's', String(i))
  assert.equal(log.size(), 3)
  assert.deepEqual(log.snapshot().map((entry) => entry.detail), ['3', '4', '5'])
  assert.deepEqual(log.kinds(), ['event', 'event', 'event'])
  log.clear()
  assert.equal(log.size(), 0)
  assert.deepEqual(log.snapshot(), [])
})

test('idle: recordEvidence=false records nothing (off/one-shot modes)', (t) => {
  const bus = createFakeBus()
  const quiet = createIdleTracker({
    ctx: { on: bus.on, sessionQuery: fakeSessionQuery(), agents: createFakeAgents([]) },
    config: { idleMs: IDLE_MS },
    now: () => 0,
    recordEvidence: false,
  })
  t.after(() => quiet.dispose())
  bus.emit('session/event', { id: 's1' }, { type: 'turn/start', seq: 1, data: {} })
  quiet.check()
  assert.equal(quiet.evidenceLog.size(), 0)
})

test('idle: session disposal clears its pending approvals (no permanent busy)', (t) => {
  const clock = createFakeClock(0)
  const { tracker, bus } = makeTracker(t, { now: clock.now })
  bus.emit('session/event', { id: 's-approval' }, { type: 'approval/asked', seq: 1, data: { id: 'appr-orphan' } })
  assert.deepEqual(tracker.snapshot().pendingApprovals, ['appr-orphan'])
  bus.emit('session/disposed', { id: 's-approval' })
  clock.advance(IDLE_MS + 1)
  const snapshot = tracker.check()
  assert.deepEqual(snapshot.pendingApprovals, [])
  assert.equal(snapshot.canStart, true)
})
