// DME Stage 1 browser acceptance harness.
//
// Zero-dependency Chrome DevTools Protocol driver (Node 24 built-ins only).
// It launches an isolated headless Chrome (or Edge) with strict loopback-only
// networking, drives a page over the global WebSocket, and shuts the browser
// down by exact PID tree. Nothing here touches the DSH host, the production
// profile, or the public network.
//
// Design notes (verified against Chrome 158.0.8127.108 / Windows):
//  * Chrome re-executes itself at startup, so the spawned launcher PID often
//    exits while the real browser keeps running. We therefore resolve the true
//    browser PID over CDP (SystemInfo.getProcessInfo) and always clean up that
//    exact PID tree, never a process name.
//  * Chrome 158 headless=new no longer prints "DevTools listening on ws://..."
//    to stderr on Windows, so the profile's DevToolsActivePort file is the
//    primary endpoint source. stderr is still parsed when present, and
//    /json/version is used to verify the endpoint.
//  * Flattened CDP sessions (attachToTarget flatten:true) work over the browser
//    WebSocket without extra sockets, and Node's global WebSocket connects
//    without Origin rejection.

import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { DME_TEST, WORKSPACE, sleep } from '../isolation/lib.mjs'

export const BROWSER_TOOLS = path.join(WORKSPACE, 'dsh-memory-harvester', 'tools', 'browser')
export const BROWSER_TMP = path.join(DME_TEST, 'browser')
export const BROWSER_EVIDENCE_NOTES = path.join(DME_TEST, 'evidence', 'notes')

export const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
]

export const EDGE_CANDIDATES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
]

export const PRODUCTION_FORBIDDEN_ROOTS = [
  'C:\\Users\\<user>\\.dsh',
  'C:\\Users\\<user>\\AppData\\Roaming\\@deepseek-ai',
  '<workspace>\\DSH Desktop\\resources\\app.asar\\dsh',
  '<workspace>\\dsh-memory',
]

const DEFAULT_WIDTH = 1440
const DEFAULT_HEIGHT = 900

// ---------------------------------------------------------------------------
// small utilities
// ---------------------------------------------------------------------------

export function nowIso() {
  return new Date().toISOString()
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export function writeJson(file, value) {
  ensureDir(path.dirname(file))
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8')
  return file
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

export function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

export function isInside(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

export function isLoopbackHost(hostname) {
  const value = String(hostname || '').toLowerCase()
  return value === '127.0.0.1' || value === 'localhost' || value === '::1' || value === '[::1]'
}

export function assertLoopbackUrl(url) {
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    throw new Error('invalid URL: ' + url)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('refusing non-http(s) URL: ' + parsed.protocol)
  }
  if (!isLoopbackHost(parsed.hostname)) {
    throw new Error('refusing non-loopback host for the isolated acceptance run: ' + parsed.hostname)
  }
  return parsed
}

export function assertWritableOutputDir(dir, label = 'out') {
  const resolved = path.resolve(dir)
  for (const root of PRODUCTION_FORBIDDEN_ROOTS) {
    if (isInside(resolved, root)) {
      throw new Error('refusing to write ' + label + ' inside production path: ' + root)
    }
  }
  return resolved
}

// ---------------------------------------------------------------------------
// Chrome executable + arguments
// ---------------------------------------------------------------------------

export function resolveBrowserExecutable({ prefer } = {}) {
  const override = prefer || process.env.DME_BROWSER_PATH || null
  if (override) {
    if (!fs.existsSync(override)) throw new Error('browser executable not found: ' + override)
    return { exe: override, family: /msedge/i.test(override) ? 'edge' : 'chrome', source: 'explicit' }
  }
  for (const candidate of CHROME_CANDIDATES) {
    if (fs.existsSync(candidate)) return { exe: candidate, family: 'chrome', source: 'candidate' }
  }
  for (const candidate of EDGE_CANDIDATES) {
    if (fs.existsSync(candidate)) return { exe: candidate, family: 'edge', source: 'fallback' }
  }
  throw new Error('no Chrome/Edge executable found in the supported install paths')
}

export function buildChromeArgs({ profileDir, proxyPort, proxyUrl = null, width = DEFAULT_WIDTH, height = DEFAULT_HEIGHT, extraArgs = [], runId = null }) {
  let proxy = proxyUrl
  if (!proxy) {
    const port = Number(proxyPort)
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new Error('buildChromeArgs requires a valid proxyPort (loopback deny proxy) or proxyUrl')
    }
    proxy = 'http://127.0.0.1:' + port
  }
  const args = [
    '--headless=new',
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    '--user-data-dir=' + profileDir,
    // ASCII-only run marker so we can find and kill this exact browser tree
    // without relying on the (non-ASCII) workspace path or a process name.
    runId ? '--dme-run-id=' + runId : '--dme-run-id=unknown',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-quic',
    '--metrics-recording-only',
    '--no-pings',
    '--disable-domain-reliability',
    '--disable-client-side-phishing-detection',
    '--safebrowsing-disable-auto-update',
    '--disable-breakpad',
    '--no-crash-upload',
    '--disable-crash-reporter',
    '--disable-extensions',
    '--disable-component-extensions-with-background-pages',
    '--disable-default-apps',
    '--no-service-autorun',
    '--mute-audio',
    '--hide-scrollbars',
    '--lang=zh-CN',
    '--force-device-scale-factor=1',
    '--window-size=' + width + ',' + height,
    '--proxy-server=' + proxy,
    '--proxy-bypass-list=127.0.0.1;localhost',
    // Extra hardening beyond the required rule: also never resolve "localhost"
    // through DNS. Loopback IP literals stay reachable.
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
    '--disable-features=Translate,MediaRouter,OptimizationHints,InterestFeedContentSuggestions,NetworkTimeServiceQuerying,AutofillServerCommunication,OptimizationGuideModelDownloading,PrivacySandboxSettings4,ChromeWhatsNewUI,DialMediaRouteProvider,CalculateNativeWinOcclusion',
    'about:blank',
  ]
  if (Array.isArray(extraArgs) && extraArgs.length) args.push(...extraArgs)
  return args
}

// ---------------------------------------------------------------------------
// exact-PID process helpers
// ---------------------------------------------------------------------------

export function processAlive(pid) {
  if (!pid) return false
  try {
    process.kill(Number(pid), 0)
    return true
  } catch (error) {
    return error && error.code === 'EPERM'
  }
}

export function listProcesses() {
  // Force UTF-8 on the redirected stdout: Windows PowerShell otherwise writes
  // the OEM code page and Node's UTF-8 decode corrupts non-ASCII command lines.
  const script =
    '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false; ' +
    'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress'
  const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  })
  let parsed = []
  try {
    parsed = JSON.parse(result.stdout || '[]')
    if (!Array.isArray(parsed)) parsed = [parsed]
  } catch {
    parsed = []
  }
  return parsed.filter((entry) => entry && entry.ProcessId)
}

