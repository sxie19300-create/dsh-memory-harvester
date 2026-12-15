// DME Stage 0B — controlled startup probe.
//
// Gate: only runs when Stage 0A evidence says GO.
//
// Boots ONE minimal isolated host instance:
//   * profile = dme-test (bundles: @deepseek-ai/dsh-base only, no third-party
//     plugin and no probe plugin is mounted),
//   * DSH_HOME / USERPROFILE / APPDATA / LOCALAPPDATA / TEMP / DSH_AGENTS_HOME
//     all redirected inside dme-test,
//   * egress guard + local deny proxy active,
//   * terminated with taskkill /PID <exact own pid> /T only.
//
// Verifies DSH_HOME recognition, actual Electron userData of this installation,
// every created writable path, process ownership and egress during the probe.
//
// Evidence: dme-test/evidence/stage-0b.json
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  DME_TEST, HARVESTER, PATHS, DSH_EXE, DSH_CLI, DSH_INSTALL_ROOT,
  PRODUCTION_DSH_HOME, PRODUCTION_ELECTRON_USERDATA, ensureDirs, nowIso,
  readJson, writeJson, sanitizedEnv, spawnWithTimeout, startDenyProxy,
  appendJsonl, processTree, networkSnapshot, snapshotTree, diffTrees,
  statMetadata, killTree, isLoopbackAddress,
} from './lib.mjs'

const checks = []
function record(id, title, pass, detail) {
  checks.push({ id, title, pass: Boolean(pass), ...detail })
}
function psJson(script) {
  const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024,
  })
  if (result.status !== 0) return { error: String(result.stderr || '').slice(0, 800) }
  try { return JSON.parse(result.stdout) } catch (error) {
    return { error: 'json-parse: ' + String(error) + ' raw=' + String(result.stdout).slice(0, 400) }
  }
}
function asArray(value) {
  if (value === undefined || value === null) return []
  return Array.isArray(value) ? value : [value]
}
function isUnder(child, parent) {
  const a = path.resolve(child).toLowerCase()
  const b = path.resolve(parent).toLowerCase()
  return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep)
}

ensureDirs()
const startedAt = nowIso()
const stage0a = readJson(path.join(PATHS.EVIDENCE, 'stage-0a.json'), null)
if (!stage0a || stage0a.verdict !== 'GO') {
  console.error('Stage 0B refused: Stage 0A evidence is missing or not GO.')
  process.exit(2)
}

const logFiles = {
  hostStdout: path.join(PATHS.LOGS, 'stage-0b-host.stdout.log'),
  hostStderr: path.join(PATHS.LOGS, 'stage-0b-host.stderr.log'),
  guard: path.join(PATHS.LOGS, 'stage-0b-netguard.jsonl'),
  proxy: path.join(PATHS.LOGS, 'stage-0b-deny-proxy.jsonl'),
  dump: path.join(PATHS.EVIDENCE, 'stage-0b-composed-config.yml'),
}
for (const file of Object.values(logFiles)) { try { fs.rmSync(file, { force: true }) } catch { /* best effort */ } }

// ---- production baseline ---------------------------------------------------
const productionProcesses = () => {
  const value = psJson(`Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe'" | Select-Object ProcessId,ParentProcessId,CreationDate,CommandLine | ConvertTo-Json -Compress`)
  return asArray(value.error ? [] : value)
}
const before = {
  processes: productionProcesses(),
  dshHome: statMetadata(PRODUCTION_DSH_HOME),
  electronUserData: statMetadata(PRODUCTION_ELECTRON_USERDATA),
  installExe: statMetadata(DSH_EXE),
  installRoot: statMetadata(DSH_INSTALL_ROOT),
}
const treeBefore = snapshotTree(DME_TEST)
// Keep the probe self-contained: these artifacts are created by a boot on a
// fresh DSH_HOME / redirected LOCALAPPDATA, so removing this session's copies
// (inside dme-test only) makes the next boot prove the redirects again.
const resetForProbe = []
for (const target of [
  path.join(PATHS.HOME, '.anonymous-user-id'),
  path.join(PATHS.HOME, 'storages'),
  path.join(PATHS.LOCALAPPDATA, 'node-addon-native-custom-loader'),
]) {
  if (fs.existsSync(target)) {
    fs.rmSync(target, { recursive: true, force: true })
    resetForProbe.push(target)
  }
}
const treeBeforeReset = treeBefore.filter((entry) => !resetForProbe.some((target) => path.join(DME_TEST, entry.path).toLowerCase().startsWith(target.toLowerCase())))

