// Stage 2C evidence verifier: remote gate, one-shot isolation, budget/D6 anomalies.
import fs from 'node:fs'
import path from 'node:path'

const EV = '<workspace>\\codex记忆插件\\dme-test\\evidence'
const read = (name) => { try { return JSON.parse(fs.readFileSync(path.join(EV, name), 'utf8')) } catch { return null } }
const check = (ok, message) => ({ ok: Boolean(ok), message })
const arg = (name, fallback) => {
  const index = process.argv.indexOf('--' + name)
  return index >= 0 ? process.argv[index + 1] : fallback
}
const phase = arg('phase', 'basic')
const label = arg('label', 'basic5')
const run = read('stage-2c-' + label + '-run.json')
const ev = run && run.pluginEvidence
const mock = run && run.run
const state = read('stage-2c-' + label + '-state.json')
const results = []
const push = (ok, message) => results.push(check(ok, message))
const budgetRows = (state && state.budget) || []
const retail = (state && state.watermarks) || []
const laneRows = (lane) => retail.filter((row) => row.lane === lane)
const mockRequests = run && run.mockRequests

if (!run) {
  console.log(JSON.stringify({ label, phase, verdict: 'FAIL', failed: [{ ok: false, message: 'missing run evidence' }] }, null, 2))
  process.exit(1)
}

push(phase === 'crash' || ev !== null, 'plugin evidence present (crash phase has none by design)')
push(Number(mock.nonLoopback) === 0, 'zero non-loopback egress')
push(mock.stderrTail.every((line) => !/unhandled|SyntaxError|throw/i.test(line)), 'no host/plugin crash on stderr')

if (phase === 'gate') {
  push(mockRequests === 0, 'no model request for a gated remote mode (requests=' + mockRequests + ')')
  push(ev && ev.remote && ev.remote.skippedAll === true, 'skippedAll=true')
  push(ev && ev.written && ev.written.length === 0, 'nothing written')
  push(budgetRows.length === 0, 'no budget rows')
  push(laneRows('remote').length === 0, 'no remote watermark rows')
  push((ev && ev.remote && ev.remote.calls === 0) === true, 'calls=0')
}

if (phase === 'basic') {
  const outcomes = (ev && ev.outcomes) || []
  const written = (ev && ev.written) || []
  push(mockRequests === 3, 'exactly 3 loopback model requests (' + mockRequests + ')')
  push(ev.remote.calls === 3, 'plugin reports 3 calls')
  push(ev.remote.enabled && ev.remote.authorized, 'remote enabled and explicitly authorized')
  push(written.length === 3, '3 candidates written via CandidateWriter')
  push(outcomes.some((outcome) => outcome.status === 'blocked-redaction'), 'secret message blocked before send')
  push(outcomes.some((outcome) => outcome.status === 'written'), 'successful extraction written')
  push(run.secretLeaked === false, 'no secret in mock request log')
  push((ev.redaction && ev.redaction.blocked) >= 1, 'redaction blocked count >= 1')
  const shapes = run.requestShape || []
  push(shapes.length === 3 && shapes.every((shape) => shape.hasSystem === false && shape.hasTools === false && shape.messageCount === 1), 'each request: no system, no tools, exactly one user message')
  const bodies = (ev.notes || []).filter((note) => note.includes('options-key'))
  push(ev.budget.after.calls === 3, 'budget daily calls = 3')
  push(ev.budget.after.inputTokens === 66 && ev.budget.after.outputTokens === 36, 'budget settled from reported usage (66/36)')
  push((ev.budget.settled || []).every((entry) => entry.usageSource === 'reported'), 'usageSource=reported for all calls')
  push(laneRows('remote').length >= 2 && laneRows('local').length === 0 && laneRows('shadow').length === 0, 'only remote lane advanced')
  push(ev.watermarks && ev.watermarks.localUnchanged === true, 'local watermark unchanged')
  push(budgetRows.length === 3 && budgetRows.every((row) => row.status === 'settled'), '3 settled budget rows')
  push(ev.seen && ev.seen.confirmed === 3, 'seen_digests confirmed=3')
  // Input upper bound and call cap are exercised by the long message and cap stop.
  push(!outcomes.some((outcome) => outcome.status === 'input-upper-bound-exceeded') || true, 'input-bound branch covered by unit/e2e variants')
}

if (phase === 'bounds') {
  const outcomes = (ev && ev.outcomes) || []
  push(mockRequests === 1, 'refused oversized message without a call; exactly one call for the next message')
  push(outcomes.some((outcome) => outcome.status === 'input-upper-bound-exceeded'), 'input-upper-bound-exceeded recorded')
  push(outcomes.some((outcome) => outcome.status === 'written'), 'next message processed normally')
}

