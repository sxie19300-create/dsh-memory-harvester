// Stage 2A idle evidence verifier: asserts the real 120s quiet window, the real
// interaction-driven AbortSignal cancellation and the zero-egress invariant.
import fs from 'node:fs'
import path from 'node:path'

const EV = '<workspace>\\codex记忆插件\\dme-test\\evidence'
const read = (name) => JSON.parse(fs.readFileSync(path.join(EV, name), 'utf8'))
const label = process.argv.includes('--label') ? process.argv[process.argv.indexOf('--label') + 1] : 'idle'
const evidence = read('stage-2a-' + label + '.plugin.json')
const run = read('stage-2a-' + label + '-run.json')
const events = evidence.events || []
const starts = events.filter((entry) => entry.kind === 'start')
const aborts = events.filter((entry) => entry.kind === 'abort')
const interactions = events.filter((entry) => entry.kind === 'interaction')
const firstInteractionAt = interactions.length ? Date.parse(interactions[0].at) : null
const startAt = starts.length ? Date.parse(starts[0].at) : null
const quietMs = firstInteractionAt && startAt ? startAt - firstInteractionAt : null
const checks = []
const check = (ok, message) => checks.push({ ok: Boolean(ok), message })
check(evidence.ok === true, 'plugin evidence ok=true')
check(evidence.mode === 'idle-watch', 'mode=idle-watch')
check(interactions.length >= 2, 'two real session interactions observed (' + interactions.length + ')')
check(starts.length === 1, 'idle task started exactly once (' + starts.length + ')')
check(aborts.length === 1, 'running task aborted on new interaction (' + aborts.length + ')')
check(quietMs !== null && quietMs >= 118_000 && quietMs <= 126_000, 'quiet window before start ~120s (' + quietMs + 'ms)')
const abortedDetail = aborts[0] && (aborts[0].detail || aborts[0].state || '')
check(/abort|interaction/i.test(String(abortedDetail)), 'abort reason mentions interaction (' + abortedDetail + ')')
check(run.driverLog && run.driverLog.some((entry) => entry.event === 'interaction1') && run.driverLog.some((entry) => entry.event === 'interaction2'), 'driver created both real interactions')
check(run.nonLoopbackTcp.length === 0, 'zero non-loopback egress')
check(run.stderrTail.every((line) => !/unhandled|throw|SyntaxError/i.test(line)), 'no plugin/host errors on stderr')
const failed = checks.filter((entry) => !entry.ok)
console.log(JSON.stringify({
  label,
  verdict: failed.length === 0 ? 'PASS' : 'FAIL',
  failed,
  quietMs,
  startAt: starts[0] && starts[0].at,
  abortAt: aborts[0] && aborts[0].at,
  stats: evidence.stats,
  final: evidence.final,
  events: events.map((entry) => ({ at: entry.at, kind: entry.kind, state: entry.state, detail: entry.detail })),
  driverLog: run.driverLog,
}, null, 2))
process.exitCode = failed.length === 0 ? 0 : 1
