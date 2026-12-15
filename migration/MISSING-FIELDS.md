# Missing fields — what a sanitized sample must confirm / 待确认字段清单

`migration/legacy-contract.v1.json` is an **unverified template** (`"verified": false`). Every entry
below is a field, enum or scale the converter *assumes*; until a sanitized sample confirms it, the
converter fails closed (exit 2) at the first place the assumption breaks, and `--write` requires
`--ack-unverified-contract`.

A **sanitized sample** is a copy of a small legacy export with the same *shape* but replaced bodies,
names, paths and tokens (keep ids/statuses/kinds/numbers so the structure is provable). It is passed
with `--source`. It must never come from the live profile directory — export a copy first.

How to use this list: for each row, confirm (yes / no / different value), then edit the contract,
run `--dry-run`, and only consider `verified: true` once every row is answered and the dry-run
report shows the expected counts.

---

## A. Container and top level

| # | Field / question | Why it matters | What the converter does today | How to confirm |
| --- | --- | --- | --- | --- |
| A1 | **Export container**: one JSON object? JSONL? SQLite/LevelDB file? zipped or encrypted archive? | The converter only reads one UTF-8 JSON document. Anything else must be converted before this tool runs. | Rejects non-JSON with exit 2 (`SOURCE_INVALID_JSON`). | Inspect the first bytes of the export copy; confirm it is a single JSON object. |
| A2 | **Encoding**: UTF-8 with/without BOM? UTF-16? GBK? | Wrong decoding turns every body into mojibake and can break the sha256 audit. | Reads UTF-8 and strips one leading BOM. | `file`/hexdump the copy; look for `FE FF`, `FF FE` or BOM-less GBK. |
| A3 | **Top-level `records` key name** and **`version` value** (`1`?) | Wrong key = "no records", wrong version = refusal. | `topLevel.recordsKey = "records"`, `topLevel.versionValue = 1`; a missing/wrong value is exit 2. | Read the top-level keys of the sample. |
| A4 | Are there **multiple vaults/accounts/workspaces** inside one export (arrays of stores)? | The converter expects one flat `records` array. | Ignores uncontracted top-level keys (reported in `notes`); never merges nested stores. | Confirm the export is flat; if nested, a pre-step or a contract change is required. |
| A5 | Do **deleted/expired records** appear in the export at all? | If physical deletes are used, deletion leaves no trace — nothing to migrate and nothing to mis-keep. | No deletion handling beyond declared status/tombstone markers. | Compare record counts before/after deleting one record in a test store. |

## B. Record identity

| # | Field / question | Why it matters | What the converter does today | How to confirm |
| --- | --- | --- | --- | --- |
| B1 | **`id`**: string? unique? stable across exports? format? | Duplicate ids are rejected (`rejected-invalid-shape`), and ids are embedded in `legacy-id-<id>` tags for the audit trail. | `id` must be a non-empty string, unique across the input. | List ids in the sample; check for duplicates. |
| B2 | Is there a **second id** (uuid + hash, or per-vault id)? | A collision risk across merged exports. | Only `id` is used; other id-like fields are ignored. | Inspect a record's full key set. |

## C. Lifecycle: status, deletion, supersession

| # | Field / question | Why it matters | What the converter does today | How to confirm |
| --- | --- | --- | --- | --- |
| C1 | **`status` enum** — exact values and meaning (`active/superseded/retired`?) | An undeclared value aborts the run (`contract.record.status.<value>`); a wrong mapping could keep stale memories. | Declared: `active`, `superseded`, `retired`. Deletion aliases `deleted`/`removed` are understood but **must be declared in the contract** before use. | Collect the distinct `status` values in the sample. |
| C2 | **Deletion model**: physical delete, tombstone row, `deleted: true`, `deletedAt` timestamp, or a separate trash store? | A deleted record that looks active would be migrated as a live memory — the worst failure mode. | Explicit markers (`deletedAt` finite, `deleted: true`, `tombstone: true`) → `excluded-deleted`; an undeclared *status* → abort (contract gap). | Delete one record in a test store, re-export, diff. |
| C3 | **`supersededBy`** — single string or array? `supersedes` — string or array? do they cross scopes? | These records are *not current*; the converter must not keep them. | `supersededBy` present ⇒ `excluded-superseded`; `supersedes` stays a kept record but the link cannot be imported (reported loss). Arrays are accepted for `supersedes`; `supersededBy` must be a string. | Inspect the corrected-record pair in the sample. |
| C4 | Is "retired" different from "superseded"? Is a retired rule still injected? | Misclassification keeps stale rules. | `retired` ⇒ `excluded-retired`. | Compare a retired and a superseded record in the old UI. |