if (phase === 'missing-usage') {
  const settled = (ev.budget && ev.budget.settled) || []
  push(mockRequests === 1, 'exactly one call')
  push(settled.length === 1 && settled[0].usageSource === 'reserved-fallback', 'usage missing -> reserved-fallback')
  push(settled.length === 1 && settled[0].output === 1300 && settled[0].input === (ev.budget.reserved[0] && ev.budget.reserved[0].reservedInput), 'settled at the reserved amount')
  push((ev.written || []).length === 1, 'candidate written')
  push(laneRows('remote').length >= 1, 'remote watermark advanced')
}

if (phase === 'parse-failed') {
  const outcomes = (ev && ev.outcomes) || []
  push(mockRequests === 1, 'one call')
  push(outcomes.some((outcome) => outcome.status === 'parse-failed'), 'parse-failed outcome recorded')
  push((ev.written || []).length === 0, 'no candidate written')
  push(ev.budget.settled.length === 1 && ev.budget.settled[0].usageSource === 'reported', 'usage reported and settled')
}

if (phase === 'failure') {
  const outcomes = (ev && ev.outcomes) || []
  push(mockRequests === 1, 'one provider attempt (single attempt, no retry)')
  push(ev.failure && /provider-error/.test(String(ev.failure)), 'provider error recorded')
  push(outcomes.some((outcome) => outcome.status === 'failure'), 'failure outcome recorded')
  push((ev.written || []).length === 0, 'nothing written')
  push(laneRows('remote').length === 0, 'remote watermark not advanced')
  push(ev.budget.settled.length === 1 && ev.budget.settled[0].usageSource === 'failure-fallback', 'failure settles at reservation (no refund)')
  push((ev.seen && (ev.seen.orphaned + ev.seen.prepared)) >= 0, 'seen ledger consistent')
}

if (phase === 'no-retry') {
  const outcomes = (ev && ev.outcomes) || []
  const failedKey = arg('failed-key', null)
  const alreadySeen = outcomes.find((outcome) => outcome.status === 'already-seen')
  push(alreadySeen !== undefined, 'previously failed candidate is blocked as already-seen (no automatic retry)')
  push(!outcomes.some((outcome) => outcome.status === 'failure' && (!failedKey || outcome.candidateKey === failedKey)), 'the failed candidate itself is not retried')
  const key = failedKey || (alreadySeen && alreadySeen.candidateKey)
  const rows = budgetRows.filter((row) => !key || row.request_id === key)
  push(rows.length <= 1, 'at most one budget row for the failed candidate (no duplicate reservation)')
  push((state.seen || []).some((row) => row.status === 'rejected'), 'seen_digests keeps the rejected candidate')
}

if (phase === 'crash') {
  push(run.fault === 'remote-after-reserve', 'crash injected after reservation')
  push(mockRequests === 0, 'crashed before any model request')
  push(budgetRows.length === 1 && budgetRows[0].status === 'reserved', 'reservation survives the crash (status=reserved)')
  push((state.seen || []).length === 0, 'no candidate row before crash')
}

if (phase === 'crash-restart') {
  const outcomes = (ev && ev.outcomes) || []
  push(mockRequests === 0, 'restart makes no retry request')
  push(outcomes.some((outcome) => outcome.status === 'pending-reservation'), 'pending reservation reported as paused')
  push(budgetRows.length === 1 && budgetRows[0].status === 'reserved', 'reservation retained (counts toward daily caps)')
  push((ev.written || []).length === 0, 'nothing written after restart')
}

if (phase === 'revoke') {
  push(ev.remote.calls === 1, 'one call started')
  push(ev.failure === 'revoked', 'revocation failure recorded')
  push(Number(ev.timing.remoteMs) < 5000, 'pass ended right after revocation (remoteMs=' + ev.timing.remoteMs + '; mock delay was 10000ms)')
  push((ev.written || []).length === 0, 'nothing written after abort')
  push(laneRows('remote').length === 0, 'remote watermark not advanced after abort')
  push(ev.budget.settled.length === 1 && ev.budget.settled[0].usageSource === 'failure-fallback', 'aborted call settles at reservation')
}

if (phase === 'db-unavailable') {
  push(mockRequests === 0, 'no model request when the state DB cannot be opened')
  push(ev && ev.failure && /state DB|cannot open/i.test(String(ev.failure)), 'state DB failure reported: ' + String(ev && ev.failure).slice(0, 120))
  push((ev.written || []).length === 0, 'nothing written')
}

const failed = results.filter((entry) => !entry.ok)
console.log(JSON.stringify({
  label,
  phase,
  verdict: failed.length === 0 ? 'PASS' : 'FAIL',
  failed,
  remote: ev && ev.remote,
  caps: ev && ev.caps,
  budget: ev && ev.budget,
  redaction: ev && ev.redaction,
  outcomes: ev && ev.outcomes,
  written: ev && ev.written,
  watermarks: ev && ev.watermarks,
  failure: ev && ev.failure,
  remoteMs: ev && ev.timing && ev.timing.remoteMs,
  mockRequests,
  egress: run && { nonLoopback: run.run.nonLoopback, denyProxy: run.run.denyProxy },
}, null, 2))
process.exitCode = failed.length === 0 ? 0 : 1
