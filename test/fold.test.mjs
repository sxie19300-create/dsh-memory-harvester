/**
 * fold.test.mjs — pure session fold.
 * Covers: turns (start/end/reason), steps, tool calls/results, approvals,
 * jobs, unknown critical events, interrupted reason, lastEventTime/lastSeq,
 * user-message text extraction and custom known-type allowlists.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_KNOWN_EVENT_TYPES,
  foldSession,
} from '../src/scan/fold.mjs'
import {
  BASE_TIME,
  event,
  userMessage,
} from './fixtures/synthetic-sessions.mjs'

test('fold: completed turns, lastEndReason and counters', () => {
  const events = [
    event('turn/start', 1, BASE_TIME, { turn: 1 }),
    userMessage(2, BASE_TIME + 1000, '第一条'),
    event('turn/end', 3, BASE_TIME + 2000, { turn: 1, reason: { kind: 'completed' } }),
    event('turn/start', 4, BASE_TIME + 3000, { turn: 2 }),
    userMessage(5, BASE_TIME + 4000, '第二条'),
    event('turn/end', 6, BASE_TIME + 5000, { turn: 2, reason: { kind: 'completed' } }),
  ]
  const folded = foldSession(events)
  assert.equal(folded.turns.started, 2)
  assert.equal(folded.turns.closed, 2)
  assert.equal(folded.turns.openTurn, null)
  assert.equal(folded.turns.lastEndReason, 'completed')
  assert.equal(folded.lastEventTime, BASE_TIME + 5000)
  assert.equal(folded.lastSeq, 6)
  assert.equal(folded.eventTypes['turn/start'], 2)
  assert.equal(folded.eventTypes['user/message'], 2)
  assert.deepEqual(folded.unknownCritical, [])
})

test('fold: open turn is reported and interrupted reason is preserved', () => {
  const open = foldSession([
    event('turn/start', 1, BASE_TIME, { turn: 7 }),
    userMessage(2, BASE_TIME + 1000, '未闭合'),
  ])
  assert.equal(open.turns.started, 1)
  assert.equal(open.turns.closed, 0)
  assert.equal(open.turns.openTurn, 7)

  const interrupted = foldSession([
    event('turn/start', 1, BASE_TIME, { turn: 1 }),
    userMessage(2, BASE_TIME + 1000, '冷读'),
    event('turn/end', 3, BASE_TIME + 2000, { turn: 1, reason: { kind: 'interrupted' } }),
  ])
  assert.equal(interrupted.turns.openTurn, null)
  assert.equal(interrupted.turns.lastEndReason, 'interrupted')

  const forked = foldSession([
    event('turn/start', 1, BASE_TIME, { turn: 1 }),
    event('turn/end', 2, BASE_TIME + 1000, { turn: 1, reason: { kind: 'forked' } }),
  ])
  assert.equal(forked.turns.lastEndReason, 'forked')

  const noReason = foldSession([event('turn/end', 1, BASE_TIME, { turn: 1 })])
  assert.equal(noReason.turns.lastEndReason, null)
})

test('fold: steps add on start and remove on end', () => {
  const events = [
    event('turn/start', 1, BASE_TIME, { turn: 1 }),
    event('step/start', 2, BASE_TIME + 100, { turn: 1, step: 1 }),
    event('step/start', 3, BASE_TIME + 200, { turn: 1, step: 2 }),
    event('step/end', 4, BASE_TIME + 300, { turn: 1, step: 1 }),
  ]
  const folded = foldSession(events)
  assert.deepEqual(folded.steps.open, ['1:2'])

  const closed = foldSession([
    event('step/start', 1, BASE_TIME, { turn: 3, step: 2 }),
    event('step/end', 2, BASE_TIME + 100, { turn: 3, step: 2 }),
  ])
  assert.deepEqual(closed.steps.open, [])
})

test('fold: tool/call pending until tool/result.message.toolCallId arrives', () => {
  const pending = foldSession([
    event('tool/call', 1, BASE_TIME, { turn: 1, step: 1, callId: 'call-1', name: 'bash' }),
    event('tool/call', 2, BASE_TIME + 100, { turn: 1, step: 1, callId: 'call-2', name: 'bash' }),
  ])
  assert.deepEqual(pending.pendingTools, ['call-1', 'call-2'])

  const resolved = foldSession([
    event('tool/call', 1, BASE_TIME, { turn: 1, step: 1, callId: 'call-1', name: 'bash' }),
    event('tool/result', 2, BASE_TIME + 100, { message: { toolCallId: 'call-1' } }),
  ])
  assert.deepEqual(resolved.pendingTools, [])
})

test('fold: approvals are pending until approval/decided', () => {
  const pending = foldSession([
    event('approval/asked', 1, BASE_TIME, { id: 'approval-1' }),
    event('approval/asked', 2, BASE_TIME + 100, { id: 'approval-2' }),
  ])
  assert.deepEqual(pending.pendingApprovals, ['approval-1', 'approval-2'])

  const decided = foldSession([
    event('approval/asked', 1, BASE_TIME, { id: 'approval-1' }),
    event('approval/decided', 2, BASE_TIME + 100, { id: 'approval-1', outcome: 'allow' }),
  ])
  assert.deepEqual(decided.pendingApprovals, [])
})

test('fold: jobs are pending until job/settled', () => {
  const registered = foldSession([event('job/registered', 1, BASE_TIME, { jobId: 'job-1' })])
  assert.deepEqual(registered.pendingJobs, ['job-1'])
  const settled = foldSession([
    event('job/registered', 1, BASE_TIME, { jobId: 'job-1' }),
    event('job/settled', 2, BASE_TIME + 100, { jobId: 'job-1' }),
  ])
  assert.deepEqual(settled.pendingJobs, [])
})

test('fold: unknown event types are critical unless ignorable', () => {
  const critical = foldSession([
    event('turn/start', 1, BASE_TIME, { turn: 1 }),
    event('plugin/merged-event', 2, BASE_TIME + 100, { merged: true }),
  ])
  assert.deepEqual(critical.unknownCritical, ['plugin/merged-event'])

  const ignorable = foldSession([
    event('turn/start', 1, BASE_TIME, { turn: 1 }),
    event('plugin/merged-event', 2, BASE_TIME + 100, { merged: true }, { ignorable: true }),
  ])
  assert.deepEqual(ignorable.unknownCritical, [])
})

test('fold: every documented known type is accepted without unknownCritical', () => {
  const events = DEFAULT_KNOWN_EVENT_TYPES.map((type, index) =>
    event(type, index + 1, BASE_TIME + index, {}),
  )
  const folded = foldSession(events)
  assert.deepEqual(folded.unknownCritical, [])
  for (const type of DEFAULT_KNOWN_EVENT_TYPES) {
    assert.equal(folded.eventTypes[type], 1, `missing eventTypes entry for ${type}`)
  }
})

test('fold: custom knownTypes allowlist replaces the default set', () => {
  const events = [
    event('turn/start', 1, BASE_TIME, { turn: 1 }),
    userMessage(2, BASE_TIME + 1000, 'hello'),
  ]
  const folded = foldSession(events, { knownTypes: ['turn/start', 'turn/end'] })
  assert.deepEqual(folded.unknownCritical, ['user/message'])
  assert.deepEqual(folded.userMessages, [])

  const foldedWithUser = foldSession(events, {
    knownTypes: new Set(['turn/start', 'user/message']),
  })
  assert.deepEqual(foldedWithUser.unknownCritical, [])
  assert.equal(foldedWithUser.userMessages.length, 1)
})

test('fold: only source.kind=user text blocks become userMessages', () => {
  const events = [
    event('user/message', 1, BASE_TIME, {
      role: 'user',
      content: [
        { type: 'text', text: '第一段' },
        { type: 'image', source: 'ignored' },
        { type: 'text', text: '第二段' },
      ],
      source: { kind: 'user' },
    }),
    event('user/message', 2, BASE_TIME + 100, {
      role: 'user',
      content: [{ type: 'text', text: '插件注入' }],
      source: { kind: 'memory' },
    }),
    event('user/message', 3, BASE_TIME + 200, {
      role: 'user',
      content: [{ type: 'text', text: '日程注入' }],
      source: { kind: 'schedule' },
    }),
    event('assistant/message', 4, BASE_TIME + 300, {
      role: 'assistant',
      content: [{ type: 'text', text: '助手回复' }],
      source: { kind: 'assistant' },
    }),
  ]
  const folded = foldSession(events)
  assert.equal(folded.userMessages.length, 1)
  assert.deepEqual(folded.userMessages[0], {
    seq: 1,
    time: BASE_TIME,
    text: '第一段\n第二段',
    sourceKind: 'user',
  })
})

test('fold: malformed events are critical, non-array input throws', () => {
  const folded = foldSession([
    event('turn/start', 1, BASE_TIME, { turn: 1 }),
    null,
    { seq: 9 },
  ])
  assert.deepEqual(folded.unknownCritical, ['<malformed-event>'])
  assert.throws(() => foldSession('not-an-array'), TypeError)
})

test('fold: lastEventTime/lastSeq are monotonic maxima', () => {
  const folded = foldSession([
    event('turn/start', 5, BASE_TIME + 500, { turn: 1 }),
    event('turn/end', 2, BASE_TIME + 100, { turn: 1, reason: { kind: 'completed' } }),
    event('turn/start', 9, BASE_TIME + 900, { turn: 2 }),
  ])
  assert.equal(folded.lastEventTime, BASE_TIME + 900)
  assert.equal(folded.lastSeq, 9)
  assert.equal(folded.turns.started, 2)
})

test('fold: empty input yields neutral state', () => {
  const folded = foldSession([])
  assert.deepEqual(folded.turns, { started: 0, closed: 0, openTurn: null, lastEndReason: null })
  assert.deepEqual(folded.steps.open, [])
  assert.deepEqual(folded.pendingTools, [])
  assert.deepEqual(folded.pendingApprovals, [])
  assert.deepEqual(folded.pendingJobs, [])
  assert.deepEqual(folded.unknownCritical, [])
  assert.deepEqual(folded.userMessages, [])
  assert.equal(folded.lastEventTime, 0)
  assert.equal(folded.lastSeq, -1)
  assert.deepEqual(folded.eventTypes, {})
})