## D. Confirmation signal and numeric scales

| # | Field / question | Why it matters | What the converter does today | How to confirm |
| --- | --- | --- | --- | --- |
| D1 | **What marks a record as human-confirmed?** Numeric `confidence`? A `confirmed` boolean? A `confirmedAt` timestamp? A status? | This decides `confirmed` (formal scope) vs `pending` (`harvest-inbox`). Guessing would promote unverified memory. | `confidence` must be a finite number in `0..1` and **`>= confirmedAt`, which defaults to `1`** — i.e. only *fully* confirmed records are promoted. `--confirm-min-confidence` overrides for one run. | Find how the old UI marks "confirmed/verified" and what value it stores. |
| D2 | **`confidence` scale**: 0–1 or 0–100 / 1–5? | Any out-of-range value aborts the whole run (`record.confidence.scale`) instead of rejecting record by record. | `min 0`, `max 1`; a systemic mismatch is exit 2. | Print min/max of the sample's `confidence`. |
| D3 | **`importance` scale**: 1–5? 0–1? 1–10? | Mapped to the target `0..1` via `(v-1)/4`; a different scale would distort ranking. | `min 1`, `max 5`; any out-of-range/non-numeric value aborts the run (`record.importance.scale`). Missing importance → target default (reported, never invented). | Print min/max of the sample's `importance`. |
| D4 | Are there other ranking fields (`score`, `weight`, `hits`, `usage`)? | They are not importable; `hits`/`usage` can only be noted. | Ignored (uncontracted), never imported. | Inspect the record key set. |
| D5 | Does the target accept **backdated** timestamps at all? | The installed target restamps `createdAt`/`updatedAt` on import (see `migration/README.md` §5). | Records the loss; encodes `legacy-created-YYYYMMDD` as a tag. | Requires a target-side change or a manual post-import patch — out of Stage 3 scope. |

## E. Scope and workspace

