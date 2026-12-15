// Stage 2A scan acceptance: boot the isolated harvester profile in scan-once
// mode, let the plugin scan synthetic sessions, collect evidence + egress proof.
import fs from 'node:fs'
import path from 'node:path'
import {
  ensureStage2aDirs, syncPluginToProfile, writePatch, harvesterConfigPatch, bootHost, finishHost, writeEvidence, STAGE2A_DIR, STATE_DIR,
} from './lib2a.mjs'
import { PATHS } from '../isolation/lib.mjs'

const label = process.argv.includes('--label') ? process.argv[process.argv.indexOf('--label') + 1] : 'scan'
const explicitDb = process.argv.includes('--db') ? process.argv[process.argv.indexOf('--db') + 1] : null
const dbPath = explicitDb || path.join(STATE_DIR, 'state-' + label + '.sqlite3')
const evidenceFile = path.join(PATHS.EVIDENCE, 'stage-2a-' + label + '.plugin.json')
if (!explicitDb) {
  for (const file of [dbPath, dbPath + '-wal', dbPath + '-shm']) fs.rmSync(file, { force: true })
}
fs.rmSync(evidenceFile, { force: true })
ensureStage2aDirs()
const copied = syncPluginToProfile()
const patch = writePatch('scan-' + label, harvesterConfigPatch({
  mode: 'scan-once',
  dbPath,
  evidenceFile,
  exitAfterRun: true,
  sessionIdleMs: 6 * 60 * 60 * 1000,
  scanLimit: 200,
}))
const state = await bootHost({ label, patches: [patch], watchFiles: [evidenceFile] })
const pluginEvidence = fs.existsSync(evidenceFile) ? JSON.parse(fs.readFileSync(evidenceFile, 'utf8')) : null
const run = await finishHost(state, {
  label,
  mode: 'scan-once',
  dbPath,
  evidenceFile,
  pluginCopiedTo: copied,
  pluginEvidence,
})
run.ok = Boolean(pluginEvidence && pluginEvidence.ok)
writeEvidence('stage-2a-' + label + '-run.json', run)
console.log(JSON.stringify({
  label,
  ok: run.ok,
  exitCode: run.exitCode,
  stdoutTail: run.stdoutTail,
  stderrTail: run.stderrTail,
  stats: pluginEvidence && pluginEvidence.stats,
  skipped: pluginEvidence && (pluginEvidence.skipped || []).map((entry) => entry.sessionId + ':' + entry.reason),
  candidates: pluginEvidence && (pluginEvidence.candidates || []).map((entry) => ({ id: entry.sessionId, seq: entry.seq, len: entry.textLength, preview: entry.textPreview })),
  watermarks: pluginEvidence && pluginEvidence.watermarks,
  stage2a: pluginEvidence && pluginEvidence.stage2a,
  db: pluginEvidence && pluginEvidence.db,
  egress: { nonLoopback: run.nonLoopbackTcp.length, denyProxy: run.denyProxyRecords },
}, null, 2))
