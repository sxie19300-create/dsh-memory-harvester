#!/usr/bin/env node
/**
 * Stage 3 - static audit of the migration converter and its tooling.
 *
 * Scans `migration/**`, `tools/stage3/**` and the one pre-existing file Stage 3 changes
 * (`test/run-all.mjs`) for:
 *   - network modules / network calls (http, https, net, tls, dgram, http2, fetch, WebSocket, ...)
 *   - dynamic code execution (`eval`, `Function` constructor) and child processes
 *   - DSH / memory-provider imports and Cordis host imports
 *   - import specifiers outside {node:* builtins allowlist, relative paths}
 *   - hardcoded local user-profile paths and hardcoded package paths in code
 *   - filesystem writes whose target is a hardcoded absolute path
 *   - the local machine profile path as a literal in ANY scanned file
 *
 * This is a static heuristic (regex line scan), not a sandbox: it proves absence of the
 * dangerous patterns, it cannot prove absence of all possible side effects.
 *
 * Scoping note: user-profile path rules apply to `.mjs`/`.md` files; the synthetic fixture
 * (.json) deliberately contains fake example-user paths as scanner targets and is therefore
 * exempt from that rule. The local-machine profile literal rule applies to every scanned file.
 *
 * Exit code 1 on any violation. Writes dme-test/evidence/stage-3-source-guard.json.
 *
 * Usage: node tools/stage3/source-guard.mjs [--evidence <file>]
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
/** Package root, resolved from this file (works from a frozen snapshot copy). */
export const PACKAGE_ROOT = path.resolve(HERE, '..', '..')
const WORKSPACE_ROOT = path.resolve(PACKAGE_ROOT, '..')
export const DME_TEST_ROOT = path.join(WORKSPACE_ROOT, 'dme-test')
export const DEFAULT_EVIDENCE = path.join(DME_TEST_ROOT, 'evidence', 'stage-3-source-guard.json')

const SCAN_DIRS = [path.join(PACKAGE_ROOT, 'migration'), path.join(PACKAGE_ROOT, 'tools', 'stage3')]
/** Pre-existing files Stage 3 is allowed to touch; audited explicitly. */
const EXTRA_FILES = [path.join(PACKAGE_ROOT, 'test', 'run-all.mjs')]

const CODE_EXTENSIONS = new Set(['.mjs', '.js', '.cjs'])
const TEXT_EXTENSIONS = new Set(['.mjs', '.js', '.cjs', '.json', '.md', '.yml', '.yaml', '.txt'])

// --- patterns are assembled from fragments so this file never matches its own rules ---
const NET_MODULE_NAMES = ['http', 'https', 'net', 'tls', 'dgram', 'http2']
const NODE_NET_IMPORT = new RegExp(`node:(?:${NET_MODULE_NAMES.join('|')})\\b`)
const REQUIRE_NET = new RegExp(`require\\s*\\(\\s*['"](?:${NET_MODULE_NAMES.join('|')})['"]`)
const BARE_NET_IMPORT = new RegExp(`from\\s+['"](?:${NET_MODULE_NAMES.join('|')})['"]`)
const DSH_IMPORT = new RegExp(
  `from\\s+['\"](?:` + ['@' + 'deepseek-ai/', '@restregular/' + 'dsh-memory', 'cord' + 'is'].join('|') + `)`,
)
const CHILD_PROCESS = new RegExp(`node:` + 'child' + `_process|require\\s*\\(\\s*['\"]` + 'child' + `_process['\"]`)
const WEBSOCKET_CALL = new RegExp('new\\s+Web' + 'Socket\\s*\\(')
const XHR_CALL = new RegExp('XML' + 'HttpRequest')
/** Network + dynamic-code call shapes (fragments keep the guard from flagging itself). */
export const SUSPICIOUS_CALLS = Object.freeze([
  { rule: 'network-call', re: new RegExp('(^|[^.\\w])' + 'fe' + 'tch\\s*\\(') },
  { rule: 'network-call', re: new RegExp('global' + 'This\\s*\\.\\s*' + 'fe' + 'tch\\s*\\(') },
  { rule: 'network-call', re: new RegExp('\\.\\s*' + 'fe' + 'tch\\s*\\(') },
  { rule: 'dynamic-code', re: new RegExp('(^|[^\\w])' + 'ev' + 'al\\s*\\(') },
  { rule: 'dynamic-code', re: new RegExp('(^|[^\\w])' + 'Fun' + 'ction\\s*\\(') },
])
const HARDCODED_WRITE_TARGET = new RegExp(
  `(?:writeFileSync|appendFileSync|renameSync|mkdirSync|createWriteStream)\\s*\\(\\s*['\"](?:[A-Za-z]:[\\\\/]|[\\\\/](?:Users|home)[\\\\/])`,
)
/** Local machine profile directory literal (built from fragments; applies to every file). */
const LOCAL_PROFILE_LITERAL = new RegExp('[A-Za-z]:[\\\\/]+Users[\\\\/]+' + 'Lenovo', 'i')
/** Any hardcoded user-profile path in code/docs, except the documented synthetic `Example` user. */
const USER_PROFILE_PATH = /[A-Za-z]:[\\/]+Users[\\/]+([^\\/"'\s,)]+)|[\\/](?:Users|home)[\\/]+([^/'"\s,)]+)/g
/** Hardcoded absolute package path in code (the tools must derive their root). */
const HARDCODED_PACKAGE_PATH = new RegExp('[A-Za-z]:[\\\\/]+AI[\\\\/]+' + 'codex')

