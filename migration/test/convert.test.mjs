/**
 * Stage 3 - unit tests for the read-only legacy-memory converter.
 *
 * Everything here runs against the synthetic fixture or documents built in-memory, and all
 * temporary files live under os.tmpdir(). No production path is read, stat'ed or listed.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

import {
  DISPOSITIONS,
  EXIT,
  INBOX_SCOPE,
  SECRET_MASKS,
  canonicalizeWorkspace,
  checkRecordShape,
  convertDocument,
  createdTagFor,
  detectSystemicMismatches,
  loadContract,
  maskContent,
  maskSecretText,
  mapImportance,
  normalizeContent,
  runCli,
  serializeJson,
  validateContract,
} from '../convert-legacy.mjs'
import { redactPii, scanSecrets } from '../../src/remote/redact.mjs'
import { scanArtifactText, verifyOutput } from '../../tools/stage3/verify-output.mjs'
import { runFingerprint } from '../../tools/stage3/fingerprint.mjs'
import { SUSPICIOUS_CALLS, runSourceGuard } from '../../tools/stage3/source-guard.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE = path.join(HERE, '..', 'fixtures', 'synthetic-legacy.v1.json')
const CONTRACT = path.join(HERE, '..', 'legacy-contract.v1.json')
const NOW = 1790000000000
const FIXTURE_SHA = '5422a50b2153cf6acb6ab71807a5dd9cc2aad4c2e966eb0a9468678de2ad3a18'

/** Synthetic PEM block: fake base64 body, never a real key. */
const PEM_BODY_NEEDLE = 'MIIEowIBAAKCAQEAsyntheticallyfakebase64bodyXYZ'
const PEM_BLOCK = [
  '-----BEGIN RSA ' + 'PRIVATE KEY-----',
  PEM_BODY_NEEDLE,
  'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
  '-----END RSA ' + 'PRIVATE KEY-----',
].join('\n')

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dme-stage3-${label}-`))
}

function readFixtureDoc() {
  return JSON.parse(fs.readFileSync(FIXTURE, 'utf8'))
}

function writeTempJson(dir, name, value) {
  const target = path.join(dir, name)
  fs.writeFileSync(target, JSON.stringify(value, null, 2))
  return target
}

function sha256File(target) {
  return crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex')
}

function loadDefaultContract() {
  const loaded = loadContract(CONTRACT)
  assert.equal(loaded.ok, true)
  return loaded.contract
}

function dryRun(extra = []) {
  return runCli(['--source', FIXTURE, '--now', String(NOW), '--dry-run', ...extra])
}

function listedFiles(dir) {
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []
}

function artifactText(dir) {
  return listedFiles(dir)
    .filter((name) => /\.(json|md|csv)$/.test(name))
    .map((name) => fs.readFileSync(path.join(dir, name), 'utf8'))
    .join('\n')
}

/** Minimal legacy record builder for synthetic documents. */
function legacyRecord(overrides = {}) {
  return {
    id: 'mem_synthetic',
    kind: 'fact',
    text: 'A synthetic body.',
    scope: 'global',
    status: 'active',
    createdAt: 1789000000000,
    importance: 3,
    confidence: 1,
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Baseline: dry-run on the synthetic fixture
// ---------------------------------------------------------------------------

test('stage3: dry-run on the synthetic fixture reports exact disposition counts', () => {
  const { exitCode, summary } = dryRun()
  assert.equal(exitCode, EXIT.OK)
  assert.equal(summary.ok, true)
  assert.equal(summary.mode, 'dry-run')
  assert.equal(summary.contractVerified, false)
  assert.equal(summary.sourceSha256, FIXTURE_SHA)
  assert.deepEqual(summary.missingFields, [])
  assert.deepEqual(summary.errors, [])
  assert.deepEqual(summary.counts, {
    inputRecords: 29,
    kept: 15,
    excluded: 8,
    rejected: 6,
    confirmed: 4,
    pending: 11,
    chunks: 1,
  })
  assert.deepEqual(summary.dispositions, {
    'rejected-invalid-shape': 4,
    'excluded-deleted': 0,
    'excluded-superseded': 2,
    'excluded-retired': 1,
    'excluded-expired': 2,
    'excluded-empty': 1,
    'excluded-duplicate': 2,
    'rejected-unknown-scope': 1,
    'rejected-unknown-kind': 1,
    kept: 15,
  })
  assert.deepEqual(summary.losses, {
    relationLinkRecords: 1,
    updatedAtPresent: 1,
    importanceDefaulted: 0,
    tagsTruncated: 1,
    tagsDropped: 0,
  })
})

test('stage3: dry-run writes nothing and reports no outputs', () => {
  const { exitCode, summary } = dryRun()
  assert.equal(exitCode, EXIT.OK)
  assert.deepEqual(summary.outputs, [])
})

test('stage3: dry-run is idempotent (two runs, identical summary)', () => {
  const first = dryRun()
  const second = dryRun()
  assert.deepEqual(first.summary, second.summary)
})

test('stage3: every record gets exactly one disposition and counts add up', () => {
  const doc = readFixtureDoc()
  const contract = loadDefaultContract()
  const result = convertDocument(doc, { contract, now: NOW })
  assert.equal(result.entries.length, doc.records.length)
  for (const entry of result.entries) {
    assert.ok(DISPOSITIONS.includes(entry.disposition), `unexpected disposition ${entry.disposition}`)
  }
  const total = Object.values(result.dispositions).reduce((sum, value) => sum + value, 0)
  assert.equal(total, doc.records.length)
  assert.equal(result.counts.kept + result.counts.excluded + result.counts.rejected, doc.records.length)
  assert.equal(result.counts.confirmed + result.counts.pending, result.counts.kept)
})

// ---------------------------------------------------------------------------
// Disposition coverage
// ---------------------------------------------------------------------------

test('stage3: lifecycle exclusions (superseded/retired/expired/empty/duplicate)', () => {
  const result = convertDocument(readFixtureDoc(), { contract: loadDefaultContract(), now: NOW })
  const dispositionOf = (legacyId) => result.entries.filter((entry) => entry.legacyId === legacyId).map((entry) => entry.disposition)
  assert.deepEqual(dispositionOf('mem_0004'), ['excluded-superseded'])
  assert.deepEqual(dispositionOf('mem_0005'), ['excluded-superseded'])
  assert.deepEqual(dispositionOf('mem_0006'), ['excluded-retired'])
  assert.deepEqual(dispositionOf('mem_0007'), ['excluded-expired'])
  assert.deepEqual(dispositionOf('mem_0008'), ['excluded-expired'])
  assert.deepEqual(dispositionOf('mem_0009'), ['excluded-empty'])
  assert.deepEqual(dispositionOf('mem_0010'), ['excluded-duplicate'])
})

test('stage3: rejected-unknown-kind and rejected-unknown-scope are isolated rejections', () => {
  const result = convertDocument(readFixtureDoc(), { contract: loadDefaultContract(), now: NOW })
  const lookup = (legacyId) => result.entries.find((entry) => entry.legacyId === legacyId)
  assert.equal(lookup('mem_0011').disposition, 'rejected-unknown-kind')
  assert.match(lookup('mem_0011').reason, /episode/)
  assert.equal(lookup('mem_0012').disposition, 'rejected-unknown-scope')
  assert.match(lookup('mem_0012').reason, /session/)
})

test('stage3: rejected-invalid-shape covers missing field, wrong type, requiredWhen, duplicate id', () => {
  const result = convertDocument(readFixtureDoc(), { contract: loadDefaultContract(), now: NOW })
  const lookup = (legacyId) => result.entries.find((entry) => entry.legacyId === legacyId)
  assert.match(lookup('mem_0013').reason, /status:missing/)
  assert.match(lookup('mem_0014').reason, /text:type:string/)
  assert.match(lookup('mem_0021').reason, /workspace:missing-when-scope/)
  const duplicate = result.entries.filter((entry) => entry.legacyId === 'mem_0001')
  assert.equal(duplicate.length, 2)
  assert.equal(duplicate[1].disposition, 'rejected-invalid-shape')
  assert.match(duplicate[1].reason, /duplicate-id/)
})

test('stage3: excluded-deleted needs a declared status or an explicit tombstone marker', () => {
  const contract = loadDefaultContract()
  const extended = {
    ...contract,
    record: { ...contract.record, status: { ...contract.record.status, deleted: 'deleted' }, types: { ...contract.record.types } },
  }
  const doc = {
    version: 1,
    records: [
      legacyRecord({ id: 'mem_a', text: 'Deleted record status.', status: 'deleted' }),
      legacyRecord({ id: 'mem_b', text: 'Tombstone marker record.', createdAt: 1789000000001, deletedAt: 1789000000002 }),
      legacyRecord({ id: 'mem_c', text: 'Plain active record.', createdAt: 1789000000003 }),
    ],
  }
  const result = convertDocument(doc, { contract: extended, now: NOW })
  assert.equal(result.dispositions['excluded-deleted'], 2)
  assert.equal(result.kept.length, 1)
  const gapped = convertDocument(doc, { contract, now: NOW })
  assert.equal(gapped.contractGaps.length, 1)
  assert.equal(gapped.contractGaps[0].field, 'contract.record.status.deleted')
})

test('stage3: dedupe keeps the earliest createdAt even when it appears later in the input', () => {
  const result = convertDocument(readFixtureDoc(), { contract: loadDefaultContract(), now: NOW })
  const lookup = (legacyId) => result.entries.find((entry) => entry.legacyId === legacyId)
  assert.equal(lookup('mem_0025').disposition, 'excluded-duplicate')
  assert.equal(lookup('mem_0025').reason, 'duplicate-of:mem_0026')
  assert.equal(lookup('mem_0026').disposition, 'kept')
})

test('stage3: dedupe is per target scope (global and project do not merge)', () => {
  const result = convertDocument(readFixtureDoc(), { contract: loadDefaultContract(), now: NOW })
  const global = result.kept.find((entry) => entry.legacyId === 'mem_0001')
  const project = result.kept.find((entry) => entry.legacyId === 'mem_0027')
  assert.equal(global.targetScope, 'global')
  assert.equal(project.targetScope, 'project:D:\\work\\demo-project')
  assert.equal(global.contentSha256, project.contentSha256)
})

test('stage3: --now drives expiry deterministically', () => {
  const earlier = runCli(['--source', FIXTURE, '--now', '1789400000000', '--dry-run'])
  assert.equal(earlier.exitCode, EXIT.OK)
  assert.equal(earlier.summary.dispositions['excluded-expired'], 0)
  assert.equal(earlier.summary.counts.kept, 17)
  const later = dryRun()
  assert.equal(later.summary.dispositions['excluded-expired'], 2)
})

// ---------------------------------------------------------------------------
// Scope canonicalization / routing / tags / importance / timestamps
// ---------------------------------------------------------------------------

test('stage3: workspace canonicalization normalizes separators, trailing slash and drive letter', () => {
  assert.equal(canonicalizeWorkspace('D:/work/demo-project/'), 'D:\\work\\demo-project')
  assert.equal(canonicalizeWorkspace('D:\\work\\demo-project\\\\'), 'D:\\work\\demo-project')
  assert.equal(canonicalizeWorkspace('d:\\Work\\Demo'), 'D:\\Work\\Demo')
  assert.equal(canonicalizeWorkspace('  D:/work/demo-project  '), 'D:\\work\\demo-project')
})

test('stage3: confirmed records keep their scope, pending records land in the inbox', () => {
  const result = convertDocument(readFixtureDoc(), { contract: loadDefaultContract(), now: NOW })
  const scopeOf = (legacyId) => result.kept.find((entry) => entry.legacyId === legacyId).targetScope
  assert.equal(scopeOf('mem_0001'), 'global') // confidence 1
  assert.equal(scopeOf('mem_0002'), 'project:D:\\work\\demo-project') // confidence 1
  assert.equal(scopeOf('mem_0003'), INBOX_SCOPE) // 0.9 is below the conservative threshold 1
  assert.equal(scopeOf('mem_0015'), INBOX_SCOPE) // low confidence
  assert.equal(scopeOf('mem_0016'), INBOX_SCOPE) // rule is never auto-promoted
  assert.equal(scopeOf('mem_0017'), INBOX_SCOPE) // state is never auto-promoted (even at confidence 1)
  assert.equal(scopeOf('mem_0018'), INBOX_SCOPE) // credential hit
  assert.equal(scopeOf('mem_0028'), INBOX_SCOPE) // note is never auto-promoted
})

test('stage3: the default confirmation threshold is 1 (only fully confirmed records move)', () => {
  const { summary } = dryRun()
  assert.equal(summary.routing.confirmMinConfidence, 1)
  assert.equal(summary.routing.contractConfirmedAt, 1)
  assert.equal(summary.counts.confirmed, 4)
  assert.equal(summary.counts.pending, 11)
})

test('stage3: --confirm-min-confidence changes routing without touching the contract', () => {
  const result = convertDocument(readFixtureDoc(), {
    contract: loadDefaultContract(),
    now: NOW,
    confirmMinConfidence: 0.5,
  })
  const scopeOf = (legacyId) => result.kept.find((entry) => entry.legacyId === legacyId).targetScope
  assert.equal(scopeOf('mem_0003'), 'project:D:\\work\\demo-project') // 0.9 now passes
  assert.equal(scopeOf('mem_0023'), 'global') // 0.6 now passes
  assert.equal(scopeOf('mem_0015'), INBOX_SCOPE) // 0.4 still fails
})

test('stage3: --confirm-min-confidence outside the contract scale is a contract error', () => {
  const { exitCode, summary } = dryRun(['--confirm-min-confidence', '7'])
  assert.equal(exitCode, EXIT.CONTRACT)
  assert.equal(summary.ok, false)
  assert.equal(summary.errors[0].code, 'CONFIRM_MIN_OUT_OF_SCALE')
})

test('stage3: importance maps 1..5 onto 0..1 and missing importance is not invented', () => {
  const result = convertDocument(readFixtureDoc(), { contract: loadDefaultContract(), now: NOW })
  const importanceOf = (legacyId) => result.kept.find((entry) => entry.legacyId === legacyId).importance
  assert.equal(importanceOf('mem_0002'), 1)
  assert.equal(importanceOf('mem_0001'), 0.75)
  assert.equal(importanceOf('mem_0003'), 0.5)
  assert.equal(mapImportance(1, { min: 1, max: 5 }), 0)
  assert.equal(mapImportance(5, { min: 1, max: 5 }), 1)
  const single = convertDocument(
    { version: 1, records: [legacyRecord({ id: 'mem_noimp', importance: undefined })] },
    { contract: loadDefaultContract(), now: NOW },
  )
  assert.equal(single.kept[0].importance, undefined)
  assert.equal(single.losses.importanceDefaulted, 1)
})

test('stage3: updatedAt is carried only when the source has it (never fabricated)', () => {
  const result = convertDocument(readFixtureDoc(), { contract: loadDefaultContract(), now: NOW })
  const chunks = result.chunks
  const records = chunks[0].records
  const withoutUpdatedAt = records.find((record) => record.tags.includes('legacy-id-mem_0001'))
  const withUpdatedAt = records.find((record) => record.tags.includes('legacy-id-mem_0003'))
  assert.ok(withoutUpdatedAt)
  assert.equal('updatedAt' in withoutUpdatedAt, false)
  assert.ok(withUpdatedAt)
  assert.equal(withUpdatedAt.updatedAt, 1789000250000)
})

test('stage3: tags respect the 16/64 budget, dedupe and always carry the legacy markers', () => {
  const result = convertDocument(readFixtureDoc(), { contract: loadDefaultContract(), now: NOW })
  const messy = result.kept.find((entry) => entry.legacyId === 'mem_0024')
  assert.ok(messy.tags.length <= 16)
  assert.ok(messy.tags.every((tag) => typeof tag === 'string' && tag.length <= 64))
  assert.equal(new Set(messy.tags).size, messy.tags.length)
  assert.ok(messy.tags.includes('legacy-migration'))
  assert.ok(messy.tags.includes('legacy-id-mem_0024'))
  assert.ok(messy.tags.includes('legacy-created-20260910'))
  assert.ok(messy.tags.includes('alpha'))
  assert.ok(messy.tags.includes('beta'))
  assert.ok(messy.tags.includes('gamma'))
  assert.ok(messy.tags.some((tag) => tag.startsWith('this-is-a-very-long')))
  for (const entry of result.kept) {
    assert.ok(entry.tags.length <= 16)
    assert.ok(entry.tags.every((tag) => tag.length <= 64))
  }
})

test('stage3: tag truncation and budget drops are counted separately', () => {
  const contract = loadDefaultContract()
  const longTag = 'x'.repeat(80)
  const manyTags = Array.from({ length: 20 }, (_, index) => `tag-${index}`)
  const doc = {
    version: 1,
    records: [
      legacyRecord({ id: 'mem_t1', text: 'Truncation case.', tags: [longTag] }),
      legacyRecord({ id: 'mem_t2', text: 'Budget case.', createdAt: 1789000001000, tags: manyTags }),
      // Duplicates of mandatory tags are neutral: neither truncated nor budget-dropped.
      legacyRecord({ id: 'mem_t3', text: 'Neutral duplicate case.', createdAt: 1789000002000, tags: ['legacy-migration', 'legacy-migration'] }),
    ],
  }
  const result = convertDocument(doc, { contract, now: NOW })
  assert.equal(result.losses.tagsTruncated, 1)
  // 20 originals, 13 free slots after the 3 mandatory formal tags -> 7 dropped.
  assert.equal(result.losses.tagsDropped, 7)
  const t1 = result.kept.find((entry) => entry.legacyId === 'mem_t1')
  assert.equal(t1.tags.find((tag) => tag.startsWith('xxxx')).length, 64)
})

test('stage3: inbox tags never carry a raw legacy scope path', () => {
  const doc = {
    version: 1,
    records: [
      {
        id: 'mem_w1',
        kind: 'note',
        text: 'Workspace note that must be reviewed first.',
        scope: 'workspace',
        workspace: 'D:\\work\\demo-project',
        status: 'active',
        createdAt: 1789000000000,
        confidence: 0.1,
      },
    ],
  }
  const result = convertDocument(doc, { contract: loadDefaultContract(), now: NOW })
  const entry = result.kept[0]
  assert.equal(entry.targetScope, INBOX_SCOPE)
  assert.ok(entry.tags.includes('legacy-origin-workspace'))
  const scopeTag = entry.tags.find((tag) => tag.startsWith('legacy-scope-'))
  assert.match(scopeTag, /^legacy-scope-[0-9a-f]{8}$/)
  assert.ok(!entry.tags.some((tag) => tag.includes('D:\\work')))
})

test('stage3: created tags are range-safe', () => {
  assert.equal(createdTagFor(1789000000000), 'legacy-created-20260910')
  assert.equal(createdTagFor(1e20), 'legacy-created-unknown')
  assert.equal(createdTagFor(Number.NaN), 'legacy-created-unknown')
  assert.equal(createdTagFor(-1), 'legacy-created-19691231')
})

test('stage3: epoch-seconds timestamps abort the run instead of becoming 1970 tags', () => {
  const dir = tempDir('seconds')
  const doc = { version: 1, records: [legacyRecord({ id: 'mem_secs', createdAt: 1789000000 })] }
  const source = writeTempJson(dir, 'seconds.json', doc)
  const out = path.join(tempDir('seconds-out'), 'out')
  const result = runCli(['--source', source, '--out', out, '--write', '--ack-unverified-contract', '--now', String(NOW)])
  assert.equal(result.exitCode, EXIT.CONTRACT)
  assert.ok(result.summary.missingFields.includes('record.createdAt.scale'))
  const issue = result.summary.contractIssues.find((item) => item.field === 'record.createdAt.scale')
  assert.equal(issue.affectedRecords, 1)
  assert.deepEqual(listedFiles(out), [])
  // updatedAt has its own issue field.
  const updatedDoc = { version: 1, records: [legacyRecord({ id: 'mem_secs2', updatedAt: 1789000001 })] }
  const updatedSource = writeTempJson(dir, 'seconds-updated.json', updatedDoc)
  const second = runCli(['--source', updatedSource, '--now', String(NOW)])
  assert.equal(second.exitCode, EXIT.CONTRACT)
  assert.ok(second.summary.missingFields.includes('record.updatedAt.scale'))
})

test('stage3: a non-positive timestamp is an isolated per-record rejection', () => {
  const doc = { version: 1, records: [legacyRecord({ id: 'mem_zero', createdAt: 0 }), legacyRecord({ id: 'mem_ok', createdAt: 1789000000000 })] }
  const result = convertDocument(doc, { contract: loadDefaultContract(), now: NOW })
  assert.equal(result.dispositions['rejected-invalid-shape'], 1)
  assert.equal(result.kept.length, 1)
  const rejected = result.entries.find((entry) => entry.legacyId === 'mem_zero')
  assert.match(rejected.reason, /createdAt:not-positive/)
})

// ---------------------------------------------------------------------------
// Redaction (credentials + PII)
// ---------------------------------------------------------------------------

test('stage3: credential mask keeps the body and never leaks the secret', () => {
  const masked = maskContent('The demo used sk-example-0000000000000000 as its API key.')
  assert.equal(masked.credentialHit, true)
  assert.ok(masked.text.includes('<REDACTED:SECRET>'))
  assert.ok(masked.text.includes('The demo used'))
  assert.deepEqual(masked.credentialCategories, [{ category: 'openai-key', count: 1 }])
  assert.equal(scanSecrets(masked.text).blocked, false)
})

test('stage3: a PEM private key block is masked as a whole block (header + body + END)', () => {
  const masked = maskContent(`Deploy key: ${PEM_BLOCK}`)
  assert.equal(masked.credentialHit, true)
  assert.ok(!masked.text.includes(PEM_BODY_NEEDLE))
  assert.ok(!masked.text.includes('-----BEGIN'))
  assert.ok(!masked.text.includes('-----END'))
  assert.ok(!masked.text.includes('PRIVATE KEY'))
  assert.deepEqual(masked.credentialCategories, [{ category: 'private-key-block', count: 1 }])
  assert.equal(scanSecrets(masked.text).blocked, false)
  assert.deepEqual(maskSecretText(masked.text).categories, [])
})

test('stage3: a truncated PEM block (no END line) is still destroyed', () => {
  const masked = maskContent('-----BEGIN OPENSSH ' + 'PRIVATE KEY-----\nAAAAbbbbCCCCddddEEEEffff')
  assert.ok(!masked.text.includes('-----BEGIN'))
  assert.ok(!masked.text.includes('AAAAbbbb'))
  assert.deepEqual(masked.credentialCategories, [{ category: 'private-key-block', count: 1 }])
})

test('stage3: target denylist tokens are masked (slack + bare token assignment)', () => {
  const slack = maskContent('hooks use xoxb-1234567890-abcdefghij for the bot')
  assert.ok(!slack.text.includes('xoxb-'))
  assert.deepEqual(slack.credentialCategories, [{ category: 'slack-token', count: 1 }])
  const bare = maskContent('Set token = abcdefgh12345678 in the config')
  assert.ok(!bare.text.includes('abcdefgh12345678'))
  assert.deepEqual(bare.credentialCategories, [{ category: 'credential-assignment', count: 1 }])
  const assignment = maskContent('api_' + 'key: ABCDEFGH12345678')
  assert.ok(!assignment.text.includes('ABCDEFGH12345678'))
})

test('stage3: the mask list covers at least the installed target denylist', () => {
  const categories = SECRET_MASKS.map((rule) => rule.category)
  for (const required of [
    'private-key-block',
    'openai-key',
    'github-token',
    'aws-access-key',
    'slack-token',
    'bearer-token',
    'credential-assignment',
  ]) {
    assert.ok(categories.includes(required), `missing mask category ${required}`)
  }
  for (const rule of SECRET_MASKS) {
    rule.re.lastIndex = 0
    assert.equal(rule.re.global, true, `mask rule ${rule.category} must be global`)
  }
})

test('stage3: end-to-end PEM/slack/token masking leaves no secret in any artifact', () => {
  const dir = tempDir('secret-artifacts')
  const out = path.join(tempDir('secret-artifacts-out'), 'out')
  const doc = {
    version: 1,
    records: [
      legacyRecord({
        id: 'mem_pem',
        text: `Deploy key was ${PEM_BLOCK} and the slack hook was xoxb-1234567890-abcdefghij and Set token = abcdefgh12345678.`,
        confidence: 0.9,
      }),
      legacyRecord({ id: 'mem_clean', text: 'A harmless record for comparison.', createdAt: 1789000100000 }),
    ],
  }
  const source = writeTempJson(dir, 'secrets.json', doc)
  const { exitCode } = runCli(['--source', source, '--out', out, '--write', '--ack-unverified-contract', '--now', String(NOW)])
  assert.equal(exitCode, EXIT.OK)

  const needles = [PEM_BODY_NEEDLE, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', '-----BEGIN', '-----END', 'PRIVATE KEY', 'xoxb-1234567890', 'abcdefgh12345678']
  for (const name of listedFiles(out)) {
    const text = fs.readFileSync(path.join(out, name), 'utf8')
    for (const needle of needles) {
      assert.ok(!text.includes(needle), `${name} leaks ${needle}`)
    }
    const scan = scanArtifactText(text)
    assert.equal(scan.credentials.length, 0, `${name} still matches a credential rule`)
    assert.equal(scan.forbiddenTokens.length, 0, `${name} contains a forbidden token`)
    assert.equal(scan.pii.home, 0, `${name} contains a home path`)
    assert.equal(scan.pii.email, 0, `${name} contains an e-mail address`)
  }
  const bundleText = fs.readFileSync(path.join(out, 'import-bundle-001.json'), 'utf8')
  assert.ok(bundleText.includes('<REDACTED:SECRET>'))
})

test('stage3: PII mask replaces home paths and e-mails, --keep-pii disables it', () => {
  const text = 'Stored in C:\\Users\\<user>\\projects\\demo\\notes.txt and mailed to example.user@example.com.'
  const masked = maskContent(text)
  assert.ok(masked.text.includes('<HOME>'))
  assert.ok(masked.text.includes('<EMAIL>'))
  assert.equal(masked.pii.home, 1)
  assert.equal(masked.pii.email, 1)
  const kept = maskContent(text, { keepPii: true })
  assert.ok(kept.text.includes('example.user@example.com'))
  assert.equal(kept.pii.home, 0)
})

test('stage3: generated artifacts contain no fixture secret, e-mail or home path', () => {
  const out = path.join(tempDir('write'), 'out')
  const { exitCode } = runCli([
    '--source',
    FIXTURE,
    '--out',
    out,
    '--write',
    '--ack-unverified-contract',
    '--now',
    String(NOW),
  ])
  assert.equal(exitCode, EXIT.OK)
  const files = listedFiles(out)
  assert.deepEqual(files, ['id-map.csv', 'import-bundle-001.json', 'migration-manifest.json', 'migration-report.md'])
  const forbidden = ['sk-example-0000000000000000', 'example.user@example.com', 'C:\\Users\\<user>', 'hunter2example']
  for (const file of files) {
    const text = fs.readFileSync(path.join(out, file), 'utf8')
    for (const needle of forbidden) {
      assert.ok(!text.includes(needle), `${file} leaks ${needle}`)
    }
    assert.equal(scanSecrets(text).blocked, false, `${file} still contains a credential pattern`)
    const pii = redactPii(text)
    assert.equal(pii.replacements.home, 0, `${file} still contains a home path`)
    assert.equal(pii.replacements.email, 0, `${file} still contains an e-mail address`)
    const scan = scanArtifactText(text)
    assert.equal(scan.credentials.length, 0)
    assert.deepEqual(scan.forbiddenTokens, [])
  }
  const bundle = JSON.parse(fs.readFileSync(path.join(out, 'import-bundle-001.json'), 'utf8'))
  const bodies = bundle.records.map((record) => record.content).join('\n')
  assert.ok(bodies.includes('<REDACTED:SECRET>'))
  assert.ok(bodies.includes('<HOME>'))
  assert.ok(bodies.includes('<EMAIL>'))
})

test('stage3: redaction category counts are reported without the matched material', () => {
  const { summary } = dryRun()
  assert.equal(summary.redaction.credentialRecords, 2)
  assert.deepEqual(summary.redaction.secretCategories, [
    { category: 'openai-key', count: 1 },
    { category: 'credential-assignment', count: 1 },
  ])
  assert.equal(summary.redaction.piiRecords, 1)
  assert.equal(summary.redaction.homePaths, 1)
  assert.equal(summary.redaction.emails, 1)
  assert.deepEqual(summary.redaction.piiCategories, ['home-path', 'email'])
})

test('stage3: --keep-pii keeps PII in the bundle but credentials stay masked', () => {
  const out = path.join(tempDir('keeppii'), 'out')
  const { exitCode } = runCli([
    '--source',
    FIXTURE,
    '--out',
    out,
    '--write',
    '--ack-unverified-contract',
    '--keep-pii',
    '--now',
    String(NOW),
  ])
  assert.equal(exitCode, EXIT.OK)
  const bundleText = fs.readFileSync(path.join(out, 'import-bundle-001.json'), 'utf8')
  assert.ok(bundleText.includes('example.user@example.com'))
  assert.ok(!bundleText.includes('sk-example-0000000000000000'))
  assert.ok(bundleText.includes('<REDACTED:SECRET>'))
})

// ---------------------------------------------------------------------------
// Contract + fail-closed behaviour
// ---------------------------------------------------------------------------

test('stage3: shipped contract parses and validates', () => {
  const loaded = loadContract(CONTRACT)
  assert.equal(loaded.ok, true)
  assert.equal(loaded.contract.verified, false)
  assert.deepEqual(loaded.missingFields, [])
  assert.equal(validateContract(loaded.contract).ok, true)
})

test('stage3: contract missing a required record field fails closed with the exact path', () => {
  const dir = tempDir('contract')
  const contract = loadDefaultContract()
  const broken = {
    ...contract,
    record: {
      ...contract.record,
      required: contract.record.required.filter((field) => field !== 'text'),
      types: { ...contract.record.types },
    },
  }
  const contractPath = writeTempJson(dir, 'broken-contract.json', broken)
  const out = path.join(tempDir('contract-out'), 'out')
  const result = runCli(['--source', FIXTURE, '--contract', contractPath, '--out', out, '--write', '--ack-unverified-contract', '--now', String(NOW)])
  assert.equal(result.exitCode, EXIT.CONTRACT)
  assert.ok(result.summary.missingFields.includes('record.required.text'))
  assert.deepEqual(listedFiles(out), [])
})

test('stage3: contract with an unknown type name fails closed', () => {
  const dir = tempDir('contract2')
  const contract = loadDefaultContract()
  const broken = { ...contract, record: { ...contract.record, types: { ...contract.record.types, text: 'stringy' } } }
  const contractPath = writeTempJson(dir, 'broken-types.json', broken)
  const result = runCli(['--source', FIXTURE, '--contract', contractPath, '--now', String(NOW)])
  assert.equal(result.exitCode, EXIT.CONTRACT)
  assert.ok(result.summary.missingFields.includes('record.types.text'))
})

test('stage3: contract without an importance scale fails closed', () => {
  const dir = tempDir('contract3')
  const contract = loadDefaultContract()
  const broken = { ...contract, record: { ...contract.record, types: { ...contract.record.types }, importance: { scale: '1-5' } } }
  const contractPath = writeTempJson(dir, 'no-importance-min.json', broken)
  const result = runCli(['--source', FIXTURE, '--contract', contractPath, '--now', String(NOW)])
  assert.equal(result.exitCode, EXIT.CONTRACT)
  assert.ok(result.summary.missingFields.includes('record.importance.min'))
  assert.ok(result.summary.missingFields.includes('record.importance.max'))
})

test('stage3: input missing a top-level required field fails closed (exit 2, no write)', () => {
  const dir = tempDir('input')
  const doc = readFixtureDoc()
  delete doc.records
  const source = writeTempJson(dir, 'no-records.json', doc)
  const out = path.join(tempDir('input-out'), 'out')
  const result = runCli(['--source', source, '--out', out, '--write', '--ack-unverified-contract', '--now', String(NOW)])
  assert.equal(result.exitCode, EXIT.CONTRACT)
  assert.ok(result.summary.missingFields.includes('records'))
  assert.deepEqual(listedFiles(out), [])
})

test('stage3: input with a wrong top-level version fails closed', () => {
  const dir = tempDir('input2')
  const doc = readFixtureDoc()
  doc.version = 2
  const source = writeTempJson(dir, 'wrong-version.json', doc)
  const result = runCli(['--source', source, '--now', String(NOW)])
  assert.equal(result.exitCode, EXIT.CONTRACT)
  assert.equal(result.summary.errors[0].code, 'INPUT_INVALID')
})

test('stage3: input that is not JSON fails closed with exit 2', () => {
  const dir = tempDir('input3')
  const source = path.join(dir, 'not-json.json')
  fs.writeFileSync(source, '{ not json')
  const result = runCli(['--source', source, '--now', String(NOW)])
  assert.equal(result.exitCode, EXIT.CONTRACT)
  assert.equal(result.summary.errors[0].code, 'SOURCE_INVALID_JSON')
})

test('stage3: an undeclared status value is a contract gap (exit 2, nothing written)', () => {
  const dir = tempDir('status')
  const doc = readFixtureDoc()
  doc.records[0].status = 'archived'
  const source = writeTempJson(dir, 'undeclared-status.json', doc)
  const out = path.join(tempDir('status-out'), 'out')
  const result = runCli(['--source', source, '--out', out, '--write', '--ack-unverified-contract', '--now', String(NOW)])
  assert.equal(result.exitCode, EXIT.CONTRACT)
  assert.ok(result.summary.missingFields.includes('contract.record.status.archived'))
  assert.deepEqual(listedFiles(out), [])
})

test('stage3: systemic confidence scale mismatch aborts the run (exit 2, no output)', () => {
  const dir = tempDir('systemic-confidence')
  const contract = loadDefaultContract()
  const doc = readFixtureDoc()
  // A legacy store that records confidence on 1..5 instead of 0..1: the contract template is
  // wrong for this store, so every record would be "invalid" - abort instead of rejecting all.
  for (const record of doc.records) {
    if (typeof record.confidence === 'number') record.confidence = 1 + record.confidence * 4
  }
  const source = writeTempJson(dir, 'confidence-1-5.json', doc)
  const out = path.join(tempDir('systemic-confidence-out'), 'out')
  const result = runCli(['--source', source, '--out', out, '--write', '--ack-unverified-contract', '--now', String(NOW)])
  assert.equal(result.exitCode, EXIT.CONTRACT)
  assert.equal(result.summary.ok, false)
  assert.ok(result.summary.missingFields.includes('record.confidence.scale'))
  const issue = result.summary.contractIssues.find((item) => item.field === 'record.confidence.scale')
  assert.ok(issue)
  assert.ok(issue.affectedRecords > 0)
  assert.equal(result.summary.counts.kept, 0)
  assert.deepEqual(listedFiles(out), [])
  assert.ok(result.summary.notes.some((note) => note.includes('contract template mismatch')))
  const detected = detectSystemicMismatches(doc.records, contract)
  assert.equal(detected.ok, false)
  assert.equal(detected.issues[0].field, 'record.confidence.scale')
})

test('stage3: systemic importance scale mismatch aborts the run', () => {
  const dir = tempDir('systemic-importance')
  const doc = readFixtureDoc()
  doc.records[3].importance = 9
  const source = writeTempJson(dir, 'importance-9.json', doc)
  const out = path.join(tempDir('systemic-importance-out'), 'out')
  const result = runCli(['--source', source, '--out', out, '--write', '--ack-unverified-contract', '--now', String(NOW)])
  assert.equal(result.exitCode, EXIT.CONTRACT)
  assert.ok(result.summary.missingFields.includes('record.importance.scale'))
  assert.deepEqual(listedFiles(out), [])
})

test('stage3: a fully foreign kind vocabulary aborts the run', () => {
  const dir = tempDir('systemic-kind')
  const doc = readFixtureDoc()
  for (const record of doc.records) record.kind = 'episode'
  const source = writeTempJson(dir, 'foreign-kinds.json', doc)
  const result = runCli(['--source', source, '--now', String(NOW)])
  assert.equal(result.exitCode, EXIT.CONTRACT)
  assert.ok(result.summary.missingFields.includes('record.kind.enum'))
})

test('stage3: a single isolated bad record is still rejected per record (run stays ok)', () => {
  const dir = tempDir('isolated')
  const doc = readFixtureDoc()
  delete doc.records[0].text
  const source = writeTempJson(dir, 'one-bad-record.json', doc)
  const result = runCli(['--source', source, '--now', String(NOW)])
  assert.equal(result.exitCode, EXIT.OK)
  assert.equal(result.summary.ok, true)
  assert.equal(result.summary.counts.rejected, 7)
  assert.equal(result.summary.counts.inputRecords, 29)
})

test('stage3: --write without --ack-unverified-contract is refused before touching the source', () => {
  const dir = tempDir('ack')
  const out = path.join(dir, 'out')
  const result = runCli(['--source', FIXTURE, '--out', out, '--write', '--now', String(NOW)])
  assert.equal(result.exitCode, EXIT.CONTRACT)
  assert.equal(result.summary.errors[0].code, 'CONTRACT_UNVERIFIED')
  assert.deepEqual(listedFiles(out), [])
})

// ---------------------------------------------------------------------------
// Write path: artifacts, chunking, source integrity
// ---------------------------------------------------------------------------

test('stage3: --write produces a validated bundle, manifest, report and id map', () => {
  const out = path.join(tempDir('artifacts'), 'out')
  const before = sha256File(FIXTURE)
  const { exitCode, summary } = runCli([
    '--source',
    FIXTURE,
    '--out',
    out,
    '--write',
    '--ack-unverified-contract',
    '--now',
    String(NOW),
  ])
  assert.equal(exitCode, EXIT.OK)
  assert.equal(summary.mode, 'write')
  assert.equal(sha256File(FIXTURE), before)
  assert.equal(summary.sourceSha256, before)

  const bundle = JSON.parse(fs.readFileSync(path.join(out, 'import-bundle-001.json'), 'utf8'))
  assert.equal(bundle.version, 1)
  assert.equal(bundle.exportedAt, new Date(NOW).toISOString())
  assert.equal(bundle.records.length, 15)
  assert.ok(bundle.records.length <= 5000)
  const withUpdatedAt = bundle.records.filter((record) => record.updatedAt !== undefined)
  assert.equal(withUpdatedAt.length, 1)

  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'migration-manifest.json'), 'utf8'))
  assert.equal(manifest.contractVerified, false)
  assert.equal(manifest.sourceSha256, before)
  assert.equal(manifest.counts.inputRecords, 29)
  assert.equal(manifest.chunks.length, 1)
  assert.equal(manifest.chunks[0].file, 'import-bundle-001.json')
  assert.equal(manifest.chunks[0].records, 15)
  assert.equal(manifest.chunks[0].sha256, sha256File(path.join(out, 'import-bundle-001.json')))
  assert.deepEqual(manifest.dispositions, summary.dispositions)
  assert.equal(manifest.losses.tagsTruncated, 1)
  assert.deepEqual(manifest.outputs.sort(), [
    'id-map.csv',
    'import-bundle-001.json',
    'migration-manifest.json',
    'migration-report.md',
  ].sort())

  const report = fs.readFileSync(path.join(out, 'migration-report.md'), 'utf8')
  assert.ok(report.includes('| kept | 15 |'))
  assert.ok(report.includes('29 input records'))
  assert.ok(report.includes('Contract is UNVERIFIED'))
  assert.ok(report.includes('effective confirmation threshold: **1**'))

  const csv = fs.readFileSync(path.join(out, 'id-map.csv'), 'utf8').trim().split('\n')
  assert.equal(csv[0], 'legacyId,disposition,targetScope,kind,contentSha256')
  assert.equal(csv.length, 1 + 29)
})

test('stage3: manifest and report carry ids/counts only, never memory bodies', () => {
  const out = path.join(tempDir('nobodies'), 'out')
  runCli(['--source', FIXTURE, '--out', out, '--write', '--ack-unverified-contract', '--now', String(NOW)])
  const bundle = JSON.parse(fs.readFileSync(path.join(out, 'import-bundle-001.json'), 'utf8'))
  const manifestText = fs.readFileSync(path.join(out, 'migration-manifest.json'), 'utf8')
  const reportText = fs.readFileSync(path.join(out, 'migration-report.md'), 'utf8')
  const csvText = fs.readFileSync(path.join(out, 'id-map.csv'), 'utf8')
  for (const record of bundle.records) {
    const body = record.content
    assert.ok(!manifestText.includes(body), 'manifest contains a body')
    assert.ok(!reportText.includes(body), 'report contains a body')
    assert.ok(!csvText.includes(body), 'id map contains a body')
    assert.ok(!manifestText.includes(body.slice(0, 24)), 'manifest contains a body prefix')
    assert.ok(!reportText.includes(body.slice(0, 24)), 'report contains a body prefix')
  }
})

test('stage3: bundles are chunked at 5000 records', () => {
  const contract = loadDefaultContract()
  const records = Array.from({ length: 5001 }, (_, index) => ({
    id: `mem_${String(index).padStart(5, '0')}`,
    kind: 'fact',
    text: `Unique synthetic body number ${index} for chunking.`,
    scope: 'global',
    status: 'active',
    createdAt: 1789000000000 + index,
    importance: 3,
    confidence: 0.9,
  }))
  const result = convertDocument({ version: 1, records }, { contract, now: NOW })
  assert.equal(result.counts.inputRecords, 5001)
  assert.equal(result.counts.kept, 5001)
  assert.equal(result.counts.chunks, 2)
  assert.equal(result.chunks[0].file, 'import-bundle-001.json')
  assert.equal(result.chunks[1].file, 'import-bundle-002.json')
  assert.equal(result.chunks[0].records.length, 5000)
  assert.equal(result.chunks[1].records.length, 1)
})

test('stage3: zero kept records still yield an empty import bundle that validates', () => {
  const dir = tempDir('empty-bundle')
  const out = path.join(tempDir('empty-bundle-out'), 'out')
  const doc = {
    version: 1,
    records: [
      legacyRecord({ id: 'mem_r1', text: 'Retired one.', status: 'retired' }),
      legacyRecord({ id: 'mem_r2', text: 'Retired two.', status: 'retired', createdAt: 1789000001000 }),
    ],
  }
  const source = writeTempJson(dir, 'all-retired.json', doc)
  const { exitCode, summary } = runCli(['--source', source, '--out', out, '--write', '--ack-unverified-contract', '--now', String(NOW)])
  assert.equal(exitCode, EXIT.OK)
  assert.equal(summary.counts.kept, 0)
  assert.equal(summary.counts.chunks, 1)
  assert.deepEqual(listedFiles(out), ['id-map.csv', 'import-bundle-001.json', 'migration-manifest.json', 'migration-report.md'])
  const bundle = JSON.parse(fs.readFileSync(path.join(out, 'import-bundle-001.json'), 'utf8'))
  assert.deepEqual(bundle.records, [])
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'migration-manifest.json'), 'utf8'))
  assert.deepEqual(manifest.chunks.map((chunk) => chunk.records), [0])
  const verification = verifyOutput({ dir: out, source, dryRunReport: path.join(dir, 'absent-dry-run.json') })
  assert.equal(verification.ok, true, verification.failures.join('; '))
})

test('stage3: bodies longer than the target limit are rejected, not truncated', () => {
  const doc = {
    version: 1,
    records: [
      legacyRecord({ id: 'mem_long', text: 'x'.repeat(4500) }),
      legacyRecord({ id: 'mem_short', text: 'Short body.', createdAt: 1789000001000 }),
    ],
  }
  const result = convertDocument(doc, { contract: loadDefaultContract(), now: NOW })
  assert.equal(result.counts.kept, 1)
  assert.equal(result.dispositions['rejected-invalid-shape'], 1)
  const rejected = result.entries.find((entry) => entry.legacyId === 'mem_long')
  assert.match(rejected.reason, /content-too-long:4500>4000/)
  assert.equal(result.kept[0].legacyId, 'mem_short')
})

test('stage3: a source that changes during the run aborts with exit 4 and writes nothing', () => {
  const dir = tempDir('changed')
  const copy = path.join(dir, 'source.json')
  fs.writeFileSync(copy, fs.readFileSync(FIXTURE))
  const out = path.join(tempDir('changed-out'), 'out')
  const result = runCli(
    ['--source', copy, '--out', out, '--write', '--ack-unverified-contract', '--now', String(NOW)],
    {
      onAfterSourceRead: () => {
        fs.appendFileSync(copy, ' ')
      },
    },
  )
  assert.equal(result.exitCode, EXIT.IO)
  assert.equal(result.summary.errors[0].code, 'SOURCE_CHANGED')
  assert.deepEqual(listedFiles(out), [])
})

// ---------------------------------------------------------------------------
// Policy: protected paths + report-json placement
// ---------------------------------------------------------------------------

test('stage3: a source inside the protected profile directory is refused (exit 3)', () => {
  const protectedSource = path.join(os.homedir(), '.dsh', 'memory', 'synthetic-copy.json')
  const result = runCli(['--source', protectedSource, '--now', String(NOW)])
  assert.equal(result.exitCode, EXIT.POLICY)
  assert.equal(result.summary.errors[0].code, 'PROTECTED_PATH')
  assert.deepEqual(result.summary.outputs, [])
  assert.equal(result.summary.sourceSha256, null)
})

test('stage3: a DSH_HOME override is protected too', () => {
  const fakeHome = tempDir('dsh-home')
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = fakeHome
  try {
    const source = path.join(fakeHome, 'memory', 'synthetic-copy.json')
    const result = runCli(['--source', source, '--now', String(NOW)])
    assert.equal(result.exitCode, EXIT.POLICY)
    assert.equal(result.summary.errors[0].code, 'PROTECTED_PATH')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('stage3: an --out inside the protected profile directory is refused (exit 3)', () => {
  const result = runCli(
    ['--source', FIXTURE, '--out', path.join(os.homedir(), '.dsh'), '--write', '--ack-unverified-contract', '--now', String(NOW)],
  )
  assert.equal(result.exitCode, EXIT.POLICY)
  assert.equal(result.summary.errors[0].code, 'PROTECTED_PATH')
})

test('stage3: --out inside the source directory is refused (exit 3)', () => {
  const dir = tempDir('out-in-source')
  const copy = path.join(dir, 'source.json')
  fs.writeFileSync(copy, fs.readFileSync(FIXTURE))
  const result = runCli(
    ['--source', copy, '--out', path.join(dir, 'out'), '--write', '--ack-unverified-contract', '--now', String(NOW)],
  )
  assert.equal(result.exitCode, EXIT.POLICY)
  assert.equal(result.summary.errors[0].code, 'OUT_INSIDE_SOURCE')
  assert.deepEqual(listedFiles(path.join(dir, 'out')), [])
})

test('stage3: --report-json cannot be the source file (exit 3, source survives)', () => {
  const dir = tempDir('report-is-source')
  const copy = path.join(dir, 'source.json')
  fs.writeFileSync(copy, fs.readFileSync(FIXTURE))
  const before = sha256File(copy)
  const result = runCli(['--source', copy, '--dry-run', '--report-json', copy, '--now', String(NOW)])
  assert.equal(result.exitCode, EXIT.POLICY)
  assert.equal(result.summary.errors[0].code, 'REPORT_JSON_IS_SOURCE')
  assert.equal(sha256File(copy), before, 'source copy must be untouched')
  assert.deepEqual(listedFiles(dir), ['source.json'])
})

test('stage3: --report-json inside the source directory is refused (exit 3)', () => {
  const dir = tempDir('report-in-source')
  const copy = path.join(dir, 'source.json')
  fs.writeFileSync(copy, fs.readFileSync(FIXTURE))
  const result = runCli(['--source', copy, '--dry-run', '--report-json', path.join(dir, 'summary.json'), '--now', String(NOW)])
  assert.equal(result.exitCode, EXIT.POLICY)
  assert.equal(result.summary.errors[0].code, 'REPORT_JSON_INSIDE_SOURCE')
  assert.deepEqual(listedFiles(dir), ['source.json'])
})

test('stage3: an unwritable --out is an I/O failure (exit 4), never an internal error', () => {
  const dir = tempDir('out-unwritable')
  const blocked = path.join(dir, 'blocked')
  fs.writeFileSync(blocked, 'not a directory')
  const result = runCli(
    ['--source', FIXTURE, '--out', path.join(blocked, 'out'), '--write', '--ack-unverified-contract', '--now', String(NOW)],
  )
  assert.equal(result.exitCode, EXIT.IO)
  assert.equal(result.summary.errors[0].code, 'OUTPUT_WRITE_FAILED')
})

// ---------------------------------------------------------------------------
// Dry-run report file + pure helpers
// ---------------------------------------------------------------------------

test('stage3: --report-json writes the summary in dry-run and nothing else', () => {
  const dir = tempDir('reportjson')
  const reportPath = path.join(dir, 'dry-run.json')
  const { exitCode, summary } = dryRun(['--report-json', reportPath])
  assert.equal(exitCode, EXIT.OK)
  assert.deepEqual(listedFiles(dir), ['dry-run.json'])
  const written = JSON.parse(fs.readFileSync(reportPath, 'utf8'))
  assert.equal(written.ok, true)
  assert.equal(written.mode, 'dry-run')
  assert.equal(written.sourceSha256, summary.sourceSha256)
  assert.equal(written.counts.kept, 15)
  // outputs must agree between the file and stdout, including the report file itself.
  assert.deepEqual(written.outputs, ['dry-run.json'])
  assert.deepEqual(summary.outputs, ['dry-run.json'])
  assert.ok(!fs.readFileSync(reportPath, 'utf8').includes('The demo project ships'))
})

test('stage3: normalizeContent collapses whitespace and case for dedupe', () => {
  assert.equal(normalizeContent('  A  B\r\n c '), 'a b c')
  assert.equal(normalizeContent('A B C'), normalizeContent('a  b\tc'))
})

test('stage3: checkRecordShape reports missing required fields and duplicate ids', () => {
  const contract = loadDefaultContract()
  const seen = new Set(['mem_dup'])
  const missing = checkRecordShape({ id: 'mem_x', kind: 'fact', scope: 'global', status: 'active', createdAt: 1 }, contract, seen)
  assert.equal(missing.ok, false)
  assert.ok(missing.problems.some((problem) => problem.field === 'text'))
  const duplicate = checkRecordShape(
    { id: 'mem_dup', kind: 'fact', text: 'x', scope: 'global', status: 'active', createdAt: 1 },
    contract,
    seen,
  )
  assert.equal(duplicate.ok, false)
  assert.ok(duplicate.problems.some((problem) => problem.kind === 'duplicate-id'))
  const nonAbsolute = checkRecordShape(
    { id: 'mem_y', kind: 'fact', text: 'x', scope: 'workspace', workspace: 'relative/path', status: 'active', createdAt: 1 },
    contract,
    new Set(),
  )
  assert.equal(nonAbsolute.ok, false)
  assert.ok(nonAbsolute.problems.some((problem) => problem.field === 'workspace' && problem.kind === 'not-absolute'))
})

test('stage3: serializeJson is stable and newline terminated', () => {
  const text = serializeJson({ b: 1, a: 2 })
  assert.ok(text.endsWith('\n'))
  assert.equal(text, serializeJson({ b: 1, a: 2 }))
})

// ---------------------------------------------------------------------------
// Tool integration: verify-output scanner, source guard, fingerprint
// ---------------------------------------------------------------------------

test('stage3: verify-output scanner flags a PEM block and fixture-style PII', () => {
  const clean = scanArtifactText('{"records":[]}')
  assert.deepEqual(clean.credentials, [])
  assert.deepEqual(clean.forbiddenTokens, [])
  const pemScan = scanArtifactText(JSON.stringify({ content: PEM_BLOCK }))
  assert.ok(pemScan.credentials.some((hit) => hit.category === 'private-key-block'))
  const piiScan = scanArtifactText('prefix C:\\Users\\<user>\\x suffix example.user@example.com')
  assert.ok(piiScan.pii.home > 0)
  assert.ok(piiScan.pii.email > 0)
})

test('stage3: source guard stays clean and scans the one modified existing test file', () => {
  const result = runSourceGuard()
  assert.equal(result.ok, true, JSON.stringify(result.findings))
  assert.deepEqual(result.importViolations, [])
  assert.ok(result.filesScanned.includes('test/run-all.mjs'))
  for (const rule of ['network-import', 'network-call', 'dynamic-code', 'dsh-import', 'child-process', 'local-profile-literal']) {
    assert.ok(result.rules.includes(rule), `guard must expose rule ${rule}`)
  }
})

test('stage3: source guard catches the suspicious call shapes it is meant to catch', () => {
  const matches = (source) => SUSPICIOUS_CALLS.some((entry) => entry.re.test(source))
  // Fragments keep this test file free of the literal call shapes the guard scans for.
  const call = 'fe' + 'tch'
  assert.ok(matches('globalThis.' + call + '("/x")'))
  assert.ok(matches('   await ' + call + '("/x")'))
  assert.ok(matches('client.' + call + '("/x")'))
  assert.ok(matches('ev' + 'al("1 + 1")'))
  assert.ok(matches('new Fun' + 'ction("return 1")'))
  // Ordinary code stays clean.
  assert.equal(matches('const value = Object.entries(x)'), false)
  assert.equal(matches('function handler() { return 1 }'), false)
})

test('stage3: fingerprint writes evidence with evidenceWritten=true', () => {
  const dir = tempDir('fingerprint')
  const out = path.join(dir, 'fingerprint.json')
  const result = runFingerprint({ out })
  assert.equal(result.evidenceWritten, true)
  assert.equal(result.evidence, out)
  const written = JSON.parse(fs.readFileSync(out, 'utf8'))
  assert.equal(written.treeSha256, result.treeSha256)
  assert.equal(written.evidenceWritten, true)
  assert.equal(written.evidence, out)
  assert.ok(written.files.some((file) => file.path === 'package.json'))
  assert.ok(written.files.every((file) => /^(package\.json|cordis\.patch\.yml|README\.md|src\/)/.test(file.path)))
})
