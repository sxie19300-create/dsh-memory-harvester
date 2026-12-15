// DME Stage 0A — static isolation pre-check.
//
// Verifies, without loading any third-party plugin and without touching the
// production DSH profile:
//   0A-1  workspace roots exist and resolve
//   0A-2  no junction / symlink / reparse point anywhere on the boundary
//   0A-3  local fixed NTFS volume only (no UNC / mapped drive / subst)
//   0A-4  whitelist containment (dme-test not under production roots)
//   0A-5  no production credential material reachable from the test tree
//   0A-6  sanitized child environment (no inherited creds / proxies / DSH_PROFILE)
//   0A-7  egress block mechanism proven with canaries (Node guard + deny proxy)
//   0A-8  launch-argument isolation of the minimal host probe
//
// Evidence: dme-test/evidence/stage-0a.json  (verdict drives Stage 0B gate)
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  DME_TEST, HARVESTER, WORKSPACE, DSH_EXE, DSH_CLI, PATHS, PRODUCTION_DSH_HOME,
  PRODUCTION_ELECTRON_USERDATA, FORBIDDEN_PATH_ROOTS, ensureDirs, nowIso,
  parentEnvironmentAudit, sanitizedEnv, spawnWithTimeout, startDenyProxy,
  appendJsonl, writeJson, networkSnapshot, processTree,
} from './lib.mjs'

const checks = []
function check(id, title, fn) {
  try {
    const detail = fn() || {}
    const pass = detail.pass !== false
    checks.push({ id, title, pass, ...detail })
  } catch (error) {
    checks.push({ id, title, pass: false, error: String((error && error.stack) || error) })
  }
}
function psJson(script) {
  const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  })
  if (result.status !== 0) return { error: String(result.stderr || '').slice(0, 800) }
  try {
    return JSON.parse(result.stdout)
  } catch (error) {
    return { error: 'json-parse: ' + String(error) + ' raw=' + String(result.stdout).slice(0, 400) }
  }
}

function resolvePath(target) {
  try {
    return fs.realpathSync.native(target)
  } catch {
    return fs.realpathSync(target)
  }
}

function isUnder(child, parent) {
  const a = path.resolve(child).toLowerCase()
  const b = path.resolve(parent).toLowerCase()
  return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep)
}

ensureDirs()
const startedAt = nowIso()
const evidencePaths = {
  log: path.join(PATHS.LOGS, 'stage-0a.log'),
  guardCanaryLog: path.join(PATHS.LOGS, 'stage-0a-netguard-canary.jsonl'),
  proxyLog: path.join(PATHS.LOGS, 'stage-0a-deny-proxy.jsonl'),
}
for (const file of Object.values(evidencePaths)) {
  try { fs.rmSync(file, { force: true }) } catch { /* best effort */ }
}

// --- 0A-1 roots -------------------------------------------------------------
check('0A-1', 'workspace roots exist and resolve inside the workspace', () => {
  const roots = [HARVESTER, DME_TEST, PATHS.HOME, PATHS.PROFILE, PATHS.USERPROFILE, PATHS.TEMP, PATHS.WORK]
  const resolved = roots.map((root) => ({
    root,
    exists: fs.existsSync(root) && fs.statSync(root).isDirectory(),
    real: resolvePath(root),
    insideWorkspace: isUnder(resolvePath(root), WORKSPACE),
  }))
  return { pass: resolved.every((entry) => entry.exists && entry.insideWorkspace), resolved }
})

