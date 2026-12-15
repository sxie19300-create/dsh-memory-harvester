# Changelog

## 0.1.0 — 2026-12-15 review fixes

### Correctness

- `scanLimit` now filters sessions that are stable for the active lane (shadow/local/remote) before slicing, so archives larger than the limit can no longer starve new sessions.
- Per-session extraction cap (`200`) no longer skips the tail: the local watermark advances only to the last processed message and the next pass continues (`extraction-capped` note).
- `prepared` leftovers with the same content now block other sessions instead of allowing duplicate inbox records.
- Remote extraction: `prepared` / `submitted` / `orphaned` seen rows pause without advancing the remote lane.
- Remote extraction: a settled budget row without a seen row (`DUPLICATE_REQUEST_ID`) is treated as a definitive already-seen outcome instead of stalling forever.
- Remote extraction: UTC budget day is recomputed at every reservation (safe across UTC midnight); empty trailing windows advance the remote lane to the session tail.
- Usage accounting: `normalizeUsage` requires both input and output values; one-sided usage falls back to the reservation and multiple usage chunks merge by max.
- A stream must emit an explicit accepted finish reason; missing finish and `tool-calls` are `invalid-finish`.
- Pass-level `AbortSignal` now aborts the in-flight isolated call.
- Redaction covers underscore env assignments (`DB_PASSWORD=...`, `GITHUB_TOKEN=...`, bare `token=`), fine-grained PATs, PGP private-key blocks and temporary `ASIA` AWS keys.
- Remote config limits at/below zero no longer fail open to D6 hard caps; they clamp to the floor/fall back with warnings. Fractional `estimatedTokensPerByte` keeps an integer upper bound.
- Idle gate: async `agents.list()` rejection/unsettled state fails closed; disposed sessions clear their pending approvals.
- Store: concurrency check covers reserved rows across UTC days; prepared statements are cached; reconcile no longer rewrites `updated_at` for already-confirmed rows.

### Performance

- Default `mode:'off'` no longer records per-session evidence; evidence log is an O(1) ring buffer.
- Measured on Node 24.20 / Windows: 100k idle events ~537ms → ~14.5ms; full-capacity log push 435.6ms → 49.0ms (8.9x); 20k cached watermark reads 154.9ms → 46.1ms (3.4x).

### Tooling / docs

- Test entry fixed for Node 24.20: `node --test test/` no longer expands directories; use `node test/run-all.mjs` (npm test).
- Public-tree sanitization placeholders, MIT license and package metadata.
