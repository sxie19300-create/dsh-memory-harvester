# Stage 3 Implementation Spec — 只读旧记忆迁移转换器（模板模式）

Status: internal implementation spec (Stage 3). **Do NOT touch production**, do NOT read
`C:\Users\<user>\.dsh` (any file, any metadata), do NOT install anything into a profile, do NOT run
`git push`, do NOT add network code. Work only inside
`<workspace>\dsh-memory-harvester\` and `<workspace>\dme-test\`.

Stage 3 authorization (user, 2026-12-11): only produce a **read-only migration converter** and the
**manual switch runbook**. The converter is a *template* because the user has not supplied a
sanitized sample of the old plugin store; therefore it must be schema-contract driven, never
reverse-engineer the format from production data, and must fail closed on every unverified field.

## 0. Hard constraints

1. **P1-3**: the converter must never read production memory or a production database. It reads only
   a path passed with `--source`, and it refuses paths under `%USERPROFILE%\.dsh\memory` (case
   insensitively, resolved through `realpath` where possible). No override flag.
2. **Read-only source**: open the source read-only, compute sha256 before/after, and abort if the
   source changed during the run. Never write beside the source; require an explicit `--out`
   directory outside the source directory and outside `%USERPROFILE%\.dsh`.
3. **Zero egress**: no `http/https/net/tls/dgram/fetch/WebSocket` imports or calls anywhere in
   `migration/` or `tools/stage3/`. No package install.
4. **Zero profile/DSH changes**: the converter is a plain Node ESM command; it never imports DSH or
   `@restregular/dsh-memory`, never opens a Cordis host, never writes a profile.
5. **Dry-run by default**: running without `--write` writes nothing (only stdout JSON / optional
   `--report-json <file>`), and reports dispositions + missing fields.
6. **No raw secret/PII in artifacts**: logs, reports, manifests and the bundle must not contain the
   fixture secrets or e-mail addresses verbatim (they are masked by policy; report category counts
   and record ids only).
7. Node 24, zero third-party dependencies, pure ESM. Reuse the pure helper
   `../src/remote/redact.mjs` (`redactPii`) for PII replacement; do not modify it.

## 1. Deliverables

```
dsh-memory-harvester/
  migration/
    README.md                     # usage, guarantees, contract, limitations, exit codes
    MISSING-FIELDS.md             # fields/questions a sanitized sample must confirm
    legacy-contract.v1.json       # machine-readable input contract (verified:false)
    convert-legacy.mjs            # the read-only converter (single entry, exported pure helpers)
    fixtures/synthetic-legacy.v1.json   # our own synthetic sample (no real data)
    test/convert.test.mjs         # unit tests (import from ../../test/run-all.mjs)
  tools/stage3/
    run-dryrun.mjs                # runs converter on the synthetic fixture into dme-test/stage3/
    verify-output.mjs             # independent validator of bundle+manifest+report
    source-guard.mjs              # static audit: no network/production paths/DSH imports
    fingerprint.mjs               # sha256 tree fingerprint of the harvester package for pinning
  docs/STAGE-3-DELIVERABLES.md    # written by lead, not by this spec's implementer
  docs/MIGRATION-RUNBOOK.md       # written by lead
```

Add exactly one import line to `test/run-all.mjs`: `// Stage 3` + `import './migration.test.mjs'`.
Do not change any Stage 2A/2B/2C source or test.

## 2. Input contract (`legacy-contract.v1.json`)

The old plugin format is **documented but unverified** (it was recorded in an earlier draft; Stage 3
must not confirm it against production). Encode it as an explicit, editable contract:

```json
{
  "contract": "legacy-minimal-memory",
  "contractVersion": 1,
  "verified": false,
  "topLevel": { "required": ["version", "records"], "optional": ["meta", "exportedAt", "stats"],
                "recordsKey": "records", "versionValue": 1 },
  "record": {
    "required": ["id", "kind", "text", "scope", "status", "createdAt"],
    "optional": ["keywords", "importance", "confidence", "workspace", "updatedAt", "hits",
                 "provenance", "supersedes", "supersededBy", "expiresAt", "expiredAt", "tags"],
    "requiredWhen": { "workspace": { "field": "scope", "equals": "workspace" } },
    "types": { "id": "string", "kind": "string", "text": "string", "scope": "string",
               "workspace": "string", "status": "string", "createdAt": "number",
               "updatedAt": "number", "importance": "number", "confidence": "number",
               "keywords": "array", "provenance": "array", "supersedes": "array",
               "supersededBy": "string", "expiresAt": "number", "expiredAt": "number" },
    "status": { "active": "active", "superseded": "superseded", "retired": "retired" },
    "importance": { "scale": "1-5", "min": 1, "max": 5 },
    "confidence": { "scale": "0-1", "min": 0, "max": 1, "confirmedAt": 1 }
  },
  "notes": [
    "createdAt/updatedAt are epoch milliseconds (unverified).",
    "status/kind/importance/confidence enums and the confirmed-record signal are unverified; a sanitized sample must confirm them before --write is allowed (--ack-unverified-contract).",
    "Deletion may be physical; if a deleted/tombstone marker exists it must be added to this contract before use."
  ]
}
```

