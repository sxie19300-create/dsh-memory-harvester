// Stage 2C probe runner: local mock LLM + hybrid profile + one probe overlay.
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { PATHS } from '../isolation/lib.mjs'
import { HARVESTER } from '../stage2b/lib2b.mjs'
import {
  ensureStage2bDirs, writePatch, bootHybrid, finishHybrid, writeEvidence,
} from '../stage2b/lib2b.mjs'

const arg = (name, fallback) => {
  const index = process.argv.indexOf('--' + name)
  return index >= 0 ? process.argv[index + 1] : fallback
}
const label = arg('label', 'probe')
const probe = arg('probe')
const scenario = arg('scenario', path.join(HARVESTER, 'tools', 'mock', 'scenarios', 'normal.json'))
const mockLog = path.join(PATHS.LOGS, 'stage-2c-mock-' + label + '.jsonl')
fs.rmSync(mockLog, { force: true })
ensureStage2bDirs()
const mock = spawn(process.execPath, [path.join(HARVESTER, 'tools', 'mock', 'mock-llm.mjs'), '--port', '18080', '--scenario', scenario, '--log', mockLog], {
  cwd: PATHS.WORK, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
})
let mockOut = ''
mock.stdout.on('data', (chunk) => { mockOut += chunk.toString('utf8') })
const mockDeadline = Date.now() + 15000
while (!mockOut.includes('"port"') && Date.now() < mockDeadline) await new Promise((resolve) => setTimeout(resolve, 100))
const providerPatch = path.join(PATHS.DME_TEST, 'mock', 'test-provider.patch.yml')
const probeUrl = 'file:///' + path.resolve(probe).replace(/\\/g, '/')
const probePatch = writePatch('probe-' + label, [
  '- insert:',
  '    - id: dme-stage2c-probe',
  `      name: '${probeUrl}'`,
])
const outFile = path.join(PATHS.EVIDENCE, 'stage-2c-' + label + '.probe.json')
fs.rmSync(outFile, { force: true })
const state = await bootHybrid({
  label,
  patches: [providerPatch, probePatch],
  envExtra: { DME_PROBE_OUT: outFile, DME_MOCK_API_KEY: 'dme-mock-test-key' },
  waitFiles: [outFile],
})
const run = await finishHybrid(state, { label, probe, mockLog })
try { mock.kill() } catch { /* best effort */ }
const mockRequests = fs.existsSync(mockLog) ? fs.readFileSync(mockLog, 'utf8').split('\n').filter(Boolean).length : 0
const probeEvidence = fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, 'utf8')) : null
const summary = { at: new Date().toISOString(), label, probe, mockRequests, probeEvidence, run: { exitCode: run.exitCode, stdoutTail: run.stdoutTail, stderrTail: run.stderrTail, nonLoopback: run.nonLoopbackTcp.length, denyProxy: run.denyProxyRecords } }
writeEvidence('stage-2c-' + label + '-run.json', summary)
console.log(JSON.stringify({ label, mockRequests, probe: probeEvidence, egress: { nonLoopback: run.nonLoopbackTcp.length, denyProxy: run.denyProxyRecords }, stderrTail: run.stderrTail }, null, 2))