// Primary match is the ASCII --dme-run-id marker, which survives the
// non-ASCII workspace path; the profile directory is a secondary match.
export function findChromeProcesses({ runId = null, profileDir = null } = {}) {
  const marker = runId ? ('--dme-run-id=' + runId).toLowerCase() : null
  const needle = profileDir ? String(profileDir).toLowerCase() : null
  if (!marker && !needle) return []
  return listProcesses().filter((entry) => {
    const commandLine = String(entry.CommandLine || '').toLowerCase()
    if (marker && commandLine.includes(marker)) return true
    if (needle && commandLine.includes(needle)) return true
    return false
  })
}

export function findProfileProcesses(profileDir) {
  return findChromeProcesses({ profileDir })
}

export function killPidTree(pid) {
  if (!pid) return { pid: null, attempted: false, killed: false, output: 'no pid' }
  const result = spawnSync('taskkill', ['/PID', String(Number(pid)), '/T', '/F'], { encoding: 'utf8', windowsHide: true })
  const output = ((result.stdout || '') + (result.stderr || '')).trim()
  return { pid: Number(pid), attempted: true, killed: result.status === 0, status: result.status, output }
}

// Remaining processes that belong to our isolated run, each killed by its exact
// PID. Never matches by image name.
export async function killRunLeftovers({ runId = null, profileDir = null } = {}) {
  const killed = []
  for (let round = 0; round < 3; round += 1) {
    const leftover = findChromeProcesses({ runId, profileDir })
    if (!leftover.length) break
    for (const entry of leftover) {
      if (!processAlive(entry.ProcessId)) continue
      const result = spawnSync('taskkill', ['/PID', String(entry.ProcessId), '/F'], { encoding: 'utf8', windowsHide: true })
      killed.push({
        pid: entry.ProcessId,
        name: entry.Name,
        status: result.status,
        output: ((result.stdout || '') + (result.stderr || '')).trim(),
      })
    }
    await sleep(250)
  }
  return killed
}

export function checkDebugPortLoopback(port) {
  const script =
    'Get-NetTCPConnection -LocalPort ' +
    Number(port) +
    ' -State Listen -ErrorAction SilentlyContinue | Select-Object LocalAddress,LocalPort,OwningProcess | ConvertTo-Json -Compress'
  const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
  })
  let rows = []
  try {
    rows = JSON.parse(result.stdout || '[]')
    if (!Array.isArray(rows)) rows = [rows]
  } catch {
    rows = []
  }
  const addresses = rows.map((row) => String(row.LocalAddress))
  return {
    port: Number(port),
    listeners: rows,
    addresses,
    allLoopback: addresses.every((address) => address === '127.0.0.1' || address === '::1'),
    ok: addresses.length === 0 ? false : addresses.every((address) => address === '127.0.0.1' || address === '::1'),
    note: addresses.length === 0 ? 'no loopback listener rows observed (port may have closed or query was denied)' : 'listener addresses checked',
  }
}

export function sampleTcpForPids(pids) {
  const wanted = new Set((pids || []).map((pid) => Number(pid)))
  if (!wanted.size) return { sampledPids: [], rows: [], external: [] }
  const result = spawnSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024 })
  const rows = []
  for (const line of String(result.stdout || '').split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/)
    if (parts.length < 5) continue
    if (parts[0].toUpperCase() !== 'TCP') continue
    const pid = Number(parts[parts.length - 1])
    if (!wanted.has(pid)) continue
    rows.push({ local: parts[1], remote: parts[2], state: parts[3], pid })
  }
  const external = rows.filter((row) => {
    if (!row.remote || row.remote === '0.0.0.0:0' || row.remote === '[::]:0') return false
    const host = row.remote.startsWith('[') ? row.remote.slice(0, row.remote.indexOf(']') + 1) : row.remote.split(':')[0]
    return !(host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === '0.0.0.0' || host === '[::]')
  })
  return { sampledPids: [...wanted], rows, external }
}

// ---------------------------------------------------------------------------
// CDP connection
// ---------------------------------------------------------------------------

function wsUrlFromStderr(stderr) {
  const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(String(stderr || ''))
  return match ? match[1] : null
}

