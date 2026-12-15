// Test-only fault simulation: remove one session's `local` watermark, modelling
// watermark loss (crash/restore) so a previously harvested source can be
// re-extracted. Touches only the harvester's own state DB.
import fs from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const dbPath = process.argv[2]
const sessionId = process.argv[3]
if (!dbPath || !sessionId) {
  console.error('usage: node simulate-watermark-loss.mjs <dbPath> <sessionId>')
  process.exit(2)
}
const db = new DatabaseSync(dbPath)
const before = db.prepare('SELECT lane, session_id, last_seq FROM scan_watermarks WHERE session_id = ?').all(sessionId)
const deleted = db.prepare("DELETE FROM scan_watermarks WHERE lane = 'local' AND session_id = ?").run(sessionId)
const after = db.prepare('SELECT lane, session_id, last_seq FROM scan_watermarks WHERE session_id = ?').all(sessionId)
db.close()
const result = { at: new Date().toISOString(), dbPath, sessionId, before, changes: deleted.changes, after }
fs.writeFileSync('<workspace>\\codex记忆插件\\dme-test\\evidence\\stage-2b-watermark-loss.json', JSON.stringify(result, null, 2))
console.log(JSON.stringify(result, null, 2))
