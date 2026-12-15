/**
 * Idle gate for the harvester (Stage 2A).
 *
 * States: unavailable | busy | waiting (quiet window) | idle-ready |
 *         task-running | aborted
 *
 * Requires both ctx.sessionQuery (scan will need it) and ctx.agents (reliable
 * global busy state). If either is missing the tracker stays `unavailable` and
 * never starts a task; it records the reason instead.
 *
 * All listeners are read-only Cordis event subscriptions. Nothing here talks to
 * a model or writes a session.
 */
import {
  ERROR_CODES,
  HarvesterError,
  fail,
  isNonEmptyString,
  readService,
  toFiniteInt,
  writeJsonFileAtomic,
} from '../host/contract.mjs'
import { PLUGIN_NAME, PLUGIN_VERSION } from '../config.mjs'

export const IDLE_STATES = Object.freeze([
  'unavailable',
  'busy',
  'waiting',
  'idle-ready',
  'task-running',
  'aborted',
])

/** In-memory evidence log with optional flush to a JSON file. */
export function createEvidenceLog(options = {}) {
  const limit = toFiniteInt(options.limit, 2000, { min: 1 })
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const entries = new Array(limit)
  let count = 0
  let head = 0
  function ordered() {
    if (count < limit) return entries.slice(0, count)
    return entries.slice(head).concat(entries.slice(0, head))
  }
  return {
    push(kind, state, detail) {
      const entry = { at: new Date(now()).toISOString(), kind, state, detail: String(detail ?? '') }
      if (count < limit) {
        entries[(head + count) % limit] = entry
        count += 1
      } else {
        // O(1) ring-buffer overwrite; the old splice(0, n) shifted the whole
        // 2000-entry array on every event once the cap was reached.
        entries[head] = entry
        head = (head + 1) % limit
      }
    },
    snapshot() {
      return ordered().map((entry) => ({ ...entry }))
    },
    kinds() {
      return ordered().map((entry) => entry.kind)
    },
    size() {
      return count
    },
    clear() {
      entries.fill(undefined)
      count = 0
      head = 0
    },
  }
}

/** Abort-aware sleep. Rejects with an AbortError carrying `reason`. */
export function sleep(ms, options = {}) {
  const { signal } = options
  const delay = toFiniteInt(ms, 0, { min: 0 })
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(createAbortError(signal.reason))
      return
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, delay)
    const onAbort = () => {
      cleanup()
      reject(createAbortError(signal ? signal.reason : 'aborted'))
    }
    function cleanup() {
      clearTimeout(timer)
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort)
      }
    }
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}

function createAbortError(reason) {
  const error = new Error(`task aborted: ${String(reason ?? 'interaction')}`)
  error.name = 'AbortError'
  error.code = ERROR_CODES.TASK_ABORTED
  error.reason = reason
  return error
}

function agentIdOf(value) {
  if (typeof value === 'string' && value) return value
  if (value && typeof value === 'object') {
    if (typeof value.id === 'string' && value.id) return value.id
    if (typeof value.name === 'string' && value.name) return value.name
  }
  return null
}

/**
 * @param {object} options
 * @param {object} options.ctx Cordis context (only on/sessionQuery/agents are touched)
 * @param {object} [options.config]
 * @param {() => number} [options.now]
 * @param {object} [options.evidenceLog]
 */
