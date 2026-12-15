// Stage 2A unload proof: boot the isolated harvester profile with the plugin
// entry disabled; assert no harvester load/scan/evidence happens.
import fs from 'node:fs'
import path from 'node:path'
import {
  ensureStage2aDirs, syncPluginToProfile, writePatch, bootHost, finishHost, writeEvidence, STAGE2A_DIR, STATE_DIR,
} from './lib2a.mjs'
import { PATHS } from '../isolation/lib.mjs'

const label = process.argv.includes('--label') ? process.argv[process.argv.indexOf('--label') + 1] : 'disabled'
const evidenceFile = path.join(PATHS.EVIDENCE, 'stage-2a-' + label + '.plugin.json')
fs.rmSync(evidenceFile, { force: true })
ensureStage2aDirs()
syncPluginToProfile()
const patch = writePatch('disabled', [
  '# Stage 2A unload proof: disable the harvester entry without uninstalling it.',
  '- id: dme-harvester',
  '  disabled: true',
])
const state = await bootHost({ label, patches: [patch], keepAliveMs: 8000 })
const run = await finishHost(state, { label, mode: 'disabled', evidenceFile })
run.pluginLoaded = /\[dme-harvester\]/.test(state.stdout)
run.evidenceWritten = fs.existsSync(evidenceFile)
run.ok = !run.pluginLoaded && !run.evidenceWritten
writeEvidence('stage-2a-' + label + '-run.json', run)
console.log(JSON.stringify({ label, ok: run.ok, pluginLoaded: run.pluginLoaded, evidenceWritten: run.evidenceWritten, stdoutTail: run.stdoutTail, stderrTail: run.stderrTail, egress: { nonLoopback: run.nonLoopbackTcp.length, denyProxy: run.denyProxyRecords } }, null, 2))
process.exitCode = run.ok ? 0 : 1
