# Stage 2A Implementation Spec — dsh-memory-harvester core plugin

Status: internal implementation spec (Stage 2A). Do NOT publish; do NOT touch production.

## 0. Hard constraints (non-negotiable)

- Work only inside `<workspace>\dsh-memory-harvester\`.
- Windows, Node 24.21.0. No third-party npm dependencies. ESM only (`"type": "module"`).
- **Zero network**: no fetch/http/https/socket code. All data comes from host services.
- **Zero model calls**: never import/create any LLM provider, never call `ctx.llm`, never create agents.
- **Zero writes to `@restregular/dsh-memory`**: this plugin must not depend on or call that plugin, must not import it, must not touch its store. It is a separate independent plugin.
- Read-only over session history: only `ctx.sessionQuery` reads. Never mutate sessions, never call `ctx.sessions.append`, never write to `$DSH_HOME/sessions`.
- SQLite writes are allowed only to the plugin's own state DB (default `<DSH_HOME>/harvester/state.sqlite3`); Stage 2A only writes:
  - `scan_watermarks` rows for lane `shadow`;
  - schema/PRAGMA bootstrap.
  - `seen_digests` and `budget_ledger` tables are created but MUST stay empty in Stage 2A; code must expose repository methods for them but no scan/plugin path may insert rows in this stage.
- Never advance `local` or `remote` watermarks in Stage 2A. Provide an assertion/API guard: writing a non-shadow lane throws `LANE_NOT_AUTHORIZED_IN_STAGE_2A`.

## 1. Package layout (create exactly this)

```
dsh-memory-harvester/
  package.json
  cordis.patch.yml
  README.md
  src/
    plugin.mjs
    config.mjs
    host/types.ts
    host/contract.mjs          (tiny runtime guards + error codes)
    store/schema.sql
    store/store.mjs
    scan/fold.mjs
    scan/preclean.mjs
    scan/scanner.mjs
    idle/tracker.mjs
  test/
    fold.test.mjs
    store.test.mjs
    scanner.test.mjs
    idle.test.mjs
    fixtures/synthetic-sessions.mjs   (pure in-memory fixture builder for unit tests)
```

`package.json`:
```json
{
  "name": "dsh-memory-harvester",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "main": "./src/plugin.mjs",
  "exports": { ".": "./src/plugin.mjs" },
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } },
  "scripts": { "test": "node --test test/" }
}
```

`cordis.patch.yml` must insert one independent Loader entry:
```yaml
- insert:
    - id: dme-harvester
      name: dsh-memory-harvester
