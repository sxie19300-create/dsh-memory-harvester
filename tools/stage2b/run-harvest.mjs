// Stage 2B acceptance: boot the hybrid profile in harvest-once mode (memory +
// harvester), collect evidence, and record egress.
import fs from 'node:fs'
import path from 'node:path'
import {
  ensureStage2bDirs, syncHarvesterToProfile, writePatch, harvesterConfigLines, bootHybrid, finishHybrid, writeEvidence, STATE_DIR,
} from './lib2b.mjs'
import { PATHS } from '../isolation/lib.mjs'

const arg = (name, fallback) => {
  const index = process.argv.indexOf('--' + name)
  return index >= 0 ? process.argv[index + 1] : fallback
}
const label = arg('label', 'harvest')
const explicitDb = arg('db', null)
const extractorVersion = arg('extractor-version', null)
const maxCandidates = Number(arg('max-candidates', '5'))
const fault = arg('fault', null)
const dbPath = explicitDb || path.join(STATE_DIR, 'state-' + label + '.sqlite3')
const evidenceFile = path.join(PATHS.EVIDENCE, 'stage-2b-' + label + '.plugin.json')
if (!explicitDb) for (const file of [dbPath, dbPath + '-wal', dbPath + '-shm']) fs.rmSync(file, { force: true })
fs.rmSync(evidenceFile, { force: true })
ensureStage2bDirs()
syncHarvesterToProfile()
const patch = writePatch('harvest-' + label, harvesterConfigLines({
  mode: 'harvest-once',
  dbPath,
  evidenceFile,
  exitAfterRun: true,
  extractorVersion: extractorVersion || undefined,
  maxCandidatesPerScan: maxCandidates,
  scanLimit: 200,
  sessionIdleMs: 6 * 60 * 60 * 1000,
}))
const envExtra = fault ? { DME_HARVESTER_FAULT: fault } : {}
const crashed = Boolean(fault)
const state = await bootHybrid({ label, patches: [patch], envExtra, waitFiles: crashed ? [] : [evidenceFile], waitExitMs: crashed ? 45_000 : 0 })
let pluginEvidence = null
if (fs.existsSync(evidenceFile)) pluginEvidence = JSON.parse(fs.readFileSync(evidenceFile, 'utf8'))
const run = await finishHybrid(state, {
  label,
  mode: 'harvest-once',
  fault: fault || null,
  dbPath,
  evidenceFile,
  pluginEvidence,
})
run.ok = crashed ? true : Boolean(pluginEvidence && pluginEvidence.ok)
writeEvidence('stage-2b-' + label + '-run.json', run)
console.log(JSON.stringify({
  label,
  fault: fault || null,
  ok: run.ok,
  exitCode: run.exitCode,
  crashedExpected: crashed,
  stdoutTail: run.stdoutTail,
  stderrTail: run.stderrTail,
  reconcile: pluginEvidence && pluginEvidence.reconcile,
  extraction: pluginEvidence && pluginEvidence.extraction,
  watermarks: pluginEvidence && pluginEvidence.watermarks,
  seen: pluginEvidence && pluginEvidence.seen,
  stage2b: pluginEvidence && pluginEvidence.stage2b,
  eventLoop: pluginEvidence && pluginEvidence.eventLoop,
  db: pluginEvidence && pluginEvidence.db,
  egress: { nonLoopback: run.nonLoopbackTcp.length, denyProxy: run.denyProxyRecords },
  out: path.join(PATHS.EVIDENCE, 'stage-2b-' + label + '-run.json'),
}, null, 2))
