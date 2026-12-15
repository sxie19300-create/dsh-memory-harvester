// Shared utilities for DME Stage 0 isolation tooling.
// Everything here operates only inside <workspace>\dsh-memory-harvester
// and <workspace>\dme-test. It never touches the production DSH profile.

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const WORKSPACE = '<workspace>\\codex记忆插件'
export const HARVESTER = path.join(WORKSPACE, 'dsh-memory-harvester')
export const DME_TEST = path.join(WORKSPACE, 'dme-test')
export const ISOLATION_TOOLS = path.join(HARVESTER, 'tools', 'isolation')

export const PATHS = {
  DME_TEST,
  HOME: path.join(DME_TEST, 'home'),
  PROFILE: path.join(DME_TEST, 'home', 'profiles', 'dme-test'),
  USERPROFILE: path.join(DME_TEST, 'userprofile'),
  AGENTS_HOME: path.join(DME_TEST, 'userprofile', '.agents'),
  APPDATA: path.join(DME_TEST, 'appdata', 'roaming'),
  LOCALAPPDATA: path.join(DME_TEST, 'appdata', 'local'),
  TEMP: path.join(DME_TEST, 'temp'),
  WORK: path.join(DME_TEST, 'work'),
  LOGS: path.join(DME_TEST, 'logs'),
  EVIDENCE: path.join(DME_TEST, 'evidence'),
}

export const DSH_EXE = '<workspace>\\DSH Desktop\\DeepSeek Harness.exe'
export const DSH_CLI =
  '<workspace>\\DSH Desktop\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js'
export const DSH_INSTALL_ROOT = '<workspace>\\DSH Desktop\\resources\\app.asar\\dsh'

export const PRODUCTION_DSH_HOME = 'C:\\Users\\<user>\\.dsh'
export const PRODUCTION_ELECTRON_USERDATA = 'C:\\Users\\<user>\\AppData\\Roaming\\@deepseek-ai\\dsh-desktop'

export const FORBIDDEN_PATH_ROOTS = [
  PRODUCTION_DSH_HOME,
  path.join(PRODUCTION_DSH_HOME, 'profiles', 'desktop'),
  'C:\\Users\\<user>\\AppData\\Roaming\\@deepseek-ai',
  '<workspace>\\dsh-memory',
  DSH_INSTALL_ROOT,
]

export const SENSITIVE_ENV = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PROXY|COOKIE|AUTH|DEEPSEEK|OPENAI|ANTHROPIC|GOOGLE|AZURE|AWS/i

export function ensureDirs() {
  for (const dir of Object.values(PATHS)) fs.mkdirSync(dir, { recursive: true })
}

export function nowIso() {
  return new Date().toISOString()
}