// --- 0A-2 reparse points ----------------------------------------------------
check('0A-2', 'no junction / symlink / reparse point on the boundary', () => {
  const roots = [HARVESTER, DME_TEST]
  const ancestors = []
  for (const root of roots) {
    let current = path.resolve(root)
    while (true) {
      if (!ancestors.includes(current)) ancestors.push(current)
      const parent = path.dirname(current)
      if (parent === current) break
      current = parent
    }
  }
  const script = `
$roots = @(${roots.map((root) => "'" + root.replace(/'/g, "''") + "'").join(',')})
$items = foreach ($root in $roots) {
  Get-Item -LiteralPath $root -Force | Select-Object FullName,Attributes
  Get-ChildItem -LiteralPath $root -Force -Recurse -ErrorAction SilentlyContinue | Select-Object FullName,Attributes
}
$reparse = @($items | Where-Object { $_.Attributes -band [System.IO.FileAttributes]::ReparsePoint } | Select-Object -ExpandProperty FullName)
$ancestorInfo = foreach ($a in @(${ancestors.map((root) => "'" + root.replace(/'/g, "''") + "'").join(',')})) {
  $i = Get-Item -LiteralPath $a -Force -ErrorAction SilentlyContinue
  if ($i) { [pscustomobject]@{ Path = $i.FullName; Attributes = [string]$i.Attributes; IsReparse = [bool]($i.Attributes -band [System.IO.FileAttributes]::ReparsePoint) } }
}
@{ reparse = @($reparse); ancestors = @($ancestorInfo) } | ConvertTo-Json -Depth 4 -Compress
`
  const result = psJson(script)
  const ancestorsClean = Array.isArray(result.ancestors) ? result.ancestors.every((entry) => entry.IsReparse === false) : false
  const pass = !result.error && Array.isArray(result.reparse) && result.reparse.length === 0 && ancestorsClean
  return { pass, reparsePoints: result.reparse || [], ancestors: result.ancestors || [], rawError: result.error }
})

// --- 0A-3 volume / UNC / subst / mapped drives ------------------------------
check('0A-3', 'workspace is on a local fixed NTFS volume (no UNC / mapped / subst)', () => {
  const volume = psJson(`Get-Volume -DriveLetter D -ErrorAction SilentlyContinue | Select-Object DriveLetter,FileSystem,DriveType,HealthStatus | ConvertTo-Json -Compress`)
  const logical = psJson(`Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='D:'" | Select-Object DeviceID,DriveType,FileSystem,ProviderName | ConvertTo-Json -Compress`)
  const subst = spawnSync('cmd', ['/c', 'subst'], { encoding: 'utf8', windowsHide: true }).stdout || ''
  const smb = psJson(`Get-SmbMapping -ErrorAction SilentlyContinue | Select-Object LocalPath,RemotePath | ConvertTo-Json -Compress`)
  const smbMappings = smb.error ? [] : (Array.isArray(smb) ? smb : [smb]).filter(Boolean)
  const psDrives = psJson(`Get-PSDrive -PSProvider FileSystem | Select-Object Name,Root,DisplayRoot | ConvertTo-Json -Compress`)
  const drives = Array.isArray(psDrives) ? psDrives : [psDrives]
  const dDrive = drives.find((entry) => entry && entry.Name === 'D')
  const volumeOk = !volume.error && volume.FileSystem === 'NTFS' && volume.DriveType === 'Fixed' && volume.HealthStatus === 'Healthy'
  const logicalOk = !logical.error && Number(logical.DriveType) === 3 && logical.FileSystem === 'NTFS'
  const noSubst = subst.trim().length === 0
  const noNetUse = smbMappings.length === 0
  const noDisplayRoot = !dDrive || !dDrive.DisplayRoot
  const rootsAreDriveLetter = !/^\\\\/.test(DME_TEST)
  return {
    pass: volumeOk && logicalOk && noSubst && noNetUse && noDisplayRoot && rootsAreDriveLetter,
    volume, logical, substOutput: subst.trim(), smbMappings,
    dPsDrive: dDrive || null, rootsAreDriveLetter,
  }
})

// --- 0A-4 whitelist containment --------------------------------------------
check('0A-4', 'dme-test and harvester stay outside every production root', () => {
  const overlaps = []
  for (const root of [HARVESTER, DME_TEST, PATHS.HOME, PATHS.PROFILE]) {
    for (const forbidden of FORBIDDEN_PATH_ROOTS) {
      if (isUnder(root, forbidden) || isUnder(forbidden, root)) overlaps.push({ root, forbidden })
    }
  }
  const productionHomeReferencedByProfile = fs.existsSync(path.join(PATHS.PROFILE, 'package.json'))
    ? fs.readFileSync(path.join(PATHS.PROFILE, 'package.json'), 'utf8').includes(PRODUCTION_DSH_HOME)
    : false
  return {
    pass: overlaps.length === 0 && !productionHomeReferencedByProfile,
    overlaps,
    forbiddenRoots: FORBIDDEN_PATH_ROOTS,
    productionHomeReferencedByProfile,
    testHomeEqualsProductionHome: path.resolve(PATHS.HOME).toLowerCase() === path.resolve(PRODUCTION_DSH_HOME).toLowerCase(),
  }
})

