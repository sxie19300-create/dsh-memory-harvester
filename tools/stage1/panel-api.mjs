// Stage 1 panel API harness: boots the isolated web profile, authenticates with
// the printed one-time token, and exercises the plugin's native panel HTTP API
// (the same endpoints the browser UI uses). No browser needed for this part.
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import {
  DSH_EXE, DSH_CLI, PATHS, ensureDirs, sanitizedEnv, nowIso, startDenyProxy,
  appendJsonl, processTree, networkSnapshot, writeJson, killTree,
} from '../isolation/lib.mjs'

function arg(name, fallback) {
  const index = process.argv.indexOf('--' + name)
  return index >= 0 ? process.argv[index + 1] : fallback
}
const profile = arg('profile', 'dme-test')
const label = arg('label', 'panelapi')
const outFile = path.join(PATHS.EVIDENCE, `stage-1-${label}.json`)
ensureDirs()

function request(url, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve) => {
    const target = new URL(url)
    const payload = body === null ? null : (typeof body === 'string' ? body : JSON.stringify(body))
    const req = http.request({
      host: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      method,
      headers: {
        host: target.host,
        origin: target.origin,
        ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
      timeout: 10_000,
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
        location: res.headers.location || null,
      }))
    })
    req.on('error', (error) => resolve({ error: String(error && error.message) }))
    req.on('timeout', () => { req.destroy(); resolve({ error: 'timeout' }) })
    if (payload) req.write(payload)
    req.end()
  })
}
function jsonOf(response) {
  try { return JSON.parse(response.body) } catch { return null }
}

const proxy = await startDenyProxy(path.join(PATHS.LOGS, 'stage-1-deny-proxy.jsonl'))
const guardLog = path.join(PATHS.LOGS, 'stage-1-netguard.jsonl')
const child = spawn(DSH_EXE, ['--expose-internals', DSH_CLI, profile, '--no-open', '--port', '0'], {
  cwd: PATHS.WORK,
  env: sanitizedEnv({ profile, proxyUrl: proxy.url, netguardLog: guardLog }),
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
})
let stdout = ''
let stderr = ''
child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
let url = null
const deadline = Date.now() + 30_000
while (!url && Date.now() < deadline) {
  url = /http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/.exec(stdout)?.[0] || null
  if (!url) await new Promise((resolve) => setTimeout(resolve, 200))
}
if (!url) {
  console.error('web did not start: ' + stdout + stderr)
  killTree(child.pid)
  await proxy.close()
  process.exit(3)
}
const origin = new URL(url).origin
const auth = await request(url)
const setCookie = auth.headers?.['set-cookie'] || []
const cookie = (Array.isArray(setCookie) ? setCookie : [setCookie]).map((entry) => String(entry).split(';')[0]).join('; ')
const authInfo = { url, authStatus: auth.status, location: auth.location, setCookieCount: Array.isArray(setCookie) ? setCookie.length : 1, cookieNames: cookie.split('; ').filter(Boolean).map((part) => part.split('=')[0]) }

async function api(pathname, options = {}) {
  const response = await request(origin + pathname, { ...options, headers: { cookie, ...(options.headers || {}) } })
  let json = jsonOf(response)
  return { status: response.status, json, body: response.body.slice(0, 2000) }
}

const result = { at: nowIso(), label, profile, auth: authInfo, calls: {}, records: {}, edits: {}, bindings: {}, status: {} }
try {
  result.status.before = await api('/memory/api/status')
  result.records.before = await api('/memory/api/records?scope=harvest-inbox')
  result.bindings.before = await api('/memory/api/bindings?session=stage1-panelapi-session')
  // Panel edit on the candidate: creates a revised version (supersedes), old kept.
  const candidates = result.records.before.json?.value?.records || result.records.before.json?.records || []
  const candidate = candidates[0] || null
  result.candidateIdBeforeEdit = candidate?.id || null
  if (candidate) {
    result.edits.update = await api('/memory/api/update', {
      method: 'POST',
      body: { id: candidate.id, content: 'DMECAND-7f3a9c21 候选记忆（面板已编辑）：用户偏好用 pnpm 而不是 npm。', tags: candidate.tags },
    })
    result.records.afterEdit = await api('/memory/api/records?scope=harvest-inbox')
    result.records.allAfterEdit = await api('/memory/api/records?scope=all&archived=1')
  }
  result.status.after = await api('/memory/api/status')
  result.calls.search = await api('/memory/api/search?scope=harvest-inbox&q=' + encodeURIComponent('pnpm'))
  result.calls.audit = await api('/memory/api/audit?limit=5')
} catch (error) {
  result.error = String((error && error.stack) || error)
}
const tree = processTree(child.pid)
const net = networkSnapshot(tree.map((entry) => entry.ProcessId))
killTree(child.pid)
await new Promise((resolve) => setTimeout(resolve, 1000))
await proxy.close()
result.host = { pid: child.pid, stdoutTail: stdout.split('\n').filter(Boolean).slice(-6), stderrTail: stderr.split('\n').filter(Boolean).slice(-6) }
result.nonLoopbackTcp = (net.tcp || []).filter((c) => !['127.0.0.1', '::1', '0.0.0.0', '::', 'localhost'].includes(c.RemoteAddress))
result.denyProxyRecords = proxy.records
writeJson(outFile, result)
appendJsonl(path.join(PATHS.LOGS, 'stage-1-panel-api.jsonl'), { at: nowIso(), label, auth: authInfo.authStatus, status: result.status.before?.status, records: result.records.before?.status })
console.log(JSON.stringify({
  auth: authInfo,
  statusBefore: { status: result.status.before.status, keys: result.status.before.json ? Object.keys(result.status.before.json) : null, body: result.status.before.json || result.status.before.body },
  recordsBefore: { status: result.records.before.status, count: (result.records.before.json?.records || []).length, body: (result.records.before.json || result.records.before.body) },
  bindings: result.bindings.before,
  update: result.edits.update,
  recordsAfterEdit: { status: result.records.afterEdit?.status, count: (result.records.afterEdit?.json?.records || []).length },
  search: result.calls.search,
  audit: { status: result.calls.audit.status, body: result.calls.audit.json },
  nonLoopback: result.nonLoopbackTcp.length,
  denyProxy: proxy.records.length,
  out: outFile,
}, null, 2))
