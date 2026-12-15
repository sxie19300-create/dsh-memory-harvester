// Stage 2B evidence verifier: phase-based checks for the harvest acceptance runs.
import fs from 'node:fs'
import path from 'node:path'

const EV = '<workspace>\\codex记忆插件\\dme-test\\evidence'
const read = (name) => JSON.parse(fs.readFileSync(path.join(EV, name), 'utf8'))
const check = (condition, message) => ({ ok: Boolean(condition), message })
const arg = (name, fallback) => {
  const index = process.argv.indexOf('--' + name)
  return index >= 0 ? process.argv[index + 1] : fallback
}
const label = arg('label', 'harvestA')
const phase = arg('phase', 'first')
const run = read('stage-2b-' + label + '-run.json')
const plugin = run.pluginEvidence
const probeFile = path.join(EV, 'stage-2b-' + arg('probe-label', label + '-state') + '.probe.json')
const probeRaw = fs.existsSync(probeFile) ? JSON.parse(fs.readFileSync(probeFile, 'utf8')) : null
const probe = probeRaw ? (probeRaw.probeEvidence || probeRaw) : null
const results = []
const push = (ok, message) => results.push(check(ok, message))

push(plugin && plugin.ok === true, 'harvest evidence ok=true')
push(run.exitCode === 0, 'host exited 0')
push(plugin && plugin.services && plugin.services.memory === true, 'ctx.memory available to plugin')
push(plugin && plugin.seen && plugin.stage2b && plugin.stage2b.remoteAdvanced === 0, 'remote watermark never advanced')
push(plugin && plugin.stage2b && plugin.stage2b.formalScopeWrites === 0, 'no formal-scope writes')
push(plugin && plugin.stage2b && plugin.stage2b.autoScanEnabled === false, 'auto-scan default off')
push((plugin && (plugin.watermarks.remote || []).length === 0) && ((plugin.watermarks.local || []).length > 0), 'local watermark advanced, remote empty')
push(plugin && plugin.eventLoop && Number.isFinite(plugin.eventLoop.maxMs), 'event-loop delay measured (' + (plugin && plugin.eventLoop && plugin.eventLoop.maxMs) + 'ms max)')
push(plugin && plugin.db && plugin.db.journalMode === 'wal' && Number(plugin.db.synchronous) === 2, 'state DB WAL + synchronous FULL')
push(run.nonLoopbackTcp.length === 0, 'zero non-loopback egress')
push(run.stderrTail.every((line) => !/unhandled|SyntaxError|throw/i.test(line)), 'no plugin/host crash on stderr')

const extraction = (plugin && plugin.extraction) || {}
const skipped = extraction.skipped || []
const written = extraction.writtenRecords || []
const skippedReasons = skipped.reduce((acc, entry) => { acc[entry.reason] = (acc[entry.reason] || 0) + 1; return acc }, {})
const inbox = probe ? probe.records || [] : null

if (phase === 'first') {
  push(extraction.eligibleSessions >= 7, 'eligible sessions >= 7 (' + extraction.eligibleSessions + ')')
  push(extraction.candidates === 6, 'exactly 6 extracted candidates (' + extraction.candidates + ')')
  push(extraction.written === 5, 'exactly 5 candidates written (' + extraction.written + ')')
  push((skippedReasons['duplicate-content'] || 0) >= 1, 'content_digest duplicate skip recorded')
  push(inbox && inbox.length === 5, 'memory store has exactly 5 harvest-inbox records (' + (inbox && inbox.length) + ')')
  push(inbox && inbox.every((record) => (record.tags || []).includes('harvested') && (record.tags || []).includes('pending-review')), 'all records carry harvested/pending-review tags')
  push(inbox && inbox.every((record) => record.kind === 'note' && (record.scope === 'harvest-inbox' || record.scope === 'custom:harvest-inbox')), 'all records are note kind in harvest-inbox')
  push(written.every((entry) => /^[0-9a-f-]{36}$/.test(entry.memoryRecordId || '')), 'each written candidate has a memory_record_id (2PC mapping)')
  push(plugin && plugin.seen && plugin.seen.confirmed === 5, 'seen_digests confirmed=5')
  push((plugin.watermarks.local || []).every((entry) => entry.lane !== 'remote'), 'local rows are local lane only')
  push(probe && (probe.lists || {}).global && probe.lists.global.count === 0, 'no formal-scope records written (global count 0)')
}

