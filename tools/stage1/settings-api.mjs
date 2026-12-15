// Stage 1: read/update the memory plugin's panel settings over its native HTTP
// API (same endpoints the browser uses), authenticating with the dsh web token.
// Enables the optional sidebar entry so the panel can be reached in the UI.
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import {
  DSH_EXE, DSH_CLI, PATHS, ensureDirs, sanitizedEnv, nowIso, startDenyProxy,
  appendJsonl, processTree, networkSnapshot, writeJson, killTree,
} from '../isolation/lib.mjs'

const label = process.argv.includes('--label') ? process.argv[process.argv.indexOf('--label') + 1] : 'settingsapi'
ensureDirs()
const proxy = await startDenyProxy(path.join(PATHS.LOGS, 'stage-1-deny-proxy.jsonl'))
const guardLog = path.join(PATHS.LOGS, 'stage-1-netguard.jsonl')
const host = spawn(DSH_EXE, ['--expose-internals', DSH_CLI, 'dme-test', '--no-open', '--port', '0'], {
  cwd: PATHS.WORK,
  env: sanitizedEnv({ profile: 'dme-test', proxyUrl: proxy.url, netguardLog: guardLog }),
  stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
})
let hostOut = ''
host.stdout.on('data', (chunk) => { hostOut += chunk.toString('utf8') })
let tokenUrl = null
const deadline = Date.now() + 30_000
while (!tokenUrl && Date.now() < deadline) {
  tokenUrl = /http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/.exec(hostOut)?.[0] || null
  if (!tokenUrl) await new Promise((resolve) => setTimeout(resolve, 200))
}
if (!tokenUrl) { killTree(host.pid); await proxy.close(); console.error(hostOut); process.exit(3) }

function request(url, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve) => {
    const target = new URL(url)
    const payload = body === null ? null : JSON.stringify(body)
    const req = http.request({
      host: target.hostname, port: target.port, path: target.pathname + target.search, method,
      headers: { host: target.host, origin: target.origin, ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}), ...headers },
      timeout: 8000,
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', (error) => resolve({ error: String(error && error.message) }))
    req.on('timeout', () => { req.destroy(); resolve({ error: 'timeout' }) })
    if (payload) req.write(payload)
    req.end()
  })
}
function jsonOf(response) { try { return JSON.parse(response.body) } catch { return null } }

const auth = await request(tokenUrl)
const setCookie = auth.headers?.['set-cookie'] || []
const cookie = (Array.isArray(setCookie) ? setCookie : [setCookie]).map((entry) => String(entry).split(';')[0]).join('; ')
const origin = new URL(tokenUrl).origin
const api = async (pathname, options = {}) => {
  const response = await request(origin + pathname, { ...options, headers: { cookie } })
  return { status: response.status, json: jsonOf(response), body: response.body.slice(0, 4000) }
}

const result = { at: nowIso(), label, url: tokenUrl }
try {
  result.settingsBefore = await api('/memory/api/settings')
  const beforeValue = result.settingsBefore.json?.value ?? result.settingsBefore.json
  result.sidebarBefore = beforeValue?.sidebar ?? null
  result.update = await api('/memory/api/settings', { method: 'POST', body: { sidebar: { enabled: true } } })
  result.settingsAfter = await api('/memory/api/settings')
  const afterValue = result.settingsAfter.json?.value ?? result.settingsAfter.json
  result.sidebarAfter = afterValue?.sidebar ?? null
  result.settingsKeys = Object.keys(afterValue || {})
  result.settingsFile = fs.existsSync(path.join(PATHS.HOME, 'memory-store', 'settings.json'))
    ? JSON.parse(fs.readFileSync(path.join(PATHS.HOME, 'memory-store', 'settings.json'), 'utf8'))
    : null
} catch (error) {
  result.error = String((error && error.stack) || error)
} finally {
  const net = networkSnapshot(processTree(host.pid).map((entry) => entry.ProcessId))
  result.nonLoopbackTcp = (net.tcp || []).filter((c) => !['127.0.0.1', '::1', '0.0.0.0', '::', 'localhost'].includes(c.RemoteAddress))
  killTree(host.pid)
  await new Promise((resolve) => setTimeout(resolve, 1000))
  await proxy.close()
  writeJson(path.join(PATHS.EVIDENCE, `stage-1-${label}.json`), result)
  appendJsonl(path.join(PATHS.LOGS, 'stage-1-settings.jsonl'), { at: nowIso(), label, update: result.update?.status })
  console.log(JSON.stringify({
    settingsBeforeKeys: result.settingsKeys ? undefined : Object.keys(result.settingsBefore?.json?.value || {}),
    sidebarBefore: result.sidebarBefore,
    update: { status: result.update?.status, body: result.update?.json || result.update?.body },
    sidebarAfter: result.sidebarAfter,
    settingsFile: result.settingsFile,
    error: result.error || null,
  }, null, 2))
}
