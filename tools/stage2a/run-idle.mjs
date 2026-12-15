// Stage 2A idle acceptance: real 120s global idle window + real new interaction
// cancels the running task through AbortSignal. No model calls, no network.
import fs from 'node:fs'
import path from 'node:path'
import {
  ensureStage2aDirs, syncPluginToProfile, writePatch, harvesterConfigPatch, bootHost, finishHost, writeEvidence, STAGE2A_DIR, STATE_DIR, HARVESTER,
} from './lib2a.mjs'
import { PATHS } from '../isolation/lib.mjs'

const label = process.argv.includes('--label') ? process.argv[process.argv.indexOf('--label') + 1] : 'idle'
const dbPath = path.join(STATE_DIR, 'state-' + label + '.sqlite3')
const evidenceFile = path.join(PATHS.EVIDENCE, 'stage-2a-' + label + '.plugin.json')
const driverOut = path.join(STAGE2A_DIR, 'logs', label + '-driver.json')
for (const file of [dbPath, dbPath + '-wal', dbPath + '-shm', evidenceFile, driverOut]) fs.rmSync(file, { force: true })
ensureStage2aDirs()
syncPluginToProfile()
const driverUrl = 'file:///' + path.join(HARVESTER, 'tools', 'stage2a', 'probe-driver.mjs').replace(/\\/g, '/')
const patch = writePatch('idle-' + label, [
  '# Stage 2A idle-watch overlay: harvester config + real-event driver.',
  ...harvesterConfigPatch({
    mode: 'idle-watch',
    dbPath,
    evidenceFile,
    exitAfterRun: true,
    idleMs: 120000,
    longTaskMs: 15000,
  }),
  '- insert:',
  '    - id: dme-s2a-idle-driver',
  `      name: '${driverUrl}'`,
])
const startedAt = Date.now()
const state = await bootHost({ label, patches: [patch], envExtra: { DME_DRIVER_OUT: driverOut }, watchFiles: [evidenceFile] })
const elapsedMs = Date.now() - startedAt
const pluginEvidence = fs.existsSync(evidenceFile) ? JSON.parse(fs.readFileSync(evidenceFile, 'utf8')) : null
const driverLog = fs.existsSync(driverOut) ? JSON.parse(fs.readFileSync(driverOut, 'utf8')) : null
const run = await finishHost(state, { label, mode: 'idle-watch', dbPath, evidenceFile, elapsedMs, driverOut, pluginEvidence: pluginEvidence ? { events: pluginEvidence.events, final: pluginEvidence.final, stats: pluginEvidence.stats } : null, driverLog })
run.ok = Boolean(pluginEvidence && pluginEvidence.ok)
writeEvidence('stage-2a-' + label + '-run.json', run)
const events = (pluginEvidence && pluginEvidence.events) || []
console.log(JSON.stringify({
  label,
  ok: run.ok,
  elapsedMs,
  driverLog,
  stats: pluginEvidence && pluginEvidence.stats,
  events: events.map((event) => ({ at: event.at, kind: event.kind, state: event.state, detail: event.detail })),
  final: pluginEvidence && pluginEvidence.final,
  stderrTail: run.stderrTail,
  egress: { nonLoopback: run.nonLoopbackTcp.length, denyProxy: run.denyProxyRecords },
  out: path.join(PATHS.EVIDENCE, 'stage-2a-' + label + '-run.json'),
}, null, 2))
