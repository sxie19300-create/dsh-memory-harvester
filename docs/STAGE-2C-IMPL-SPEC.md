# Stage 2C Implementation Spec — remote extraction with isolation, budget and D6 anomaly contract

Status: internal implementation spec (Stage 2C). Do NOT publish, do NOT touch production, do NOT implement Stage 3.
Work only inside `<workspace>\dsh-memory-harvester\`. No npm installs, no third-party deps.

## 0. Hard constraints

1. **Local-only by default**: `remote.enabled` default `false`. A remote call requires ALL of:
   `remote.enabled === true`, `remote.authorized === true`, non-empty `remote.provider`, non-empty `remote.model`.
   Missing any → the mode reports `remote-disabled` / `remote-not-authorized` / `remote-missing-route` and makes **zero** `ctx.llm` calls. **No automatic fallback** to any other provider/model/local lane.
2. **Zero real egress**: automated runs use only the local loopback mock adapter (`dme-test/mock/test-provider.patch.yml` → `llm-pi-ai` provider `dme-mock`). Never call a real provider. Never call `ctx.llm` with anything except an explicitly configured route.
3. **Isolated one-shot call** — exactly one call per message with:
   - `provider`, `model` from config;
   - `messages: [{ role:'user', content:[{ type:'text', text: prompt }] }]` (0 history);
   - **no** `system`, **no** `tools`, **no** `toolHistory`, **no** `sessionId`, **no** other fields except `maxTokens` (1300) and `signal`;
   - a fresh `AbortController` per call; abort on revocation or timeout.
4. **Redaction first**: before calling, run credential/secret scanning locally:
   - high-confidence secrets → **refuse to send** (`blocked-redaction`), settle nothing (no reservation yet), report counts only (never log the secret);
   - medium PII (home path / email) → replace with `<HOME>` / `<EMAIL>` and send;
   - prompt must never contain the raw secret.
5. **Candidate output**: same format as Stage 2B, via the **same** `CandidateWriter` (frozen, only `memory.save`/`getByIds`):
   - scope `custom:harvest-inbox`, kind `note`, tags include `['harvested','pending-review']` + `rule:<kind>` + `origin:remote`;
   - candidate identity: `sourceKey = sha256('dme2c:source:'+sessionId+':seq:'+messageSeq+':remote')`, `candidateKey = sha256('dme2c:candidate:'+sourceKey)` (no version/content/time); at most one candidate per message.
6. **Independent remote watermark**: only `scan_watermarks` lane `remote` is advanced, and only after the message was fully processed (budget settled AND candidate persisted, or a definitive no-candidate/parse outcome). Failures never advance it. Never touch `local` or `shadow` lanes in remote mode.
7. **D6 budget hard caps (constants, config cannot raise)**:
   | cap | value |
   |---|---|
   | calls/day | 3 |
   | input tokens/day | 24000 |
   | output tokens/day | 4000 |
   | input tokens/call | 8000 |
   | output tokens/call | 1300 |
   | concurrency | 1 |
   All day buckets are **UTC calendar days** derived from the reservation time; settlement after UTC midnight still belongs to the reservation's `utc_date`.
   Config fields may only *lower* limits (values above caps are clamped and warned).
8. **Budget ledger is the only remote accounting store** (existing `budget_ledger` table, no schema change):
   - `request_id` = candidateKey (unique);
   - `lane='remote'`;
   - `utc_date` = UTC day of reservation;
   - reserve: `reserved_input = input upper bound`, `reserved_output = 1300`;
   - settle: actual usage, or the reserved values when usage is missing;
   - failures (stream error/abort/invalid output) still settle at reserved (fail-closed, no refunds) and never advance the remote watermark.

## 1. New modules

```
src/remote/redact.mjs        secret scan + redaction (pure)
src/remote/prompt.mjs        deterministic prompt builder + output parser
src/remote/budget.mjs        D6 caps, reservation/settlement facade over the store
src/remote/client.mjs        one-shot ctx.llm.stream client (provider wait, abort, usage capture)
src/remote/remote-extract.mjs orchestration for mode `remote-once`
```

Small changes allowed:
- `src/store/store.mjs`: budget APIs (see §2).
- `src/config.mjs`: remote config block + validation/clamping.
- `src/plugin.mjs`: mode `remote-once`; revocation listener; evidence; exitAfterRun (with the same 1500ms flush delay used by harvest-once).
- `README.md`: Stage 2C section.

## 2. Store budget APIs (transactional, short)

- `reserveRemoteBudget({ requestId, utcDate, inputTokens, outputTokens, now })`:
  one synchronous transaction: read daily committed+reserved totals, check caps, insert `status='reserved'`, return `{ row, usage }`;
  throws `BUDGET_DAILY_CALL_CAP`, `BUDGET_DAILY_INPUT_CAP`, `BUDGET_DAILY_OUTPUT_CAP`, `BUDGET_CONCURRENCY`, `BUDGET_DUPLICATE_REQUEST`.
- `settleRemoteBudget({ requestId, settledInput, settledOutput, usageSource, now })`:
  only from `status='reserved'`; sets settled values + `status='settled'`; `usageSource ∈ 'reported'|'reserved-fallback'|'failure-fallback'`.
- `remoteDailyUsage(utcDate)` → `{ calls, inputTokens, outputTokens, reservedCalls, reservedInput, reservedOutput }` (committed + reserved).
- `getReservedBudget(requestId)` / `listReservedBudgets()` → outstanding reservations (crash leftovers).
- `markBudgetFailed(requestId, reason, now)` → keeps the settled/reserved consumption but records `status='settled'` with a note? No new columns: keep `status='settled'`; failure reason stays in evidence only.
- `prune` is NOT implemented (no deletes in 2C).

## 3. Remote extraction flow (`remote-extract.mjs`)

`runRemoteOnce({ sessionQuery, memory, llm, store, writer, config, logger, now, signal })`:

1. If remote not enabled/authorized/missing route → return evidence with `ok:true, skippedAll:true, reason`, **no llm call**.
2. Preflight: `store.remoteDailyUsage(todayUtc)` must succeed; if the state DB is unavailable/corrupt → return `state-db-unavailable` and **no llm call**.
3. Detect outstanding `reserved` rows: for each, derive `candidateKey` from `request_id`; report as `pending-reservation` (paused, never retried automatically) and skip the matching message.
4. Iterate eligible sessions (reuse Stage 2A scanner eligibility + preclean) ordered by last event time:
   - `startSeq = remoteWatermark.lastSeq + 1`;
   - for each user message with `seq >= startSeq` (one message per call, bounded by remaining call budget):
     a. derive `candidateKey`; if `seen_digests` has it → skip `already-seen`; if a reserved budget row exists for it → skip `pending-reservation`;
     b. redact text → if blocked: skip `blocked-redaction` (no reservation, no call), continue with next message;
     c. estimate input upper bound = `utf8ByteLength(redactedPrompt) + 64`; if `> 8000` → skip `input-upper-bound-exceeded` (no reservation, no call);
     d. reserve budget (transactional); on cap error → stop (report reason, no call);
     e. fault hook `DME_HARVESTER_FAULT=remote-after-reserve` → `process.exit(9)` (test only);
     f. call `client.stream` once with the isolated options and an AbortSignal (`timeoutMs` default 60s; revocation aborts);
     g. settle:
        - usage present → settled actual, `usageSource='reported'`;
        - usage missing (stream ended without usage chunk) → settled = reserved, `usageSource='reserved-fallback'`;
        - error/aborted/invalid finish → settled = reserved, `usageSource='failure-fallback'`, record failure, do **not** advance watermark, **no retry**;
     h. parse JSON output; invalid → settle stays, record `parse-failed`, advance watermark (message processed, prevents retry cost);
     i. valid candidate → `insertPreparedCandidate` (same seen_digests table/statuses), then `writer.write`, then `markSubmitted` + `markConfirmed`; only then advance remote watermark; on writer failure → `markOrphaned`, do not advance;
     j. no candidate output (`candidates: []`) → advance watermark after settlement.
5. Stop when: daily call cap/input cap/output cap reached, concurrency violation, abort, or all eligible messages consumed. Report per-message outcomes.
6. Event-loop delay measured around the pass (same helper as 2B).

### Revocation

- The plugin listens to `ctx.on('dme-harvester/remote-revoke', (reason) => ...)`; while a call is in flight, abort its controller with `'revoked'`.
- Test hook: `DME_HARVESTER_REVOKE_AFTER_MS=<n>` → after the call starts, emit the revoke event after n ms (test only; documented).
- Acceptance must prove the abort is immediate and no candidate is written / watermark not advanced.

### Provider readiness

- Poll `ctx.llm.listProviders()` for `config.remote.provider` up to `providerWaitMs` (default 8000). If absent → fail closed (`provider-unavailable`), no call.
- Do not call `ctx.llm.stream` before the route is listed.

## 4. Prompt & parser

Prompt (deterministic, English/Chinese mixed allowed, no secrets):
```
You extract durable memory candidates from one user message.
Return ONLY compact JSON: {"candidates":[{"content":"...","ruleKind":"preference|remember|decision"}]}
At most ONE candidate. Use the original wording. If nothing qualifies return {"candidates":[]}.
User message:
<<<
{redactedText}
>>>
```
Parser: extract the first balanced JSON object, validate `candidates` array, at most 1 item, content string 1..480 chars, ruleKind in enum; never trust model for scope/tags (writer forces them). Invalid → `parse-failed`.

## 5. Evidence (`mode:'remote-once'`)

```json
{
  "ok": true, "mode": "remote-once", "plugin": "dme-harvester", "version": "0.1.0",
  "remote": { "enabled": true, "authorized": true, "provider": "dme-mock", "model": "dme-mock-model", "calls": 1, "skippedAll": false },
  "caps": { "dailyCalls": 3, "dailyInputTokens": 24000, "dailyOutputTokens": 4000, "perCallInputTokens": 8000, "perCallOutputTokens": 1300, "concurrency": 1 },
  "budget": { "date": "2026-12-11", "before": {...}, "after": {...}, "reserved": [{ "requestId": "...", "reservedInput": 120, "reservedOutput": 1300 }], "settled": [{ "requestId": "...", "input": 14, "output": 8, "usageSource": "reported" }] },
  "redaction": { "scanned": 4, "blocked": 1, "redacted": 1 },
  "outcomes": [{ "sessionId": "...", "seq": 1, "candidateKey": "...", "status": "written|already-seen|pending-reservation|blocked-redaction|input-upper-bound-exceeded|parse-failed|failure|no-candidate", "detail": "..." }],
  "written": [{ "candidateKey": "...", "memoryRecordId": "...", "ruleKind": "remember" }],
  "watermarks": { "remote": [{ "sessionId": "...", "lastSeq": 1 }], "localUnchanged": true },
  "seen": { "prepared": 0, "submitted": 0, "confirmed": 1, "orphaned": 0 },
  "failure": null,
  "eventLoop": { "maxMs": 1, "meanMs": 1, "p99Ms": 1, "samples": 10, "resolutionMs": 20 },
  "db": { ... },
  "timing": { "remoteMs": 100, "maxOpMs": 5 },
  "notes": []
}
```
Write atomically to `evidenceFile`; `exitAfterRun` -> 1500ms delay then `process.exit(0)`.

## 6. Config additions (all optional; effective caps clamped to D6)

```yaml
remote:
  enabled: false
  authorized: false
  provider: ''
  model: ''
  maxTokensPerCall: 1300        # clamped <= 1300
  timeoutMs: 60000
  providerWaitMs: 8000
  dailyCallLimit: 3             # clamped <= 3
  dailyInputTokenLimit: 24000    # clamped <= 24000
  dailyOutputTokenLimit: 4000    # clamped <= 4000
  perCallInputTokenLimit: 8000   # clamped <= 8000
  perCallOutputTokenLimit: 1300  # clamped <= 1300
  concurrency: 1                 # must be 1 (clamped)
  estimatedTokensPerByte: 1      # estimator: bytes * this + 64 overhead (>=1 required)
