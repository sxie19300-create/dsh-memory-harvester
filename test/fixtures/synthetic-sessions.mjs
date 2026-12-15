/**
 * Pure in-memory fixture builder for the Stage 2A unit tests.
 *
 * No DSH host, no real sessions, no filesystem, no network: everything is plain
 * objects shaped exactly like ctx.sessionQuery / ctx.on payloads.
 */

export const BASE_TIME = Date.parse('2026-12-11T09:00:00.000Z')
export const SESSION_IDLE_MS = 6 * 60 * 60 * 1000 // 6h per spec

/** One session event: { type, seq, time, data, [ignorable] }. */
export function event(type, seq, time, data = {}, extra = {}) {
  return { type, seq, time, data, ...extra }
}

/** One human user message event. */
export function userMessage(seq, time, text, sourceKind = 'user') {
  return event('user/message', seq, time, {
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: sourceKind },
    id: `msg-${seq}`,
  })
}

/**
 * Build a { record, snapshot } pair as returned by listSessions()/readSession().
 */
export function makeSession(options = {}) {
  const {
    id,
    events = [],
    origin,
    live = false,
    persisted = true,
    createdAt = BASE_TIME - 24 * 60 * 60 * 1000,
    cwd = 'D:\\dme-test\\work\\harvester',
    parentSession,
    inheritedEventCount = 0,
  } = options
  const header = { id, createdAt, cwd }
  if (origin !== undefined) header.origin = origin
  if (parentSession !== undefined) header.parentSession = parentSession
  return {
    record: { header, live, persisted },
    snapshot: { session: header, inheritedEventCount, events },
  }
}

/** Append one event to a fixture session (mutates the snapshot events array). */
export function appendEvent(session, ev) {
  session.snapshot.events.push(ev)
  return session
}

/** Fake clock with explicit advance(). */
export function createFakeClock(start = BASE_TIME) {
  let current = start
  return {
    now: () => current,
    set(value) {
      current = value
      return current
    },
    advance(ms) {
      current += ms
      return current
    },
  }
}

/** Completed, human-only, old-enough session (the only eligible fixture). */
export function cleanSession(options = {}) {
  const {
    id = 'session-dme2a-clean-0001',
    now = BASE_TIME,
    sessionIdleMs = SESSION_IDLE_MS,
    textA = 'DME2A-CLEAN 第一条人类消息：发布前先备份。',
    textB = 'DME2A-CLEAN 第二条人类消息：部署后检查日志。',
  } = options
  const time = now - sessionIdleMs - 60000
  return makeSession({
    id,
    events: [
      event('turn/start', 1, time, { turn: 1 }),
      userMessage(2, time + 1000, textA),
      event('turn/end', 3, time + 2000, { turn: 1, reason: { kind: 'completed' } }),
      event('turn/start', 4, time + 3000, { turn: 2 }),
      userMessage(5, time + 4000, textB),
      event('turn/end', 6, time + 5000, { turn: 2, reason: { kind: 'completed' } }),
    ],
  })
}

/**
 * Build the standard fixture world: every skip reason (plus priority combos)
 * and exactly one eligible session.
 */