The converter must read the contract from `--contract <path>` (default this file), validate it
structurally, and print every contract assumption in the report. When `verified:false`, `--write`
must require `--ack-unverified-contract` and the manifest must record `contractVerified:false`.

## 3. Conversion semantics (hard requirements)

Disposition order per record (first match wins); every record gets exactly one disposition:

1. `rejected-invalid-shape` — not an object; missing required field; wrong type; missing
   `workspace` when `scope=workspace`; id not a string/non-unique.
2. `excluded-deleted` — status `deleted`/`removed` (if contract later adds it) or an explicit
   deletion marker.
3. `excluded-superseded` — status `superseded`, or `supersededBy` present (已修正 → not current).
4. `excluded-retired` — status `retired` (retired/过期 old records are not current).
5. `excluded-expired` — `expiresAt`/`expiredAt` finite and `<= --now` (default: run time).
6. `excluded-empty` — `text.trim() === ''`.
7. `excluded-duplicate` — same `(targetScope, normalized content)` as an earlier kept record;
   keep the earliest `createdAt`; report the dropped id.
8. `rejected-unknown-scope` — `scope` not `global`/`workspace` (custom/session/unknown).
9. `rejected-unknown-kind` — kind not in the target enum
   `fact|decision|preference|procedure|note|rule|state`.
10. otherwise **kept**, then routed:
    - `confirmed` → original scope (`global` or `project:<canonical workspace path>`);
    - `pending` → `harvest-inbox` scope.
    Routing policy (conservative, "do not promote confirmation status"):
      * `confidence` must be a finite number in the contract range and
        `>= contract.record.confidence.confirmedAt`; **and**
      * kind must be one of `fact|decision|preference|procedure` (rules/states/notes are never
        auto-promoted — they go to inbox for human review); **and**
      * the record must not have been masked for a credential hit (`legacy-redacted`).
      Everything else → `harvest-inbox`.
    Report both counts and the exact policy so the user can change the threshold deliberately.

Content masking ("正文脱敏后保留"):
- Credentials (same six categories as `src/remote/redact.mjs`): replace each match with
  `<REDACTED:SECRET>`; keep the rest of the body; mark the record `credentialHit:true` and route to
  inbox; report category names + counts only (never the match).
- PII: replace home paths with `<HOME>` and e-mails with `<EMAIL>`; count + report. Default on;
  `--keep-pii` disables (documented tradeoff).
- Never drop a body just because it was masked; never emit a raw secret in any artifact.

Scope isolation:
- `global` stays `global`.
- `workspace` becomes `project:<workspace>`, canonicalized: forward slashes → backslashes, trailing
  separator removed, drive letter uppercased only (`D:\...`); keep original path case otherwise.
- No cross-scope merging; duplicate check is per target scope only.
- `harvest-inbox` records carry the original scope in tags (see §4), never silently merge into a
  formal scope.

Timestamps / source / relations (report unavoidable losses):
- Write `createdAt`/`updatedAt` into the output record for documentation even though the target
  import path ignores them (`importRecords` calls `save`, which stamps `createdAt = now` — verified
  from the installed 0.60.2 source; record this as a known loss).
- Encode creation date in a tag: `legacy-created-YYYYMMDD`.
- `source`/`provenance` cannot be represented in the target import format; encode
  `legacy-migration`, `legacy-id-<id>` and the original scope kind in tags, and report
  "source not preserved; tags only".
- `supersedes`/`supersededBy` relations are not importable (target import drops them); report the
  count of active records that would lose a link. Do not fabricate links.

Tags (each string ≤ 64 chars, at most 16 tags per record):
- formal scope: keep original `tags`/`keywords` (strings, trimmed, deduped, capped) +
  `legacy-migration`, `legacy-id-<id>`, `legacy-created-<YYYYMMDD>`.
- inbox: `harvested`, `pending-review`, `legacy-migration`, `legacy-id-<id>`,
  `legacy-created-<YYYYMMDD>`, `legacy-origin-<global|workspace>`,
  `legacy-scope-<sha1(scope).slice(0,8)>` (no raw path in tags).