| # | Field / question | Why it matters | What the converter does today | How to confirm |
| --- | --- | --- | --- | --- |
| E1 | **`scope` values** used by the old plugin (`global`, `workspace`, `session`, `custom`, …)? | Only `global`/`workspace` are mappable; others are rejected rather than guessed. | `global` → `global`; `workspace` → `project:<path>`; anything else ⇒ `rejected-unknown-scope`. | List the distinct `scope` values. |
| E2 | **`workspace` field**: absolute path? drive-letter form? UNC? case? trailing separators? symlinks? | The target project scope is the literal canonical path; a wrong form creates a *different* scope. | Canonicalizes `/`→`\`, strips trailing separators, uppercases the drive letter only; relative paths are rejected (`workspace:not-absolute`). | Compare the stored path with `process.cwd()` of the old plugin. |
| E3 | Are **session-scoped** records worth keeping? | They are currently dropped (`rejected-unknown-scope`) — conscious data loss. | Rejected, counted, listed in the report. | Count session records; decide whether they belong in the inbox instead (contract change). |
| E4 | How are **custom scopes** named? | Same as E3 — not mappable today. | Rejected; the report lists them. | List custom scope names. |

## F. Content, tags and source

| # | Field / question | Why it matters | What the converter does today | How to confirm |
| --- | --- | --- | --- | --- |
| F1 | **Body field** really `text`? Markdown? max length? | The target limit is 4000 chars; longer bodies are rejected (`content-too-long`) instead of truncated. | `text` must be a string; `trim()` empty ⇒ `excluded-empty`; > 4000 ⇒ `rejected-invalid-shape`. | Max body length in the sample; does the old plugin store Markdown? |
| F2 | **`tags`/`keywords`**: arrays of strings? limits (count/length/charset)? | Tags are merged into the target tag budget (≤16, ≤64 chars). | Trimmed, deduped, truncated to 64 chars; mandatory legacy tags win the 16-slot budget (dropped count reported). | Count tags per record and max tag length. |
| F3 | **`provenance`/`source`**: shape? session ids? message ids? | Not importable — the target has no provenance field. | Counted as a loss; nothing fabricated. | Inspect one record's provenance. |
| F4 | Are bodies already **encrypted/compressed** in the export? | The converter would mask and import ciphertext. | No decryption support; the body is treated as plain text (a real secret could hide). | Check whether sample bodies are readable text. |
| F5 | Are bodies **already redacted** by the old plugin? | Determines whether the credential/PII counters are meaningful. | Masks again (idempotent for already-masked text). | Compare a known-secret test record. |
| F6 | **Which target version will receive the import, and what is its denylist?** | The converter masks against the installed 0.60.2 `lib/provider/secrets.js` denylist (whole PEM block, `sk-`, `gh[pousr]_`, `AKIA`, Slack `xox[baprs]-`, `Bearer`, `api_key/secret/token/password/passwd/pwd =`). A stricter future target can still reject bodies at import. | Masks at least that set; the runbook treats `rejected > 0` at import as stop-and-report, never a reason to loosen masking. | Pin the target version before the import; re-run `--dry-run` after a target upgrade. |

## G. Expiry

| # | Field / question | Why it matters | What the converter does today | How to confirm |
| --- | --- | --- | --- | --- |
| G1 | Expiry field: `expiresAt` / `expiredAt` / TTL seconds? epoch **ms** or **s**? | A seconds-vs-milliseconds mistake marks every record expired (or none). | Both fields accepted as epoch **ms**; finite and `<= --now` ⇒ `excluded-expired`. **Timestamp scale is guarded**: a finite `createdAt`/`updatedAt` below `1e11` (clearly epoch seconds) aborts the whole run with `record.createdAt.scale` / `record.updatedAt.scale`; a non-positive timestamp is an isolated per-record rejection. | Print the magnitude of the value (ms ≈ 13 digits, s ≈ 10). |
| G2 | Does expiry mean *delete*, *stop injecting*, or *archive*? | Affects whether expired records should be re-harvested as history. | Treated as not-current (`excluded-expired`), never imported. | Read the old plugin's expiry behaviour. |

## H. Process questions

| # | Question | Why it matters |
| --- | --- | --- |
| H1 | Which **old plugin version** produced the export, and is the format documented? | Pins the contract version (`legacy-contract.v1.json` vs a `v2`). |
| H2 | Does the old plugin keep **vector embeddings** in the same store? | The target recomputes embeddings; importing them is impossible and unnecessary. |
| H3 | How many records and how large is the store? | The target accepts ≤5000 records per import call — the converter chunks accordingly. |
| H4 | Is a **partial migration** acceptable (only fully-confirmed records promoted, everything else in the inbox)? | That is the current conservative policy; the user must agree before import. |
| H5 | Who reviews the `harvest-inbox` records, and with what UI? | 11 of the 29 synthetic fixture records land there by design; a real store may produce many more. |

## I. What to change in the contract once a row is answered

| Answer | Contract edit |
| --- | --- |
| container/encoding differ | pre-convert the export to UTF-8 JSON; the contract does not change |
| different top-level key/version | `topLevel.recordsKey`, `topLevel.versionValue` |
| `status` has more values | add keys under `record.status`; deletion values **must** use the key name `deleted` or `removed` |
| deletion marker fields differ | ask for a converter change — only `deletedAt`/`deleted`/`tombstone` are honoured today |
| `confidence`/`importance` scale differs | `record.confidence.min/max`, `record.importance.min/max` (mapping adapts automatically) |
| confirmation signal stored elsewhere | ask for a converter change, or export a derived `confidence` in the copy |
| more optional fields to inspect | `record.optional` (informational) |
| everything confirmed | set `"verified": true` — `--write` then no longer needs `--ack-unverified-contract`; keep the old contract version archived |

## J. Recording the target-side losses (already known)

These are **not** open questions — they were verified against the installed target (0.60.2) and are
documented in `migration/README.md` §5: original `createdAt`/`updatedAt` are restamped by the target,
`source`/`provenance` and `supersedes`/`supersededBy` cannot be imported, and the target re-runs its
own credential scan (so masking is mandatory). The converter masks at least the 0.60.2 denylist
(including whole PEM blocks); a stricter future target can still reject a body at import time — that
is a stop-and-report condition, not a reason to weaken masking. If any of these becomes unacceptable,
it is a target-side change request, not a contract change.