export function buildWorld(options = {}) {
  const now = options.now ?? BASE_TIME
  const sessionIdleMs = options.sessionIdleMs ?? SESSION_IDLE_MS
  const oldTime = now - sessionIdleMs - 60000
  const freshTime = now - 1000

  function completed(id, extra = {}) {
    const time = extra.time ?? oldTime
    return makeSession({
      id,
      origin: extra.origin,
      live: extra.live ?? false,
      persisted: extra.persisted ?? true,
      events: [
        event('turn/start', 1, time, { turn: 1 }),
        userMessage(2, time + 1000, extra.text ?? `fixture text for ${id}`),
        event('turn/end', 3, time + 2000, { turn: 1, reason: { kind: extra.reason ?? 'completed' } }),
      ],
    })
  }

  const clean = cleanSession({ now, sessionIdleMs })

  const subagent = completed('session-dme2a-subagent-0002', { origin: 'subagent' })
  const live = completed('session-dme2a-live-0003', { live: true })
  const notPersisted = completed('session-dme2a-notpersisted-0004', { persisted: false })

  const readFailed = completed('session-dme2a-readfailed-0005', {
    text: 'DME2A-READFAIL 读取失败。',
  })

  const unknownEvent = completed('session-dme2a-unknown-0006', {
    text: 'DME2A-UNKNOWN 未知事件。',
  })
  appendEvent(unknownEvent, event('plugin/merged-event', 4, oldTime + 3000, { merged: true }))

  const pendingApproval = makeSession({
    id: 'session-dme2a-approval-0007',
    events: [
      event('turn/start', 1, oldTime, { turn: 1 }),
      userMessage(2, oldTime + 1000, 'DME2A-APPROVAL 待审批。'),
      event('approval/asked', 3, oldTime + 2000, { id: 'approval-dme2a-1', toolName: 'bash' }),
    ],
  })

  const pendingTool = makeSession({
    id: 'session-dme2a-tool-0008',
    events: [
      event('turn/start', 1, oldTime, { turn: 1 }),
      userMessage(2, oldTime + 1000, 'DME2A-TOOL 待执行工具。'),
      event('tool/call', 3, oldTime + 2000, {
        turn: 1,
        step: 1,
        callId: 'call-dme2a-1',
        name: 'bash',
        arguments: '{}',
      }),
    ],
  })

  const pendingJob = makeSession({
    id: 'session-dme2a-job-0009',
    events: [
      event('turn/start', 1, oldTime, { turn: 1 }),
      userMessage(2, oldTime + 1000, 'DME2A-JOB 后台任务未结束。'),
      event('job/registered', 3, oldTime + 2000, { jobId: 'job-dme2a-1', kind: 'fixture' }),
    ],
  })

  const openTurn = makeSession({
    id: 'session-dme2a-openturn-0010',
    events: [
      event('turn/start', 1, oldTime, { turn: 1 }),
      userMessage(2, oldTime + 1000, 'DME2A-OPEN 未闭合轮次。'),
    ],
  })

  const interrupted = completed('session-dme2a-interrupted-0011', {
    text: 'DME2A-INTERRUPTED 冷读合成的中断。',
    reason: 'interrupted',
  })
  const forked = completed('session-dme2a-forked-0012', {
    text: 'DME2A-FORKED 分支轮次。',
    reason: 'forked',
  })

  const openStep = makeSession({
    id: 'session-dme2a-openstep-0013',
    events: [
      event('turn/start', 1, oldTime, { turn: 1 }),
      event('step/start', 2, oldTime + 500, { turn: 1, step: 1 }),
      userMessage(3, oldTime + 1000, 'DME2A-OPENSTEP 未闭合步骤。'),
      event('turn/end', 4, oldTime + 2000, { turn: 1, reason: { kind: 'completed' } }),
    ],
  })

  const recent = completed('session-dme2a-recent-0014', {
    text: 'DME2A-RECENT 刚刚活动过。',
    time: freshTime,
  })

  // Priority combos (first failure wins in the spec's order).
  const subagentAndLive = completed('session-dme2a-combo-sl-0015', { origin: 'subagent', live: true })
  const liveAndNotPersisted = completed('session-dme2a-combo-lnp-0016', {
    live: true,
    persisted: false,
  })
  const approvalAndTool = makeSession({
    id: 'session-dme2a-combo-at-0017',
    events: [
      event('turn/start', 1, oldTime, { turn: 1 }),
      userMessage(2, oldTime + 1000, 'DME2A-COMBO 审批与工具。'),
      event('approval/asked', 3, oldTime + 2000, { id: 'approval-combo-1' }),
      event('tool/call', 4, oldTime + 3000, { turn: 1, step: 1, callId: 'call-combo-1', name: 'bash' }),
    ],
  })
  const openTurnAndInterrupted = makeSession({
    id: 'session-dme2a-combo-oti-0018',
    events: [
      event('turn/start', 1, oldTime, { turn: 1 }),
      userMessage(2, oldTime + 1000, 'DME2A-COMBO 开放轮次优先。'),
      event('turn/end', 3, oldTime + 2000, { turn: 1, reason: { kind: 'interrupted' } }),
      event('turn/start', 4, oldTime + 3000, { turn: 2 }),
    ],
  })

  const sessions = [
    clean,
    subagent,
    live,
    notPersisted,
    readFailed,
    unknownEvent,
    pendingApproval,
    pendingTool,
    pendingJob,
    openTurn,
    interrupted,
    forked,
    openStep,
    recent,
    subagentAndLive,
    liveAndNotPersisted,
    approvalAndTool,
    openTurnAndInterrupted,
  ]

  return {
    now,
    sessionIdleMs,
    sessions,
    clean,
    readErrors: new Map([[readFailed.record.header.id, 'E_SYNTHETIC_READ_FAIL']]),
    byId: Object.fromEntries(sessions.map((session) => [session.record.header.id, session])),
  }
}