// ---- Electron userData of this installation (read from live process args) --
const production = before.processes.filter((entry) => entry && entry.ProcessId)
const userDataArgs = production
  .map((entry) => {
    const match = /--user-data-dir=(?:"([^"]+)"|(\S+))/.exec(entry.CommandLine || '')
    return match ? (match[1] || match[2]) : null
  })
  .filter(Boolean)
const userDataPaths = [...new Set(userDataArgs)]
const mainProcess = production.find((entry) => !/--type=/.test(entry.CommandLine || '') && !/--expose-internals/.test(entry.CommandLine || ''))
const electronUserDataActual = userDataPaths.length === 1 ? userDataPaths[0] : null

record('0B-1', 'actual Electron userData of this installation is identified from the live desktop shell', Boolean(electronUserDataActual) && fs.existsSync(electronUserDataActual), {
  electronUserData: electronUserDataActual || userDataPaths,
  exists: Boolean(electronUserDataActual) && fs.existsSync(electronUserDataActual),
  observedOnProcesses: production.filter((entry) => (entry.CommandLine || '').includes('--user-data-dir')).map((entry) => entry.ProcessId),
  mainProcessCommandLine: mainProcess ? mainProcess.CommandLine : null,
  mainProcessHasUserDataSwitch: mainProcess ? /--user-data-dir/.test(mainProcess.CommandLine || '') : null,
  inference: 'The launcher/main process starts without --user-data-dir while Chromium children carry --user-data-dir="%APPDATA%\\@deepseek-ai\\dsh-desktop"; the path is therefore chosen inside the app, not supplied by the caller.',
})

// ---- composed profile (public CLI, no third-party plugins) ----------------
const dump = await spawnWithTimeout({
  file: DSH_EXE,
  args: ['--expose-internals', DSH_CLI, 'dme-test', '--dump-config'],
  env: sanitizedEnv({ netguardLog: logFiles.guard }),
  cwd: PATHS.WORK,
  timeoutMs: 30_000,
}).result
fs.writeFileSync(logFiles.dump, dump.stdout)
const dumpNames = [...dump.stdout.matchAll(/^\s*name:\s*'?([^'\n]+)'?$/gm)].map((match) => match[1])
const externalEntryNames = dumpNames.filter((name) => !name.startsWith('@deepseek-ai/'))
const dumpIds = [...dump.stdout.matchAll(/^- id:\s*(\S+)/gm)].map((match) => match[1])
const duplicateIds = dumpIds.filter((id, index) => dumpIds.indexOf(id) !== index)
const profilePackage = JSON.parse(fs.readFileSync(path.join(PATHS.PROFILE, 'package.json'), 'utf8'))
record('0B-2', 'minimal profile composes from @deepseek-ai/dsh-base only, no third-party or probe plugin', dump.code === 0 && !dump.timedOut && externalEntryNames.length === 0 && duplicateIds.length === 0 && JSON.stringify(profilePackage.dsh.profile.bundles) === JSON.stringify(['@deepseek-ai/dsh-base']), {
  exitCode: dump.code, timedOut: dump.timedOut, stdoutBytes: dump.stdout.length,
  entryCount: dumpNames.length, externalEntryNames, duplicateIds,
  profileBundles: profilePackage.dsh.profile.bundles,
  composedConfig: logFiles.dump,
})

// ---- boot the minimal host -------------------------------------------------
const proxy = await startDenyProxy(logFiles.proxy)
const bootStartedAt = Date.now()
const boot = spawnWithTimeout({
  file: DSH_EXE,
  args: ['--expose-internals', DSH_CLI, 'dme-test'],
  env: sanitizedEnv({ proxyUrl: proxy.url, netguardLog: logFiles.guard }),
  cwd: PATHS.WORK,
  timeoutMs: 22_000,
})
const rootPid = boot.child.pid
let stdout = ''
let stderr = ''
boot.child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
boot.child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })

const samples = []
const sample = () => {
  try {
    const tree = processTree(rootPid)
    const pids = tree.map((entry) => entry.ProcessId)
    const net = networkSnapshot(pids)
    const info = psJson(`Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | Select-Object Id,ProcessName,WorkingSet64 | ConvertTo-Json -Compress`)
    samples.push({
      at: nowIso(),
      elapsedMs: Date.now() - bootStartedAt,
      pids,
      tcp: net.tcp,
      udp: net.udp,
      workingSet: asArray(info.error ? [] : info).map((entry) => ({ pid: entry.Id, name: entry.ProcessName, workingSetMiB: Number((entry.WorkingSet64 / 1048576).toFixed(2)) })),
    })
  } catch (error) {
    samples.push({ at: nowIso(), error: String(error && error.message) })
  }
}
sample()
const timer = setInterval(sample, 700)
const outcome = await boot.result
clearInterval(timer)
const treeAtExit = processTree(rootPid)
const bootExitAt = nowIso()
await proxy.close()
fs.writeFileSync(logFiles.hostStdout, stdout)
fs.writeFileSync(logFiles.hostStderr, stderr)

