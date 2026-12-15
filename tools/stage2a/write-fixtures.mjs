// Stage 2A synthetic session fixtures: write durable session logs in the
// documented v4 JSONL format under the isolated DSH_HOME's sessions directory.
// Each line is its own zstd frame (header frame + one frame per event) and the
// session directory name equals the header id — the layout the JSONL backend
// validates. No host services, no model calls, no network.
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const DSH_HOME = process.env.DME_TEST_HOME || '<workspace>\\codex记忆插件\\dme-test\\home'
const SESSIONS = path.join(DSH_HOME, 'sessions')
const WORKSPACE = '<workspace>\\codex记忆插件\\dme-test\\work'
const HOUR = 60 * 60 * 1000

function workspaceDir() {
  const existing = fs.readdirSync(SESSIONS).filter((name) => name.startsWith('--D-AI-codex'))
  if (existing.length) return path.join(SESSIONS, existing[0])
  const created = path.join(SESSIONS, '--D-AI-codex-fixture-work--')
  fs.mkdirSync(created, { recursive: true })
  return created
}

const frame = (text) => zlib.zstdCompressSync(Buffer.from(text, 'utf8'))

function writeSession(root, id, createdAt, events, extra = {}) {
  const header = { type: 'session', version: 4, id, createdAt, cwd: WORKSPACE, isSeeded: false, delegationDepth: 0, ...extra }
  const directory = path.join(root, id)
  fs.mkdirSync(directory, { recursive: true })
  const lines = [JSON.stringify(header), ...events.map((event) => JSON.stringify(event))]
  fs.writeFileSync(path.join(directory, 'session.v4.jsonl.zstd'), Buffer.concat(lines.map((line) => frame(line + '\n'))))
  return { id, path: directory, events: events.length, frames: lines.length }
}

const userMessage = (seq, time, text, source = { kind: 'user' }) => ({
  type: 'user/message', seq, time, data: { role: 'user', content: [{ type: 'text', text }], source, id: 'msg-' + seq }, surfaceOp: 'append',
})

const KNOWN_FIXTURES = [
  'session-dme2a2-clean-0001', 'session-dme2a2-injected-0002', 'session-dme2a2-open-0003',
  'session-dme2a2-tool-0004', 'session-dme2a2-approval-0005', 'session-dme2a2-job-0006',
  'session-dme2a2-subagent-0007', 'session-dme2a2-recent-0008', 'session-dme2a2-grow-0009',
  'session-dme2a2-unknown-0010',
]

export function clearFixtures() {
  const root = workspaceDir()
  const removed = []
  for (const id of KNOWN_FIXTURES) {
    const directory = path.join(root, id)
    if (fs.existsSync(directory)) { fs.rmSync(directory, { recursive: true, force: true }); removed.push(id) }
  }
  return removed
}