```

`src/plugin.mjs` exports `name = 'dme-harvester'` and `apply(ctx, config)`.
Config schema (JSON-friendly, all fields optional):
| field | default | meaning |
|---|---|---|
| `dbPath` | `<DSH_HOME>/harvester/state.sqlite3` | own state DB; must be created recursively |
| `mode` | `'off'` | `'off' | 'scan-once' | 'idle-watch'` (test/acceptance modes; `off` = only register idle tracker) |
| `evidenceFile` | `null` | when set, write one JSON evidence file at the end of the mode run |
| `exitAfterRun` | `false` | test hook: `process.exit(0)` after writing evidence (root-level acceptance only) |
| `idleMs` | `120000` | global idle threshold (120s default; tests inject smaller values) |
| `sessionIdleMs` | `21600000` | 6h session idle threshold |
| `scanLimit` | `200` | max sessions per scan pass |
| `maxMessageChars` | `2000` | pre-clean per-message cap |
| `maxSessionChars` | `8000` | pre-clean per-session cap |
| `longTaskMs` | `0` | idle-watch test hook: simulate a task that sleeps N ms and must observe AbortSignal |

Plugin `apply` must be tolerant: if `ctx.sessionQuery` is missing, record `sessionQueryAvailable:false` and keep idle tracker in `unavailable` state; never throw at boot.

## 2. State DB (`src/store/store.mjs`, `schema.sql`)

Open with `node:sqlite` `DatabaseSync` (`import { DatabaseSync } from 'node:sqlite'`).
On open, in this order:
1. `PRAGMA journal_mode = WAL`
2. `PRAGMA synchronous = FULL`
3. `PRAGMA busy_timeout = 5000`
4. `PRAGMA foreign_keys = ON`
5. `PRAGMA user_version` — if `0`, run schema then `PRAGMA user_version = 1`; if `1`, validate; if `>1`, throw `STATE_DB_FUTURE_VERSION`.
Keep every transaction short: no `await` inside a transaction callback; single statements per call. Expose `db.exec`, `prepare`, and a `close()`.
Record `timing` per public call (performance.now delta) and keep a rolling `maxOpMs` for evidence.

Schema (exactly 3 business tables; no extra business tables; sqlite internal tables are fine):

```sql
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
```

Repository methods (must exist; unit-tested; Stage 2A scan only uses watermark read/advance):
- `getWatermark(lane, sessionId)`
- `listWatermarks(lane)` (ordered by session_id)
- `advanceWatermark({ lane, sessionId, lastSeq, lastEventTime, now })` → throws for lane !== 'shadow' (Stage 2A guard)
- `insertSeenDigest(...)` / `getSeenDigestByCandidateKey(key)` — must throw `NOT_AUTHORIZED_IN_STAGE_2A` when called from any production path; unit tests may call them directly against a temp DB. Simplest safe approach: implement them, but document they are not wired to any scan path; add an `allowStage2B` constructor flag default false and throw when false.
- `reserveBudget(...)` / `settleBudget(...)` — same flag/guard.
- `schemaInfo()` → `{ path, schemaVersion, journalMode, synchronous, busyTimeout, foreignKeys, tables: [...] }` (PRAGMA reads).

## 3. Session fold (`src/scan/fold.mjs`)

Pure function `foldSession(events)` → state; must handle unknown/plugin-merged event types conservatively:

```js
{
  turns: { started: number, closed: number, openTurn: number|null, lastEndReason: string|null },
  steps: { open: number[] /* step keys */ },
  pendingTools: string[] /* callIds with tool/call but no matching tool/result */,
  pendingApprovals: string[] /* approval/asked ids without approval/decided */,
  pendingJobs: string[] /* job/registered jobIds without job/settled */,
  unknownCritical: string[] /* event type not in known-required set without ignorable === true */,
  lastEventTime: number,
  lastSeq: number,
  userMessages: [{ seq, time, text, sourceKind }],
  eventTypes: Record<string, number>
}
```
Rules:
- `turn/start` increments started, sets openTurn; `turn/end` closes it (`openTurn=null`), records `data.reason.kind`.
- `step/start` adds key `turn:step`; `step/end` removes it.
- `tool/call` data `{turn, step, callId}` → pendingTools add; `tool/result` data `{message:{toolCallId}}` → remove.
- `approval/asked` add `data.id`; `approval/decided` remove `data.id`.
- `job/registered` add `data.jobId`; `job/settled` remove `data.jobId`.
- Any event whose `ignorable !== true` and type not in the known set → `unknownCritical`.
- user messages: only `event.type === 'user/message'` and `event.data?.source?.kind === 'user'`; extract text from `data.content` blocks where `block.type === 'text'`; join with `\n`.

Known set: `turn/start`, `turn/end`, `step/start`, `step/end`, `user/message`, `system/message`, `developer/message`, `assistant/message`, `assistant/attempt`, `tool/call`, `tool/result`, `request/header`, `request/context`, `session/compacted` (ignore unknown names systematically: treat any `data` type present in a provided allowlist passed in, default the list above; everything else → unknownCritical).

## 4. Pre-clean (`src/scan/preclean.mjs`)

`preclean(folded, options)` → `{ text, messages, stats }`
- Hard lock: only human user messages (`source.kind === 'user'`) — already filtered by fold; assert again.
- Explicitly drop: tool/result text, assistant text, system/developer text, any source kind other than `user` (e.g. `memory`, `schedule`, `agent-message`, `dsh-session-title-llm`).
- Normalize: collapse CRLF, trim, drop messages whose normalized text is empty or is a pure system-reminder envelope (`<system-reminder>` starts), collapse consecutive duplicate messages, cap each message at `maxMessageChars` (mark `truncated:true`), cap whole session at `maxSessionChars`.
- `stats`: `{ rawUserMessages, kept, droppedBySource, droppedEmpty, droppedDuplicate, droppedSystemReminder, truncatedMessages }`.

## 5. Scanner (`src/scan/scanner.mjs`)

`createScanner(deps)` with deps `{ sessionQuery, store, now: () => Date.now(), config, log }`.
`scanOnce()` → evidence object (see §7). Algorithm:
1. `records = await sessionQuery.listSessions()`.
2. For each record, evaluate eligibility in this order (first failure wins, reason recorded):
   - `header.origin === 'subagent'` → `skip:subagent`
   - `live === true` → `skip:live`
   - `persisted !== true` → `skip:not-persisted`
   - `readSession(id)` throws → `skip:read-failed` (record error message; never crash the pass)
   - fold: `unknownCritical.length > 0` → `skip:unknown-event`
   - `pendingApprovals.length > 0` → `skip:pending-approval`
   - `pendingTools.length > 0` → `skip:pending-tool`
   - `pendingJobs.length > 0` → `skip:pending-job`
   - `openTurn !== null` (turn/start without turn/end) → `skip:open-turn`
   - `lastEndReason === 'interrupted' || 'forked'` → `skip:unconfirmed-end` (cold reads synthesize interrupted; treat as unconfirmed)
   - `steps.open.length > 0` → `skip:open-step`
   - `now() - lastEventTime < sessionIdleMs` → `skip:not-idle-6h`
3. For eligible sessions (sorted by `lastEventTime` ascending, up to `scanLimit`):
   - read existing shadow watermark; `startSeq = watermark.lastSeq + 1`; if no new events → `watermarkStable` count (idempotent, no DB write).
   - preclean folded messages; compute candidate records in memory only:
     `{ sessionId, seq: lastSeq, sourceKey: sha256('session:'+id+':seq:'+lastSeq), contentDigest: sha256(text), textPreview: first 120 chars, textLength: text.length, eventTime: lastEventTime, extractorVersion: 'stage2a-shadow-v1' }`
     (No DB insert of seen_digests — Stage 2A only shadow state. Candidate list is evidence of what future extraction *would* see.)
   - `store.advanceWatermark({ lane:'shadow', sessionId, lastSeq, lastEventTime, now })` — one short transaction.
   - record `{sessionId, lastSeq, advanced:true}`.
4. Return evidence.

Never hold a transaction open across `await`.

## 6. Idle tracker (`src/idle/tracker.mjs`)

`createIdleTracker({ ctx, config, now, evidenceLog })`:
- State machine: `unavailable` | `busy` | `waiting` (quiet window) | `idle-ready` | `task-running` | `aborted`.
- Require services: `ctx.sessionQuery` (for scan) and `ctx.agents` (for reliable global busy state). If either missing → `unavailable`, never start; record reason.
- Listen with `ctx.on(...)` (Cordis):
  - `'session/event'(session, event)`: update `lastInteractionAt = event.time || now()`, increment counters by event type; any event means interaction.
  - `'agent/status'(payload)`: `payload.status === 'running'` → add agent to busy set; `'idle'` → remove.
  - `'agent/disposed'` → remove.
  - `'approval/asked'`? Not a Cordis event; pending approvals are session events observed above; track `approval/asked` / `approval/decided` ids from `session/event` data.
  - `'session/created'` / `'session/disposed'`: keep a live-session set (informational).
- `canStart()`: state must be determined (`sessionQuery` + `agents` present), `busyAgents.size === 0`, `pendingApprovals.size === 0`, `now() - lastInteractionAt >= idleMs`.
- Scheduler: `setTimeout` to re-check when quiet window ends; on any interaction while waiting → clear timer and restart quiet window; on interaction while `task-running` → call current task's `AbortController.abort('interaction')`, mark `aborted`, then restart quiet window after the event.
- Task runner hook (also used by acceptance): `runWhenIdle(taskFn)` where `taskFn({ signal })` returns a promise; evidence log entries `{ at, kind:'state'|'interaction'|'start'|'abort'|'finish'|'skip', state, detail }` appended in memory and flushed to `evidenceFile` when `flush` is called or on `process.exit` hook (test mode only).
- Expose `snapshot()` → `{ state, lastInteractionAt, busyAgents: [...], pendingApprovals: [...], idleMs, canStart, reliability }`.
- Reliability rule: if `ctx.agents` missing, or zero `agent/status` events AND zero `session/event` events received since boot but agents.list() is non-empty? Do NOT guess: if `agents` service exists use `agents.list()` current statuses as initial truth; otherwise unavailable.
- The plugin (config.mode) wires:
  - `idle-watch`: registers tracker, writes evidence log, and if `longTaskMs > 0` schedules `runWhenIdle(async ({signal}) => { await sleep(longTaskMs, signal); })`; `exitAfterRun` waits until evidence has `finish`/`abort` then exits.
  - `scan-once`: runs `scanOnce()` immediately when both services available (retry up to 5s), writes evidence, exits if `exitAfterRun`.
  - `off`: tracker registered, no evidence, no exit.

## 7. Evidence format (acceptance contract — follow exactly)

`evidenceFile` JSON:
```json
{
  "ok": true,
  "mode": "scan-once",
  "at": "2026-12-11T09:00:00.000Z",
  "plugin": "dme-harvester",
  "version": "0.1.0",
  "config": { "idleMs": 120000, "sessionIdleMs": 21600000 },
  "db": { "path": "...", "schemaVersion": 1, "journalMode": "wal", "synchronous": 2, "busyTimeout": 5000, "foreignKeys": true, "tables": ["scan_watermarks","seen_digests","budget_ledger"], "maxOpMs": 3 },
  "services": { "sessionQuery": true, "agents": true },
  "stats": {
    "listed": 7, "eligible": 1, "candidates": 2, "watermarkAdvanced": 1, "watermarkStable": 0,
    "skippedByReason": { "subagent": 1, "pending-tool": 1 }
  },
  "skipped": [{ "sessionId": "...", "reason": "pending-tool", "detail": "callIds=call-1" }],
  "candidates": [{ "sessionId": "...", "seq": 6, "sourceKey": "sha256:…", "contentDigest": "sha256:…", "textPreview": "…", "textLength": 42, "eventTime": 1797000000000 }],
  "watermarks": { "shadow": [{ "sessionId": "...", "lastSeq": 6 }], "local": [], "remote": [] },
  "stage2a": { "seenDigestsRows": 0, "budgetLedgerRows": 0, "localAdvanced": 0, "remoteAdvanced": 0 },
  "timing": { "scanMs": 12 },
  "notes": []
}
```
`idle-watch` evidence: `{ ok, mode:'idle-watch', events: [...], final: {state}, stats:{starts, aborts, interactions} }`.

## 8. Unit tests (must pass with `node --test test/`)

- `fold.test.mjs`: turn/step/tool/approval/job fold; unknown critical event; interrupted reason; lastEventTime/lastSeq.
- `store.test.mjs`: temp DB in `os.tmpdir()`; WAL/FULL/busy_timeout/foreign_keys/user_version=1; 3 tables; indexes exist; unique candidate_key; watermark shadow advance works; non-shadow advance throws; seen_digests insert throws without allowStage2B; short-op timing recorded; reopen preserves watermarks.
- `scanner.test.mjs`: fake `sessionQuery` returning 7 synthetic sessions covering every skip reason + 1 eligible; fake clock (`now`) so eligibility is deterministic; scan twice → second pass `watermarkStable` and unchanged DB row; new event appended → third pass advances only shadow; `stage2a` counters all 0; evidence shape validates.
- `idle.test.mjs`: fake clock + fake event bus (plain EventEmitter-like with `on`); initial unavailable when `agents` missing; with agents: quiet 119s → no start, 120s → start; interaction during task → AbortSignal aborted; interaction while waiting resets timer; approval pending → cannot start.
- All tests must not use real network, real DSH services, or real model.

## 9. README.md

Chinese README covering: purpose (offline history harvest companion plugin), Stage 2A scope (scan + shadow watermark + idle gate only, no extraction, no model calls, no memory writes), install (profile dependency + bundle), config table, state DB path + schema, event/eligibility rules, what is NOT implemented yet (extraction, seen_digests writes, budgets, candidate writes to dsh-memory), safety boundaries, and test command.

## 10. Acceptance hooks required by the root agent

The root agent will run your plugin in isolated profiles and needs:
- plugin boots without throwing when `sessionQuery` exists but `agents` missing, and vice versa;
- `scan-once` writes evidence exactly at `evidenceFile` (atomic temp+rename ok) and exits when `exitAfterRun:true`;
- `idle-watch` with `longTaskMs` writes evidence with `start` then either `abort` (interaction) or `finish`;
- all config overridable through `cordis.patch.yml` entry config `{...}` (Loader config → apply(ctx, config));
- state DB path must be creatable under `<DSH_HOME>/harvester/` and also accept an absolute override.