Import bundle (the target format accepted by `POST /memory/api/import`):
```json
{ "version": 1, "exportedAt": "<ISO>", "records": [
  { "scope": "global", "kind": "preference", "content": "...", "tags": ["..."],
    "importance": 0.8, "createdAt": 1790000000000, "updatedAt": 1790000000000 }
] }
```
- `importance` 0..1: old 1–5 mapped `(v-1)/4`, clamped; non-contract scale → reject record
  (`rejected-invalid-shape`) and report the scale mismatch rather than guessing.
- Max 5000 records per bundle file; chunk with `import-bundle-001.json`, `-002.json`, … and a
  `chunks` array in the manifest.
- A separate `migration-manifest.json` (no bodies) and `migration-report.md` (counts, per-record
  id + disposition + target scope + content sha256, never bodies) are written next to the bundle.
- `id-map.csv` (legacyId, disposition, targetScope, kind, contentSha256) for audit.

## 4. CLI

```
node migration/convert-legacy.mjs --source <copy.json> [--out <dir>] [--contract <file>]
  [--dry-run | --write] [--ack-unverified-contract] [--now <epoch-ms>]
  [--confirm-min-confidence <n>] [--keep-pii] [--report-json <file>] [--quiet]
```

- Default `--dry-run` (no files written). `--write` requires `--out`.
- `--now` makes expiry deterministic in tests; default `Date.now()`.
- Exit codes: `0` ok; `2` contract/input invalid or missing fields; `3` policy refusal (protected
  source/out path); `4` I/O or source-changed failure; `5` internal error. Print one JSON object to
  stdout with `ok`, `mode`, `counts`, `missingFields`, `contractVerified`, `sourceSha256`,
  `outputs`, `notes` (no bodies).
- Dry-run on the synthetic fixture must print realistic counts and `missingFields: []`; on a
  contract mismatch it must print the exact missing fields and write nothing.

## 5. Synthetic fixture requirements

`migration/fixtures/synthetic-legacy.v1.json` must be obviously synthetic (ids `mem_000…`, example
domains only, `C:\Users\<user>\...` paths, `sk-example…` keys that match the scanner). Cover:
- active global confirmed record (formal), active workspace confirmed record → project scope;
- superseded, retired, expired, empty, duplicate-content, unknown kind, unknown scope, bad shape;
- low confidence → inbox; rule/state → inbox; credential-hit → mask+inbox; PII-hit → masked;
- record with supersedes link (active) to prove reporting of relation loss.
Include `meta`/`stats` keys so top-level optional handling is exercised.

## 6. Tests

`migration/test/convert.test.mjs` using `node:test` + `node:assert/strict`, temp dirs under
`os.tmpdir()` only. Cover:
- every disposition above, with exact counts;
- scope mapping canonicalization; global/workspace isolation; dedupe per scope;
- redaction: fixture secret/email/home never appears in bundle/manifest/report; category counts;
- confirmed vs pending routing incl. `--confirm-min-confidence`;
- contract mismatch (missing field, wrong type, unknown status, importance scale) → exit 2, no write;
- `--write` requires `--ack-unverified-contract`; bundle ≤5000/chunks; manifest/report contain no
  bodies; source hash unchanged; protected-source refusal; source-changed abort;
- `--now` deterministic expiry;
- idempotent dry-run (two runs same summary).
The full suite must stay green (`node --test test/`, 148 existing + new). Report exact counts.

## 7. tools/stage3

- `run-dryrun.mjs`: run converter on the synthetic fixture with `--now` fixed; write evidence
  `dme-test/evidence/stage-3-dryrun.json` and artifacts under `dme-test/stage3/` (dry-run report +
  a `--write` run into `dme-test/stage3/out` for validation). Then run `verify-output.mjs`.
- `verify-output.mjs`: independent re-validation: JSON shape, ≤5000, scopes valid, kinds enum,
  content non-empty/≤4000 chars, tags strings ≤64/≤16, no secret/PII patterns from the fixture, no
  body text in manifest/report, chunk count matches, counts add up to input record count. Exit 1 on
  any mismatch.
- `source-guard.mjs`: scan `migration/**` and `tools/stage3/**` for network imports/calls, DSH or
  `@restregular/dsh-memory` imports, `C:\Users\<user>\.dsh` literals, fs writes outside allowed
  dirs (static heuristic only). Write `dme-test/evidence/stage-3-source-guard.json`, exit 1 on
  violations.
- `fingerprint.mjs`: sorted sha256 of `package.json`, `cordis.patch.yml`, `README.md`,
  `src/**/*.mjs`, `src/**/*.sql`; write `dme-test/evidence/stage-3-fingerprint.json`.

## 8. Report back

Return: files created, test counts (before/after), dry-run counts, missing-fields list, whether
`--write` output validates, the exact dsh-memory import findings (timestamp/source losses), and any
deviation from this spec. Do not write the runbook or the delivery document (the lead owns those).