export function sanitizedEnv({ profile = 'dme-test', proxyUrl = null, netguardLog = null, extra = {} } = {}) {
  const base = [
    'SystemRoot', 'windir', 'SystemDrive', 'ComSpec', 'PATHEXT', 'PATH',
    'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'OS',
    'USERNAME', 'USERDOMAIN', 'COMPUTERNAME', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
    'PROGRAMDATA', 'PUBLIC', 'SESSIONNAME', 'LANG',
  ]
  const env = {}
  for (const name of base) {
    if (process.env[name] !== undefined) env[name] = process.env[name]
  }
  env.TEMP = PATHS.TEMP
  env.TMP = PATHS.TEMP
  env.USERPROFILE = PATHS.USERPROFILE
  env.HOME = PATHS.USERPROFILE
  env.APPDATA = PATHS.APPDATA
  env.LOCALAPPDATA = PATHS.LOCALAPPDATA
  env.DSH_HOME = PATHS.HOME
  env.DSH_AGENTS_HOME = PATHS.AGENTS_HOME
  env.ELECTRON_RUN_AS_NODE = '1'
  // Fail closed on egress in the host and every child that inherits NODE_OPTIONS.
  // Diagnostics (2026-12-11): NODE_OPTIONS with a *quoted backslash* Windows path
  // fails with MODULE_NOT_FOUND under the bundled Electron binary; the
  // quoted forward-slash form is honoured, so always use forward slashes here.
  const guard = path.join(ISOLATION_TOOLS, 'netguard.cjs').replace(/\\/g, '/')
  env.NODE_OPTIONS = '--require "' + guard + '"'
  if (netguardLog) env.DME_NETGUARD_LOG = netguardLog
  // Secondary layer: any HTTP client that honours the env proxy can only reach
  // the local deny proxy.
  env.NODE_USE_ENV_PROXY = '1'
  if (proxyUrl) {
    env.HTTP_PROXY = proxyUrl
    env.HTTPS_PROXY = proxyUrl
    env.ALL_PROXY = proxyUrl
    env.NO_PROXY = '127.0.0.1,localhost,::1'
  } else {
    // Point at a closed local port: connections fail instead of leaving the host.
    env.HTTP_PROXY = 'http://127.0.0.1:9'
    env.HTTPS_PROXY = 'http://127.0.0.1:9'
    env.ALL_PROXY = 'http://127.0.0.1:9'
    env.NO_PROXY = '127.0.0.1,localhost,::1'
  }
  // Never inherit DSH_PROFILE / DSH_SESSION_ID / anything credential-like: the
  // env is rebuilt from scratch above, so this is an assertion, not a filter.
  for (const name of Object.keys(process.env)) {
    if (env[name] !== undefined) continue
    if (SENSITIVE_ENV.test(name) && process.env[name]) {
      throw new Error('refusing to build env: sensitive parent variable would need explicit handling: ' + name)
    }
  }
  Object.assign(env, extra)
  return env
}

export function parentEnvironmentAudit() {
  const sensitivePresent = Object.keys(process.env).filter((name) => SENSITIVE_ENV.test(name) && process.env[name])
  return {
    sensitiveNamesPresent: sensitivePresent,
    dshVarsPresent: Object.keys(process.env).filter((name) => name.startsWith('DSH_')),
  }
}

export function spawnWithTimeout({ file, args, env, cwd, timeoutMs = 60_000, onStdout = null, onStderr = null }) {
  const child = spawn(file, args, {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: false,
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString('utf8')
    if (onStdout) onStdout(chunk.toString('utf8'))
  })
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8')
    if (onStderr) onStderr(chunk.toString('utf8'))
  })
  const result = new Promise((resolve) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    const timer = setTimeout(() => {
      killTree(child.pid)
      finish({ timedOut: true, code: null, stdout, stderr, pid: child.pid })
    }, timeoutMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      finish({ timedOut: false, code: null, error: String(error), stdout, stderr, pid: child.pid })
    })
    child.on('exit', (code, signal) => {
      clearTimeout(timer)
      finish({ timedOut: false, code, signal, stdout, stderr, pid: child.pid })
    })
  })
  return { child, result }
}

