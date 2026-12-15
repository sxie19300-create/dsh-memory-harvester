// Save verifier outputs as evidence files (no BOM) for human review.
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'

const tool = '<workspace>\\codex记忆插件\\dsh-memory-harvester\\tools\\stage2b\\verify-harvest.mjs'
const EV = '<workspace>\\codex记忆插件\\dme-test\\evidence'
const cases = [
  { label: 'harvestA3', phase: 'first', probe: 'harvestA3-state' },
  { label: 'harvestB', phase: 'second', probe: 'harvestB-state2' },
  { label: 'harvestD', phase: 'resurrect', probe: 'harvestD-state' },
  { label: 'harvestE', phase: 'version-bump', probe: 'harvestE-state' },
  { label: 'crashP2', phase: 'crash-prepared', probe: 'crashP2-state' },
  { label: 'crashW2', phase: 'crash-write', probe: 'crashW2-state' },
]
const summary = []
for (const item of cases) {
  const result = spawnSync(process.execPath, [tool, '--label', item.label, '--phase', item.phase, '--probe-label', item.probe], { encoding: 'utf8' })
  const parsed = result.stdout && result.stdout.trim().startsWith('{') ? JSON.parse(result.stdout) : null
  const file = `${EV}\\stage-2b-verify-${item.label}-${item.phase}.json`
  fs.writeFileSync(file, result.stdout || result.stderr || '', 'utf8')
  summary.push({ label: item.label, phase: item.phase, verdict: parsed ? parsed.verdict : 'UNPARSED', failed: parsed ? parsed.failed.length : null, file })
}
fs.writeFileSync(`${EV}\\stage-2b-verify-summary.json`, JSON.stringify(summary, null, 2), 'utf8')
console.log(JSON.stringify(summary, null, 2))
