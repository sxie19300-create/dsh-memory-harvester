// Stage 2C budget/state evidence: read the state DB after a remote pass.
import fs from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const dbPath = process.argv[2]
const label = process.argv[3] || 'remote'
if (!dbPath || !fs.existsSync(dbPath)) {
  console.error('usage: node budget-evidence.mjs <dbPath> [label]')
  process.exit(2)
}
const db = new DatabaseSync(dbPath, { readOnly: true })
const rows = (sql) => db.prepare(sql).all()
const budget = rows('SELECT id, utc_date, request_id, lane, reserved_input, reserved_output, settled_input, settled_output, status, created_at, settled_at FROM budget_ledger ORDER BY id')
const seen = rows('SELECT candidate_key, source_key, content_digest, memory_record_id, status, extractor_version, created_at, updated_at FROM seen_digests ORDER BY id')
const watermarks = rows('SELECT lane, session_id, last_seq, last_event_time FROM scan_watermarks ORDER BY lane, session_id')
const daily = {}
for (const row of budget) {
  const day = row.utc_date
  const input = row.settled_input !== null ? row.settled_input : row.reserved_input
  const output = row.settled_output !== null ? row.settled_output : row.reserved_output
  daily[day] = daily[day] || { calls: 0, input: 0, output: 0, reserved: 0 }
  daily[day].calls += 1
  daily[day].input += input
  daily[day].output += output
  if (row.status === 'reserved') daily[day].reserved += 1
}
const out = { at: new Date().toISOString(), dbPath, userVersion: rows('PRAGMA user_version')[0].user_version, budget, seen, watermarks, daily }
const file = '<workspace>\\codex记忆插件\\dme-test\\evidence\\stage-2c-' + label + '-state.json'
fs.writeFileSync(file, JSON.stringify(out, null, 2))
console.log(JSON.stringify({ label, file, budgetRows: budget.length, seenRows: seen.length, remoteWatermarks: watermarks.filter((row) => row.lane === 'remote').length, daily }, null, 2))
db.close()