export class CdpConnection {
  constructor(ws, { wsUrl }) {
    this.wsUrl = wsUrl
    this._ws = ws
    this._nextId = 0
    this._pending = new Map()
    this._listeners = new Map()
    this._closed = false
    this._closeInfo = null
    ws.addEventListener('message', (event) => this._handleMessage(event.data))
    ws.addEventListener('close', (event) => {
      this._closed = true
      this._closeInfo = { code: event.code, reason: event.reason }
      for (const [, entry] of this._pending) {
        clearTimeout(entry.timer)
        entry.reject(new Error('CDP connection closed before ' + entry.method + ' completed'))
      }
      this._pending.clear()
      this._emit('__closed', this._closeInfo)
    })
    ws.addEventListener('error', () => {
      this._emit('__error', { wsUrl })
    })
  }

  get closed() {
    return this._closed
  }

  _handleMessage(raw) {
    let message
    try {
      message = JSON.parse(raw)
    } catch {
      return
    }
    if (message.id && this._pending.has(message.id)) {
      const entry = this._pending.get(message.id)
      this._pending.delete(message.id)
      clearTimeout(entry.timer)
      if (message.error) {
        const error = new Error(
          'CDP ' + entry.method + ' failed: ' + (message.error.message || 'unknown') + ' (' + message.error.code + ')',
        )
        error.cdpError = message.error
        error.method = entry.method
        entry.reject(error)
      } else {
        entry.resolve(message.result)
      }
      return
    }
    if (message.method) this._emit(message.method, message.params, message)
  }

  on(method, handler) {
    if (!this._listeners.has(method)) this._listeners.set(method, new Set())
    this._listeners.get(method).add(handler)
    return () => {
      const set = this._listeners.get(method)
      if (set) set.delete(handler)
    }
  }

  _emit(method, params, message) {
    const set = this._listeners.get(method)
    if (!set) return
    for (const handler of [...set]) {
      try {
        handler(params, message)
      } catch {
        /* listener errors must not break routing */
      }
    }
  }

  send(method, params = {}, { sessionId = null, timeoutMs = 20000 } = {}) {
    if (this._closed) return Promise.reject(new Error('CDP connection is closed; cannot send ' + method))
    const id = ++this._nextId
    const payload = { id, method, params }
    if (sessionId) payload.sessionId = sessionId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this._pending.has(id)) return
        this._pending.delete(id)
        reject(new Error('CDP ' + method + ' timed out after ' + timeoutMs + 'ms'))
      }, timeoutMs)
      this._pending.set(id, { resolve, reject, timer, method })
      try {
        this._ws.send(JSON.stringify(payload))
      } catch (error) {
        clearTimeout(timer)
        this._pending.delete(id)
        reject(error)
      }
    })
  }

  waitForEvent(method, { timeoutMs = 20000, sessionId = null } = {}) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off()
        reject(new Error('CDP event ' + method + ' timed out after ' + timeoutMs + 'ms'))
      }, timeoutMs)
      const off = this.on(method, (params, message) => {
        if (sessionId && message.sessionId && message.sessionId !== sessionId) return
        clearTimeout(timer)
        off()
        resolve({ params, sessionId: message.sessionId || null })
      })
    })
  }

  async systemProcessInfo() {
    return this.send('SystemInfo.getProcessInfo')
  }

  async browserPid() {
    try {
      const info = await this.systemProcessInfo()
      const browser = (info.processInfo || []).find((entry) => entry.type === 'browser')
      return browser ? browser.id : null
    } catch {
      return null
    }
  }

  async attachPage({ viewport = { width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT }, network = true } = {}) {
    const created = await this.send('Target.createTarget', { url: 'about:blank' })
    const attached = await this.send('Target.attachToTarget', { targetId: created.targetId, flatten: true })
    const page = new CdpPage(this, { sessionId: attached.sessionId, targetId: created.targetId, viewport, network })
    await page.init()
    return page
  }

  async close() {
    if (this._closed) return
    try {
      this._ws.close()
    } catch {
      /* ignore */
    }
    await sleep(80)
  }
}

// ---------------------------------------------------------------------------
// CDP page wrapper
// ---------------------------------------------------------------------------

const VISIBLE_HELPER = `
  const __dmeNorm = (s) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim();
  const __dmeVisible = (el) => {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || style.display === 'none') return false;
    const opacity = Number(style.opacity);
    return !Number.isFinite(opacity) || opacity > 0.01;
  };
`

const COLLECT_CLICKABLE_JS = `(() => {
  ${VISIBLE_HELPER}
  const limit = %LIMIT%;
  const selector = 'a[href],button,input[type="button"],input[type="submit"],[role="button"],[role="tab"],[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"],[role="link"],[role="treeitem"],[role="option"],[role="switch"],[role="checkbox"],summary,[tabindex]:not([tabindex="-1"])';
  const seen = new Set();
  const out = [];
  for (const el of document.querySelectorAll(selector)) {
    if (!__dmeVisible(el)) continue;
    const rect = el.getBoundingClientRect();
    const label = __dmeNorm(el.getAttribute('aria-label'));
    const title = __dmeNorm(el.getAttribute('title'));
    const text = __dmeNorm(el.innerText || el.textContent) || label || title || __dmeNorm(el.value) || __dmeNorm(el.getAttribute('placeholder'));
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || null;
    const key = [tag, role, text, Math.round(rect.x), Math.round(rect.y), Math.round(rect.width), Math.round(rect.height)].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      tag,
      role,
      text: text.slice(0, 200),
      ariaLabel: label ? label.slice(0, 200) : null,
      title: title ? title.slice(0, 200) : null,
      href: el.getAttribute('href') || null,
      id: el.id || null,
      testid: el.getAttribute('data-testid') || el.getAttribute('data-test') || null,
      disabled: Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true',
      rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) }
    });
    if (out.length >= limit) break;
  }
  return out;
})()`

