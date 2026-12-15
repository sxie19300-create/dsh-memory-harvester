#!/usr/bin/env node
/**
 * Stage 3 — independent validator for the converter output.
 *
 * Re-checks the import bundle(s), manifest, report and id map produced by
 * `migration/convert-legacy.mjs --write`. It re-implements the target vocabulary instead of
 * importing the converter, so a converter bug cannot hide behind a shared constant.
 *
 * Checks: JSON shape, ≤5000 records per chunk, valid scopes/kinds, non-empty content ≤4000
 * chars, tag budget, importance range, no fixture secret/PII token anywhere, no body text in
 * the manifest/report/id map, chunk count + sha256 agreement, and counts that add up to the
 * source record count.
 *
 * Exit code: 0 all checks pass · 1 any mismatch. Writes
 * dme-test/evidence/stage-3-verify.json (override with --evidence).
 *
 * Usage: node tools/stage3/verify-output.mjs [--dir <out>] [--source <fixture>]
 *          [--dry-run-report <file>] [--evidence <file>]
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { redactPii, scanSecrets } from '../../src/remote/redact.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
/** Package root, resolved from this file (works from a frozen snapshot copy). */
export const PACKAGE_ROOT = path.resolve(HERE, '..', '..')
const WORKSPACE_ROOT = path.resolve(PACKAGE_ROOT, '..')
export const DME_TEST_ROOT = path.join(WORKSPACE_ROOT, 'dme-test')

export const DEFAULT_OUT_DIR = path.join(DME_TEST_ROOT, 'stage3', 'out')
export const DEFAULT_SOURCE = path.join(PACKAGE_ROOT, 'migration', 'fixtures', 'synthetic-legacy.v1.json')
export const DEFAULT_DRY_RUN_REPORT = path.join(DME_TEST_ROOT, 'stage3', 'dry-run.json')
export const DEFAULT_EVIDENCE = path.join(DME_TEST_ROOT, 'evidence', 'stage-3-verify.json')

// Independent copies of the target vocabulary (deliberately not imported from the converter).
const TARGET_KINDS = Object.freeze(['fact', 'decision', 'preference', 'procedure', 'note', 'rule', 'state'])
const INBOX_SCOPE = 'harvest-inbox'
const PROJECT_SCOPE_RE = /^project:[A-Za-z]:\\.+/
const MAX_BUNDLE_RECORDS = 5000
const MAX_CONTENT_CHARS = 4000
const MAX_TAGS = 16
const MAX_TAG_CHARS = 64

/** Literal tokens from the synthetic fixture that must never reach an artifact. */
const FORBIDDEN_TOKENS = Object.freeze([
  'sk-example-0000000000000000',
  'example.user@example.com',
  'C:\\Users\\<user>',
  'hunter2example',
])

/**
 * Independent copy of the installed target (0.60.2 `lib/provider/secrets.js`) denylist. The
 * converter masks against this set; the verifier re-checks it so a converter regression cannot
 * hide behind a shared rule object. The PEM rule is the WHOLE block on purpose.
 */
