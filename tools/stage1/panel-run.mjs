// Stage 1 panel driver: boot the isolated dsh web host, then run the browser
// panel check against its token URL, and finally stop exactly our own PIDs.
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import {
  DSH_EXE, DSH_CLI, PATHS, HARVESTER, ensureDirs, sanitizedEnv, nowIso,
  startDenyProxy, appendJsonl, processTree, networkSnapshot, writeJson, killTree,
} from '../isolation/lib.mjs'

function arg(name, fallback) {
  const index = process.argv.indexOf('--' + name)
  return index >= 0 ? process.argv[index + 1] : fallback
}
const label = arg('label', 'panel')
const outDir = path.join(PATHS.DME_TEST, 'browser', 'stage1-panel-' + label)
fs.mkdirSync(outDir, { recursive: true })
ensureDirs()

const proxy = await startDenyProxy(path.join(PATHS.LOGS, 'stage-1-deny-proxy.jsonl'))
const guardLog = path.join(PATHS.LOGS, 'stage-1-netguard.jsonl')
const host = spawn(DSH_EXE, ['--expose-internals', DSH_CLI, 'dme-test', '--no-open', '--port', '0'], {
  cwd: PATHS.WORK,
  env: sanitizedEnv({ profile: 'dme-test', proxyUrl: proxy.url, netguardLog: guardLog }),
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
})
let hostOut = ''
let hostErr = ''
host.stdout.on('data', (chunk) => { hostOut += chunk.toString('utf8') })
host.stderr.on('data', (chunk) => { hostErr += chunk.toString('utf8') })
let tokenUrl = null
const deadline = Date.now() + 30_000
while (!tokenUrl && Date.now() < deadline) {
  tokenUrl = /http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/.exec(hostOut)?.[0] || null
  if (!tokenUrl) await new Promise((resolve) => setTimeout(resolve, 200))
}
if (!tokenUrl) {
  killTree(host.pid)
  await proxy.close()
  console.error('host did not start: ' + hostOut + hostErr)
  process.exit(3)
}

const runner = spawn(process.execPath, [
  path.join(HARVESTER, 'tools', 'browser', 'panel-check.mjs'),
  '--url', tokenUrl,
  '--out', outDir,
  '--timeout', '30000',
], { cwd: PATHS.WORK, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
let runnerOut = ''
let runnerErr = ''
runner.stdout.on('data', (chunk) => { runnerOut += chunk.toString('utf8') })
runner.stderr.on('data', (chunk) => { runnerErr += chunk.toString('utf8') })
const runnerExit = await new Promise((resolve) => {
  const timer = setTimeout(() => { try { runner.kill('SIGKILL') } catch { /* ignore */ } resolve({ code: null, timedOut: true }) }, 150_000)
  runner.on('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal, timedOut: false }) })
  runner.on('error', (error) => { clearTimeout(timer); resolve({ code: null, error: String(error) }) })
})
const net = networkSnapshot(processTree(host.pid).map((entry) => entry.ProcessId))
killTree(host.pid)
await new Promise((resolve) => setTimeout(resolve, 1200))
await proxy.close()

const files = fs.existsSync(outDir) ? fs.readdirSync(outDir).map((name) => ({ name, bytes: fs.statSync(path.join(outDir, name)).size })) : []
const summary = {
  at: nowIso(), label, host: { pid: host.pid, url: tokenUrl, stdoutTail: hostOut.split('\n').filter(Boolean).slice(-5) },
  panelCheck: { exit: runnerExit, stdoutTail: runnerOut.split('\n').filter(Boolean).slice(-40), stderrTail: runnerErr.split('\n').filter(Boolean).slice(-20) },
  files,
  nonLoopbackTcp: (net.tcp || []).filter((c) => !['127.0.0.1', '::1', '0.0.0.0', '::', 'localhost'].includes(c.RemoteAddress)),
  denyProxyRecords: proxy.records,
}
writeJson(path.join(PATHS.EVIDENCE, `stage-1-panel-${label}.json`), summary)
appendJsonl(path.join(PATHS.LOGS, 'stage-1-panel-run.jsonl'), { at: nowIso(), label, exit: runnerExit.code, outDir })
console.log(JSON.stringify(summary, null, 2))