function clickByTextExpression(text) {
  const jsonText = JSON.stringify(String(text))
  return `(() => {
  ${VISIBLE_HELPER}
  const target = __dmeNorm(${jsonText});
  if (!target) return { hit: false, reason: 'empty-target' };
  const selector = 'button,[role="button"],[role="tab"],[role="menuitem"],[role="menuitemcheckbox"],[role="link"],[role="treeitem"],[role="option"],a[href],summary,input[type="button"],input[type="submit"],[tabindex]:not([tabindex="-1"])';
  const labelOf = (el) => __dmeNorm(el.innerText || el.textContent) || __dmeNorm(el.getAttribute('aria-label')) || __dmeNorm(el.getAttribute('title')) || __dmeNorm(el.value);
  const candidates = [];
  for (const el of document.querySelectorAll(selector)) {
    if (!__dmeVisible(el)) continue;
    const label = labelOf(el);
    if (!label || !label.includes(target)) continue;
    const rect = el.getBoundingClientRect();
    let score = 0;
    if (label === target) score += 100;
    score += (target.length / Math.max(label.length, 1)) * 10;
    score -= Math.min(label.length, 200) * 0.05;
    score += el.children.length === 0 ? 5 : 0;
    candidates.push({ el, label, score, rect });
  }
  if (!candidates.length) return { hit: false, reason: 'no-visible-match', target };
  candidates.sort((a, b) => b.score - a.score || a.label.length - b.label.length);
  const best = candidates[0];
  best.el.scrollIntoView({ block: 'center', inline: 'center' });
  try {
    best.el.click();
  } catch (error) {
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true, view: window });
    best.el.dispatchEvent(ev);
  }
  const rect = best.el.getBoundingClientRect();
  return {
    hit: true,
    target,
    matchedText: best.label.slice(0, 200),
    tag: best.el.tagName.toLowerCase(),
    role: best.el.getAttribute('role') || null,
    id: best.el.id || null,
    candidateCount: candidates.length,
    rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
    outerHTML: best.el.outerHTML.slice(0, 800)
  };
})()`
}

function waitForExpression({ selector = null, text = null }) {
  const jsonSelector = selector ? JSON.stringify(String(selector)) : 'null'
  const jsonText = text ? JSON.stringify(String(text)) : 'null'
  return `(() => {
  ${VISIBLE_HELPER}
  const selector = ${jsonSelector};
  const text = ${jsonText};
  const bodyText = document.body ? __dmeNorm(document.body.innerText) : '';
  const wanted = text ? __dmeNorm(text) : null;
  if (selector) {
    const nodes = Array.from(document.querySelectorAll(selector));
    const visibleNodes = nodes.filter(__dmeVisible);
    const node = wanted ? visibleNodes.find((el) => __dmeNorm(el.innerText || el.textContent).includes(wanted)) : visibleNodes[0];
    if (node) {
      return { found: true, via: 'selector', count: visibleNodes.length, total: nodes.length, text: __dmeNorm(node.innerText || node.textContent).slice(0, 300) };
    }
    return { found: false, reason: 'selector-no-match', total: nodes.length, visible: visibleNodes.length, bodyTextLength: bodyText.length, bodyTextHead: bodyText.slice(0, 300) };
  }
  if (wanted) {
    if (bodyText.includes(wanted)) return { found: true, via: 'body-text', bodyTextLength: bodyText.length };
    return { found: false, reason: 'text-not-found', bodyTextLength: bodyText.length, bodyTextHead: bodyText.slice(0, 300) };
  }
  return { found: false, reason: 'no-criterion', bodyTextLength: bodyText.length };
})()`
}

export class CdpPage {
  constructor(connection, { sessionId, targetId, viewport, network }) {
    this.connection = connection
    this.sessionId = sessionId
    this.targetId = targetId
    this.viewport = viewport
    this.networkEnabled = network
    this._logs = []
    this._network = []
    this._dialogs = []
    this._closed = false
    this._maxLogs = 1000
    this._maxNetwork = 500
  }

  send(method, params = {}, { timeoutMs = 20000 } = {}) {
    return this.connection.send(method, params, { sessionId: this.sessionId, timeoutMs })
  }