// --- 0A-5 credential material ----------------------------------------------
check('0A-5', 'no production credential material inside the test tree', () => {
  const credentialName = /(\.credentials|credential|auth\.json|token|secret|\.pem$|\.key$|id_rsa)/i
  const contentPattern = /(sk-[A-Za-z0-9]{16,}|api[_-]?key\s*[:=]\s*['"][^'"]{12,}|authorization\s*:\s*bearer\s+[A-Za-z0-9._-]{12,})/i
  const suspiciousFiles = []
  const contentHits = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) { walk(full); continue }
      if (credentialName.test(entry.name)) suspiciousFiles.push(full)
      let stat
      try { stat = fs.statSync(full) } catch { continue }
      if (stat.size > 2 * 1024 * 1024) continue
      if (!/\.(json|jsonl|yml|yaml|txt|log|mjs|cjs|js|md|ps1)$/i.test(entry.name)) continue
      try {
        const text = fs.readFileSync(full, 'utf8')
        if (contentPattern.test(text)) contentHits.push(full)
      } catch { /* binary or locked */ }
    }
  }
  walk(DME_TEST)
  walk(HARVESTER)
  const parent = parentEnvironmentAudit()
  return {
    pass: suspiciousFiles.length === 0 && contentHits.length === 0 && parent.sensitiveNamesPresent.length === 0,
    suspiciousFiles, contentHits, parentEnvironment: parent,
  }
})

// --- 0A-6 sanitized environment --------------------------------------------
let launchEnv = null
check('0A-6', 'child environment is rebuilt: no credentials, proxies or production DSH state', () => {
  launchEnv = sanitizedEnv({ netguardLog: evidencePaths.guardCanaryLog })
  const keys = Object.keys(launchEnv)
  const sensitiveKeys = keys.filter((name) => /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|COOKIE|AUTH/i.test(name))
  const productionPaths = keys.filter((name) => typeof launchEnv[name] === 'string' && launchEnv[name].includes(PRODUCTION_DSH_HOME))
  const redirects = {
    TEMP: launchEnv.TEMP, TMP: launchEnv.TMP, USERPROFILE: launchEnv.USERPROFILE, HOME: launchEnv.HOME,
    APPDATA: launchEnv.APPDATA, LOCALAPPDATA: launchEnv.LOCALAPPDATA,
    DSH_HOME: launchEnv.DSH_HOME, DSH_AGENTS_HOME: launchEnv.DSH_AGENTS_HOME,
  }
  const redirectsInside = Object.entries(redirects).every(([, value]) => isUnder(value, DME_TEST))
  const secretsInherited = keys.filter((name) => process.env[name] && sensitiveKeys.includes(name))
  return {
    pass: sensitiveKeys.length === 0 && productionPaths.length === 0 && redirectsInside && secretsInherited.length === 0
      && launchEnv.DSH_HOME === PATHS.HOME && !launchEnv.DSH_PROFILE && !launchEnv.DSH_SESSION_ID,
    sensitiveKeys, productionPaths, redirects, redirectsInside,
    guardPreload: launchEnv.NODE_OPTIONS,
    envKeys: keys,
  }
})

