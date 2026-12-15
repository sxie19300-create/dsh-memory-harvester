#!/usr/bin/env node
/**
 * Stage 3 — package fingerprint for pinning the harvester build.
 *
 * The fingerprint tree is deliberately small and stable so it works on a frozen snapshot copy
 * where docs/, test/ and tools/ may be present or absent:
 *
 *   - package.json            (always expected)
 *   - cordis.patch.yml        (always expected)
 *   - README.md               (only if present)
 *   - src/**\/*.mjs           (recursive, always expected to be non-empty)
 *   - src/**\/*.sql           (recursive, optional)
 *
 * For each file we record its package-relative POSIX path and sha256 (sorted by path), and
 * `treeSha256` is the sha256 over the deterministic material `${path}\n${sha256}\n` repeated.
 * Timestamps and absolute paths never enter the hash, so two identical trees fingerprint
 * identically regardless of where they are copied.
 *
 * The package root is resolved from this file's own location, never hardcoded, so
 * `node "<snapshot>/tools/stage3/fingerprint.mjs"` works from any copy.
 *
 * Evidence destination: --out <file>, else $DSH_STAGE3_EVIDENCE_DIR/stage-3-fingerprint.json,
 * else <workspace>/dme-test/evidence/stage-3-fingerprint.json. A failing evidence write is
 * reported in the JSON but does not fail the fingerprint (the fingerprint itself is the
 * deliverable, and a read-only snapshot may not allow the default location).
 *
 * Usage: node tools/stage3/fingerprint.mjs [--out <file>]
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
/** Package root, resolved from this file (never hardcoded). */
export const PACKAGE_ROOT = path.resolve(HERE, '..', '..')
const WORKSPACE_ROOT = path.resolve(PACKAGE_ROOT, '..')
export const DEFAULT_EVIDENCE = path.join(WORKSPACE_ROOT, 'dme-test', 'evidence', 'stage-3-fingerprint.json')

const ROOT_FILES = ['package.json', 'cordis.patch.yml', 'README.md']
const SRC_EXTENSIONS = new Set(['.mjs', '.sql'])

export const TREE_SPEC = Object.freeze([
  'package.json',
  'cordis.patch.yml',
  'README.md (if present)',
  'src/**/*.mjs',
  'src/**/*.sql',
])

function sha256Bytes(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex')
}

function walkFiles(dir, output = []) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return output
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(full, output)
    else if (SRC_EXTENSIONS.has(path.extname(entry.name))) output.push(full)
  }
  return output
}

function toPosix(relative) {
  return relative.split(path.sep).join('/')
}

/**
 * Fingerprint a harvester package tree.
 * @param {string} [packageRoot] package root (defaults to the root derived from this file)
 */
export function fingerprintPackage(packageRoot = PACKAGE_ROOT) {
  const files = []
  for (const name of ROOT_FILES) {
    const full = path.join(packageRoot, name)
    if (fs.existsSync(full) && fs.statSync(full).isFile()) files.push(full)
  }
  files.push(...walkFiles(path.join(packageRoot, 'src')))

  const entries = files
    .map((full) => {
      const bytes = fs.readFileSync(full)
      return {
        path: toPosix(path.relative(packageRoot, full)),
        bytes: bytes.length,
        sha256: sha256Bytes(bytes),
      }
    })
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))

  const material = entries.map((entry) => `${entry.path}\n${entry.sha256}\n`).join('')
  return {
    packageRoot,
    spec: [...TREE_SPEC],
    fileCount: entries.length,
    files: entries,
    treeSha256: sha256Bytes(Buffer.from(material, 'utf8')),
  }
}

function parseArgs(argv) {
  const options = { out: process.env.DSH_STAGE3_EVIDENCE_DIR ? path.join(process.env.DSH_STAGE3_EVIDENCE_DIR, 'stage-3-fingerprint.json') : DEFAULT_EVIDENCE }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    if (flag === '--out') {
      options.out = path.resolve(argv[index + 1])
      index += 1
    } else {
      throw new Error(`unknown option: ${flag}`)
    }
  }
  return options
}

export function runFingerprint(options = {}) {
  const fingerprint = fingerprintPackage(options.packageRoot ?? PACKAGE_ROOT)
  const evidencePath = options.out ?? DEFAULT_EVIDENCE
  const result = {
    at: new Date().toISOString(),
    tool: 'tools/stage3/fingerprint.mjs',
    spec: fingerprint.spec,
    packageRootName: path.basename(fingerprint.packageRoot),
    treeSha256: fingerprint.treeSha256,
    fileCount: fingerprint.fileCount,
    files: fingerprint.files,
    // Set the evidence fields BEFORE writing the file, so the file itself records the truth.
    evidenceWritten: true,
    evidence: evidencePath,
  }

  try {
    fs.mkdirSync(path.dirname(evidencePath), { recursive: true })
    fs.writeFileSync(evidencePath, `${JSON.stringify(result, null, 2)}\n`)
  } catch (error) {
    result.evidenceWritten = false
    result.evidence = null
    result.evidenceError = error instanceof Error ? error.message : String(error)
  }
  return result
}

const isMain =
  typeof process.argv[1] === 'string' &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url

if (isMain) {
  try {
    const options = parseArgs(process.argv.slice(2))
    const result = runFingerprint(options)
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          treeSha256: result.treeSha256,
          fileCount: result.fileCount,
          files: result.files,
          spec: result.spec,
          packageRootName: result.packageRootName,
          evidenceWritten: result.evidenceWritten,
          evidence: result.evidence,
          evidenceError: result.evidenceError,
        },
        null,
        2,
      )}\n`,
    )
    process.exitCode = 0
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }, null, 2)}\n`)
    process.exitCode = 1
  }
}
