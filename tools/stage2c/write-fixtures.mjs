// Stage 2C synthetic session fixtures for remote extraction (isolated home).
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

const DSH_HOME = process.env.DME_TEST_HOME || '<workspace>\\codex记忆插件\\dme-test\\home'
const SESSIONS = path.join(DSH_HOME, 'sessions')
const WORKSPACE = '<workspace>\\codex记忆插件\\dme-test\\work'
const HOUR = 60 * 60 * 1000
const frame = (text) => zlib.zstdCompressSync(Buffer.from(text, 'utf8'))

function workspaceDir() {
  const existing = fs.readdirSync(SESSIONS).filter((name) => name.startsWith('--D-AI-codex'))
  if (existing.length) return path.join(SESSIONS, existing[0])
  const created = path.join(SESSIONS, '--D-AI-codex-fixture-work--')
  fs.mkdirSync(created, { recursive: true })
  return created
}
const userMessage = (seq, time, text, source = { kind: 'user' }) => ({
  type: 'user/message', seq, time, data: { role: 'user', content: [{ type: 'text', text }], source, id: 'msg-' + seq }, surfaceOp: 'append',
})
function writeSession(root, id, createdAt, events, extra = {}) {
  const header = { type: 'session', version: 4, id, createdAt, cwd: WORKSPACE, isSeeded: false, delegationDepth: 0, ...extra }
  const directory = path.join(root, id)
  fs.mkdirSync(directory, { recursive: true })
  const lines = [JSON.stringify(header), ...events.map((event) => JSON.stringify(event))]
  fs.writeFileSync(path.join(directory, 'session.v4.jsonl.zstd'), Buffer.concat(lines.map((line) => frame(line + '\n'))))
  return { id, events: events.length }
}
export const KNOWN = [
  'session-dme2c-multi-0001', 'session-dme2c-secret-0002', 'session-dme2c-long-0003',
  'session-dme2c-inject-0004', 'session-dme2c-recent-0005',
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
  const base = now - 7 * HOUR
  const created = []
  // 3 human messages -> 3 remote calls (daily cap exactly hit).
  created.push(writeSession(root, 'session-dme2c-multi-0001', base, [
    { type: 'turn/start', seq: 0, time: base, data: { turn: 1 } },
    userMessage(1, base + 1000, 'DME2C-ONE 我习惯用 pnpm，以后都用 pnpm。'),
    userMessage(2, base + 2000, '请记住：发布前必须先跑 npm run build。'),
    userMessage(3, base + 3000, 'DME2C-THREE 我们决定：v3 分支冻结到 2027-01-10。'),
    { type: 'turn/end', seq: 4, time: base + 4000, data: { turn: 1, reason: { kind: 'completed' } } },
  ]))
  // Secret-bearing message must never be sent.
  created.push(writeSession(root, 'session-dme2c-secret-0002', base + 1000, [
    { type: 'turn/start', seq: 0, time: base + 1000, data: { turn: 1 } },
    userMessage(1, base + 2000, '请记住：部署密钥是 sk-live-DME2CDEADBEEF0123456789，不要外传。'),
    { type: 'turn/end', seq: 2, time: base + 3000, data: { turn: 1, reason: { kind: 'completed' } } },
  ]))
  // Oversized message: after the 2000-char pre-clean cap the UTF-8 byte length
  // still exceeds the 8000-token upper bound (emoji are 4 bytes each).
  const longText = '请记住：' + '🔒'.repeat(2500)
  created.push(writeSession(root, 'session-dme2c-long-0003', base + 2500, [
    { type: 'turn/start', seq: 0, time: base + 2500, data: { turn: 1 } },
    userMessage(1, base + 2600, longText),
    { type: 'turn/end', seq: 2, time: base + 2700, data: { turn: 1, reason: { kind: 'completed' } } },
  ]))
  // Injected context + one human message.
  created.push(writeSession(root, 'session-dme2c-inject-0004', base + 3000, [
    { type: 'turn/start', seq: 0, time: base + 3000, data: { turn: 1 } },
    userMessage(1, base + 4000, '记住：DME2C-INJECT 注入内容不应外发。', { kind: 'dme-plugin' }),
    userMessage(2, base + 4100, 'DME2C-INJECT-HUMAN 普通人类消息。'),
    { type: 'turn/end', seq: 3, time: base + 5000, data: { turn: 1, reason: { kind: 'completed' } } },
  ]))
  const recent = now - 1 * HOUR
  created.push(writeSession(root, 'session-dme2c-recent-0005', recent, [
    { type: 'turn/start', seq: 0, time: recent, data: { turn: 1 } },
    userMessage(1, recent + 1000, '请记住：DME2C-RECENT 一小时内活动不应外发。'),
    { type: 'turn/end', seq: 2, time: recent + 2000, data: { turn: 1, reason: { kind: 'completed' } } },
  ]))
  return { workspaceDir: root, sessions: created }
}

if (process.argv[1] && process.argv[1].endsWith('write-fixtures.mjs')) {
  const result = buildFixtures()
  fs.mkdirSync('<workspace>\\codex记忆插件\\dme-test\\evidence', { recursive: true })
  fs.writeFileSync('<workspace>\\codex记忆插件\\dme-test\\evidence\\stage-2c-fixtures-written.json', JSON.stringify({ at: new Date().toISOString(), ...result }, null, 2))
  console.log(JSON.stringify({ sessions: result.sessions.length }, null, 1))
}
