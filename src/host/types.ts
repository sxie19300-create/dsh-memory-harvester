/**
 * Host contract types used by dsh-memory-harvester (Stage 2A).
 *
 * This file is documentation + editor support only: it is never imported at
 * runtime (Node runs the .mjs modules). The facts below were verified against
 * the DSH 0.2.2-rc.5 host surface and are the ONLY host facilities this plugin
 * is allowed to use:
 *
 *   - ctx.sessionQuery.listSessions() / readSession(id)   (read-only)
 *   - ctx.on('session/event' | 'agent/status' | 'agent/disposed'
 *          | 'session/created' | 'session/disposed')
 *   - ctx.agents.list()
 *
 * No model, no network, no session mutation, no @restregular/dsh-memory.
 */

/** A session header as returned by sessionQuery. */
export interface SessionHeader {
  id: string
  createdAt: number
  cwd?: string
  origin?: string
  parentSession?: string
}

/** One row from ctx.sessionQuery.listSessions(). */
export interface SessionRecord {
  header: SessionHeader
  live: boolean
  persisted: boolean
}

/** One appended session event (ctx.on('session/event') payload / readSession().events item). */
export interface HarvesterEvent {
  type: string
  seq: number
  time: number
  data: Record<string, unknown>
  surfaceOp?: string
}

/** ctx.sessionQuery.readSession(id) result. Cold reads may synthesize turn/end reason.kind='interrupted'. */
export interface SessionSnapshot {
  session: SessionHeader
  inheritedEventCount: number
  events: HarvesterEvent[]
}

/** Read-only session query service. This plugin never writes sessions. */
export interface SessionQueryService {
  listSessions(): Promise<SessionRecord[]>
  readSession(sessionId: string): Promise<SessionSnapshot>
}

/** Live agent summary returned by ctx.agents.list(). */
export interface AgentInfo {
  id?: string
  name?: string
  status: 'idle' | 'running'
}

/** Live agent registry used for global busy state. */
export interface AgentsService {
  list(): AgentInfo[] | Promise<AgentInfo[]>
}

/** Cordis context surface the plugin actually touches. */
export interface HarvesterHostContext {
  sessionQuery?: SessionQueryService
  agents?: AgentsService
  on(event: string, listener: (...args: any[]) => void): (() => void) | void
}

/** turn/end reason kinds observed in DSH 0.2.2-rc.5. */
export type TurnEndReasonKind =
  | 'completed'
  | 'aborted'
  | 'blocked'
  | 'error'
  | 'max-tokens'
  | 'interrupted'
  | 'forked'

/** user/message payload subset: only source.kind==='user' text blocks are harvested. */
export interface UserMessageEventData {
  role: 'user'
  content: Array<{ type: string; text?: string }>
  source: { kind: string }
  id?: string
}

export interface TurnStartEventData {
  turn: number
}

export interface TurnEndEventData {
  turn: number
  reason?: { kind: TurnEndReasonKind }
}

export interface ToolCallEventData {
  turn: number
  step: number
  callId: string
  name: string
  arguments?: unknown
}

export interface ToolResultEventData {
  message?: { toolCallId?: string }
  toolCallId?: string
}

export interface ApprovalAskedEventData {
  id: string
}

export interface ApprovalDecidedEventData {
  id: string
  outcome?: string
}

export interface JobRegisteredEventData {
  jobId: string
}

export interface JobSettledEventData {
  jobId: string
}

/** agent/status payload. */
export interface AgentStatusPayload {
  status: 'idle' | 'running'
  agent?: AgentInfo | string
}

/** Plugin config: every field is optional; defaults live in src/config.mjs. */
export interface HarvesterConfig {
  /** Own state DB. Default: <DSH_HOME>/harvester/state.sqlite3 */
  dbPath?: string
  /** 'off' | 'scan-once' | 'idle-watch' (Stage 2A acceptance modes). */
  mode?: 'off' | 'scan-once' | 'idle-watch'
  /** When set, one JSON evidence file is written at the end of the mode run. */
  evidenceFile?: string | null
  /** Test hook: process.exit(0) after writing evidence (root-level acceptance only). */
  exitAfterRun?: boolean
  /** Global idle threshold in ms (default 120000). */
  idleMs?: number
  /** Per-session idle threshold in ms (default 21600000 = 6h). */
  sessionIdleMs?: number
  /** Max sessions per scan pass (default 200). */
  scanLimit?: number
  /** Pre-clean per-message cap (default 2000). */
  maxMessageChars?: number
  /** Pre-clean per-session cap (default 8000). */
  maxSessionChars?: number
  /** idle-watch test hook: task duration in ms that must observe AbortSignal. */
  longTaskMs?: number
}

export type IdleState =
  | 'unavailable'
  | 'busy'
  | 'waiting'
  | 'idle-ready'
  | 'task-running'
  | 'aborted'

export type EvidenceLogKind = 'state' | 'interaction' | 'start' | 'abort' | 'finish' | 'skip'

/** One in-memory evidence log entry. */
export interface EvidenceLogEntry {
  at: string
  kind: EvidenceLogKind
  state: IdleState
  detail: string
}

/** One skipped session in scan evidence. reason is the token after "skip:". */
export interface ScanSkipEntry {
  sessionId: string
  reason: string
  detail: string
}

/** One in-memory candidate record (Stage 2A never inserts these anywhere). */
export interface ShadowCandidate {
  sessionId: string
  seq: number
  sourceKey: string
  contentDigest: string
  textPreview: string
  textLength: number
  eventTime: number
  extractorVersion: string
}

/** scan-once evidence (STAGE-2A-IMPL-SPEC.md §7). */
export interface ScanEvidence {
  ok: boolean
  mode: string
  at: string
  plugin: string
  version: string
  config: Record<string, unknown>
  db: {
    path: string
    schemaVersion: number
    journalMode: string
    synchronous: number
    busyTimeout: number
    foreignKeys: boolean
    tables: string[]
    maxOpMs: number
  } | null
  services: { sessionQuery: boolean; agents: boolean }
  stats: {
    listed: number
    eligible: number
    candidates: number
    watermarkAdvanced: number
    watermarkStable: number
    skippedByReason: Record<string, number>
  }
  skipped: ScanSkipEntry[]
  candidates: ShadowCandidate[]
  watermarks: {
    shadow: Array<{ sessionId: string; lastSeq: number; lastEventTime: number }>
    local: Array<{ sessionId: string; lastSeq: number; lastEventTime: number }>
    remote: Array<{ sessionId: string; lastSeq: number; lastEventTime: number }>
  }
  stage2a: {
    seenDigestsRows: number
    budgetLedgerRows: number
    localAdvanced: number
    remoteAdvanced: number
  }
  timing: { scanMs: number }
  notes: string[]
}

/** idle-watch evidence (STAGE-2A-IMPL-SPEC.md §7). */
export interface IdleEvidence {
  ok: boolean
  mode: 'idle-watch'
  at: string
  plugin: string
  version: string
  events: EvidenceLogEntry[]
  final: {
    state: IdleState
    lastInteractionAt: number
    busyAgents: string[]
    pendingApprovals: string[]
    idleMs: number
    canStart: boolean
    reliability: Record<string, unknown>
  }
  stats: { starts: number; aborts: number; interactions: number }
  notes: string[]
}