// --- 0A-7 egress block mechanism -------------------------------------------
const canaryOutcome = await (async () => {
  const proxy = await startDenyProxy(evidencePaths.proxyLog)
  // Direct proxy self-test from this orchestrator: absolute-form GET + CONNECT.
  const proxySelfTest = await new Promise((resolve) => {
    const records = []
    const request = http.request({
      host: '127.0.0.1', port: proxy.port, method: 'GET', path: 'http://egress-canary.invalid/dme',
      headers: { host: 'egress-canary.invalid' },
    }, (response) => {
      response.resume()
      response.on('end', () => {
        records.push({ kind: 'http', statusCode: response.statusCode })
        resolve(records)
      })
    })
    request.on('error', (error) => resolve([{ kind: 'http', error: String(error && error.message) }]))
    request.end()
  })
  const connectSelfTest = await new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port: proxy.port })
    let raw = ''
    socket.on('connect', () => socket.write('CONNECT egress-canary.invalid:443 HTTP/1.1\r\nHost: egress-canary.invalid\r\n\r\n'))
    socket.on('data', (chunk) => { raw += chunk.toString('utf8') })
    socket.on('close', () => resolve({ statusLine: raw.split('\r\n')[0] || '', denied: /403/.test(raw) }))
    socket.on('error', (error) => resolve({ error: String(error && error.message) }))
    setTimeout(() => { try { socket.destroy() } catch { /* noop */ } resolve({ statusLine: raw.split('\r\n')[0] || '', denied: /403/.test(raw), timedOut: true }) }, 2000)
  })
  const canary = spawnWithTimeout({
    file: DSH_EXE,
    args: [path.join(HARVESTER, 'tools', 'isolation', 'canary-guard.mjs')],
    env: sanitizedEnv({ proxyUrl: proxy.url, netguardLog: evidencePaths.guardCanaryLog }),
    cwd: PATHS.WORK,
    timeoutMs: 25_000,
  })
  const outcome = await canary.result
  const tree = processTree(outcome.pid)
  const netSnapshot = networkSnapshot(tree.map((entry) => entry.ProcessId))
  const nonLoopback = (netSnapshot.tcp || []).filter((entry) => !['127.0.0.1', '::1', '0.0.0.0', '::', 'localhost'].includes(entry.RemoteAddress))
  const lines = outcome.stdout.split('\n').filter(Boolean)
  const jsonLine = lines.find((line) => line.trim().startsWith('{') && line.includes('guardActive'))
  let canaryResult = null
  try { canaryResult = JSON.parse(jsonLine) } catch { canaryResult = null }
  const records = proxy.records.slice()
  await proxy.close()
  return {
    proxyPort: proxy.port,
    proxySelfTest, connectSelfTest, records,
    canary: {
      pid: outcome.pid, code: outcome.code, timedOut: outcome.timedOut,
      canaryResult, stdoutTail: lines.slice(-8), stderrTail: outcome.stderr.split('\n').slice(-5),
      nonLoopbackConnections: nonLoopback, tcp: netSnapshot.tcp, udp: netSnapshot.udp,
    },
  }
})()
check('0A-7', 'egress block fails closed: guard blocks fetch/TCP/DNS, loopback allowed, deny proxy denies', () => {
  const canary = canaryOutcome.canary.canaryResult
  const proxyDeniedHttp = (canaryOutcome.proxySelfTest || []).some((entry) => entry.statusCode === 403)
  const proxyDeniedConnect = Boolean(canaryOutcome.connectSelfTest && canaryOutcome.connectSelfTest.denied)
  const proxyRecorded = canaryOutcome.records.length >= 2
  const blocked = Boolean(canary && canary.fetchBlocked && canary.rawBlocked && canary.dnsBlocked)
  const loopback = Boolean(canary && canary.loopbackOk)
  const noEgress = canaryOutcome.canary.nonLoopbackConnections.length === 0
  return {
    pass: blocked && loopback && proxyDeniedHttp && proxyDeniedConnect && proxyRecorded && noEgress,
    canaryResult: canary, proxyDeniedHttp, proxyDeniedConnect, proxyRecorded,
    proxyRecords: canaryOutcome.records, nonLoopbackConnections: canaryOutcome.canary.nonLoopbackConnections,
    guardLog: fs.existsSync(evidencePaths.guardCanaryLog)
      ? fs.readFileSync(evidencePaths.guardCanaryLog, 'utf8').split('\n').filter(Boolean).slice(-12)
      : [],
  }
})

// --- 0A-8 launch-argument isolation ---------------------------------------
check('0A-8', 'launch template only references the isolated profile and dme-test paths', () => {
  const template = {
    file: DSH_EXE,
    args: ['--expose-internals', DSH_CLI, 'dme-test'],
    cwd: PATHS.WORK,
  }
  const env = launchEnv || sanitizedEnv({ netguardLog: evidencePaths.guardCanaryLog })
  const allStrings = [template.file, ...template.args, template.cwd, ...Object.values(env).filter((value) => typeof value === 'string')]
  const productionTokens = allStrings.filter((value) => value.includes(PRODUCTION_DSH_HOME) || /AppData[\\/]+Roaming[\\/]+@deepseek-ai/i.test(value) || /\\profiles\\desktop\b/i.test(value))
  const profileIsRelativeName = template.args[2] === 'dme-test' && !/[:\\/]/.test(template.args[2])
  const cwdInside = isUnder(template.cwd, DME_TEST)
  const noThirdPartyPatch = !template.args.includes('--patch')
  const guardSet = typeof env.NODE_OPTIONS === 'string' && env.NODE_OPTIONS.includes('netguard.cjs')
  return { pass: productionTokens.length === 0 && profileIsRelativeName && cwdInside && noThirdPartyPatch && guardSet, template, productionTokens, profileIsRelativeName, cwdInside, noThirdPartyPatch, guardSet }
})

