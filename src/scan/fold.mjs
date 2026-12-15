/**
 * Pure session fold: events[] -> conservative session state.
 *
 * Unknown / plugin-merged event types are treated conservatively: anything that
 * is not in the known set (or explicitly marked `ignorable === true`) shows up
 * in `unknownCritical`, and the scanner skips such sessions.
 */

/**
 * Event types this fold understands. `approval/*` and `job/*` are included on
 * purpose: the fold has explicit rules for them and the scanner's
 * pending-approval / pending-job eligibility checks must be reachable.
 */
export const DEFAULT_KNOWN_EVENT_TYPES = Object.freeze([
  'turn/start',
  'turn/end',
  'step/start',
  'step/end',
  'user/message',
  'system/message',
  'developer/message',
  'assistant/message',
  'assistant/attempt',
  'tool/call',
  'tool/result',
  'request/header',
  'request/context',
  'session/compacted',
  'approval/asked',
  'approval/decided',
  'job/registered',
  'job/settled',
])

function removeValue(list, value) {
  if (value === undefined || value === null) return
  const index = list.indexOf(value)
  if (index >= 0) list.splice(index, 1)
}

function addValue(list, value) {
  if (value === undefined || value === null) return
  if (!list.includes(value)) list.push(value)
}

function extractText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

/**
 * @param {Array<object>} rawEvents events as read from ctx.sessionQuery.readSession()
 * @param {object} [options]
 * @param {string[]|Set<string>} [options.knownTypes] replaces DEFAULT_KNOWN_EVENT_TYPES
 * @returns {object} fold state (see STAGE-2A-IMPL-SPEC.md §3)
 */
export function foldSession(rawEvents, options = {}) {
  if (!Array.isArray(rawEvents)) {
    throw new TypeError('foldSession expects an array of events')
  }
  const knownSource = options.knownTypes ?? DEFAULT_KNOWN_EVENT_TYPES
  const knownTypes = knownSource instanceof Set ? knownSource : new Set(knownSource)

  const state = {
    turns: { started: 0, closed: 0, openTurn: null, lastEndReason: null },
    steps: { open: [] },
    pendingTools: [],
    pendingApprovals: [],
    pendingJobs: [],
    unknownCritical: [],
    lastEventTime: 0,
    lastSeq: -1,
    userMessages: [],
    eventTypes: {},
  }

  for (const rawEvent of rawEvents) {
    if (!rawEvent || typeof rawEvent !== 'object' || typeof rawEvent.type !== 'string') {
      addValue(state.unknownCritical, '<malformed-event>')
      continue
    }
    const type = rawEvent.type
    const data = rawEvent.data && typeof rawEvent.data === 'object' ? rawEvent.data : {}
    const seq = Number.isFinite(rawEvent.seq) ? rawEvent.seq : null
    const time = Number.isFinite(rawEvent.time) ? rawEvent.time : null

    state.eventTypes[type] = (state.eventTypes[type] ?? 0) + 1
    if (time !== null && time > state.lastEventTime) state.lastEventTime = time
    if (seq !== null && seq > state.lastSeq) state.lastSeq = seq

    if (!knownTypes.has(type) && rawEvent.ignorable !== true) {
      addValue(state.unknownCritical, type)
      continue
    }

    switch (type) {
      case 'turn/start': {
        state.turns.started += 1
        const turn = Number.isFinite(data.turn) ? data.turn : state.turns.started
        state.turns.openTurn = turn
        break
      }
      case 'turn/end': {
        state.turns.closed += 1
        state.turns.openTurn = null
        const kind = data.reason && typeof data.reason.kind === 'string' ? data.reason.kind : null
        if (kind !== null) state.turns.lastEndReason = kind
        break
      }
      case 'step/start': {
        addValue(state.steps.open, `${String(data.turn ?? '?')}:${String(data.step ?? '?')}`)
        break
      }
      case 'step/end': {
        removeValue(state.steps.open, `${String(data.turn ?? '?')}:${String(data.step ?? '?')}`)
        break
      }
      case 'tool/call': {
        addValue(state.pendingTools, typeof data.callId === 'string' ? data.callId : null)
        break
      }
      case 'tool/result': {
        const callId =
          (data.message && typeof data.message.toolCallId === 'string' && data.message.toolCallId) ||
          (typeof data.toolCallId === 'string' ? data.toolCallId : null)
        removeValue(state.pendingTools, callId)
        break
      }
      case 'approval/asked': {
        addValue(state.pendingApprovals, typeof data.id === 'string' ? data.id : null)
        break
      }
      case 'approval/decided': {
        removeValue(state.pendingApprovals, typeof data.id === 'string' ? data.id : null)
        break
      }
      case 'job/registered': {
        addValue(state.pendingJobs, typeof data.jobId === 'string' ? data.jobId : null)
        break
      }
      case 'job/settled': {
        removeValue(state.pendingJobs, typeof data.jobId === 'string' ? data.jobId : null)
        break
      }
      case 'user/message': {
        const sourceKind = data.source && typeof data.source.kind === 'string' ? data.source.kind : null
        if (sourceKind !== 'user') break
        state.userMessages.push({
          seq: seq === null ? -1 : seq,
          time: time === null ? 0 : time,
          text: extractText(data.content),
          sourceKind,
        })
        break
      }
      default:
        break
    }
  }

  return state
}