```
Mode: `remote-once` (new MODES entry); default `mode` stays `'off'`.

## 7. Tests to add (must pass; keep 93 existing)

- `test/redact.test.mjs`: sk-*, ghp_*, AKIA*, Bearer, private key block, password assignment → blocked; home path/email → redacted; clean text untouched; counts only, no secret in output.
- `test/budget.test.mjs`: caps (calls/input/output) transactional; per-call caps; duplicate request id; concurrency rejection; UTC date bucketing; settlement after midnight stays original day; reserved counts toward usage; settle only from reserved; missing usage fallback; daily totals.
- `test/remote.test.mjs`: disabled/unauthorized/missing-route → zero llm calls; provider-unavailable → zero calls; redaction block → zero calls; upper-bound over 8000 → zero calls; successful one-shot call with exact options (assert no system/tools/toolHistory/sessionId) + written via writer + remote watermark advanced; usage missing → reserved-fallback; error finish → no watermark advance, settled reserved, `rejected`/failure recorded, second run does not retry; crash-leftover reserved → paused & no retry; state DB unavailable → zero calls; revoke aborts stream and no write; local watermark untouched.
- Fake llm: async generator honoring `options.signal`, scripted chunks (`text-delta`, `usage`, `finish`), can throw/abort/omit usage; records the exact options it received.

## 8. README §14

Document: local-only default, explicit authorization + provider/model requirement, redaction behavior, one-shot isolated call contract, D6 caps and UTC accounting, reserve/settle semantics (no refunds, crash keeps reservation), independent remote watermark, no auto retry/fallback, evidence, fault hooks, and the residual boundary that mock tests prove only the local budget/isolation plumbing (not real provider behavior).
