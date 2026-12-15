// Boot the isolated web profile (`dsh dme-test --no-open --port 0`) under the
// Stage 0 boundary, discover its loopback URL, probe a few endpoints, then kill
// exactly its own PID tree. Used for load/unload and panel readiness checks.
import path from 'node:path'
import http from 'node:http'
import {
  DSH_EXE, DSH_CLI, PATHS, ensureDirs, sanitizedEnv, nowIso, startDenyProxy,
  appendJsonl, processTree, networkSnapshot, writeJson, killTree,
} from '../isolation/lib.mjs'

function arg(name, fallback) {
  const index = process.argv.indexOf('--' + name)
  return index >= 0 ? process.argv[index + 1] : fallback
}
const profile = arg('profile', 'dme-test')
const waitMs = Number(arg('wait', '20000'))
const extraPatch = arg('patch', null)
const label = arg('label', 'boot')
ensureDirs()

function httpRequest(url, method = 'GET', headers = {}, body = null) {
  return new Promise((resolve) => {
    const target = new URL(url)
    const request = http.request({
      host: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      method,
      headers,
      timeout: 5000,
    }, (response) => {
      const chunks = []
      response.on('data', (chunk) => chunks.push(chunk))
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString('utf8').slice(0, 4000) }))
    })
    request.on('error', (error) => resolve({ error: String(error && error.message) }))
    request.on('timeout', () => { request.destroy(); resolve({ error: 'timeout' }) })
    if (body) request.write(body)
    request.end()
  })
}

const proxy = await startDenyProxy(path.join(PATHS.LOGS, 'stage-1-deny-proxy.jsonl'))
const guardLog = path.join(PATHS.LOGS, 'stage-1-netguard.jsonl')
const startedAt = nowIso()
const { spawn } = await import('node:child_process')
const child = spawn(DSH_EXE, ['--expose-internals', DSH_CLI, profile, ...(extraPatch ? ['--patch', extraPatch] : []), '--no-open', '--port', '0'], {
  cwd: PATHS.WORK,
  env: sanitizedEnv({ profile, proxyUrl: proxy.url, netguardLog: guardLog }),
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
})
let stdout = ''
let stderr = ''
let url = null
child.stdout.on('data', (chunk) => {
  stdout += chunk.toString('utf8')
  const match = /(http:\/\/127\.0\.0\.1:\d+)/.exec(stdout)
  if (match && !url) url = match[1]
})
child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })

const deadline = Date.now() + waitMs
while (!url && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 250))

const probes = {}
if (url) {
  probes.root = await httpRequest(url + '/')
  probes.memoryStatus = await httpRequest(url + '/memory/api/status', 'GET', { host: new URL(url).host, origin: url })
  probes.memoryStatusSameHostNoOrigin = await httpRequest(url + '/memory/api/status', 'GET', { host: new URL(url).host })
  probes.panelApiRecords = await httpRequest(url + '/memory/api/records?scope=global', 'GET', { host: new URL(url).host, origin: url })
}

await new Promise((resolve) => setTimeout(resolve, 1500))
const tree = processTree(child.pid)
const net = networkSnapshot(tree.map((entry) => entry.ProcessId))
killTree(child.pid)
await new Promise((resolve) => setTimeout(resolve, 1500))
await proxy.close()

const summary = {
  at: nowIso(),
  label,
  startedAt,
  profile,
  pid: child.pid,
  url,
  stdoutTail: stdout.split('\n').filter(Boolean).slice(-12),
  stderrTail: stderr.split('\n').filter(Boolean).slice(-12),
  probes,
  treePids: tree.map((entry) => ({ ProcessId: entry.ProcessId, ParentProcessId: entry.ParentProcessId, Name: entry.Name })),
  nonLoopbackTcp: (net.tcp || []).filter((c) => !['127.0.0.1', '::1', '0.0.0.0', '::', 'localhost'].includes(c.RemoteAddress)),
  listeners: (net.tcp || []).filter((c) => c.State === 'Listen'),
  denyProxyRecords: proxy.records,
  guardBlocked: guardLog ? (await import('node:fs')).existsSync(guardLog) ? (await import('node:fs')).readFileSync(guardLog, 'utf8').split('\n').filter((l) => l.includes('"blocked"')) : [] : [],
}
appendJsonl(path.join(PATHS.LOGS, 'stage-1-web-boot.jsonl'), summary)
writeJson(path.join(PATHS.EVIDENCE, `stage-1-web-boot-${label}.json`), summary)
console.log(JSON.stringify(summary, null, 2))