export function killTree(pid) {
  if (!pid) return { killed: false, reason: 'no pid' }
  const check = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id`], { encoding: 'utf8', windowsHide: true })
  if (!String(check.stdout || '').trim()) return { killed: false, reason: 'already gone' }
  const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8', windowsHide: true })
  return { killed: result.status === 0, output: (result.stdout || '') + (result.stderr || '') }
}

export function startDenyProxy(logPath) {
  const records = []
  const server = http.createServer((req, res) => {
    const record = { ts: nowIso(), type: 'http', method: req.method, url: req.url, host: req.headers.host || null }
    records.push(record)
    appendJsonl(logPath, record)
    res.writeHead(403, { 'content-type': 'text/plain' })
    res.end('DME_EGRESS_DENIED\n')
  })
  server.on('connect', (req, socket) => {
    const record = { ts: nowIso(), type: 'connect', target: req.url }
    records.push(record)
    appendJsonl(logPath, record)
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
    socket.destroy()
  })
  server.on('clientError', (error, socket) => {
    appendJsonl(logPath, { ts: nowIso(), type: 'client-error', message: String(error && error.message) })
    socket.destroy()
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        url: 'http://127.0.0.1:' + server.address().port,
        records,
        close: () => new Promise((done) => server.close(done)),
      })
    })
  })
}

export function appendJsonl(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, JSON.stringify(value) + '\n')
  } catch {
    /* evidence logging must not break the run */
  }
}

// Process tree + TCP/UDP endpoint sampling for exactly the test PIDs.
export function processTree(rootPid) {
  const script = `$all = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name; $all | ConvertTo-Json -Compress`
  const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
  let all = []
  try {
    all = JSON.parse(result.stdout || '[]')
    if (!Array.isArray(all)) all = [all]
  } catch {
    all = []
  }
  const byParent = new Map()
  for (const entry of all) {
    if (!byParent.has(entry.ParentProcessId)) byParent.set(entry.ParentProcessId, [])
    byParent.get(entry.ParentProcessId).push(entry)
  }
  const tree = []
  const queue = [Number(rootPid)]
  const seen = new Set()
  while (queue.length) {
    const pid = queue.shift()
    if (seen.has(pid)) continue
    seen.add(pid)
    const node = all.find((entry) => entry.ProcessId === pid)
    if (node) tree.push(node)
    for (const child of byParent.get(pid) || []) queue.push(child.ProcessId)
  }
  return tree
}

export function networkSnapshot(pids) {
  if (!pids.length) return { tcp: [], udp: [] }
  const list = pids.join(',')
  const script = `
$pids = @(${list})
$tcp = Get-NetTCPConnection -ErrorAction SilentlyContinue | Where-Object { $pids -contains $_.OwningProcess } | Select-Object OwningProcess,LocalAddress,LocalPort,RemoteAddress,RemotePort,State
$udp = Get-NetUDPEndpoint -ErrorAction SilentlyContinue | Where-Object { $pids -contains $_.OwningProcess } | Select-Object OwningProcess,LocalAddress,LocalPort
@{ tcp = @($tcp); udp = @($udp) } | ConvertTo-Json -Depth 4 -Compress
`
  const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
  try {
    const parsed = JSON.parse(result.stdout || '{}')
    return { tcp: parsed.tcp || [], udp: parsed.udp || [] }
  } catch {
    return { tcp: [], udp: [], parseError: String(result.stdout || '').slice(0, 500) }
  }
}

export function isLoopbackAddress(address) {
  if (!address) return true
  const value = String(address)
  return value === '127.0.0.1' || value === '::1' || value === '0.0.0.0' || value === '::' || value === 'localhost'
}

export function snapshotTree(root) {
  const entries = []
  const walk = (dir) => {
    let dirents
    try {
      dirents = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of dirents) {
      const full = path.join(dir, entry.name)
      let stat
      try {
        stat = fs.lstatSync(full)
      } catch {
        continue
      }
      entries.push({
        path: path.relative(root, full),
        type: entry.isDirectory() ? 'dir' : entry.isSymbolicLink() ? 'link' : 'file',
        size: stat.size,
        mtimeMs: stat.mtimeMs,
      })
      if (entry.isDirectory()) walk(full)
    }
  }
  walk(root)
  return entries
}

export function diffTrees(before, after) {
  const beforeMap = new Map(before.map((entry) => [entry.path, entry]))
  const afterMap = new Map(after.map((entry) => [entry.path, entry]))
  const created = []
  const modified = []
  const removed = []
  for (const [relative, entry] of afterMap) {
    const old = beforeMap.get(relative)
    if (!old) created.push(relative)
    else if (old.size !== entry.size || old.mtimeMs !== entry.mtimeMs) modified.push(relative)
  }
  for (const relative of beforeMap.keys()) {
    if (!afterMap.has(relative)) removed.push(relative)
  }
  return { created, modified, removed }
}

export function statMetadata(target) {
  try {
    const stat = fs.statSync(target)
    return { path: target, exists: true, mtimeMs: stat.mtimeMs, size: stat.size }
  } catch (error) {
    return { path: target, exists: false, error: String(error && error.code) }
  }
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value, null, 2))
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function fileUrl(target) {
  return 'file:///' + target.replace(/\\/g, '/').replace(/ /g, '%20')
}

export { fs, path, fileURLToPath }