const TARGET_SECRET_RULES = Object.freeze([
  { category: 'private-key-block', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { category: 'openai-key', re: /\bsk-[A-Za-z0-9_-]{16,}\b/g },
  { category: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { category: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { category: 'slack-token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { category: 'bearer-token', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g },
  { category: 'credential-assignment', re: /\b(api[_-]?key|secret|token|password|passwd|pwd)\b\s*[:=]\s*['"]?[^\s'"]{8,}/gi },
])

/** A PEM header/END marker anywhere in an artifact is a hard failure. */
const PEM_MARKER_RE = /-----(?:BEGIN|END) [A-Z ]*PRIVATE KEY-----/

/**
 * Scan one artifact's text for forbidden fixture tokens, target-denylist credentials and PII.
 * Exported so unit tests can prove the detector itself catches a PEM block.
 * @returns {{forbiddenTokens:string[], credentials:Array<{category:string,count:number}>, pii:{home:number,email:number}}}
 */
export function scanArtifactText(text) {
  const value = String(text ?? '')
  const forbiddenTokens = FORBIDDEN_TOKENS.filter((token) => value.includes(token))
  const credentials = []
  for (const { category, re } of TARGET_SECRET_RULES) {
    re.lastIndex = 0
    let count = 0
    while (re.exec(value) !== null) {
      count += 1
      if (count > 1000) break
      if (re.lastIndex === 0) break
    }
    re.lastIndex = 0
    if (count > 0) {
      const found = credentials.find((hit) => hit.category === category)
      if (found === undefined) credentials.push({ category, count })
      else found.count += count
    }
  }
  if (PEM_MARKER_RE.test(value) && !credentials.some((hit) => hit.category === 'private-key-block')) {
    credentials.push({ category: 'private-key-block', count: 1 })
  }
  const redacted = redactPii(value)
  return {
    forbiddenTokens,
    credentials,
    pii: { home: redacted.replacements.home, email: redacted.replacements.email },
  }
}

function sha256File(target) {
  return crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex')
}

function parseArgs(argv) {
  const options = {
    dir: DEFAULT_OUT_DIR,
    source: DEFAULT_SOURCE,
    dryRunReport: DEFAULT_DRY_RUN_REPORT,
    evidence: DEFAULT_EVIDENCE,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    const value = argv[index + 1]
    switch (flag) {
      case '--dir':
        options.dir = path.resolve(value)
        index += 1
        break
      case '--source':
        options.source = path.resolve(value)
        index += 1
        break
      case '--dry-run-report':
        options.dryRunReport = path.resolve(value)
        index += 1
        break
      case '--evidence':
        options.evidence = path.resolve(value)
        index += 1
        break
      default:
        throw new Error(`unknown option: ${flag}`)
    }
  }
  return options
}

/**
 * Validate one output directory.
 * @param {{dir?:string, source?:string, dryRunReport?:string}} options
 */
export function verifyOutput(options = {}) {
  const dir = options.dir ?? DEFAULT_OUT_DIR
  const sourcePath = options.source ?? DEFAULT_SOURCE
  const dryRunReportPath = options.dryRunReport ?? DEFAULT_DRY_RUN_REPORT
  const failures = []
  const checks = []

  const expect = (condition, message) => {
    if (!condition) throw new Error(message)
  }

  const check = (name, fn) => {
    try {
      const detail = fn()
      checks.push({ name, ok: true, detail: detail === undefined ? null : detail })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      checks.push({ name, ok: false, message })
      failures.push(`${name}: ${message}`)
    }
  }

  const artifactText = new Map()
  const readArtifact = (name) => {
    if (!artifactText.has(name)) artifactText.set(name, fs.readFileSync(path.join(dir, name), 'utf8'))
    return artifactText.get(name)
  }

  const manifestPath = path.join(dir, 'migration-manifest.json')
  const reportPath = path.join(dir, 'migration-report.md')
  const idMapPath = path.join(dir, 'id-map.csv')

  let manifest = null
  let bundleRecords = []

  check('output-directory-exists', () => {
    expect(fs.existsSync(dir), `missing output directory ${dir}`)
    const files = fs.readdirSync(dir).sort()
    return files
  })

  check('required-artifacts-present', () => {
    for (const name of ['migration-manifest.json', 'migration-report.md', 'id-map.csv']) {
      expect(fs.existsSync(path.join(dir, name)), `missing ${name}`)
    }
    return 'manifest + report + id map'
  })

  check('manifest-shape', () => {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    expect(manifest.schema === 'dsh-memory-migration-manifest/v1', 'unexpected manifest schema')
    expect(typeof manifest.generatedAt === 'string' && !Number.isNaN(Date.parse(manifest.generatedAt)), 'generatedAt must be ISO')
    expect(manifest.contractVerified === false, 'contractVerified must be false for the unverified template contract')
    expect(typeof manifest.sourceSha256 === 'string' && /^[0-9a-f]{64}$/.test(manifest.sourceSha256), 'sourceSha256 must be hex64')
    expect(Array.isArray(manifest.chunks) && manifest.chunks.length > 0, 'manifest.chunks must be a non-empty array')
    for (const field of ['counts', 'dispositions', 'routing', 'redaction', 'losses']) {
      expect(manifest[field] !== null && typeof manifest[field] === 'object', `manifest.${field} must be an object`)
    }
    for (const field of ['inputRecords', 'kept', 'excluded', 'rejected', 'confirmed', 'pending', 'chunks']) {
      expect(typeof manifest.counts[field] === 'number', `manifest.counts.${field} must be a number`)
    }
    return { chunks: manifest.chunks.length, counts: manifest.counts }
  })

  check('chunk-files-and-hashes', () => {
    expect(manifest !== null, 'manifest did not parse')
    const expectedChunks = Math.max(1, Math.ceil(manifest.counts.kept / MAX_BUNDLE_RECORDS))
    expect(manifest.chunks.length === expectedChunks, `expected ${expectedChunks} chunk(s), manifest lists ${manifest.chunks.length}`)
    let total = 0
    manifest.chunks.forEach((chunk, index) => {
      const expectedName = `import-bundle-${String(index + 1).padStart(3, '0')}.json`
      expect(chunk.file === expectedName, `chunk ${index} named ${chunk.file}, expected ${expectedName}`)
      const target = path.join(dir, chunk.file)
      expect(fs.existsSync(target), `missing chunk file ${chunk.file}`)
      expect(sha256File(target) === chunk.sha256, `sha256 mismatch for ${chunk.file}`)
      const bundle = JSON.parse(readArtifact(chunk.file))
      expect(bundle.version === 1, `${chunk.file}: version must be 1`)
      expect(!Number.isNaN(Date.parse(bundle.exportedAt)), `${chunk.file}: exportedAt must be ISO`)
      expect(Array.isArray(bundle.records), `${chunk.file}: records must be an array`)
      expect(bundle.records.length <= MAX_BUNDLE_RECORDS, `${chunk.file}: more than ${MAX_BUNDLE_RECORDS} records`)
      expect(bundle.records.length === chunk.records, `${chunk.file}: record count disagrees with manifest`)
      total += bundle.records.length
      bundleRecords = bundleRecords.concat(bundle.records)
    })
    expect(total === manifest.counts.kept, `chunks hold ${total} records, manifest.counts.kept=${manifest.counts.kept}`)
    return { total, chunks: manifest.chunks.length }
  })

  check('bundle-records-valid', () => {
    bundleRecords.forEach((record, index) => {
      const label = `record ${index}`
      expect(record !== null && typeof record === 'object', `${label} is not an object`)
      const scope = record.scope
      expect(
        scope === 'global' || scope === INBOX_SCOPE || PROJECT_SCOPE_RE.test(String(scope)),
        `${label}: invalid scope`,
      )
      expect(TARGET_KINDS.includes(record.kind), `${label}: invalid kind ${record.kind}`)
      expect(typeof record.content === 'string' && record.content.trim() !== '', `${label}: empty content`)
      expect(record.content.length <= MAX_CONTENT_CHARS, `${label}: content longer than ${MAX_CONTENT_CHARS}`)
      expect(Array.isArray(record.tags) && record.tags.length <= MAX_TAGS, `${label}: tag budget exceeded`)
      expect(new Set(record.tags).size === record.tags.length, `${label}: duplicate tags`)
      for (const tag of record.tags) {
        expect(typeof tag === 'string' && tag !== '' && tag.length <= MAX_TAG_CHARS, `${label}: bad tag`)
      }
      if (record.importance !== undefined) {
        expect(typeof record.importance === 'number', `${label}: importance must be a number`)
        expect(record.importance >= 0 && record.importance <= 1, `${label}: importance out of 0..1`)
      }
      for (const field of ['createdAt', 'updatedAt']) {
        if (record[field] !== undefined) {
          expect(typeof record[field] === 'number' && Number.isFinite(record[field]), `${label}: ${field} must be a finite number`)
          // Timestamps are epoch milliseconds in this contract; a seconds value is a scale bug.
          expect(record[field] > 0 && record[field] >= 1e11, `${label}: ${field} must be epoch milliseconds (>= 1e11)`)
        }
      }
    })
    return bundleRecords.length
  })

  check('counts-add-up', () => {
    expect(manifest !== null, 'manifest did not parse')
    const { counts, dispositions } = manifest
    expect(counts.kept + counts.excluded + counts.rejected === counts.inputRecords, 'kept+excluded+rejected != inputRecords')
    const dispositionSum = Object.values(dispositions).reduce((sum, value) => sum + value, 0)
    expect(dispositionSum === counts.inputRecords, `disposition sum ${dispositionSum} != inputRecords ${counts.inputRecords}`)
    expect(dispositions.kept === counts.kept, 'dispositions.kept != counts.kept')
    expect(counts.confirmed + counts.pending === counts.kept, 'confirmed+pending != kept')
    expect(counts.chunks === manifest.chunks.length, 'counts.chunks != manifest.chunks.length')
    expect(counts.kept === bundleRecords.length, 'counts.kept != bundle record count')
    return { counts, dispositionSum }
  })

  check('input-count-matches-source', () => {
    const source = JSON.parse(fs.readFileSync(sourcePath, 'utf8'))
    expect(Array.isArray(source.records), 'source has no records array')
    expect(manifest.counts.inputRecords === source.records.length, 'inputRecords != source record count')
    expect(manifest.sourceSha256 === sha256File(sourcePath), 'manifest.sourceSha256 != current source sha256')
    return source.records.length
  })

  check('no-secret-or-pii-tokens', () => {
    const names = fs.readdirSync(dir).filter((name) => /\.(json|md|csv)$/.test(name)).sort()
    expect(names.length > 0, 'no artifacts found')
    for (const name of names) {
      const text = readArtifact(name)
      const scan = scanArtifactText(text)
      expect(scan.forbiddenTokens.length === 0, `${name} contains a forbidden fixture token`)
      expect(
        scan.credentials.length === 0,
        `${name} still matches the target denylist: ${scan.credentials.map((hit) => hit.category).join(',')}`,
      )
      expect(scan.pii.home === 0, `${name} still contains a home path`)
      expect(scan.pii.email === 0, `${name} still contains an e-mail address`)
      // Belt and braces for the PEM leak (header, body or END line anywhere).
      expect(!/-----BEGIN/.test(text), `${name} still contains a PEM header`)
      expect(!/-----END/.test(text), `${name} still contains a PEM END line`)
      expect(scanSecrets(text).blocked === false, `${name} still matches a Stage 2C credential pattern`)
    }
    return names
  })

  check('no-bodies-in-manifest-report-or-idmap', () => {
    const manifestText = readArtifact('migration-manifest.json')
    const reportText = readArtifact('migration-report.md')
    const idMapText = readArtifact('id-map.csv')
    for (const record of bundleRecords) {
      const body = record.content
      expect(!manifestText.includes(body), 'manifest contains a memory body')
      expect(!reportText.includes(body), 'report contains a memory body')
      expect(!idMapText.includes(body), 'id map contains a memory body')
      const prefix = body.slice(0, 24)
      if (prefix.length >= 24) {
        expect(!manifestText.includes(prefix), 'manifest contains a body prefix')
        expect(!reportText.includes(prefix), 'report contains a body prefix')
      }
    }
    return 'no bodies found'
  })

  check('report-renders-policy-and-counts', () => {
    const reportText = readArtifact('migration-report.md')
    expect(reportText.includes('effective confirmation threshold'), 'report does not print the effective threshold')
    expect(reportText.includes(`| kept | ${manifest.counts.kept} |`), 'report kept count mismatch')
    expect(reportText.includes(`${manifest.counts.inputRecords} input records`), 'report input count mismatch')
    expect(reportText.includes('Contract is UNVERIFIED'), 'report must flag the unverified contract')
    for (const disposition of Object.keys(manifest.dispositions)) {
      expect(reportText.includes(`| ${disposition} |`), `report is missing disposition row ${disposition}`)
    }
    return 'report ok'
  })

  check('id-map-matches-dispositions', () => {
    const rows = readArtifact('id-map.csv').trim().split('\n')
    expect(rows[0] === 'legacyId,disposition,targetScope,kind,contentSha256', 'unexpected id-map header')
    expect(rows.length - 1 === manifest.counts.inputRecords, 'id-map row count != inputRecords')
    const tally = {}
    let keptRows = 0
    for (const row of rows.slice(1)) {
      const cells = row.split(',')
      expect(cells.length === 5, `malformed id-map row: ${row}`)
      const disposition = cells[1]
      tally[disposition] = (tally[disposition] ?? 0) + 1
      if (disposition === 'kept') {
        keptRows += 1
        expect(cells[2] !== '', 'kept id-map row without target scope')
        expect(/^[0-9a-f]{64}$/.test(cells[4]), 'kept id-map row without content sha256')
      }
    }
    for (const [disposition, expected] of Object.entries(manifest.dispositions)) {
      expect((tally[disposition] ?? 0) === expected, `id-map ${disposition} count ${tally[disposition] ?? 0} != ${expected}`)
    }
    expect(keptRows === manifest.counts.kept, 'id-map kept rows != counts.kept')
    return rows.length - 1
  })

  check('dry-run-report-matches-write-run', () => {
    if (!fs.existsSync(dryRunReportPath)) return 'dry-run report absent (skipped)'
    const dryRun = JSON.parse(fs.readFileSync(dryRunReportPath, 'utf8'))
    expect(dryRun.mode === 'dry-run', 'dry-run report mode must be dry-run')
    expect(dryRun.ok === true, 'dry-run report must record ok:true')
    // A dry-run may write nothing, or exactly its own --report-json file. Nothing else.
    const allowedOutputs = [[], [path.basename(dryRunReportPath)]]
    expect(Array.isArray(dryRun.outputs), 'dry-run outputs must be an array')
    expect(
      allowedOutputs.some((allowed) => JSON.stringify(allowed) === JSON.stringify(dryRun.outputs)),
      `dry-run outputs must be [] or ["${path.basename(dryRunReportPath)}"], got ${JSON.stringify(dryRun.outputs)}`,
    )
    expect(Array.isArray(dryRun.missingFields) && dryRun.missingFields.length === 0, 'dry-run reported missing fields')
    expect(dryRun.contractVerified === manifest.contractVerified, 'contractVerified differs between dry-run and write')
    expect(dryRun.sourceSha256 === manifest.sourceSha256, 'source sha256 differs between dry-run and write')
    expect(JSON.stringify(dryRun.counts) === JSON.stringify(manifest.counts), 'counts differ between dry-run and write')
    expect(JSON.stringify(dryRun.dispositions) === JSON.stringify(manifest.dispositions), 'dispositions differ between dry-run and write')
    return { sourceSha256: dryRun.sourceSha256, outputs: dryRun.outputs }
  })

  return {
    ok: failures.length === 0,
    at: new Date().toISOString(),
    dir,
    source: sourcePath,
    sourceSha256: manifest === null ? null : manifest.sourceSha256,
    checks,
    failures,
    recordCount: bundleRecords.length,
    counts: manifest === null ? null : manifest.counts,
  }
}

const isMain =
  typeof process.argv[1] === 'string' &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url

if (isMain) {
  let result
  try {
    const options = parseArgs(process.argv.slice(2))
    result = verifyOutput(options)
    result.evidence = options.evidence
    fs.mkdirSync(path.dirname(options.evidence), { recursive: true })
    fs.writeFileSync(options.evidence, `${JSON.stringify(result, null, 2)}\n`)
    process.exitCode = result.ok ? 0 : 1
  } catch (error) {
    result = { ok: false, at: new Date().toISOString(), failures: [error instanceof Error ? error.message : String(error)] }
    process.exitCode = 1
  }
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: result.ok,
        checks: result.checks === undefined ? [] : result.checks.map((check) => ({ name: check.name, ok: check.ok })),
        failures: result.failures ?? [],
        recordCount: result.recordCount ?? null,
        counts: result.counts ?? null,
        evidence: result.evidence ?? null,
      },
      null,
      2,
    )}\n`,
  )
}