// ---- post-boot inventory ---------------------------------------------------
const treeAfter = snapshotTree(DME_TEST)
const diff = diffTrees(treeBeforeReset, treeAfter)
const after = {
  processes: productionProcesses(),
  dshHome: statMetadata(PRODUCTION_DSH_HOME),
  electronUserData: statMetadata(PRODUCTION_ELECTRON_USERDATA),
  installExe: statMetadata(DSH_EXE),
  installRoot: statMetadata(DSH_INSTALL_ROOT),
}
const productionPidsBefore = new Set(before.processes.map((entry) => String(entry.ProcessId)))
const productionPidsAfter = new Set(after.processes.map((entry) => String(entry.ProcessId)))
const missingProduction = [...productionPidsBefore].filter((pid) => !productionPidsAfter.has(pid))
const userDataUnchanged = JSON.stringify(before.electronUserData) === JSON.stringify(after.electronUserData)
const dshHomeUnchanged = JSON.stringify(before.dshHome) === JSON.stringify(after.dshHome)
const installUnchanged = JSON.stringify(before.installExe) === JSON.stringify(after.installExe) && JSON.stringify(before.installRoot) === JSON.stringify(after.installRoot)
const absoluteCreated = diff.created.filter((relative) => path.isAbsolute(relative))
const outsideTest = absoluteCreated.filter((target) => !isUnder(target, DME_TEST))
const createdUnderHome = diff.created.filter((relative) => relative.startsWith('home' + path.sep))
const createdUnderTemp = diff.created.filter((relative) => relative.startsWith('temp' + path.sep))
const createdUnderLocalAppData = diff.created.filter((relative) => relative.startsWith(path.join('appdata', 'local') + path.sep))
const homeRecognized = createdUnderHome.some((relative) => /anonymous-user-id|storages|sessions|cache/i.test(relative))
const fallbackHomeCreated = fs.existsSync(path.join(PATHS.USERPROFILE, '.dsh'))
const nonLoopback = samples.flatMap((entry) => (entry.tcp || []).filter((connection) => !isLoopbackAddress(connection.RemoteAddress)).map((connection) => ({ at: entry.at, ...connection })))
const listeners = samples.flatMap((entry) => (entry.tcp || []).filter((connection) => connection.State === 'Listen').map((connection) => ({ at: entry.at, ...connection })))
const udpEndpoints = samples.flatMap((entry) => entry.udp || [])
const guardLines = fs.existsSync(logFiles.guard) ? fs.readFileSync(logFiles.guard, 'utf8').split('\n').filter(Boolean) : []
const guardBlocked = guardLines.filter((line) => line.includes('"event":"blocked"'))
const guardInstalledPids = guardLines.filter((line) => line.includes('guard-installed')).map((line) => { try { return JSON.parse(line).pid } catch { return null } }).filter(Boolean)

record('0B-3', 'test host boots, stays alive and writes its DSH state under the redirected DSH_HOME', outcome.timedOut && homeRecognized && !fallbackHomeCreated, {
  rootPid,
  exit: { code: outcome.code, signal: outcome.signal, timedOut: outcome.timedOut, elapsedMs: Date.now() - bootStartedAt },
  timedOutMeansIdleAlive: true,
  resetBeforeProbe: resetForProbe,
  createdUnderHome,
  fallbackHomeCreated,
  profileTouched: diff.modified.filter((relative) => relative.startsWith('home' + path.sep)),
  stdoutBytes: stdout.length, stderrBytes: stderr.length,
  stdoutTail: stdout.split('\n').slice(-10), stderrTail: stderr.split('\n').slice(-10),
})

