-- dsh-memory-harvester own state DB, schema version 1 (PRAGMA user_version = 1).
-- Exactly three business tables. Stage 2A only writes scan_watermarks rows for
-- lane 'shadow'; seen_digests and budget_ledger are created but MUST stay empty.

CREATE TABLE IF NOT EXISTS scan_watermarks (
  lane TEXT NOT NULL CHECK (lane IN ('shadow','local','remote')),
  session_id TEXT NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT -1,
  last_event_time INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (lane, session_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS seen_digests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  candidate_key TEXT NOT NULL,
  source_key TEXT NOT NULL,
  content_digest TEXT NOT NULL,
  memory_record_id TEXT,
  status TEXT NOT NULL DEFAULT 'prepared'
    CHECK (status IN ('prepared','submitted','confirmed','rejected','superseded','orphaned')),
  extractor_version TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS seen_digests_candidate_key
  ON seen_digests(candidate_key);
CREATE INDEX IF NOT EXISTS seen_digests_source_key ON seen_digests(source_key);
CREATE INDEX IF NOT EXISTS seen_digests_content_digest ON seen_digests(content_digest);
CREATE INDEX IF NOT EXISTS seen_digests_memory_record_id ON seen_digests(memory_record_id);
CREATE INDEX IF NOT EXISTS seen_digests_status ON seen_digests(status);

CREATE TABLE IF NOT EXISTS budget_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  utc_date TEXT NOT NULL,
  request_id TEXT NOT NULL,
  lane TEXT NOT NULL DEFAULT 'local' CHECK (lane IN ('local','remote')),
  reserved_input INTEGER NOT NULL DEFAULT 0,
  reserved_output INTEGER NOT NULL DEFAULT 0,
  settled_input INTEGER,
  settled_output INTEGER,
  status TEXT NOT NULL DEFAULT 'reserved'
    CHECK (status IN ('reserved','settled','released','orphaned')),
  created_at INTEGER NOT NULL,
  settled_at INTEGER
);

CREATE INDEX IF NOT EXISTS budget_ledger_utc_date ON budget_ledger(utc_date);
CREATE INDEX IF NOT EXISTS budget_ledger_status ON budget_ledger(status);
CREATE UNIQUE INDEX IF NOT EXISTS budget_ledger_request_id ON budget_ledger(request_id);