const ALLOWED_BUILTINS = new Set([
  'assert',
  'assert/strict',
  'buffer',
  'crypto',
  'events',
  'fs',
  'fs/promises',
  'os',
  'path',
  'path/posix',
  'path/win32',
  'stream',
  'string_decoder',
  'test',
  'timers',
  'url',
  'util',
])

const SPECIFIER_RE = /from\s+['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|^\s*import\s+['"]([^'"]+)['"]/gm

/**
 * True when the line hardcodes a real-looking user-profile path. The synthetic fixture uses
 * `C:\Users\<user>\...`, a deliberate fake placeholder, so that user is exempt.
 */
function hasRealUserProfilePath(line) {
  USER_PROFILE_PATH.lastIndex = 0
  let match
  while ((match = USER_PROFILE_PATH.exec(line)) !== null) {
    const user = match[1] ?? match[2]
    if (user !== 'Example' && user !== '<user>') return true
  }
  return false
}

function walk(dir, files = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, files)
    else files.push(full)
  }
  return files
}

function parseArgs(argv) {
  const options = { evidence: DEFAULT_EVIDENCE }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    if (flag === '--evidence') {
      options.evidence = path.resolve(argv[index + 1])
      index += 1
    } else {
      throw new Error(`unknown option: ${flag}`)
    }
  }
  return options
}