/**
 * Fake ctx.sessionQuery. `readErrors` maps sessionId -> error message.
 * `calls` records list/read invocations for assertions.
 */
export function createFakeSessionQuery(sessions, options = {}) {
  const readErrors = options.readErrors ?? new Map()
  const calls = { list: 0, read: [] }
  return {
    calls,
    async listSessions() {
      calls.list += 1
      return sessions.map((session) => ({
        header: { ...session.record.header },
        live: session.record.live,
        persisted: session.record.persisted,
      }))
    },
    async readSession(id) {
      calls.read.push(id)
      if (readErrors.has(id)) throw new Error(readErrors.get(id))
      const found = sessions.find((session) => session.record.header.id === id)
      if (!found) throw new Error(`unknown session: ${id}`)
      return {
        session: { ...found.snapshot.session },
        inheritedEventCount: found.snapshot.inheritedEventCount,
        events: found.snapshot.events.map((ev) => ({ ...ev, data: ev.data })),
      }
    },
  }
}

/** Minimal EventEmitter-like Cordis context used by the idle tests. */
export function createFakeBus() {
  const listeners = new Map()
  return {
    on(eventName, handler) {
      const list = listeners.get(eventName) ?? []
      list.push(handler)
      listeners.set(eventName, list)
      return () => {
        const current = listeners.get(eventName) ?? []
        const index = current.indexOf(handler)
        if (index >= 0) current.splice(index, 1)
      }
    },
    emit(eventName, ...args) {
      for (const handler of [...(listeners.get(eventName) ?? [])]) handler(...args)
    },
    listenerCount(eventName) {
      return (listeners.get(eventName) ?? []).length
    },
  }
}

/** Fake ctx.agents: statuses are mutable; list() returns live agents. */
export function createFakeAgents(initial = []) {
  const agents = initial.map((agent) => ({ ...agent }))
  return {
    agents,
    list() {
      return agents.map((agent) => ({ ...agent }))
    },
    setStatus(id, status) {
      const found = agents.find((agent) => agent.id === id)
      if (found) found.status = status
      return found
    },
    add(agent) {
      agents.push({ ...agent })
    },
    remove(id) {
      const index = agents.findIndex((agent) => agent.id === id)
      if (index >= 0) agents.splice(index, 1)
    },
  }
}

/** Wait until `predicate()` is truthy (real timers; tests only). */
export async function waitFor(predicate, options = {}) {
  const timeoutMs = options.timeoutMs ?? 2000
  const intervalMs = options.intervalMs ?? 5
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (predicate()) return true
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}