  async init() {
    const on = (method, handler) => this.connection.on(method, (params, message) => {
      if (message && message.sessionId && message.sessionId !== this.sessionId) return
      handler(params)
    })
    this._unsubscribe = [
      on('Runtime.consoleAPICalled', (params) => this._recordLog({
        source: 'console',
        type: params.type,
        text: (params.args || []).map((arg) => this._describeRemoteObject(arg)).join(' '),
        ts: nowIso(),
      })),
      on('Runtime.exceptionThrown', (params) => this._recordLog({
        source: 'exception',
        type: 'uncaught',
        text: params.exceptionDetails
          ? params.exceptionDetails.exception && params.exceptionDetails.exception.description
            ? String(params.exceptionDetails.exception.description).slice(0, 1000)
            : String(params.exceptionDetails.text || 'uncaught exception')
          : 'uncaught exception',
        url: params.exceptionDetails ? params.exceptionDetails.url || null : null,
        line: params.exceptionDetails ? params.exceptionDetails.lineNumber : null,
        ts: nowIso(),
      })),
      on('Log.entryAdded', (params) => this._recordLog({
        source: 'log',
        type: params.entry ? params.entry.level : 'unknown',
        text: params.entry ? String(params.entry.text || '').slice(0, 1000) : '',
        url: params.entry ? params.entry.url || null : null,
        ts: nowIso(),
      })),
      on('Page.javascriptDialogOpening', (params) => {
        this._dialogs.push({ ts: nowIso(), type: params.type, message: params.message })
        this.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {})
      }),
      on('Page.loadEventFired', (params) => {
        this._lastLoad = { ts: nowIso(), timestamp: params.timestamp }
      }),
      on('Page.frameNavigated', (params) => {
        if (params.frame && !params.frame.parentId) this._lastMainFrameUrl = params.frame.url
      }),
    ]
    await this.send('Page.enable')
    await this.send('Runtime.enable')
    await this.send('Log.enable')
    if (this.networkEnabled) {
      this._unsubscribe.push(on('Network.requestWillBeSent', (params) => {
        this._network.push({ ts: nowIso(), phase: 'request', url: params.request ? params.request.url : null, method: params.request ? params.request.method : null })
        if (this._network.length > this._maxNetwork) this._network.shift()
      }))
      this._unsubscribe.push(on('Network.loadingFailed', (params) => {
        this._network.push({ ts: nowIso(), phase: 'failed', errorText: params.errorText || null, blockedReason: params.blockedReason || null })
        if (this._network.length > this._maxNetwork) this._network.shift()
      }))
      await this.send('Network.enable')
    }
    if (this.viewport) {
      await this.send('Emulation.setDeviceMetricsOverride', {
        width: this.viewport.width,
        height: this.viewport.height,
        deviceScaleFactor: 1,
        mobile: false,
      }).catch(() => {})
    }
    return this
  }

  _describeRemoteObject(arg) {
    if (!arg) return ''
    if (arg.type === 'string') return String(arg.value)
    if (arg.value !== undefined && arg.value !== null) {
      try {
        return typeof arg.value === 'object' ? JSON.stringify(arg.value) : String(arg.value)
      } catch {
        return String(arg.value)
      }
    }
    if (arg.description) return String(arg.description)
    if (arg.unserializableValue) return String(arg.unserializableValue)
    return arg.type ? '<' + arg.type + '>' : ''
  }

  _recordLog(entry) {
    this._logs.push(entry)
    if (this._logs.length > this._maxLogs) this._logs.shift()
  }

  consoleLogs() {
    return this._logs.slice()
  }

  networkLog() {
    return this._network.slice()
  }

  networkFailures() {
    return this._network.filter((entry) => entry.phase === 'failed' || entry.errorText)
  }

  dialogs() {
    return this._dialogs.slice()
  }

  async url() {
    const { result } = await this.evaluateFull('location.href')
    return result && result.value ? result.value : null
  }

  async title() {
    const { result } = await this.evaluateFull('document.title')
    return result && result.value ? result.value : ''
  }

  async readyState() {
    const { result } = await this.evaluateFull('document.readyState')
    return result && result.value ? result.value : null
  }

  async evaluateFull(expression, { awaitPromise = true, returnByValue = true, userGesture = true, timeoutMs = 20000 } = {}) {
    const response = await this.send('Runtime.evaluate', {
      expression: String(expression),
      awaitPromise,
      returnByValue,
      userGesture,
      includeCommandLineAPI: false,
      allowUnsafeEvalBlockedByCSP: true,
    }, { timeoutMs })
    if (response.exceptionDetails) {
      const description =
        (response.exceptionDetails.exception && response.exceptionDetails.exception.description) ||
        response.exceptionDetails.text ||
        'evaluation failed'
      const error = new Error('page evaluate failed: ' + description)
      error.exceptionDetails = response.exceptionDetails
      error.expression = String(expression).slice(0, 500)
      throw error
    }
    return response
  }

  async evaluate(expression, options = {}) {
    const { result } = await this.evaluateFull(expression, options)
    return result ? result.value : undefined
  }

  async navigate(url, { timeoutMs = 30000, waitForLoad = true } = {}) {
    const started = Date.now()
    const before = this._lastLoad
    const response = await this.send('Page.navigate', { url: String(url) }, { timeoutMs })
    if (response.errorText) {
      return {
        ok: false,
        url: String(url),
        errorText: response.errorText,
        loaderId: response.loaderId || null,
        elapsedMs: Date.now() - started,
      }
    }
    if (waitForLoad) {
      try {
        await Promise.race([
          this.connection.waitForEvent('Page.loadEventFired', { timeoutMs, sessionId: this.sessionId }),
          sleep(timeoutMs).then(() => Promise.reject(new Error('load event timeout'))),
        ]).catch(() => null)
      } catch {
        /* tolerate */
      }
      const deadline = Date.now() + Math.max(1000, Math.min(8000, timeoutMs))
      while (Date.now() < deadline) {
        try {
          if (await this.readyState() === 'complete') break
        } catch {
          break
        }
        await sleep(120)
      }
    }
    return {
      ok: true,
      url: String(url),
      errorText: null,
      loaderId: response.loaderId || null,
      elapsedMs: Date.now() - started,
      loadEventObserved: Boolean(this._lastLoad && this._lastLoad !== before),
    }
  }

  async waitForDocumentReady({ timeoutMs = 15000 } = {}) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      try {
        if (await this.readyState() === 'complete') return { ok: true }
      } catch {
        /* page may still be navigating */
      }
      await sleep(120)
    }
    return { ok: false, reason: 'document.readyState never reached complete' }
  }

  async waitFor({ selector = null, text = null, timeoutMs = 15000, pollMs = 150 } = {}) {
    if (!selector && !text) throw new Error('waitFor requires a selector or text')
    const started = Date.now()
    const expression = waitForExpression({ selector, text })
    let last = null
    while (Date.now() - started < timeoutMs) {
      try {
        last = await this.evaluate(expression)
      } catch (error) {
        last = { found: false, reason: 'evaluate-error', message: String(error && error.message) }
      }
      if (last && last.found) return { ...last, elapsedMs: Date.now() - started, selector, text }
      await sleep(pollMs)
    }
    return {
      found: false,
      selector,
      text,
      elapsedMs: Date.now() - started,
      reason: (last && last.reason) || 'timeout',
      last,
    }
  }

  async textContent(selector) {
    const expression = `(() => {
      const el = document.querySelector(${JSON.stringify(String(selector))});
      return el ? String(el.textContent == null ? '' : el.textContent).trim() : null;
    })()`
    return this.evaluate(expression)
  }

  async innerText(selector = 'body', { maxLen = 8000 } = {}) {
    const expression = `(() => {
      const el = document.querySelector(${JSON.stringify(String(selector))});
      const text = el ? String(el.innerText == null ? '' : el.innerText) : '';
      return text.length > ${Number(maxLen)} ? text.slice(0, ${Number(maxLen)}) : text;
    })()`
    const value = await this.evaluate(expression)
    return value == null ? '' : value
  }

  async bodyText(maxLen = 8000) {
    return this.innerText('body', { maxLen })
  }

  async clickByText(text, { timeoutMs = 0, pollMs = 150 } = {}) {
    const expression = clickByTextExpression(text)
    const started = Date.now()
    let result = null
    do {
      result = await this.evaluate(expression)
      if (result && result.hit) return { ...result, elapsedMs: Date.now() - started }
      if (!timeoutMs) break
      await sleep(pollMs)
    } while (Date.now() - started < timeoutMs)
    return { ...(result || { hit: false, reason: 'no-result' }), elapsedMs: Date.now() - started }
  }

  async clickSelector(selector) {
    const expression = `(() => {
      const el = document.querySelector(${JSON.stringify(String(selector))});
      if (!el) return { hit: false, reason: 'not-found' };
      el.scrollIntoView({ block: 'center', inline: 'center' });
      try { el.click(); } catch (e) {
        el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      }
      return { hit: true, tag: el.tagName.toLowerCase(), outerHTML: el.outerHTML.slice(0, 500) };
    })()`
    return this.evaluate(expression)
  }

  async collectClickable({ limit = 300 } = {}) {
    const expression = COLLECT_CLICKABLE_JS.replace('%LIMIT%', String(Number(limit) || 300))
    const items = await this.evaluate(expression)
    const list = Array.isArray(items) ? items : []
    const byTag = {}
    for (const item of list) byTag[item.tag] = (byTag[item.tag] || 0) + 1
    return { total: list.length, byTag, items: list }
  }

  async screenshot(filePath, { format = 'png', fullPage = false, quality = null, timeoutMs = 25000 } = {}) {
    const params = { format }
    if (format === 'jpeg' && quality != null) params.quality = Number(quality)
    if (fullPage) {
      try {
        const metrics = await this.send('Page.getLayoutMetrics')
        const size = metrics.cssContentSize || metrics.contentSize
        if (size && size.width > 0 && size.height > 0) {
          params.captureBeyondViewport = true
          params.clip = {
            x: 0,
            y: 0,
            width: Math.min(Math.ceil(size.width), 4000),
            height: Math.min(Math.ceil(size.height), 12000),
            scale: 1,
          }
        }
      } catch {
        /* fall back to viewport capture */
      }
    }
    const response = await this.send('Page.captureScreenshot', params, { timeoutMs })
    const buffer = Buffer.from(response.data, 'base64')
    const resolved = path.resolve(filePath)
    ensureDir(path.dirname(resolved))
    fs.writeFileSync(resolved, buffer)
    const stat = fs.statSync(resolved)
    const magic = buffer.subarray(0, 8)
    const isPng = magic.length === 8 && magic[0] === 0x89 && magic[1] === 0x50 && magic[2] === 0x4e && magic[3] === 0x47
    return {
      path: resolved,
      bytes: stat.size,
      sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
      format,
      isPng,
      writtenAt: nowIso(),
    }
  }

  async close() {
    if (this._closed) return
    this._closed = true
    try {
      await this.send('Target.closeTarget', { targetId: this.targetId }, { timeoutMs: 5000 })
    } catch {
      /* target may already be gone */
    }
    for (const off of this._unsubscribe || []) {
      try {
        off()
      } catch {
        /* ignore */
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Chrome launcher / owner
// ---------------------------------------------------------------------------

function browserEnv(tempRoot) {
  const names = [
    'SystemRoot', 'windir', 'SystemDrive', 'ComSpec', 'PATHEXT', 'PATH',
    'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'OS',
    'USERNAME', 'USERDOMAIN', 'COMPUTERNAME', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
    'PROGRAMDATA', 'PUBLIC', 'SESSIONNAME', 'LANG',
  ]
  const env = {}
  for (const name of names) {
    if (process.env[name] !== undefined) env[name] = process.env[name]
  }
  // Redirect every per-user location Chrome could write to into the isolated
  // dme-test area. No production AppData / profile directory is touched.
  env.TEMP = ensureDir(path.join(tempRoot, 'temp'))
  env.TMP = env.TEMP
  env.USERPROFILE = ensureDir(path.join(tempRoot, 'userprofile'))
  // Chrome 136+ refuses --remote-debugging-port when it cannot resolve the
  // default user data directory. Redirecting USERPROFILE to a bare directory
  // makes SHGetFolderPath(CSIDL_LOCAL_APPDATA) fail, which Chrome reads as
  // "default data directory" and refuses DevTools. Pre-creating the shell
  // folders keeps the known-folder API working while the profile stays isolated.
  ensureDir(path.join(env.USERPROFILE, 'AppData', 'Local'))
  ensureDir(path.join(env.USERPROFILE, 'AppData', 'LocalLow'))
  ensureDir(path.join(env.USERPROFILE, 'AppData', 'Roaming'))
  env.HOME = env.USERPROFILE
  env.APPDATA = ensureDir(path.join(tempRoot, 'appdata', 'roaming'))
  env.LOCALAPPDATA = ensureDir(path.join(tempRoot, 'appdata', 'local'))
  return env
}

export class ChromeHandle {
  constructor(options) {
    Object.assign(this, options)
    this._closed = false
    this._cleanupReport = null
    this.connection = null
    this.extraTargets = []
  }

  async connect({ timeoutMs = 15000 } = {}) {
    if (this.connection) return this.connection
    let ws
    try {
      ws = new WebSocket(this.wsUrl)
    } catch (error) {
      throw new Error('cannot construct WebSocket for ' + this.wsUrl + ': ' + error.message)
    }
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket open timed out: ' + this.wsUrl)), timeoutMs)
      ws.addEventListener('open', () => {
        clearTimeout(timer)
        resolve()
      }, { once: true })
      ws.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error('WebSocket connection failed: ' + this.wsUrl))
      }, { once: true })
    })
    this.connection = new CdpConnection(ws, { wsUrl: this.wsUrl })
    const pid = await this.connection.browserPid()
    if (pid) this.browserPid = pid
    return this.connection
  }

  async resolveBrowserPid() {
    if (this.browserPid && processAlive(this.browserPid)) return this.browserPid
    if (this.connection) {
      const pid = await this.connection.browserPid()
      if (pid) {
        this.browserPid = pid
        return pid
      }
    }
    const processes = findChromeProcesses({ runId: this.runId, profileDir: this.profileDir })
    const root = processes.find((entry) => !/--type=/.test(String(entry.CommandLine || '')))
    if (root) this.browserPid = root.ProcessId
    return this.browserPid || null
  }

  async close({ removeProfile = true, closeTimeoutMs = 10000 } = {}) {
    if (this._closed) return this._cleanupReport
    this._closed = true
    const started = Date.now()
    const steps = []
    if (this.connection) {
      try {
        await this.connection.close()
        steps.push({ step: 'cdp-close', ok: true })
      } catch (error) {
        steps.push({ step: 'cdp-close', ok: false, error: String(error && error.message) })
      }
    }
    const browserPid = await this.resolveBrowserPid().catch(() => null)
    const roots = [browserPid, this.launcherPid].filter((pid, index, array) => pid && array.indexOf(pid) === index)
    for (const pid of roots) {
      if (!processAlive(pid)) {
        steps.push({ step: 'taskkill-tree', pid, skipped: 'already exited' })
        continue
      }
      steps.push({ step: 'taskkill-tree', ...killPidTree(pid) })
    }
    const leftoverKills = await killRunLeftovers({ runId: this.runId, profileDir: this.profileDir })
    if (leftoverKills.length) steps.push({ step: 'kill-run-leftovers', kills: leftoverKills })
    const deadline = Date.now() + closeTimeoutMs
    let leftover = findChromeProcesses({ runId: this.runId, profileDir: this.profileDir })
    while (leftover.length && Date.now() < deadline) {
      await sleep(200)
      leftover = findChromeProcesses({ runId: this.runId, profileDir: this.profileDir })
    }
    // Release the child pipes so Node can exit even if a stray descendant kept
    // a duplicated handle open.
    try {
      for (const stream of this.childStreams || []) stream.destroy()
      if (this.child) this.child.unref()
    } catch {
      /* ignore */
    }
    const profileRemoved = { requested: removeProfile, removed: false, error: null }
    if (removeProfile) {
      for (let attempt = 0; attempt < 4 && !profileRemoved.removed; attempt += 1) {
        try {
          fs.rmSync(this.profileDir, { recursive: true, force: true, maxRetries: 2 })
          profileRemoved.removed = !fs.existsSync(this.profileDir)
        } catch (error) {
          profileRemoved.error = String(error && error.message)
          await sleep(250)
        }
      }
    }
    if (this.tempRoot && removeProfile) {
      try {
        fs.rmSync(this.tempRoot, { recursive: true, force: true, maxRetries: 2 })
      } catch {
        /* non-critical */
      }
    }
    this._cleanupReport = {
      browserPid: browserPid || null,
      launcherPid: this.launcherPid || null,
      roots,
      steps,
      leftoverProcesses: leftover.map((entry) => ({ pid: entry.ProcessId, name: entry.Name })),
      allGone: leftover.length === 0,
      profileDir: this.profileDir,
      profileRemoved,
      durationMs: Date.now() - started,
      finishedAt: nowIso(),
    }
    return this._cleanupReport
  }
}