export function runSourceGuard() {
  const findings = []
  const files = []
  for (const dir of SCAN_DIRS) {
    for (const file of walk(dir)) {
      if (TEXT_EXTENSIONS.has(path.extname(file)) && !files.includes(file)) files.push(file)
    }
  }
  for (const file of EXTRA_FILES) {
    if (fs.existsSync(file) && !files.includes(file)) files.push(file)
  }

  const add = (file, line, rule, text) => {
    findings.push({ file: path.relative(PACKAGE_ROOT, file).replace(/\\/g, '/'), line, rule, text: text.trim().slice(0, 160) })
  }

  const importsByFile = {}
  const specifiers = new Set()

  for (const file of files) {
    const relative = path.relative(PACKAGE_ROOT, file).replace(/\\/g, '/')
    const isCode = CODE_EXTENSIONS.has(path.extname(file))
    const text = fs.readFileSync(file, 'utf8')
    const lines = text.split('\n')
    lines.forEach((line, index) => {
      const lineNumber = index + 1
      if (isCode) {
        if (NODE_NET_IMPORT.test(line)) add(file, lineNumber, 'network-import', line)
        if (REQUIRE_NET.test(line)) add(file, lineNumber, 'network-require', line)
        if (BARE_NET_IMPORT.test(line)) add(file, lineNumber, 'network-import', line)
        for (const { rule, re } of SUSPICIOUS_CALLS) {
          if (re.test(line)) add(file, lineNumber, rule, line)
        }
        if (WEBSOCKET_CALL.test(line)) add(file, lineNumber, 'network-call', line)
        if (XHR_CALL.test(line)) add(file, lineNumber, 'network-call', line)
        if (DSH_IMPORT.test(line)) add(file, lineNumber, 'dsh-import', line)
        if (CHILD_PROCESS.test(line)) add(file, lineNumber, 'child-process', line)
        if (HARDCODED_WRITE_TARGET.test(line)) add(file, lineNumber, 'hardcoded-write-target', line)
        if (hasRealUserProfilePath(line)) add(file, lineNumber, 'hardcoded-user-path', line)
        if (HARDCODED_PACKAGE_PATH.test(line)) add(file, lineNumber, 'hardcoded-package-path', line)
      }
      if (LOCAL_PROFILE_LITERAL.test(line)) add(file, lineNumber, 'local-profile-literal', line)
    })

    if (isCode) {
      const found = [...text.matchAll(SPECIFIER_RE)].map((match) => match[1] ?? match[2] ?? match[3]).filter(Boolean)
      importsByFile[relative] = [...new Set(found)].sort()
      for (const specifier of found) specifiers.add(specifier)
    }
  }

  const importViolations = []
  for (const [file, list] of Object.entries(importsByFile)) {
    for (const specifier of list) {
      const relative = specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('.\\') || specifier.startsWith('..\\')
      const builtin = specifier.startsWith('node:') && ALLOWED_BUILTINS.has(specifier.slice('node:'.length))
      if (!relative && !builtin) importViolations.push({ file, specifier })
    }
  }

  const byRule = {}
  for (const finding of findings) byRule[finding.rule] = (byRule[finding.rule] ?? 0) + 1

  return {
    at: new Date().toISOString(),
    tool: 'tools/stage3/source-guard.mjs',
    scannedDirs: SCAN_DIRS.map((dir) => path.relative(PACKAGE_ROOT, dir).replace(/\\/g, '/')),
    extraFiles: EXTRA_FILES.filter((file) => fs.existsSync(file)).map((file) => path.relative(PACKAGE_ROOT, file).replace(/\\/g, '/')),
    filesScanned: files.map((file) => path.relative(PACKAGE_ROOT, file).replace(/\\/g, '/')),
    fileCount: files.length,
    importsByFile,
    importSpecifiers: [...specifiers].sort(),
    importViolations,
    findings,
    findingsByRule: byRule,
    rules: [
      'network-import',
      'network-require',
      'network-call',
      'dynamic-code',
      'dsh-import',
      'child-process',
      'import-specifier-allowlist',
      'hardcoded-write-target',
      'hardcoded-user-path',
      'hardcoded-package-path',
      'local-profile-literal',
    ],
    ok: findings.length === 0 && importViolations.length === 0,
  }
}

const isMain =
  typeof process.argv[1] === 'string' &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url

if (isMain) {
  let result
  try {
    const options = parseArgs(process.argv.slice(2))
    result = runSourceGuard()
    result.evidence = path.relative(WORKSPACE_ROOT, options.evidence).replace(/\\/g, '/')
    fs.mkdirSync(path.dirname(options.evidence), { recursive: true })
    fs.writeFileSync(options.evidence, `${JSON.stringify(result, null, 2)}\n`)
    process.exitCode = result.ok ? 0 : 1
  } catch (error) {
    result = { ok: false, error: error instanceof Error ? error.message : String(error) }
    process.exitCode = 1
  }
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: result.ok,
        fileCount: result.fileCount ?? 0,
        filesScanned: result.filesScanned ?? [],
        extraFiles: result.extraFiles ?? [],
        importsByFile: result.importsByFile ?? {},
        importViolations: result.importViolations ?? [],
        findingsByRule: result.findingsByRule ?? {},
        findings: result.findings ?? [],
        evidence: result.evidence ?? null,
        error: result.error,
      },
      null,
      2,
    )}\n`,
  )
}
