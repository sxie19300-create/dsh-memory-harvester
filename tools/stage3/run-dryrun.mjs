#!/usr/bin/env node
/**
 * Stage 3 — dry-run + write rehearsal on the synthetic fixture.
 *
 * Runs the converter twice against `migration/fixtures/synthetic-legacy.v1.json` with a fixed
 * `--now`:
 *   1. a pure dry-run (writes only `dme-test/stage3/dry-run.json`),
 *   2. a `--write --ack-unverified-contract` run into `dme-test/stage3/out`,
 * then validates the output with `verify-output.mjs`.
 *
 * Nothing here touches a DSH host, a profile or production memory: the fixture is synthetic and
 * all paths live inside the isolated `dme-test` workspace. The converter is invoked in-process
 * (no child process, no pipes, no shell), so this works under a locked-down sandbox.
 *
 * Writes `dme-test/evidence/stage-3-dryrun.json`; exit code 1 if any step is not ok.
 *
 * Usage: node tools/stage3/run-dryrun.mjs [--now <epoch-ms>] [--evidence <file>]
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { runCli } from '../../migration/convert-legacy.mjs'
import { DEFAULT_DRY_RUN_REPORT, DEFAULT_OUT_DIR, DEFAULT_SOURCE, verifyOutput } from './verify-output.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
/** Package root, resolved from this file (works from a frozen snapshot copy). */
export const PACKAGE_ROOT = path.resolve(HERE, '..', '..')
const WORKSPACE_ROOT = path.resolve(PACKAGE_ROOT, '..')
export const DME_TEST_ROOT = path.join(WORKSPACE_ROOT, 'dme-test')
export const STAGE3_DIR = path.join(DME_TEST_ROOT, 'stage3')
export const DEFAULT_EVIDENCE = path.join(DME_TEST_ROOT, 'evidence', 'stage-3-dryrun.json')

/** Fixed clock: keeps the rehearsal deterministic and expiry handling under control. */
export const FIXED_NOW = 1790000000000

function parseArgs(argv) {
  const options = { now: FIXED_NOW, evidence: DEFAULT_EVIDENCE }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    const value = argv[index + 1]
    switch (flag) {
      case '--now': {
        const parsed = Number(value)
        if (!Number.isFinite(parsed) || parsed <= 0) throw new Error('--now must be a positive epoch-ms number')
        options.now = Math.trunc(parsed)
        index += 1
        break
      }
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

function fixtureSha256(target) {
  return crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex')
}

function summarize(summary) {
  return {
    mode: summary.mode,
    ok: summary.ok,
    counts: summary.counts,
    dispositions: summary.dispositions,
    contractVerified: summary.contractVerified,
    sourceSha256: summary.sourceSha256,
    missingFields: summary.missingFields,
    routes: summary.routing,
    redaction: summary.redaction,
    losses: summary.losses,
    errors: summary.errors,
    outputs: summary.outputs,
    notes: summary.notes,
  }
}

/**
 * Idempotency is judged on the deterministic substance of the summary; `outputs` differs by
 * design because the first dry-run also writes its JSON report.
 */
function comparable(summary) {
  return JSON.stringify({
    mode: summary.mode,
    counts: summary.counts,
    dispositions: summary.dispositions,
    missingFields: summary.missingFields,
    contractVerified: summary.contractVerified,
    sourceSha256: summary.sourceSha256,
    routing: summary.routing,
    losses: summary.losses,
    redaction: summary.redaction,
    contractAssumptions: summary.contractAssumptions,
  })
}

export function runDryRun(options = {}) {
  const now = options.now ?? FIXED_NOW
  const evidencePath = options.evidence ?? DEFAULT_EVIDENCE
  const fixture = DEFAULT_SOURCE
  const fixtureSha = fixtureSha256(fixture)

  fs.mkdirSync(STAGE3_DIR, { recursive: true })

  // --- 1. dry-run, twice, to prove idempotency; the first one writes the JSON report ---
  const firstDry = runCli([
    '--source',
    fixture,
    '--now',
    String(now),
    '--dry-run',
    '--report-json',
    DEFAULT_DRY_RUN_REPORT,
  ])
  const secondDry = runCli(['--source', fixture, '--now', String(now), '--dry-run'])
  const idempotent = comparable(firstDry.summary) === comparable(secondDry.summary)

  // --- 2. rehearsal write into the isolated stage3 directory ---
  const writeRun = runCli([
    '--source',
    fixture,
    '--out',
    DEFAULT_OUT_DIR,
    '--write',
    '--ack-unverified-contract',
    '--now',
    String(now),
  ])

  // --- 3. independent validation of the written artifacts ---
  const verification = verifyOutput({
    dir: DEFAULT_OUT_DIR,
    source: fixture,
    dryRunReport: DEFAULT_DRY_RUN_REPORT,
  })

  const sourceUnchanged = fixtureSha256(fixture) === fixtureSha
  const ok =
    firstDry.exitCode === 0 &&
    secondDry.exitCode === 0 &&
    idempotent &&
    writeRun.exitCode === 0 &&
    writeRun.summary.ok === true &&
    verification.ok === true &&
    sourceUnchanged

  const evidence = {
    at: new Date().toISOString(),
    stage: 3,
    tool: 'tools/stage3/run-dryrun.mjs',
    now,
    fixture: path.relative(WORKSPACE_ROOT, fixture).replace(/\\/g, '/'),
    fixtureSha256: fixtureSha,
    sourceUnchanged,
    idempotentDryRun: idempotent,
    dryRun: { exitCode: firstDry.exitCode, summary: summarize(firstDry.summary) },
    writeRun: {
      exitCode: writeRun.exitCode,
      summary: summarize(writeRun.summary),
      outDir: path.relative(WORKSPACE_ROOT, DEFAULT_OUT_DIR).replace(/\\/g, '/'),
    },
    verification: {
      ok: verification.ok,
      failures: verification.failures,
      checks: verification.checks.map((check) => ({ name: check.name, ok: check.ok, detail: check.detail })),
      counts: verification.counts,
    },
    ok,
  }

  fs.mkdirSync(path.dirname(evidencePath), { recursive: true })
  fs.writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`)

  process.stdout.write(
    `${JSON.stringify(
      {
        ok,
        now,
        fixtureSha256: fixtureSha,
        sourceUnchanged,
        idempotentDryRun: idempotent,
        dryRun: {
          exitCode: firstDry.exitCode,
          counts: firstDry.summary.counts,
          dispositions: firstDry.summary.dispositions,
          missingFields: firstDry.summary.missingFields,
        },
        writeRun: { exitCode: writeRun.exitCode, counts: writeRun.summary.counts, outputs: writeRun.summary.outputs },
        verification: { ok: verification.ok, failures: verification.failures, checks: verification.checks.length },
        evidence: path.relative(WORKSPACE_ROOT, evidencePath).replace(/\\/g, '/'),
      },
      null,
      2,
    )}\n`,
  )

  return { ok, evidence }
}

const isMain = typeof process.argv[1] === 'string' && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  try {
    const options = parseArgs(process.argv.slice(2))
    const { ok } = runDryRun(options)
    process.exitCode = ok ? 0 : 1
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }, null, 2)}\n`)
    process.exitCode = 1
  }
}