export async function launchChrome(options = {}) {
  const {
    proxyPort = null,
    proxyUrl = null,
    profileDir = null,
    width = DEFAULT_WIDTH,
    height = DEFAULT_HEIGHT,
    launchTimeoutMs = 30000,
    extraArgs = [],
    logPath = null,
    removeProfileOnFailure = true,
  } = options

  ensureDir(BROWSER_TMP)
  const browser = resolveBrowserExecutable({ prefer: options.executablePath })
  const runId = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + '-' + crypto.randomBytes(3).toString('hex')
  let resolvedProfile
  if (profileDir) {
    resolvedProfile = path.resolve(profileDir)
    if (!isInside(resolvedProfile, BROWSER_TMP)) {
      throw new Error('profileDir must live under ' + BROWSER_TMP + ', got: ' + resolvedProfile)
    }
  } else {
    resolvedProfile = path.join(BROWSER_TMP, 'profile-' + runId)
  }
  ensureDir(resolvedProfile)
  const tempRoot = path.join(BROWSER_TMP, 'env-' + runId)
  ensureDir(tempRoot)
  if (logPath) ensureDir(path.dirname(path.resolve(logPath)))

  const args = buildChromeArgs({ profileDir: resolvedProfile, proxyPort, proxyUrl, width, height, extraArgs, runId })
  const env = browserEnv(tempRoot)
  const spawnedAt = nowIso()
  const child = spawn(browser.exe, args, {
    cwd: BROWSER_TMP,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: false,
  })
  if (!child.pid) {
    throw new Error('failed to spawn browser process: ' + browser.exe)
  }
  const stderrRef = { text: '', bytes: 0 }
  const stdoutRef = { text: '', bytes: 0 }
  const appendLog = (chunk) => {
    if (!logPath) return
    try {
      fs.appendFileSync(path.resolve(logPath), chunk)
    } catch {
      /* logging must not break the run */
    }
  }
  child.stdout.on('data', (chunk) => {
    const text = chunk.toString('utf8')
    stdoutRef.bytes += text.length
    stdoutRef.text = (stdoutRef.text + text).slice(-16384)
    appendLog(text)
  })
  child.stderr.on('data', (chunk) => {
    const text = chunk.toString('utf8')
    stderrRef.bytes += text.length
    stderrRef.text = (stderrRef.text + text).slice(-32768)
    appendLog(text)
  })
  const launcherExit = new Promise((resolve) => {
    child.on('exit', (code, signal) => resolve({ code, signal, at: nowIso() }))
    child.on('error', (error) => resolve({ code: null, signal: null, error: String(error && error.message) }))
  })
  appendLog(
    JSON.stringify({
      tool: 'dmebrowser.launch',
      ts: spawnedAt,
      exe: browser.exe,
      family: browser.family,
      launcherPid: child.pid,
      profileDir: resolvedProfile,
      proxy: proxyUrl || ('http://127.0.0.1:' + proxyPort),
      args,
    }) + '\n',
  )

  const deadline = Date.now() + launchTimeoutMs
  const diagnostics = { profileDir: resolvedProfile, launcherPid: child.pid, stderrHead: '', stderrTail: '', attempts: [] }
  let discovered = null
  while (Date.now() < deadline) {
    const fromStderr = wsUrlFromStderr(stderrRef.text)
    if (fromStderr) {
      discovered = { wsUrl: fromStderr, port: Number(new URL(fromStderr).port) || null, source: 'stderr' }
      break
    }
    try {
      const raw = fs.readFileSync(path.join(resolvedProfile, 'DevToolsActivePort'), 'utf8')
      const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
      const port = Number(lines[0])
      if (Number.isInteger(port) && port > 0) {
        const wsPath = lines[1] || '/devtools/browser'
        discovered = { wsUrl: 'ws://127.0.0.1:' + port + wsPath, port, source: 'DevToolsActivePort' }
        break
      }
    } catch {
      /* not ready yet */
    }
    await sleep(120)
  }

  if (!discovered) {
    diagnostics.stderrTail = stderrRef.text.slice(-8000)
    diagnostics.stderrHead = stderrRef.text.slice(0, 2000)
    diagnostics.launcherExit = await Promise.race([launcherExit, sleep(500).then(() => null)])
    diagnostics.browserProcesses = findChromeProcesses({ runId, profileDir: resolvedProfile }).map((entry) => ({
      pid: entry.ProcessId,
      name: entry.Name,
      commandLine: String(entry.CommandLine || '').slice(0, 500),
    }))
    // Fail closed: kill anything that did start for this run, by exact PID
    // (the ASCII run marker avoids any non-ASCII path matching problems).
    try {
      killPidTree(child.pid)
      for (const root of findChromeProcesses({ runId, profileDir: resolvedProfile }).filter(
        (entry) => !/--type=/.test(String(entry.CommandLine || '')),
      )) {
        killPidTree(root.ProcessId)
      }
      await killRunLeftovers({ runId, profileDir: resolvedProfile })
      if (removeProfileOnFailure) fs.rmSync(resolvedProfile, { recursive: true, force: true, maxRetries: 2 })
      fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 2 })
    } catch (error) {
      diagnostics.cleanupError = String(error && error.message)
    }
    try {
      child.stdout.destroy()
      child.stderr.destroy()
      child.unref()
    } catch {
      /* ignore */
    }
    const error = new Error(
      'browser failed to expose a DevTools endpoint within ' +
        launchTimeoutMs +
        'ms; stderr tail: ' +
        (stderrRef.text.slice(-1200) || '<empty>'),
    )
    error.diagnostics = diagnostics
    throw error
  }

  // Verify the endpoint and read the browser version from /json/version.
  let versionInfo = null
  let versionError = null
  for (let attempt = 0; attempt < 20 && !versionInfo; attempt += 1) {
    try {
      const response = await fetch('http://127.0.0.1:' + discovered.port + '/json/version', {
        signal: AbortSignal.timeout(3000),
      })
      if (response.ok) versionInfo = await response.json()
    } catch (error) {
      versionError = String(error && error.message)
    }
    if (!versionInfo) await sleep(150)
  }

  const loopback = checkDebugPortLoopback(discovered.port)
  const handle = new ChromeHandle({
    exe: browser.exe,
    family: browser.family,
    runId,
    profileDir: resolvedProfile,
    tempRoot,
    launcherPid: child.pid,
    child,
    childStreams: [child.stdout, child.stderr],
    debugPort: discovered.port,
    wsUrl: discovered.wsUrl,
    args,
    envKeys: Object.keys(env).sort(),
    spawnedAt,
    logPath: logPath ? path.resolve(logPath) : null,
    stderrRef,
    stdoutRef,
    versionInfo,
    versionError,
    debugPortLoopback: loopback,
    launchDiagnostics: diagnostics,
    proxy: proxyUrl || ('http://127.0.0.1:' + proxyPort),
  })
  handle.stderrSnapshot = () => stderrRef.text.slice(-8000)
  void launcherExit
  return handle
}

export async function launchAndConnect(options = {}) {
  const handle = await launchChrome(options)
  try {
    await handle.connect()
    return handle
  } catch (error) {
    try {
      await handle.close()
    } catch {
      /* ignore cleanup errors */
    }
    throw error
  }
}
