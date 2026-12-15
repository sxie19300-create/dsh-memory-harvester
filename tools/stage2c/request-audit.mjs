// Stage 2C request audit: inspect the loopback mock request log for the exact
// one-shot call contract (no system/tools/history/session id, one user message).
import fs from 'node:fs'

const logPath = process.argv[2]
const out = process.argv[3] || '<workspace>\\codex记忆插件\\dme-test\\evidence\\stage-2c-request-audit.json'
const label = process.argv[4] || 'basic5'
const lines = fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean)
const bodies = lines.map((line) => JSON.parse(line)).map((entry) => entry.body || {})
const union = new Set()
for (const body of bodies) for (const key of Object.keys(body)) union.add(key)
const forbidden = ['system', 'tools', 'tool_history', 'toolHistory', 'session_id', 'sessionId', 'messages_history', 'history']
const messageCounts = bodies.map((body) => (Array.isArray(body.messages) ? body.messages.length : null))
const rolesPerRequest = bodies.map((body) => (Array.isArray(body.messages) ? body.messages.map((message) => message.role) : null))
const contentShape = bodies.map((body) => {
  if (!Array.isArray(body.messages) || body.messages.length !== 1) return 'bad-message-count'
  const content = body.messages[0].content
  if (typeof content === 'string') return 'string'
  if (Array.isArray(content) && content.length === 1 && content[0] && content[0].type === 'text' && typeof content[0].text === 'string') return 'single-text-block'
  return 'other'
})
const report = {
  at: new Date().toISOString(),
  label,
  logPath,
  requests: bodies.length,
  bodyKeysUnion: [...union].sort(),
  forbiddenKeysPresent: forbidden.filter((key) => bodies.some((body) => Object.prototype.hasOwnProperty.call(body, key))),
  messageCounts,
  rolesPerRequest,
  contentShape,
  singleUserMessage: messageCounts.every((count) => count === 1) && rolesPerRequest.every((roles) => roles.length === 1 && roles[0] === 'user'),
  singleTextPayload: contentShape.every((shape) => shape === 'string' || shape === 'single-text-block'),
  maxTokensValues: bodies.map((body) => body.max_completion_tokens ?? body.max_tokens ?? body.maxTokens ?? null),
  streamFlag: bodies.map((body) => body.stream === true),
}
report.ok = report.requests > 0 && report.forbiddenKeysPresent.length === 0 && report.singleUserMessage && report.singleTextPayload && report.maxTokensValues.every((value) => value !== null && value <= 1300)
fs.writeFileSync(out, JSON.stringify(report, null, 2))
console.log(JSON.stringify(report, null, 2))
process.exitCode = report.ok ? 0 : 1