export function createIdleTracker(options = {}) {
  const ctx = options.ctx ?? {}
  const config = options.config ?? {}
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const idleMs = toFiniteInt(config.idleMs, 120000, { min: 0 })
  const evidenceLog = options.evidenceLog ?? createEvidenceLog({ now })
  const recordEvidence = options.recordEvidence !== false

  const reasons = []
  const busyAgents = new Set()
  const pendingApprovals = new Set()
  const approvalOwners = new Map()
  const liveSessions = new Set()
  const disposers = []
  const pendingTasks = []
  const stats = { starts: 0, aborts: 0, interactions: 0, events: 0 }
  const reliability = {
    sessionQuery: false,
    agents: 'missing',
    agentsListError: null,
    initialBusyAgents: 0,
    observedAgentStatusEvents: 0,
    observedSessionEvents: 0,
  }

  let state = 'unavailable'
  let available = false
  let stopped = false
  let lastInteractionAt = now()
  let currentTask = null
  let timer = null

  const log = recordEvidence
    ? (kind, detail) => evidenceLog.push(kind, state, detail)
    : () => {}

  function setState(next) {
    if (state === next) return
    state = next
    log('state', next)
  }

  // ---------------------------------------------------------- service detect

  const sessionQuery = readService(ctx, 'sessionQuery')
  const agents = readService(ctx, 'agents')

  reliability.sessionQuery = Boolean(sessionQuery && typeof sessionQuery.listSessions === 'function')
  if (!reliability.sessionQuery) reasons.push('sessionQuery-missing')

  const agentsService = Boolean(agents && typeof agents.list === 'function')
  let agentsPending = false
  if (!agentsService) {
    reasons.push('agents-missing')
  } else {
    try {
      const listed = agents.list()
      if (Array.isArray(listed)) {
        reliability.agents = 'service'
        for (const info of listed) {
          const id = agentIdOf(info)
          if (id && info && info.status === 'running') busyAgents.add(id)
        }
        reliability.initialBusyAgents = busyAgents.size
      } else if (listed && typeof listed.then === 'function') {
        reliability.agents = 'service'
        // Until the promise settles we cannot know whether an agent is busy:
        // fail closed (unavailable) instead of guessing an idle host.
        agentsPending = true
        reasons.push('agents-list-pending')
        Promise.resolve(listed)
          .then((resolved) => {
            agentsPending = false
            const pendingIndex = reasons.indexOf('agents-list-pending')
            if (pendingIndex >= 0) reasons.splice(pendingIndex, 1)
            if (stopped) return
            if (!Array.isArray(resolved)) {
              reliability.agentsListError = 'agents.list() did not resolve to an array'
              available = false
              clearTimer()
              recompute()
              return
            }
            for (const info of resolved) {
              const id = agentIdOf(info)
              if (id && info && info.status === 'running') busyAgents.add(id)
            }
            reliability.initialBusyAgents = busyAgents.size
            available = Boolean(reliability.sessionQuery && agentsService && !reliability.agentsListError)
            recompute()
          })
          .catch((error) => {
            agentsPending = false
            const pendingIndex = reasons.indexOf('agents-list-pending')
            if (pendingIndex >= 0) reasons.splice(pendingIndex, 1)
            reliability.agentsListError = String((error && error.message) || error)
            reliability.agents = 'unavailable'
            reasons.push('agents-list-failed')
            available = false
            clearTimer()
            recompute()
          })
      } else {
        reliability.agents = 'service'
        reliability.agentsListError = 'agents.list() did not return an array'
        reasons.push('agents-list-invalid')
      }
    } catch (error) {
      // Conservative: an agents service we cannot read means no reliable busy
      // state, so the tracker must not start tasks.
      reliability.agents = 'unavailable'
      reliability.agentsListError = String((error && error.message) || error)
      reasons.push('agents-list-failed')
    }
  }

  available = Boolean(reliability.sessionQuery && agentsService && !reliability.agentsListError && !agentsPending)
  if (!available && reasons.length === 0) reasons.push('services-unavailable')

  // ------------------------------------------------------------- listeners

  function listen(eventName, handler) {
    if (typeof ctx.on !== 'function') return
    try {
      const disposer = ctx.on(eventName, handler)
      if (typeof disposer === 'function') disposers.push(disposer)
    } catch (error) {
      reliability[`listenerError:${eventName}`] = String((error && error.message) || error)
    }
  }

  function clearTimer() {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  function schedule() {
    clearTimer()
    if (stopped || !available) return
    if (currentTask && !currentTask.aborted) return
    if (pendingTasks.length === 0) return
    if (state !== 'waiting' && !(state === 'aborted' && pendingTasks.length > 0)) return
    const elapsed = now() - lastInteractionAt
    const remaining = Math.max(2, idleMs - elapsed + 1)
    // Deliberately NOT unref'd: while a task is queued the plugin must keep the
    // process alive long enough to observe idle and run the task (acceptance mode).
    timer = setTimeout(() => {
      timer = null
      recompute()
    }, remaining)
  }

  function canStart() {
    if (!available || stopped) return false
    if (currentTask) return false
    if (busyAgents.size > 0 || pendingApprovals.size > 0) return false
    return now() - lastInteractionAt >= idleMs
  }

  function recompute() {
    if (stopped) return state
    if (!available) {
      setState('unavailable')
      return state
    }
    if (currentTask) {
      setState(currentTask.aborted ? 'aborted' : 'task-running')
      schedule()
      return state
    }
    if (busyAgents.size > 0 || pendingApprovals.size > 0) {
      setState('busy')
      schedule()
      return state
    }
    setState(canStart() ? 'idle-ready' : 'waiting')
    schedule()
    maybeStart()
    return state
  }

  function maybeStart() {
    if (stopped || !available || currentTask) return
    if (pendingTasks.length === 0) return
    if (!canStart()) return
    const entry = pendingTasks.shift()
    const controller = new AbortController()
    currentTask = { controller, aborted: false }
    stats.starts += 1
    state = 'task-running'
    log('start', 'task started')
    let result
    try {
      result = entry.taskFn({ signal: controller.signal })
    } catch (error) {
      settleTask(entry, error)
      return
    }
    Promise.resolve(result).then(
      (value) => settleTask(entry, null, value),
      (error) => settleTask(entry, error),
    )
  }

  function settleTask(entry, error, value) {
    const task = currentTask
    const aborted = Boolean(task && (task.aborted || task.controller.signal.aborted))
    currentTask = null
    if (aborted) {
      state = 'aborted'
      entry.reject(createAbortError(task.controller.signal.reason))
      schedule()
      return
    }
    if (error) {
      log('finish', `task-failed: ${String((error && error.message) || error)}`)
      entry.reject(error)
      recompute()
      return
    }
    log('finish', 'task-completed')
    entry.resolve(value)
    recompute()
  }

  function touch(at, detail) {
    lastInteractionAt = at
    stats.interactions += 1
    log('interaction', detail)
    if (currentTask && !currentTask.aborted) {
      currentTask.aborted = true
      stats.aborts += 1
      try {
        currentTask.controller.abort('interaction')
      } catch {
        /* abort is best effort */
      }
      state = 'aborted'
      log('abort', 'interaction while task-running')
    }
    recompute()
  }

  function onSessionEvent(session, event) {
    if (stopped) return
    const evt = event ?? session
    if (!evt || typeof evt.type !== 'string') return
    const ownerId = event ? agentLikeSessionId(session) : null
    stats.events += 1
    reliability.observedSessionEvents += 1
    const data = evt.data && typeof evt.data === 'object' ? evt.data : {}
    if (evt.type === 'approval/asked' && isNonEmptyString(data.id)) {
      pendingApprovals.add(data.id)
      if (ownerId) approvalOwners.set(data.id, ownerId)
    }
    if (evt.type === 'approval/decided' && isNonEmptyString(data.id)) {
      pendingApprovals.delete(data.id)
      approvalOwners.delete(data.id)
    }
    const at = Number.isFinite(evt.time) && evt.time ? evt.time : now()
    touch(at, `session/event:${evt.type}`)
  }

  function onAgentStatus(payload) {
    if (stopped) return
    stats.events += 1
    reliability.observedAgentStatusEvents += 1
    const status = payload && payload.status
    const id = agentIdOf(payload && payload.agent)
    if (!id) return
    if (status === 'running') busyAgents.add(id)
    else if (status === 'idle') busyAgents.delete(id)
    touch(now(), `agent/status:${String(status)}:${id}`)
  }

  function onAgentDisposed(payload) {
    if (stopped) return
    const id = agentIdOf(payload && (payload.agent ?? payload.agentId ?? payload))
    if (!id) return
    busyAgents.delete(id)
    recompute()
  }

  function onSessionCreated(session) {
    const id = agentLikeSessionId(session)
    if (id) liveSessions.add(id)
    recompute()
  }

  function onSessionDisposed(session) {
    const id = agentLikeSessionId(session)
    if (id) {
      liveSessions.delete(id)
      // A disposed session will never emit approval/decided. Drop its pending
      // approvals so they cannot keep the global idle gate busy forever.
      for (const [approvalId, ownerId] of approvalOwners) {
        if (ownerId === id) {
          pendingApprovals.delete(approvalId)
          approvalOwners.delete(approvalId)
        }
      }
    }
    recompute()
  }

  function agentLikeSessionId(session) {
    if (!session) return null
    if (typeof session === 'string') return session
    if (typeof session.id === 'string') return session.id
    if (session.header && typeof session.header.id === 'string') return session.header.id
    return null
  }

  listen('session/event', onSessionEvent)
  listen('agent/status', onAgentStatus)
  listen('agent/disposed', onAgentDisposed)
  listen('session/created', onSessionCreated)
  listen('session/disposed', onSessionDisposed)

  if (available) {
    // Derive the initial state from agents.list() truth + the quiet window.
    recompute()
  } else {
    state = 'unavailable'
    log('state', `unavailable: ${reasons.join(',')}`)
  }

  // ------------------------------------------------------------------- API

  function snapshot() {
    return {
      state,
      lastInteractionAt,
      busyAgents: [...busyAgents].sort(),
      pendingApprovals: [...pendingApprovals].sort(),
      idleMs,
      canStart: canStart(),
      reliability: {
        ...reliability,
        liveSessions: liveSessions.size,
        pendingTasks: pendingTasks.length,
        taskRunning: Boolean(currentTask),
        reasons: [...reasons],
      },
    }
  }

  function check() {
    recompute()
    return snapshot()
  }

  function runWhenIdle(taskFn) {
    if (stopped) {
      log('skip', 'tracker stopped')
      return Promise.reject(new HarvesterError(ERROR_CODES.TRACKER_STOPPED, 'idle tracker is stopped'))
    }
    if (!available) {
      log('skip', `tracker unavailable: ${reasons.join(',')}`)
      return Promise.reject(
        new HarvesterError(
          ERROR_CODES.TRACKER_UNAVAILABLE,
          `idle tracker is unavailable: ${reasons.join(',') || 'services-missing'}`,
          { reasons: [...reasons] },
        ),
      )
    }
    if (typeof taskFn !== 'function') {
      return Promise.reject(new HarvesterError(ERROR_CODES.INVALID_ARGUMENT, 'runWhenIdle requires a function'))
    }
    return new Promise((resolve, reject) => {
      pendingTasks.push({ taskFn, resolve, reject })
      recompute()
    })
  }

  function evidence(mode = 'idle-watch') {
    return {
      ok: available,
      mode,
      at: new Date(now()).toISOString(),
      plugin: PLUGIN_NAME,
      version: PLUGIN_VERSION,
      events: evidenceLog.snapshot(),
      final: snapshot(),
      stats: { ...stats },
      notes: [...reasons],
    }
  }

  function flush(filePath) {
    if (!isNonEmptyString(filePath)) {
      fail(ERROR_CODES.INVALID_ARGUMENT, 'flush requires a non-empty evidence file path')
    }
    return writeJsonFileAtomic(filePath, evidence())
  }

  function dispose() {
    if (stopped) return
    stopped = true
    clearTimer()
    if (currentTask && !currentTask.controller.signal.aborted) {
      try {
        currentTask.controller.abort('dispose')
      } catch {
        /* best effort */
      }
    }
    while (pendingTasks.length > 0) {
      const entry = pendingTasks.shift()
      entry.reject(new HarvesterError(ERROR_CODES.TRACKER_STOPPED, 'idle tracker disposed'))
    }
    for (const disposer of disposers.splice(0)) {
      try {
        disposer()
      } catch {
        /* best effort */
      }
    }
  }

  return {
    get state() {
      return state
    },
    get available() {
      return available
    },
    get stopped() {
      return stopped
    },
    evidenceLog,
    canStart,
    check,
    recompute,
    runWhenIdle,
    snapshot,
    evidence,
    flush,
    dispose,
    stop: dispose,
    stats,
  }
}