if (phase === 'second') {
  push(extraction.written === 0, 'second pass wrote no candidates')
  push(extraction.candidates === 0, 'second pass extracts no new candidates (local watermark gate)')
  push(plugin && plugin.reconcile && plugin.reconcile.confirmed === 5, 'reconcile confirmed all 5 submitted records')
  push(inbox && inbox.length === 5, 'memory store still has exactly 5 records (no duplicates)')
}

if (phase === 'resurrect') {
  push(extraction.written === 0, 'resurrection pass wrote no candidates')
  push(plugin && plugin.reconcile && plugin.reconcile.orphaned >= 1, 'deleted record detected as orphaned (' + (plugin && plugin.reconcile && plugin.reconcile.orphaned) + ')')
  push(inbox && !inbox.some((record) => /RESURRECT/.test(record.content || '')), 'deleted candidate content did not resurrect')
  push(inbox && inbox.length === 4, 'memory store has 4 records after deletion (' + (inbox && inbox.length) + ')')
}

if (phase === 'crash-prepared') {
  push(plugin && plugin.reconcile && (plugin.reconcile.paused || []).length >= 1, 'crash-leftover prepared candidate reported as paused')
  push(plugin && plugin.seen && plugin.seen.prepared >= 1, 'prepared state preserved (not auto-retried)')
  push((plugin.extraction.written || 0) <= 1, 'crash-leftover candidate was not retried (other candidates only)')
  const contents = (probe && probe.records || []).map((record) => record.content)
  push(contents.length === new Set(contents).size, 'no duplicate memory content after crash restart')
  push(inbox && inbox.length === 4, 'memory store record count unchanged by the crashed candidate (' + (inbox && inbox.length) + ')')
}

if (phase === 'crash-write') {
  push(plugin && plugin.reconcile && (plugin.reconcile.paused || []).length >= 1, 'crash-leftover after-write candidate reported as paused')
  push(plugin && plugin.seen && plugin.seen.prepared >= 1, 'prepared row kept for manual review')
  const contents = (probe && probe.records || []).map((record) => record.content)
  push(contents.length === new Set(contents).size, 'no duplicate memory content after crash restart')
  push(inbox && inbox.length === 4, 'memory store has no duplicate record from the interrupted write (' + (inbox && inbox.length) + ')')
}

if (phase === 'version-bump') {
  push(extraction.written === 0, 'extractor_version bump wrote no candidates')
  push(extraction.candidates === 0, 'extractor_version bump re-extracts nothing after the local watermark')
  push(inbox && inbox.length === 4, 'memory store unchanged after extractor_version bump (' + (inbox && inbox.length) + ')')
  push(plugin && plugin.seen && plugin.seen.confirmed === 4 && plugin.seen.prepared === 0, 'seen_digests stays confirmed (no new prepared rows)')
}

const failed = results.filter((entry) => !entry.ok)
console.log(JSON.stringify({
  label,
  phase,
  verdict: failed.length === 0 ? 'PASS' : 'FAIL',
  failed,
  extraction: plugin && plugin.extraction,
  reconcile: plugin && plugin.reconcile,
  seen: plugin && plugin.seen,
  watermarks: plugin && plugin.watermarks,
  eventLoop: plugin && plugin.eventLoop,
  probe: probe && { count: (probe.records || []).length, ids: (probe.records || []).map((record) => record.id), contents: (probe.records || []).map((record) => record.content) },
}, null, 2))
process.exitCode = failed.length === 0 ? 0 : 1
