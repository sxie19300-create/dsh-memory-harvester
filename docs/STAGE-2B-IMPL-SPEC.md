# Stage 2B Implementation Spec — CandidateWriter + deterministic extraction + 2PC

Status: internal implementation spec (Stage 2B). Do NOT publish, do NOT touch production, do NOT implement Stage 2C.

## 0. Hard constraints

- Work only inside `<workspace>\dsh-memory-harvester\`. Stage 2A code stays; extend it.
- No third-party dependencies, ESM, Node 24, Windows.
- **Zero network / zero model calls.** Never import/create any LLM, never call `ctx.llm`, never create agents.
- **Zero direct memory-store tampering**: never read/write `memory-store/**` JSONL, never use the panel HTTP API, never call `ctx.memory.store`, `wipeAllRecords`, `importRecords`, `forget`, `createRecord`, `reviseRecord`, `moveRecords`, `exportAll`, `saveHook`, `injectSettings`. Only `ctx.memory.save(...)` (user-approved candidate write path) and `ctx.memory.getByIds(...)` (reconciliation reads) are allowed in the writer/reconciler.
- Keep Stage 2A safety guards: `scan_watermarks` local lane is the only advanced lane in Stage 2B; `remote` must throw `LANE_NOT_AUTHORIZED_IN_STAGE_2B`; shadow lane may still be advanced by the read-only scan as in 2A.
- Default install state = no automatic scanning (`mode` default `'off'`). Auto-scan is opt-in via config only (D8.4).
- Do not modify `@restregular/dsh-memory` sources, do not fork it.
- Every scan batch is bounded (config `maxCandidatesPerScan`, default 5) and must yield the event loop between writes/reads.

## 1. Verified host API facts (from isolated probe, 2026-12-11)

Runtime probe in a profile mounting `@restregular/dsh-memory@0.60.2` + this plugin confirmed:

- `ctx.memory.save({content, scope:'custom:harvest-inbox', kind:'note', tags:['harvested','pending-review'], importance})` works **without an agent**, returns the created record.
- Returned `record.scope` is **normalized to the bare custom name `harvest-inbox`** (no `custom:` prefix) — verification must accept `harvest-inbox` and `custom:harvest-inbox`.
- `record.tags` keeps exactly what was passed; `record.source` is `{origin:'explicit'}`; `record.id` is a 36-char UUID.
- `ctx.memory.getByIds([id])` works without an agent and accepts full UUID **or 8+ char prefix**.
- `ctx.memory.forget({id})` works without an agent and physically removes the record (removed=1, then getByIds=0).
- Raw `save` does **not** restrict scope: a `global` write succeeds. Therefore the candidate scope lock must be enforced by our writer, not by dsh-memory.

## 2. New modules (create; do not rewrite 2A modules beyond the listed small changes)

```
src/candidate/writer.mjs       CandidateWriter (D3 runtime guard)
src/extract/rules.mjs          deterministic preference / remember / decision extraction
src/harvest/harvester.mjs      harvest pass: scan -> reconcile -> extract -> 2PC -> local watermark
src/harvest/reconcile.mjs      getByIds reconciliation + conservative pausing
src/harvest/fault.mjs          test-only fault-injection hook (env driven, default inert)
```

Small changes allowed:
- `src/store/store.mjs`: add Stage 2B APIs (see §3) and lane guard message for remote.
- `src/plugin.mjs`: add `mode:'harvest-once'` (default still `off`), wire harvester, evidence, `exitAfterRun`, fault hooks.
- `src/config.mjs`: add `extractorVersion` (default `stage2b-local-v1`), `maxCandidatesPerScan` (default 5, 1..50), `eventLoopResolutionMs` (default 20), `memoryScope` (internal constant, not user-overridable — reject override), `faultAfterPrepared`, `faultAfterWrite` (test-only, env `DME_HARVESTER_FAULT` overrides).
- `README.md`: document Stage 2B behavior, data model, 2PC, anti-resurrection boundary, and default-off.

## 3. State DB additions (Stage 2B)

Keep the same 3 business tables (no new tables). Use existing columns:

- `scan_watermarks`: Stage 2B advances **`local`** per session after all its candidates are durably persisted; shadow may still be advanced by the read-only scan; `remote` stays forbidden.
- `seen_digests`: `status` lifecycle `prepared -> submitted -> confirmed`, plus `orphaned` for conservative pausing. `candidate_key`, `source_key`, `content_digest`, `extractor_version`, `memory_record_id`, timestamps as in 2A.
- `budget_ledger`: untouched in 2B (0 rows).

New store APIs (unit-tested):
- `advanceLocalWatermark({sessionId, lastSeq, lastEventTime, now})` — only lane `local`; throws `LANE_NOT_AUTHORIZED_IN_STAGE_2B` for `remote`.
- `insertPreparedCandidate({candidateKey, sourceKey, contentDigest, extractorVersion, now})` → returns row; throws on duplicate `candidate_key` (`CANDIDATE_ALREADY_EXISTS`), with the existing row returned via `getSeenDigestByCandidateKey`.
- `markSubmitted(candidateKey, memoryRecordId, now)` — only from status `prepared`.
- `markConfirmed(candidateKey, now)`, `markOrphaned(candidateKey, reason?, now)`.
- `getSeenDigestByCandidateKey`, `getSeenDigestBySourceKey`, `listSeenDigests({status, limit})`, `countSeenDigestsByStatus()`.
- `recordFaultMarker(kind)`? Not needed — faults are process exits, no extra table.
- Constructing the store with `{allowStage2B:false}` (default) makes all seen_digests/local-watermark writes throw `NOT_AUTHORIZED_IN_STAGE_2A`; the plugin opens it with `allowStage2B:true` only in `harvest-once` mode.

## 4. CandidateWriter (D3)

```js
createCandidateWriter({ memory, logger })
// All methods throw CandidateWriterError(code, message) — no silent coercion.
validateCandidate(input)
  // rejects (runtime, before any memory call):
  //  - unknown/extra keys beyond {content, ruleKind, importance?}
  //  - input.scope / input.supersedes / input.contradicts / input.initial / input.id / input.tags present
  //  - content not a non-empty string, length > 4000
  //  - formal scope attempt, kind other than 'note', tags override
  // errors: FORBIDDEN_FIELD, FORMAL_SCOPE, INVALID_KIND, INVALID_CONTENT, INVALID_TAGS
async write(input)                      // validate -> memory.save(forced payload) -> verify -> return record
async getById(id)                        // wrapper for memory.getByIds([id]) -> record|null
async exists(id)                         // boolean
```

Forced payload (hard-coded, not configurable):
```js
{
  content: input.content,
  scope: 'custom:harvest-inbox',
  kind: 'note',
  tags: ['harvested', 'pending-review', ...(input.ruleKind ? ['rule:'+input.ruleKind] : [])],
  importance: 0.5,      // fixed; no supersedes, no contradicts, no initial, no expiresAt
}
```
Post-write verification: returned record's scope must be `harvest-inbox` or `custom:harvest-inbox`, kind `note`, tags must include both required tags; otherwise throw `WRITER_RESPONSE_MISMATCH` (do not delete/retry; the harvester marks the candidate `orphaned` and reports).

Do NOT expose any method that takes a record id for modification, scope, or options. The writer object must be frozen.

## 5. Deterministic extraction (no model)

`src/extract/rules.mjs : extractCandidates(precleaned, {sessionId, maxCandidates})`

Input messages: `[{seq, time, text}]` (already pre-cleaned to `source.kind==='user'` by the 2A pipeline).
Rules are ordered and mutually exclusive per message; at most one candidate per message:

1. **remember** — explicit remember instruction:
   - regex: `/(?:请)?记住[：:\s]*(.+)$/` (Chinese) or `/\bremember(?: that)?[:,]?\s*(.+)$/i` (English)
   - content: captured group, trimmed; if empty/short (<4 chars) skip the whole rule.
2. **preference** — explicit stable preference:
   - markers: `我习惯`, `我偏好`, `我更喜欢`, `我一般用`, `我通常用`, `以后都用`, `请统一用`, `请优先用`, `优先使用`, `不要用`, `以后不要`, `我要求用`, `统一用`
   - content: the sentence (split on `。！？!?；;\n`) containing the marker, trimmed; require length >= 8; if multiple markers in one message take the first sentence.
3. **decision** — explicit project decision marker:
   - markers: `我们决定`, `决定：`, `最后决定`, `方案定为`, `结论是`, `约定：`, `以后统一`, `拍板`, `最终选择`
   - content: the sentence containing the marker; require length >= 8.

Content normalization: collapse whitespace/newlines to single space, trim, strip leading list bullets (`-`, `*`, `1.`), strip trailing punctuation only for hashing? Keep content as-is after normalization (trim). `content` must not contain `source.kind` non-user envelopes.
Per message cap: content <= 480 chars (truncate with `…` and set `truncated:true`).
Cross-message dedupe inside a session: identical normalized content → keep first.
`ruleKind` is `'remember' | 'preference' | 'decision'`.

Identifiers (candidate identity must be stable across `extractor_version` and content rewrites):
```js
sourceKey    = 'sha256:' + sha256('dme2b:source:' + sessionId + ':seq:' + messageSeq + ':rule:' + ruleKind)
candidateKey = 'sha256:' + sha256('dme2b:candidate:' + sourceKey)
contentDigest= 'sha256:' + sha256(normalizedContent)
```
No version, timestamp, or content in `sourceKey`/`candidateKey`.

## 6. Harvest pass (`src/harvest/harvester.mjs`)

`runHarvestOnce({sessionQuery, memory, store, config, logger, now})`:
1. **Reconcile first** (before reading sessions): see §7.
2. Read sessions with the Stage 2A scanner eligibility (confirmed-ended, 6h idle, no subagent, no pending approval/tool/job, unknown event rejected) and pre-clean; reuse 2A modules.
3. For each eligible session (bounded by `scanLimit`/`maxCandidatesPerScan`):
   - determine `startSeq = localWatermark.lastSeq + 1`; only messages with `seq >= startSeq` are candidates (idempotent across passes even if shadow advanced).
   - extract candidates; for each, in order:
     a. if `getSeenDigestByCandidateKey(candidateKey)` exists → `skip:already-seen` (no write, no retry);
     b. else if any `confirmed/submitted` row has same `contentDigest` → `skip:duplicate-content`;
     c. else `insertPreparedCandidate` (single short transaction);
     d. fault hook `faultAfterPrepared`;
     e. `writer.write(...)` → record;
     f. fault hook `faultAfterWrite` (crash after write, before submitted);
     g. `markSubmitted(candidateKey, record.id)`; then `getById` verify; `markConfirmed(candidateKey)`.
   - only after every candidate of the session is durably persisted **and** the local watermark advanced successfully, call `advanceLocalWatermark({sessionId, lastSeq: session.lastEventTime seq, lastEventTime})`.
   - If any write fails: do not advance the local watermark; mark the candidate `orphaned` and report; continue with the next session.
4. Event-loop delay measurement: `monitorEventLoopDelay({resolution})` around the pass; record `maxMs`, `meanMs`, `p99Ms`, `samples` in evidence.
5. Batch control: `maxCandidatesPerScan` caps the number of **writes** per pass; candidates beyond the cap are reported as `deferred` (and the local watermark for that session is NOT advanced).

## 7. Reconciliation + conservative 2PC recovery (`src/harvest/reconcile.mjs`)

`reconcile({store, memory, logger, now})`:
- For every row with `status in ('submitted','confirmed')` and non-null `memory_record_id`:
  - `memory.getByIds([memory_record_id])`
  - found → `markConfirmed` (idempotent)
  - not found → `markOrphaned` and report `{candidateKey, memoryRecordId, reason:'record-not-found (deleted or archived)'}` — **never re-write**.
- For rows with `status='prepared'` (any `memory_record_id`, including crash leftovers):
  - **do not retry**. Report as `{candidateKey, status:'paused', reason:'crash-leftover prepared state; manual review required'}`; optionally `markOrphaned` when `memory_record_id` is null and created_at is older than `now - 2*idleMs`? — Keep it simple and conservative: leave `prepared` untouched, report every pass; do NOT advance that session's local watermark.
- Return `{checked, confirmed, orphaned, paused: [...], ok}` and put it in evidence.
- Reconcile must never mutate memory (no forget/no delete).

## 8. Evidence (adds `mode:'harvest-once'`)

```json
{
  "ok": true, "mode": "harvest-once", "at": "...", "plugin": "dme-harvester", "version": "0.1.0",
  "config": { "extractorVersion": "stage2b-local-v1", "maxCandidatesPerScan": 5, "autoScan": false },
  "services": { "sessionQuery": true, "agents": true, "memory": true },
  "reconcile": { "checked": 2, "confirmed": 2, "orphaned": 0, "paused": [] },
  "extraction": {
    "eligibleSessions": 3, "candidates": 4, "written": 3, "deferred": 1,
    "skipped": [{ "candidateKey": "...", "sourceKey": "...", "reason": "already-seen" }],
    "writtenRecords": [{ "candidateKey": "...", "memoryRecordId": "...", "ruleKind": "preference" }]
  },
  "watermarks": { "shadow": [], "local": [{ "sessionId": "...", "lastSeq": 6 }], "remote": [] },
  "seen": { "prepared": 0, "submitted": 0, "confirmed": 3, "orphaned": 0 },
  "stage2b": { "remoteAdvanced": 0, "formalScopeWrites": 0, "autoScanEnabled": false },
  "eventLoop": { "maxMs": 12.3, "meanMs": 1.1, "p99Ms": 8.2, "samples": 120, "resolutionMs": 20 },
  "db": { "path": "...", "schemaVersion": 1, "journalMode": "wal", ... },
  "timing": { "harvestMs": 512, "maxOpMs": 9 },
  "notes": []
}
```
Also write the same evidence atomically to `evidenceFile` and exit 0 when `exitAfterRun`.

## 9. Fault-injection hooks (test/acceptance only)

Read `process.env.DME_HARVESTER_FAULT` (values `after-prepared`, `after-write`). Only active when `config.mode === 'harvest-once'` and env is set; then `process.exit(9)` at the hook. Default: inert. Document as test-only.

## 10. Unit tests (must pass alongside 2A tests)

Add:
- `test/writer.test.mjs` (~10): valid write payload shape; reject `scope`, `supersedes`, `contradicts`, `initial`, `id`, `tags`, extra keys, formal scope, wrong kind, empty content; frozen writer; response mismatch throws; getById/exists wrappers.
- `test/rules.test.mjs` (~12): remember/preference/decision extraction, no-match messages, injected envelopes ignored, dedupe, cap/truncate, stable source/candidate keys across content rewrite and extractorVersion bump, contentDigest changes with content.
- `test/harvest.test.mjs` (~12): first pass writes & advances local only; second pass 0 writes (`already-seen`); new content in same session → new candidate; write failure → no local advance + orphaned; crash-leftover prepared paused & never retried; confirmed→deleted → orphaned on reconcile and never rewritten; extractorVersion bump + content rewrite same sourceKey → no new write; maxCandidatesPerScan deferral; remote lane forbidden.
- Keep Stage 2A tests green.

Use fake `memory` (save/getByIds/forget) and fake sessionQuery; temp SQLite DB with `allowStage2B:true`; fake clock.

## 11. Constraints on the writer/static guard

- `src/candidate/writer.mjs` must reference only `memory.save` and `memory.getByIds` (the file is grep-audited for banned method names: `createRecord|reviseRecord|forget|importRecords|wipeAllRecords|store\b|moveRecords|exportAll|panel`).
- No `fs` writes outside the state DB + evidence file.
- No `http`/`fetch`.

## 12. README update

Add a Stage 2B section: what is written (custom:harvest-inbox / note / harvested,pending-review), identity model (candidate_key/source_key/content_digest), 2PC states, reconciliation semantics (deleted/archived indistinguishable → orphaned/paused, never re-written), default-off auto-scan, event-loop measurement, fault-injection test hooks, and the known anti-resurrection residual boundary (D4: 查不到 ≠ 已删除; 不复活但可能长期保留孤立行).
