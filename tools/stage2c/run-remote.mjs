// Stage 2C acceptance: local mock provider + hybrid profile + remote-once pass.
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { PATHS } from '../isolation/lib.mjs'
import { HARVESTER, ensureStage2bDirs, bootHybrid, finishHybrid, writeEvidence, STATE_DIR, STAGE2B_DIR, syncHarvesterToProfile } from '../stage2b/lib2b.mjs'

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

const arg = (name, fallback) => {
  const index = process.argv.indexOf('--' + name)
  return index >= 0 ? process.argv[index + 1] : fallback
}
const label = arg('label', 'remote')
const scenario = arg('scenario', path.join(HARVESTER, 'tools', 'mock', 'scenarios', 'remote-basic.json'))
const fault = arg('fault', null)
const revokeMs = arg('revoke-ms', null)
const remoteMode = arg('remote-mode', 'enabled')
const explicitDb = arg('db', null)
const maxCalls = arg('max-calls', null)
const maxMessageChars = arg('max-message-chars', null)
const dbPath = explicitDb || path.join(STATE_DIR, 'state-2c-' + label + '.sqlite3')
const evidenceFile = path.join(PATHS.EVIDENCE, 'stage-2c-' + label + '.plugin.json')
if (!explicitDb) for (const file of [dbPath, dbPath + '-wal', dbPath + '-shm']) fs.rmSync(file, { force: true })
fs.rmSync(evidenceFile, { force: true })
ensureStage2bDirs()
syncHarvesterToProfile()
const port = await freePort()
const mockLog = path.join(PATHS.LOGS, 'stage-2c-mock-' + label + '.jsonl')
fs.rmSync(mockLog, { force: true })
const mock = spawn(process.execPath, [path.join(HARVESTER, 'tools', 'mock', 'mock-llm.mjs'), '--port', String(port), '--scenario', scenario, '--log', mockLog], {
  cwd: PATHS.WORK, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
})
let mockOut = ''
let mockErr = ''
mock.stdout.on('data', (chunk) => { mockOut += chunk.toString('utf8') })
mock.stderr.on('data', (chunk) => { mockErr += chunk.toString('utf8') })
const mockDeadline = Date.now() + 15000
while (!mockOut.includes('"port"') && mock.exitCode === null && Date.now() < mockDeadline) await new Promise((resolve) => setTimeout(resolve, 100))
if (mock.exitCode !== null) throw new Error('mock-llm exited before listening: ' + mockErr.slice(-500))

const enabled = remoteMode === 'enabled' || remoteMode === 'unauthorized'
const authorized = remoteMode === 'enabled'
const provider = remoteMode === 'missing-route' ? 'dme-nonexistent' : 'dme-mock'
const configLines = [
  '- id: dme-harvester',
  '  config:',
  '    mode: "remote-once"',
  `    dbPath: ${JSON.stringify(dbPath)}`,
  `    evidenceFile: ${JSON.stringify(evidenceFile)}`,
  '    exitAfterRun: true',
  '    remote:',
  `      enabled: ${enabled}`,
  `      authorized: ${authorized}`,
  `      provider: ${JSON.stringify(provider)}`,
  '      model: "dme-mock-model"',
  '      maxTokensPerCall: 1300',
  '      timeoutMs: 60000',
  '      providerWaitMs: 8000',
]
if (maxCalls) configLines.push(`      dailyCallLimit: ${Number(maxCalls)}`)
if (maxMessageChars) configLines.push(`    maxMessageChars: ${Number(maxMessageChars)}`)
const patchFile = path.join(STAGE2B_DIR, 'patches', 'remote-' + label + '.patch.yml')
fs.writeFileSync(patchFile, configLines.join('\n') + '\n', 'utf8')
const providerPatch = path.join(STAGE2B_DIR, 'patches', 'provider-' + label + '.patch.yml')
fs.writeFileSync(providerPatch, [
  '- id: llm-pi-ai',
  '  config:',
  '    providers:',
  '      dme-mock:',
  '        apiKeyEnv: DME_MOCK_API_KEY',
  '        api: openai-completions',
  `        baseURL: http://127.0.0.1:${port}/v1`,
  '        models:',
  '          - id: dme-mock-model',
  '- id: agent-default-model',
  '  config:',
  '    provider: dme-mock',
  '    model: dme-mock-model',
].join('\n') + '\n', 'utf8')
const envExtra = { DME_MOCK_API_KEY: 'dme-mock-test-key' }
if (fault) envExtra.DME_HARVESTER_FAULT = fault
if (revokeMs) envExtra.DME_HARVESTER_REVOKE_AFTER_MS = revokeMs
const crashed = Boolean(fault)
const state = await bootHybrid({
  label,
  patches: [providerPatch, patchFile],
  envExtra,
  waitFiles: crashed ? [] : [evidenceFile],
  waitExitMs: crashed ? 45_000 : 0,
})
const pluginEvidence = fs.existsSync(evidenceFile) ? JSON.parse(fs.readFileSync(evidenceFile, 'utf8')) : null
const run = await finishHybrid(state, { label, remoteMode, scenario: path.basename(scenario), fault: fault || null, dbPath, evidenceFile, pluginEvidence })
try {
  mock.kill()
  await Promise.race([once(mock, 'exit'), new Promise((resolve) => setTimeout(resolve, 3000))])
} catch { /* best effort */ }
await new Promise((resolve) => setTimeout(resolve, 300))
const mockLogText = fs.existsSync(mockLog) ? fs.readFileSync(mockLog, 'utf8') : ''
const mockRequests = mockLogText.split('\n').filter(Boolean).length
const secretLeaked = mockLogText.includes('sk-live-DME2CDEADBEEF0123456789')
const requests = mockLogText.split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line) } catch { return null } }).filter(Boolean)
const requestShape = requests.map((entry) => {
  const body = entry.body || entry.request || {}
  return { provider: entry.provider || null, model: body.model || null, hasSystem: Boolean(body.system), hasTools: Boolean(body.tools), messageCount: Array.isArray(body.messages) ? body.messages.length : null, hasStreamOptions: Boolean(body.stream_options) }
})
const summary = {
  at: new Date().toISOString(),
  label,
  remoteMode,
  scenario: path.basename(scenario),
  fault: fault || null,
  mockRequests,
  secretLeaked,
  requestShape,
  pluginEvidence,
  run: { exitCode: run.exitCode, stdoutTail: run.stdoutTail, stderrTail: run.stderrTail, nonLoopback: run.nonLoopbackTcp.length, denyProxy: run.denyProxyRecords },
}
writeEvidence('stage-2c-' + label + '-run.json', summary)
console.log(JSON.stringify({
  label,
  remoteMode,
  mockRequests,
  secretLeaked,
  requestShape,
  remote: pluginEvidence && pluginEvidence.remote,
  budget: pluginEvidence && pluginEvidence.budget,
  redaction: pluginEvidence && pluginEvidence.redaction,
  outcomes: pluginEvidence && pluginEvidence.outcomes,
  written: pluginEvidence && pluginEvidence.written,
  watermarks: pluginEvidence && pluginEvidence.watermarks,
  seen: pluginEvidence && pluginEvidence.seen,
  failure: pluginEvidence && pluginEvidence.failure,
  eventLoop: pluginEvidence && pluginEvidence.eventLoop,
  egress: { nonLoopback: run.nonLoopbackTcp.length, denyProxy: run.denyProxyRecords },
  stderrTail: run.stderrTail,
  out: path.join(PATHS.EVIDENCE, 'stage-2c-' + label + '-run.json'),
}, null, 2))
