// Stage 2B synthetic session fixtures: deterministic extractable content under the
// isolated DSH_HOME sessions directory (multi-frame v4 JSONL, dir=header.id).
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
const userMessage = (seq, time, text, source = { kind: 'user' }) => ({
  type: 'user/message', seq, time, data: { role: 'user', content: [{ type: 'text', text }], source, id: 'msg-' + seq }, surfaceOp: 'append',
})
const completedTurn = (startSeq, startTime, seqs) => ([
  { type: 'turn/start', seq: startSeq, time: startTime, data: { turn: 1 } },
  ...seqs,
  { type: 'turn/end', seq: startSeq + seqs.length + 1, time: startTime + 2000, data: { turn: 1, reason: { kind: 'completed' } } },
])

function writeSession(root, id, createdAt, events, extra = {}) {
  const header = { type: 'session', version: 4, id, createdAt, cwd: WORKSPACE, isSeeded: false, delegationDepth: 0, ...extra }
  const directory = path.join(root, id)
  fs.mkdirSync(directory, { recursive: true })
  const lines = [JSON.stringify(header), ...events.map((event) => JSON.stringify(event))]
  fs.writeFileSync(path.join(directory, 'session.v4.jsonl.zstd'), Buffer.concat(lines.map((line) => frame(line + '\n'))))
  return { id, events: events.length }
}

export const KNOWN = [
  'session-dme2b-pref-0001', 'session-dme2b-remember-0002', 'session-dme2b-decision-0003',
  'session-dme2b-injected-0004', 'session-dme2b-deleted-0005', 'session-dme2b-recent-0006',
  'session-dme2b-subagent-0007', 'session-dme2b-pending-0008', 'session-dme2b-dup-0009', 'session-dme2b-dup-0010',
]

export function clearFixtures() {
  const root = workspaceDir()
  const removed = []
  for (const id of KNOWN) {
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

  created.push(writeSession(root, 'session-dme2b-pref-0001', base, completedTurn(0, base, [
    userMessage(1, base + 1000, 'DME2B-PREF 我习惯用 pnpm 装依赖，以后都用 pnpm。'),
  ])))
  created.push(writeSession(root, 'session-dme2b-remember-0002', base + 1000, completedTurn(0, base + 1000, [
    userMessage(1, base + 2000, '请记住：发布前必须先跑 npm run build。'),
  ])))
  created.push(writeSession(root, 'session-dme2b-decision-0003', base + 2000, completedTurn(0, base + 2000, [
    userMessage(1, base + 3000, 'DME2B-DECISION 我们决定：v2 分支冻结到 2026-12-20。'),
  ])))
  created.push(writeSession(root, 'session-dme2b-injected-0004', base + 3000, completedTurn(0, base + 3000, [
    userMessage(1, base + 4000, '记住：DME2B-INJECT 插件注入内容不应被提取。', { kind: 'dme-plugin' }),
    userMessage(2, base + 4100, 'DME2B-CLEAN 普通人类消息，没有规则标记。'),
  ])))
  created.push(writeSession(root, 'session-dme2b-deleted-0005', base + 4000, completedTurn(0, base + 4000, [
    userMessage(1, base + 5000, '记住：DME2B-RESURRECT 这条记录会被删除，用于验证不复活。'),
  ])))
  const recent = now - 1 * HOUR
  created.push(writeSession(root, 'session-dme2b-recent-0006', recent, completedTurn(0, recent, [
    userMessage(1, recent + 1000, '记住：DME2B-RECENT 一小时内活动，不应被提取。'),
  ])))
  created.push(writeSession(root, 'session-dme2b-subagent-0007', base + 5000, completedTurn(0, base + 5000, [
    userMessage(1, base + 6000, '记住：DME2B-SUBAGENT 子代理消息，不应被提取。'),
  ]), { origin: 'subagent', parentSession: 'session-dme2b-pref-0001' }))
  created.push(writeSession(root, 'session-dme2b-pending-0008', base + 6000, [
    { type: 'turn/start', seq: 0, time: base + 6000, data: { turn: 1 } },
    userMessage(1, base + 7000, '记住：DME2B-PENDING 待审批会话，不应被提取。'),
    { type: 'approval/asked', seq: 2, time: base + 7500, data: { id: 'approval-dme2b-1', toolName: 'bash', callId: 'call-dme2b-1', reason: 'fixture' } },
    { type: 'turn/end', seq: 3, time: base + 8000, data: { turn: 1, reason: { kind: 'blocked' } } },
  ]))
  created.push(writeSession(root, 'session-dme2b-dup-0009', base + 7000, completedTurn(0, base + 7000, [
    userMessage(1, base + 8000, '记住：DME2B-DUP 重复内容用于验证 content_digest 去重。'),
  ])))
  created.push(writeSession(root, 'session-dme2b-dup-0010', base + 8000, completedTurn(0, base + 8000, [
    userMessage(1, base + 9000, '记住：DME2B-DUP 重复内容用于验证 content_digest 去重。'),
  ])))

  return { workspaceDir: root, sessions: created, createdAt: new Date(now).toISOString() }
}

// Rewrite the deleted-target session content while keeping its seq layout, which
// keeps source_key/candidate_key stable but changes content_digest.
export function rewriteDeletedTarget({ now = Date.now() } = {}) {
  const root = workspaceDir()
  const id = 'session-dme2b-deleted-0005'
  const base = now - 7 * HOUR
  writeSession(root, id, base + 4000, completedTurn(0, base + 4000, [
    userMessage(1, base + 5000, '记住：DME2B-RESURRECT 正文已被改写（同 source_key），用于验证不复活。'),
  ]))
  return { id, rewritten: true }
}

if (process.argv[1] && process.argv[1].endsWith('write-fixtures.mjs')) {
  const mode = process.argv.includes('--rewrite-deleted') ? 'rewrite' : 'init'
  const result = mode === 'rewrite' ? rewriteDeletedTarget() : buildFixtures()
  fs.mkdirSync('<workspace>\\codex记忆插件\\dme-test\\evidence', { recursive: true })
  fs.writeFileSync('<workspace>\\codex记忆插件\\dme-test\\evidence\\stage-2b-fixtures-written.json', JSON.stringify({ mode, at: new Date().toISOString(), ...result }, null, 2))
  console.log(JSON.stringify({ mode, sessions: mode === 'rewrite' ? 1 : result.sessions.length }, null, 1))
}