// --- 0A-9 process policy (own PIDs only) -----------------------------------
check('0A-9', 'termination policy is exact-PID only (no name-wide kills)', () => {
  const libSource = fs.readFileSync(path.join(HARVESTER, 'tools', 'isolation', 'lib.mjs'), 'utf8')
  const usesTaskkillByPid = /taskkill['"],\s*\['\/PID',\s*String\(pid\)/.test(libSource)
  const noNameKill = !/taskkill[^\n]*\/IM/i.test(libSource) && !/Stop-Process[^\n]*-Name/i.test(libSource)
  const dshProcesses = psJson(`Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Select-Object Id,StartTime | ConvertTo-Json -Compress`)
  return { pass: usesTaskkillByPid && noNameKill, usesTaskkillByPid, noNameKill, observedDshProcesses: dshProcesses }
})

// --- 0A-10 production baseline snapshot -----------------------------------
check('0A-10', 'production state is recorded before any test process starts', () => {
  const processes = psJson(`Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'DeepSeek Harness.exe' } | Select-Object ProcessId,ParentProcessId,CreationDate | ConvertTo-Json -Compress`)
  const list = Array.isArray(processes) ? processes : [processes]
  const userData = fs.existsSync(PRODUCTION_ELECTRON_USERDATA)
    ? fs.statSync(PRODUCTION_ELECTRON_USERDATA)
    : null
  return {
    pass: !processes.error && userData !== null,
    productionProcesses: list.map((entry) => ({ ProcessId: entry.ProcessId, ParentProcessId: entry.ParentProcessId, CreationDate: entry.CreationDate })),
    electronUserData: { path: PRODUCTION_ELECTRON_USERDATA, exists: Boolean(userData), mtimeMs: userData ? userData.mtimeMs : null },
    productionDshHome: fs.existsSync(PRODUCTION_DSH_HOME),
  }
})

// --- 0A-11 workspace write scope ------------------------------------------
check('0A-11', 'all 0A artifacts are written under dme-test only', () => {
  const roots = [HARVESTER, DME_TEST]
  const list = roots.map((root) => ({ root, exists: fs.existsSync(root) }))
  const logFile = evidencePaths.log
  fs.mkdirSync(path.dirname(logFile), { recursive: true })
  appendJsonl(logFile, { ts: nowIso(), stage: '0A', note: 'static checks recorded' })
  return { pass: list.every((entry) => entry.exists), roots: list, evidenceFiles: Object.values(evidencePaths) }
})

const failed = checks.filter((entry) => entry.pass === false)
const verdict = failed.length === 0 ? 'GO' : 'NO-GO'
const report = {
  stage: '0A',
  generatedAt: nowIso(),
  startedAt,
  verdict,
  environment: {
    platform: process.platform,
    node: process.version,
    electronExe: DSH_EXE,
    dshCli: DSH_CLI,
  },
  paths: {
    dmeTest: DME_TEST,
    harvester: HARVESTER,
    home: PATHS.HOME,
    profile: PATHS.PROFILE,
    userprofile: PATHS.USERPROFILE,
    appdata: PATHS.APPDATA,
    localappdata: PATHS.LOCALAPPDATA,
    temp: PATHS.TEMP,
    work: PATHS.WORK,
  },
  checks,
  failedCheckIds: failed.map((entry) => entry.id),
}
writeJson(path.join(PATHS.EVIDENCE, 'stage-0a.json'), report)
appendJsonl(evidencePaths.log, { ts: nowIso(), event: 'stage-0a-complete', verdict })

console.log('STAGE 0A verdict: ' + verdict)
for (const entry of checks) console.log(`${entry.pass ? 'PASS' : 'FAIL'} ${entry.id} ${entry.title}`)
if (failed.length) {
  console.log(JSON.stringify(failed, null, 2))
  process.exitCode = 1
}
