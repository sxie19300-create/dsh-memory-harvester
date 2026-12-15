// Stage 2A scan evidence verifier: checks the plugin evidence contract against the
// synthetic fixture scenarios and Stage 2A safety invariants (no local/remote
// watermark advancement, empty seen_digests/budget_ledger).
import fs from 'node:fs'
import path from 'node:path'

const EV = '<workspace>\\codex记忆插件\\dme-test\\evidence'
const read = (name) => JSON.parse(fs.readFileSync(path.join(EV, name), 'utf8'))
const check = (condition, message) => ({ ok: Boolean(condition), message })
const label = process.argv.includes('--label') ? process.argv[process.argv.indexOf('--label') + 1] : 'scan'
const stagePass = process.argv.includes('--pass') ? process.argv[process.argv.indexOf('--pass') + 1] : 'first'

function checksFor(runName) {
  const evidence = read('stage-2a-' + runName + '.plugin.json')
  const run = read('stage-2a-' + runName + '-run.json')
  const skipped = evidence.skipped || []
  const candidateIds = (evidence.candidates || []).map((entry) => entry.sessionId)
  const reasons = skipped.reduce((acc, entry) => { acc[entry.reason] = (acc[entry.reason] || 0) + 1; return acc }, {})
  const results = []
  results.push(check(evidence.ok === true, 'plugin evidence ok=true'))
  results.push(check(evidence.services && evidence.services.sessionQuery === true, 'sessionQuery service available'))
  results.push(check(evidence.db && evidence.db.schemaVersion === 1, 'state DB schemaVersion=1'))
  results.push(check(evidence.db && String(evidence.db.journalMode).toLowerCase() === 'wal', 'journal_mode=wal'))
  results.push(check(evidence.db && Number(evidence.db.synchronous) === 2, 'synchronous=FULL(2)'))
  results.push(check(evidence.db && Number(evidence.db.busyTimeout) === 5000, 'busy_timeout=5000'))
  results.push(check(evidence.db && (evidence.db.foreignKeys === true || Number(evidence.db.foreignKeys) === 1), 'foreign_keys=ON'))
  const tables = (evidence.db && evidence.db.tables) || []
  results.push(check(tables.includes('scan_watermarks') && tables.includes('seen_digests') && tables.includes('budget_ledger') && tables.length === 3, 'exactly the 3 business tables'))
  results.push(check(evidence.db && evidence.db.maxOpMs !== undefined && Number(evidence.db.maxOpMs) < 100, 'max SQLite op < 100ms (' + (evidence.db && evidence.db.maxOpMs) + 'ms)'))
  results.push(check(evidence.stage2a && evidence.stage2a.seenDigestsRows === 0 && evidence.stage2a.budgetLedgerRows === 0, 'seen_digests/budget_ledger empty'))
  results.push(check(evidence.stage2a && evidence.stage2a.localAdvanced === 0 && evidence.stage2a.remoteAdvanced === 0, 'local/remote watermarks untouched'))
  results.push(check((evidence.watermarks && (evidence.watermarks.local || []).length === 0) && ((evidence.watermarks && evidence.watermarks.remote) || []).length === 0, 'no local/remote watermark rows'))
  results.push(check(reasons['subagent'] >= 1, 'subagent-origin session skipped'))
  results.push(check(reasons['unconfirmed-end'] >= 1 || reasons['pending-tool'] >= 1 || reasons['open-turn'] >= 1, 'unconfirmed/incomplete session skipped'))
  results.push(check(reasons['pending-approval'] >= 1, 'pending approval session skipped'))
  results.push(check(reasons['pending-job'] >= 1, 'pending background job session skipped'))
  results.push(check(reasons['not-idle-6h'] >= 1, 'recent (<6h) session skipped'))
  results.push(check(reasons['read-failed'] >= 1 || reasons['unknown-event'] >= 1, 'unknown required event refused/skipped'))
  results.push(check(run.nonLoopbackTcp.length === 0, 'zero non-loopback egress'))
  results.push(check(run.stderrTail.every((line) => !/error|unhandled|throw/i.test(line)), 'no host/plugin errors on stderr'))
  if (stagePass === 'idempotent') {
    results.push(check(evidence.stats && evidence.stats.watermarkAdvanced === 0 && evidence.stats.watermarkStable === 3 && candidateIds.length === 0, 'second pass: 0 advanced / 3 stable / 0 new candidates'))
    results.push(check(!candidateIds.length, 'idempotent pass emits no candidates'))
  } else if (stagePass === 'grow') {
    const grow = (evidence.candidates || []).find((entry) => entry.sessionId === 'session-dme2a2-grow-0009')
    results.push(check(evidence.stats && evidence.stats.watermarkAdvanced === 1 && evidence.stats.watermarkStable === 2, 'growth pass: exactly 1 advanced / 2 stable'))
    results.push(check(grow && grow.seq === 5 && /\u65b0\u589e/.test(grow.textPreview), 'growth pass candidate is the grown session at seq 5 with new text'))
    results.push(check(evidence.stats && evidence.stats.eligible === 3, 'growth pass stays within the same eligible set'))
  } else {
    results.push(check(candidateIds.includes('session-dme2a2-clean-0001'), 'clean session produced a candidate'))
    results.push(check(candidateIds.includes('session-dme2a2-injected-0002'), 'injected-context session produced a candidate'))
    results.push(check(!candidateIds.includes('session-dme2a2-subagent-0007'), 'subagent session never becomes a candidate'))
    const injectedCandidate = (evidence.candidates || []).find((entry) => entry.sessionId === 'session-dme2a2-injected-0002')
    results.push(check(injectedCandidate && !/DME2A2-INJECTED/.test(injectedCandidate.textPreview), 'injected message removed by pre-clean'))
    const cleanCandidate = (evidence.candidates || []).find((entry) => entry.sessionId === 'session-dme2a2-clean-0001')
    results.push(check(cleanCandidate && /CLEAN/.test(cleanCandidate.textPreview), 'clean human messages kept'))
    results.push(check(evidence.stats && evidence.stats.watermarkAdvanced === 3 && evidence.stats.watermarkStable === 0, 'first pass advanced exactly 3 shadow watermarks'))
  }
  return { evidence, run, results, reasons, candidateIds }
}

const current = checksFor(label)
const failed = current.results.filter((entry) => !entry.ok)
console.log(JSON.stringify({
  label,
  stagePass,
  verdict: failed.length === 0 ? 'PASS' : 'FAIL',
  failed,
  reasons: current.reasons,
  candidates: current.candidateIds,
  stats: current.evidence.stats,
  watermarks: current.evidence.watermarks,
  db: current.evidence.db,
  timing: current.evidence.timing,
}, null, 2))
process.exitCode = failed.length === 0 ? 0 : 1