export function buildFixtures({ now = Date.now() } = {}) {
  const root = workspaceDir()
  clearFixtures()
  const created = []
  const base = now - 7 * HOUR

  created.push(writeSession(root, 'session-dme2a2-clean-0001', base, [
    { type: 'turn/start', seq: 0, time: base, data: { turn: 1 } },
    userMessage(1, base + 1000, 'DME2A2-CLEAN 第一条人类消息：发布前先备份。'),
    { type: 'turn/end', seq: 2, time: base + 2000, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', seq: 3, time: base + 3000, data: { turn: 2 } },
    userMessage(4, base + 4000, 'DME2A2-CLEAN 第二条人类消息：部署后检查日志。'),
    { type: 'turn/end', seq: 5, time: base + 5000, data: { turn: 2, reason: { kind: 'completed' } } },
  ]))

  created.push(writeSession(root, 'session-dme2a2-injected-0002', base, [
    { type: 'turn/start', seq: 0, time: base, data: { turn: 1 } },
    userMessage(1, base + 1000, 'DME2A2-INJECTED 插件注入内容，不应进入候选。', { kind: 'dme-plugin' }),
    userMessage(2, base + 1100, 'DME2A2-CLEAN 第三条人类消息：版本号以 package.json 为准。'),
    { type: 'turn/end', seq: 3, time: base + 2000, data: { turn: 1, reason: { kind: 'completed' } } },
  ]))

  created.push(writeSession(root, 'session-dme2a2-open-0003', base, [
    { type: 'turn/start', seq: 0, time: base, data: { turn: 1 } },
    userMessage(1, base + 1000, 'DME2A2-OPEN 未闭合轮次。'),
  ]))

  created.push(writeSession(root, 'session-dme2a2-tool-0004', base, (() => {
    // Reuse a real assistant tool-call message (embedded stream) so the log
    // validates, then omit the tool/result to model a pending tool call.
    const real = JSON.parse(fs.readFileSync('<workspace>\\codex记忆插件\\dme-test\\mock\\dme2a-assistant-toolcall.json', 'utf8'))
    return [
      { type: 'turn/start', seq: 0, time: base, data: { turn: 1 } },
      userMessage(1, base + 1000, 'DME2A2-TOOL 待执行工具。'),
      { type: 'step/start', seq: 2, time: base + 1500, data: { turn: 1, step: 1 } },
      { type: 'assistant/message', seq: 3, time: base + 1800, data: real.assistant, surfaceOp: 'append' },
      { type: 'tool/call', seq: 4, time: base + 2000, data: real.toolCall },
    ]
  })()))

  created.push(writeSession(root, 'session-dme2a2-approval-0005', base, [
    { type: 'turn/start', seq: 0, time: base, data: { turn: 1 } },
    userMessage(1, base + 1000, 'DME2A2-APPROVAL 待审批。'),
    { type: 'approval/asked', seq: 2, time: base + 1500, data: { id: 'approval-dme2a2-1', toolName: 'bash', callId: 'call-dme2a2-2', reason: 'fixture' } },
    { type: 'turn/end', seq: 3, time: base + 2000, data: { turn: 1, reason: { kind: 'blocked' } } },
  ]))

  created.push(writeSession(root, 'session-dme2a2-job-0006', base, [
    { type: 'turn/start', seq: 0, time: base, data: { turn: 1 } },
    userMessage(1, base + 1000, 'DME2A2-JOB 后台任务未结束。'),
    { type: 'job/registered', seq: 2, time: base + 1500, data: { jobId: 'job-dme2a2-1', kind: 'fixture', label: 'fixture job' } },
    { type: 'turn/end', seq: 3, time: base + 2000, data: { turn: 1, reason: { kind: 'completed' } } },
  ]))

  created.push(writeSession(root, 'session-dme2a2-subagent-0007', base, [
    { type: 'turn/start', seq: 0, time: base, data: { turn: 1 } },
    userMessage(1, base + 1000, 'DME2A2-SUBAGENT 子代理消息。'),
    { type: 'turn/end', seq: 2, time: base + 2000, data: { turn: 1, reason: { kind: 'completed' } } },
  ], { origin: 'subagent', parentSession: 'session-dme2a2-clean-0001' }))

  const recent = now - 1 * HOUR
  created.push(writeSession(root, 'session-dme2a2-recent-0008', recent, [
    { type: 'turn/start', seq: 0, time: recent, data: { turn: 1 } },
    userMessage(1, recent + 1000, 'DME2A2-RECENT 一小时内活动。'),
    { type: 'turn/end', seq: 2, time: recent + 2000, data: { turn: 1, reason: { kind: 'completed' } } },
  ]))

  created.push(writeSession(root, 'session-dme2a2-grow-0009', base, [
    { type: 'turn/start', seq: 0, time: base, data: { turn: 1 } },
    userMessage(1, base + 1000, 'DME2A2-GROW 初始人类消息：第一轮约定。'),
    { type: 'turn/end', seq: 2, time: base + 2000, data: { turn: 1, reason: { kind: 'completed' } } },
  ]))

  created.push(writeSession(root, 'session-dme2a2-unknown-0010', base, [
    { type: 'turn/start', seq: 0, time: base, data: { turn: 1 } },
    userMessage(1, base + 1000, 'DME2A2-UNKNOWN 未知事件。'),
    { type: 'plugin:not-declared', seq: 2, time: base + 1500, data: { foo: 'bar' } },
    { type: 'turn/end', seq: 3, time: base + 2000, data: { turn: 1, reason: { kind: 'completed' } } },
  ]))

  return { workspaceDir: root, sessions: created, createdAt: new Date(now).toISOString() }
}

export function appendGrowth({ now = Date.now() } = {}) {
  const root = workspaceDir()
  const id = 'session-dme2a2-grow-0009'
  const file = path.join(root, id, 'session.v4.jsonl.zstd')
  const existing = JSON.parse(zlib.zstdDecompressSync(fs.readFileSync(file)).toString('utf8').split('\n').filter(Boolean)[0])
  const createdAt = existing.createdAt
  const t = now - 6.5 * HOUR
  const events = [
    { type: 'turn/start', seq: 0, time: createdAt, data: { turn: 1 } },
    { type: 'user/message', seq: 1, time: createdAt + 1000, data: { role: 'user', content: [{ type: 'text', text: 'DME2A2-GROW 初始人类消息：第一轮约定。' }], source: { kind: 'user' }, id: 'msg-1' }, surfaceOp: 'append' },
    { type: 'turn/end', seq: 2, time: createdAt + 2000, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', seq: 3, time: t, data: { turn: 2 } },
    { type: 'user/message', seq: 4, time: t + 1000, data: { role: 'user', content: [{ type: 'text', text: 'DME2A2-GROW 新增人类消息：第二轮补充约定。' }], source: { kind: 'user' }, id: 'msg-4' }, surfaceOp: 'append' },
    { type: 'turn/end', seq: 5, time: t + 2000, data: { turn: 2, reason: { kind: 'completed' } } },
  ]
  const header = { type: 'session', version: 4, id, createdAt, cwd: WORKSPACE, isSeeded: false, delegationDepth: 0 }
  fs.writeFileSync(file, Buffer.concat([header, ...events].map((line) => frame(JSON.stringify(line) + '\n'))))
  return { id, path: file, events: events.length }
}

if (process.argv[1] && process.argv[1].endsWith('write-fixtures.mjs')) {
  const grow = process.argv.includes('--grow')
  const result = grow ? appendGrowth() : buildFixtures()
  fs.mkdirSync('<workspace>\\codex记忆插件\\dme-test\\evidence', { recursive: true })
  fs.writeFileSync('<workspace>\\codex记忆插件\\dme-test\\evidence\\stage-2a-fixtures-written.json', JSON.stringify({ mode: grow ? 'grow' : 'init', at: new Date().toISOString(), ...result }, null, 2))
  console.log(JSON.stringify({ mode: grow ? 'grow' : 'init', sessions: grow ? 1 : result.sessions.length }, null, 1))
}
