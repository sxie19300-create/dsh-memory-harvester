// Stage 2A schema evidence: read the real state DB produced by an acceptance
// scan and record PRAGMAs, tables, columns, indexes and row counts.
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const dbPath = process.argv[2] || '<workspace>\\codex记忆插件\\dme-test\\home\\harvester\\state-scanA.sqlite3'
const outFile = '<workspace>\\codex记忆插件\\dme-test\\evidence\\stage-2a-schema.json'
const db = new DatabaseSync(dbPath, { readOnly: true })
const pragma = (name) => db.prepare(`PRAGMA ${name}`).all()
const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' ORDER BY name").all()
const indexes = db.prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL ORDER BY name").all()
const columns = Object.fromEntries(tables.map((table) => [table.name, db.prepare(`PRAGMA table_info(${JSON.stringify(table.name)})`).all().map((column) => ({ name: column.name, type: column.type, notnull: column.notnull, pk: column.pk }))]))
const counts = Object.fromEntries(tables.map((table) => [table.name, db.prepare(`SELECT COUNT(*) AS n FROM ${JSON.stringify(table.name)}`).get().n]))
const evidence = {
  at: new Date().toISOString(),
  dbPath,
  userVersion: pragma('user_version')[0].user_version,
  journalMode: pragma('journal_mode')[0].journal_mode,
  synchronous: pragma('synchronous')[0].synchronous,
  busyTimeout: pragma('busy_timeout')[0].timeout,
  foreignKeys: pragma('foreign_keys')[0].foreign_keys,
  integrity: pragma('quick_check')[0].quick_check,
  tables: tables.map((entry) => entry.name),
  tableSql: Object.fromEntries(tables.map((entry) => [entry.name, entry.sql])),
  indexes: indexes.map((entry) => ({ name: entry.name, table: entry.tbl_name, sql: entry.sql })),
  columns,
  counts,
  walFiles: fs.readdirSync(path.dirname(dbPath)).filter((name) => name.startsWith(path.basename(dbPath)) && name !== path.basename(dbPath)),
}
db.close()
fs.writeFileSync(outFile, JSON.stringify(evidence, null, 2))
console.log(JSON.stringify({ outFile, userVersion: evidence.userVersion, journalMode: evidence.journalMode, synchronous: evidence.synchronous, busyTimeout: evidence.busyTimeout, foreignKeys: evidence.foreignKeys, integrity: evidence.integrity, tables: evidence.tables, indexCount: evidence.indexes.length, counts, walFiles: evidence.walFiles }, null, 2))
