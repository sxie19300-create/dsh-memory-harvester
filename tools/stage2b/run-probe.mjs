// Run one probe plugin in the hybrid profile through the shared Stage 1 probe
// runner, with a JSON spec file, and collect output evidence.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { PATHS } from '../isolation/lib.mjs'
import { STAGE2B_DIR, writeSpec, ensureStage2bDirs } from './lib2b.mjs'

ensureStage2bDirs()
const arg = (name, fallback) => {
  const index = process.argv.indexOf('--' + name)
  return index >= 0 ? process.argv[index + 1] : fallback
}
const label = arg('label', 'probe')
const probe = arg('probe')
const specFilePath = arg('spec-file', null)
const spec = specFilePath ? JSON.parse(fs.readFileSync(specFilePath, 'utf8')) : JSON.parse(arg('spec', '{}'))
const specFile = writeSpec(label, spec)
const outFile = path.join(PATHS.EVIDENCE, 'stage-2b-' + label + '.probe.json')
const runner = '<workspace>\\codex记忆插件\\dsh-memory-harvester\\tools\\stage1\\probe-run.mjs'
const result = spawnSync(process.execPath, [runner, '--profile', 'dme-test-hybrid', '--plugin', probe, '--out', outFile, '--spec-file', specFile, '--label', label, '--timeout-ms', '60000'], { encoding: 'utf8', timeout: 120_000 })
const probeRunFile = outFile + '.run.json'
const run = fs.existsSync(probeRunFile) ? JSON.parse(fs.readFileSync(probeRunFile, 'utf8')) : null
const probeEvidence = fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, 'utf8')) : null
const summary = {
  at: new Date().toISOString(),
  label,
  probe,
  specFile,
  outFile,
  exitCode: result.status,
  stdoutTail: (result.stdout || '').split('\n').filter(Boolean).slice(-6),
  stderrTail: (result.stderr || '').split('\n').filter(Boolean).slice(-6),
  probeEvidence,
  probeRun: run && { probeWritten: run.probeWritten, nonLoopback: (run.nonLoopbackTcp || []).length, denyProxy: run.denyProxyRecords },
}
fs.writeFileSync(path.join(STAGE2B_DIR, 'logs', label + '-probe.json'), JSON.stringify(summary, null, 2), 'utf8')
console.log(JSON.stringify({ label, exitCode: summary.exitCode, probe: probeEvidence, egress: summary.probeRun, stderrTail: summary.stderrTail }, null, 2))