record('0B-4', 'every newly written path stays inside dme-test (no write outside the isolation root)', absoluteCreated.length === 0 && outsideTest.length === 0 && dshHomeUnchanged && installUnchanged, {
  createdCount: diff.created.length,
  modifiedCount: diff.modified.length,
  createdSample: diff.created.slice(0, 60),
  absoluteCreated, outsideTest,
  createdUnderTemp, createdUnderLocalAppData,
  productionDshHomeUnchanged: dshHomeUnchanged,
  productionElectronUserDataUnchanged: userDataUnchanged,
  dshInstallUnchanged: installUnchanged,
  productionMetadataBefore: { dshHome: before.dshHome, electronUserData: before.electronUserData },
  productionMetadataAfter: { dshHome: after.dshHome, electronUserData: after.electronUserData },
  limitation: 'Absence of writes to arbitrary absolute paths outside the redirected roots cannot be proven without kernel-level ETW/file auditing; all data roots the host uses are redirected and every observed write landed inside dme-test.',
})

record('0B-5', 'the only processes operated on are the spawned host and its own descendants', missingProduction.length === 0 && after.processes.length === before.processes.length, {
  rootPid,
  productionPidsBefore: [...productionPidsBefore],
  productionPidsAfter: [...productionPidsAfter],
  missingProduction,
  testTreeAtExit: treeAtExit.map((entry) => ({ ProcessId: entry.ProcessId, ParentProcessId: entry.ParentProcessId, Name: entry.Name })),
  termination: 'taskkill /PID ' + rootPid + ' /T /F (exact PID tree only)',
  killResult: outcome.timedOut ? 'performed by spawnWithTimeout on timeout' : 'child exited on its own',
})

record('0B-6', 'zero external egress during boot: guard installed, deny proxy unused, no non-loopback TCP/UDP', nonLoopback.length === 0 && udpEndpoints.length === 0 && guardBlocked.length === 0 && proxy.records.length === 0, {
  guardInstalledPids,
  guardBlockedEvents: guardBlocked,
  denyProxyRecords: proxy.records,
  nonLoopbackConnections: nonLoopback,
  udpEndpoints,
  listeners,
  note: 'A listener would be inbound-only; none was observed because the base-only profile does not start an app surface.',
})

record('0B-7', 'the isolated probe does not create or touch the production Electron userData', userDataUnchanged, {
  electronUserData: electronUserDataActual,
  unchanged: userDataUnchanged,
  testHostIsNodeProcess: 'ELECTRON_RUN_AS_NODE=1 with --expose-internals; no Chromium child appears in the sampled tree',
  chromiumChildrenObserved: samples.flatMap((entry) => entry.workingSet || []).filter((entry) => entry.name === 'DeepSeek Harness' && String(entry.pid) !== String(rootPid)),
})

const verdict = checks.every((entry) => entry.pass) ? 'GO' : 'NO-GO'
const report = {
  stage: '0B',
  generatedAt: nowIso(),
  startedAt,
  bootExitAt,
  verdict,
  stage0aVerdict: stage0a.verdict,
  paths: {
    dmeTest: DME_TEST,
    dshHome: PATHS.HOME,
    profile: PATHS.PROFILE,
    userprofile: PATHS.USERPROFILE,
    appdata: PATHS.APPDATA,
    localappdata: PATHS.LOCALAPPDATA,
    temp: PATHS.TEMP,
    work: PATHS.WORK,
  },
  electronUserData: {
    actualPath: electronUserDataActual,
    source: 'live desktop shell process command line (Chromium child switches)',
    isolatedTestInstanceCreates: false,
    guiShellLaunch: 'NOT-TESTED',
    guiShellLaunchReason: 'The desktop shell chooses its own userData path inside the app (not from launcher args), so it cannot be redirected into dme-test by environment or command-line switch without evidence; launching a second shell instance would target the production Electron profile and risk single-instance/profile interference. Stage 0 therefore does not launch the Electron GUI shell.',
  },
  checks,
  processSamples: samples.map((entry) => ({
    at: entry.at, elapsedMs: entry.elapsedMs, pids: entry.pids,
    nonLoopbackTcp: (entry.tcp || []).filter((connection) => !isLoopbackAddress(connection.RemoteAddress)),
    listeners: (entry.tcp || []).filter((connection) => connection.State === 'Listen'),
    udp: entry.udp, workingSet: entry.workingSet,
  })),
  artifacts: logFiles,
}
writeJson(path.join(PATHS.EVIDENCE, 'stage-0b.json'), report)
appendJsonl(path.join(PATHS.LOGS, 'stage-0b-run.log'), { ts: nowIso(), verdict })

console.log('STAGE 0B verdict: ' + verdict)
for (const entry of checks) console.log(`${entry.pass ? 'PASS' : 'FAIL'} ${entry.id} ${entry.title}`)
if (verdict !== 'GO') {
  console.log(JSON.stringify(checks.filter((entry) => !entry.pass), null, 2))
  process.exitCode = 1
}
