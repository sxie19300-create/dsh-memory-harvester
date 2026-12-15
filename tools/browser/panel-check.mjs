// DME Stage 1 acceptance CLI: open the isolated dsh web UI and look for the
// memory panel entry, clicking it by visible text and capturing evidence.
//
// Usage:
//   node panel-check.mjs --url http://127.0.0.1:<port>/... --out <dir>
//                        [--proxy-port <denyProxyPort>] [--debug-dir <dir>]
//                        [--timeout <ms>] [--keep-profile]
//
// Exit codes: 0 = memory entry found, clicked and the page changed;
//             2 = page loaded but no memory entry (or no reaction) / DOM diagnostics written;
//             1 = fatal error (launch/navigation/validation).
//
// It refuses non-loopback URLs, never starts the DSH host, and always closes the
// browser by exact PID tree.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import {
  assertLoopbackUrl,
  assertWritableOutputDir,
  ensureDir,
  launchAndConnect,
  nowIso,
  writeJson,
} from './cdp.mjs'
import { startDenyProxy } from '../isolation/lib.mjs'

const USAGE = `usage: node panel-check.mjs --url <loopback web url> --out <evidence dir> [options]
  --url <url>            isolated dsh web UI url (127.0.0.1 / localhost only)
  --out <dir>            directory for summary JSON + PNG screenshots
  --proxy-port <port>    existing loopback deny proxy port (auto-started when omitted)
  --debug-dir <dir>      where chrome stderr / deny proxy log go (default: --out)
  --timeout <ms>         navigation timeout in ms (default 30000)
  --keep-profile         keep the temporary chrome profile for inspection
`

function parseArgs(argv) {
  const args = { proxyPort: null, debugDir: null, timeoutMs: 30000, keepProfile: false }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    const next = () => {
      i += 1
      if (i >= argv.length) throw new Error('missing value for ' + token)
      return argv[i]
    }
    switch (token) {
      case '--url':
        args.url = next()
        break
      case '--out':
        args.out = next()
        break
      case '--proxy-port':
        args.proxyPort = Number(next())
        break
      case '--debug-dir':
        args.debugDir = next()
        break
      case '--timeout':
        args.timeoutMs = Number(next())
        break
      case '--keep-profile':
        args.keepProfile = true
        break
      case '--help':
      case '-h':
        console.log(USAGE)
        process.exit(0)
        break
      default:
        throw new Error('unknown argument: ' + token)
    }
  }
  if (!args.url) throw new Error('--url is required')
  if (!args.out) throw new Error('--out is required')
  if (args.proxyPort !== null && (!Number.isInteger(args.proxyPort) || args.proxyPort <= 0 || args.proxyPort > 65535)) {
    throw new Error('--proxy-port must be a TCP port number')
  }
  if (!Number.isFinite(args.timeoutMs) || args.timeoutMs < 1000) throw new Error('--timeout must be >= 1000ms')
  return args
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex')
}

function slugify(text) {
  return String(text || 'entry')
    .replace(/[\\/:*?"<>|\s]+/g, '_')
    .slice(0, 24) || 'entry'
}

async function captureState(page, { bodyLimit = 8000 } = {}) {
  const [title, url, body, clickable] = await Promise.all([
    page.title().catch(() => ''),
    page.url().catch(() => null),
    page.bodyText(bodyLimit).catch(() => ''),
    page.collectClickable({ limit: 400 }).catch(() => ({ total: 0, byTag: {}, items: [] })),
  ])
  return {
    title: title || '',
    url: url || null,
    body,
    bodyLength: body.length,
    bodyHash: sha256Text(body),
    clickable,
  }
}

function memoryEntryCandidates(clickable) {
  const scored = []
  for (const item of clickable.items) {
    const text = String(item.text || '').trim()
    if (!text || item.disabled) continue
    let score = 0
    if (text === '记忆系统') score = 100
    else if (text === '记忆') score = 96
    else if (/记忆库|记忆管理|记忆面板/.test(text)) score = 90
    else if (/记忆/.test(text)) score = 82
    else if (/^memory$/i.test(text)) score = 70
    else if (/memory/i.test(text)) score = 62
    if (!score) continue
    if (text.length > 48) continue
    if (item.role === 'tab' || item.role === 'menuitem' || item.tag === 'button' || item.tag === 'a') score += 3
    scored.push({ item, text, score })
  }
  scored.sort((a, b) => b.score - a.score || a.text.length - b.text.length)
  return scored.slice(0, 8)
}

function stateChanged(before, after) {
  return (
    before.bodyHash !== after.bodyHash ||
    before.url !== after.url ||
    before.title !== after.title ||
    before.clickable.total !== after.clickable.total
  )
}

async function collectDomDiagnostics(page, { rootTextLimit = 3000 } = {}) {
  const rootText = await page.bodyText(rootTextLimit).catch(() => '')
  const expression = `(() => {
    const norm = (s) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim();
    const visible = (el) => {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      const style = getComputedStyle(el);
      return style.visibility !== 'hidden' && style.display !== 'none';
    };
    const seen = new Set();
    const out = [];
    const push = (el, reason) => {
      if (!el || out.length >= 60) return;
      const html = el.outerHTML ? el.outerHTML.slice(0, 800) : '';
      const key = reason + '|' + html;
      if (seen.has(key)) return;
      seen.add(key);
      const rect = el.getBoundingClientRect();
      out.push({
        reason,
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute('role') || null,
        text: norm(el.innerText || el.textContent).slice(0, 160),
        ariaLabel: norm(el.getAttribute('aria-label')).slice(0, 160) || null,
        id: el.id || null,
        className: String(el.className || '').slice(0, 160),
        outerHTML: html,
        rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) }
      });
    };
    for (const el of document.querySelectorAll('button,a[href],[role="button"],[role="tab"],[role="menuitem"],[role="link"],[tabindex]:not([tabindex="-1"]),li,summary,input,label')) {
      if (visible(el)) push(el, 'clickable-candidate');
      if (out.length >= 60) break;
    }
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
    let node = walker.nextNode();
    let scanned = 0;
    while (node && out.length < 60 && scanned < 6000) {
      scanned += 1;
      const text = norm(node.textContent);
      const label = norm(node.getAttribute && node.getAttribute('aria-label'));
      if ((/记忆|memory/i.test(text) || /记忆|memory/i.test(label)) && text.length <= 200 && visible(node)) {
        push(node, 'mentions-memory');
      }
      node = walker.nextNode();
    }
    return { candidateCount: out.length, elements: out };
  })()`
  const dom = await page.evaluate(expression).catch((error) => ({ error: String(error && error.message), elements: [] }))
  return {
    capturedAt: nowIso(),
    rootText,
    rootTextLength: rootText.length,
    ...dom,
  }
}

async function waitForStableBody(page, { timeoutMs = 25000, pollMs = 400 } = {}) {
  const started = Date.now()
  let last = ''
  let stableSince = null
  let observations = []
  while (Date.now() - started < timeoutMs) {
    let text = ''
    try {
      text = await page.bodyText(4000)
    } catch {
      text = ''
    }
    const length = text.length
    observations.push(length)
    if (length > 20 && text === last) {
      if (stableSince === null) stableSince = Date.now()
      if (Date.now() - stableSince >= 1200) {
        return { stable: true, elapsedMs: Date.now() - started, bodyLength: length, observations: observations.slice(-10) }
      }
    } else {
      stableSince = null
      last = text
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
  return { stable: false, elapsedMs: Date.now() - started, bodyLength: last.length, observations: observations.slice(-10) }
}

async function main() {
  const startedAt = nowIso()
  const startedMs = Date.now()
  let args
  try {
    args = parseArgs(process.argv.slice(2))
    assertLoopbackUrl(args.url)
  } catch (error) {
    console.error('panel-check: ' + error.message)
    console.error(USAGE)
    process.exit(1)
  }

  const outDir = assertWritableOutputDir(args.out, '--out')
  const debugDir = assertWritableOutputDir(args.debugDir || args.out, '--debug-dir')
  ensureDir(outDir)
  ensureDir(debugDir)

  const summary = {
    tool: 'dme-panel-check',
    startedAt,
    target: { url: args.url, timeoutMs: args.timeoutMs },
    outDir,
    debugDir,
    status: 'error',
    entry: null,
    attempts: [],
    initial: null,
    screenshots: [],
    console: [],
    networkFailures: [],
    chrome: null,
    cleanup: null,
    error: null,
  }
  let page = null
  let handle = null
  let denyProxy = null
  let exitCode = 1
  let domDiagnostics = null

  try {
    if (args.proxyPort) {
      summary.denyProxy = { port: args.proxyPort, source: 'cli' }
    } else {
      denyProxy = await startDenyProxy(path.join(debugDir, 'deny-proxy.jsonl'))
      summary.denyProxy = { port: denyProxy.port, source: 'auto-started' }
    }
    const proxyPort = args.proxyPort || denyProxy.port

    handle = await launchAndConnect({
      proxyPort,
      width: 1600,
      height: 1000,
      logPath: path.join(debugDir, 'chrome-stderr.log'),
      launchTimeoutMs: 30000,
    })
    page = await handle.connection.attachPage({ viewport: { width: 1600, height: 1000 } })
    summary.chrome = {
      exe: handle.exe,
      family: handle.family,
      runId: handle.runId,
      launcherPid: handle.launcherPid,
      browserPid: handle.browserPid || null,
      debugPort: handle.debugPort,
      wsUrl: handle.wsUrl,
      version: handle.versionInfo ? handle.versionInfo.Browser : null,
      proxy: handle.proxy,
      debugPortLoopback: handle.debugPortLoopback,
    }
    console.log('chrome:', summary.chrome.version, 'browserPid=' + summary.chrome.browserPid, 'debugPort=' + summary.chrome.debugPort)

    const nav = await page.navigate(args.url, { timeoutMs: args.timeoutMs })
    summary.navigation = nav
    if (!nav.ok) throw new Error('navigation failed: ' + nav.errorText)
    await page.waitForDocumentReady({ timeoutMs: 15000 })
    const settle = await waitForStableBody(page, { timeoutMs: Math.max(8000, Math.min(30000, args.timeoutMs)) })
    summary.settle = settle

    const initial = await captureState(page)
    summary.initial = {
      title: initial.title,
      url: initial.url,
      bodyLength: initial.bodyLength,
      bodyHash: initial.bodyHash,
      bodyText: initial.body,
      clickable: initial.clickable,
    }
    const shotInitial = await page.screenshot(path.join(outDir, '01-initial.png'))
    summary.screenshots.push({ step: 'initial', ...shotInitial })
    console.log('initial:', JSON.stringify({ title: initial.title, url: initial.url, bodyLength: initial.bodyLength, clickable: initial.clickable.total }))

    const candidates = memoryEntryCandidates(initial.clickable)
    summary.entry = { candidates: candidates.map((candidate) => ({ text: candidate.text, score: candidate.score, tag: candidate.item.tag, role: candidate.item.role })) }

    let resolved = null
    const maxAttempts = Math.min(3, candidates.length)
    for (let index = 0; index < maxAttempts; index += 1) {
      const candidate = candidates[index]
      const before = index === 0 ? initial : await captureState(page)
      const click = await page.clickByText(candidate.text)
      const attempt = {
        index,
        requestedText: candidate.text,
        click,
        before: { bodyLength: before.bodyLength, bodyHash: before.bodyHash, url: before.url, clickable: before.clickable.total },
        observedChange: false,
      }
      if (!click.hit) {
        attempt.skipped = 'click-by-text-missed'
        summary.attempts.push(attempt)
        continue
      }
      // Give React/dialog/animation a moment, then wait up to ~6s for a change.
      let after = null
      const waitStarted = Date.now()
      while (Date.now() - waitStarted < 6000) {
        await new Promise((resolve) => setTimeout(resolve, 300))
        after = await captureState(page)
        if (stateChanged(before, after)) break
      }
      attempt.observedChange = stateChanged(before, after)
      attempt.after = {
        bodyLength: after.bodyLength,
        bodyHash: after.bodyHash,
        url: after.url,
        clickable: after.clickable.total,
      }
      attempt.delta = {
        bodyLength: after.bodyLength - before.bodyLength,
        clickable: after.clickable.total - before.clickable.total,
        urlChanged: after.url !== before.url,
        titleChanged: after.title !== before.title,
      }
      attempt.memoryMentionsAfter = (after.body.match(/记忆|memory/gi) || []).length
      const shot = await page.screenshot(path.join(outDir, '02-attempt-' + index + '-' + slugify(candidate.text) + '.png'))
      summary.screenshots.push({ step: 'entry-click-' + index, ...shot })
      attempt.screenshot = shot
      summary.attempts.push(attempt)
      if (attempt.observedChange && attempt.memoryMentionsAfter > 0) {
        resolved = { candidate, attempt, after }
        break
      }
      if (attempt.observedChange && !resolved) resolved = { candidate, attempt, after, weak: true }
    }

    if (resolved && !resolved.weak) {
      summary.status = 'success'
      summary.entry.resolved = {
        text: resolved.candidate.text,
        tag: resolved.candidate.item.tag,
        role: resolved.candidate.item.role,
        observedChange: true,
      }
      summary.entry.afterBodyText = resolved.after.body.slice(0, 6000)
      // A second, later screenshot of the opened panel for stable evidence.
      await new Promise((resolve) => setTimeout(resolve, 800))
      const shotPanel = await page.screenshot(path.join(outDir, '03-memory-panel.png'))
      summary.screenshots.push({ step: 'memory-panel', ...shotPanel })
      exitCode = 0
      console.log('entry resolved:', JSON.stringify(summary.entry.resolved))
    } else {
      // Honest failure: never fabricate success.
      summary.status = resolved && resolved.weak ? 'entry-click-no-change' : 'entry-not-found'
      if (!resolved) {
        // If every click changed something but no memory keyword stayed visible,
        // record the last observed change rather than claiming success.
        const changed = summary.attempts.filter((attempt) => attempt.observedChange)
        if (changed.length) summary.status = 'entry-click-unconfirmed'
      }
      domDiagnostics = await collectDomDiagnostics(page)
      writeJson(path.join(outDir, 'dom-diagnostics.json'), domDiagnostics)
      console.log('entry not confirmed; dom diagnostics:', summary.status)
      exitCode = 2
    }
  } catch (error) {
    summary.status = 'error'
    summary.error = {
      message: String(error && error.message),
      diagnostics: error && error.diagnostics ? error.diagnostics : null,
      stack: error && error.stack ? String(error.stack).split('\n').slice(0, 12) : null,
    }
    if (page) {
      try {
        const failureShot = await page.screenshot(path.join(outDir, '99-failure.png'))
        summary.screenshots.push({ step: 'failure', ...failureShot })
      } catch {
        /* ignore */
      }
      try {
        summary.failureDiagnostics = await collectDomDiagnostics(page)
        writeJson(path.join(outDir, 'dom-diagnostics.json'), summary.failureDiagnostics)
      } catch {
        /* ignore */
      }
    }
    console.error('panel-check failed:', summary.error.message)
    exitCode = 1
  } finally {
    if (page) {
      try {
        await page.close()
      } catch {
        /* ignore */
      }
    }
    if (handle) {
      try {
        summary.console = page ? page.consoleLogs() : []
        summary.networkFailures = page ? page.networkFailures() : []
      } catch {
        /* ignore */
      }
      try {
        summary.cleanup = await handle.close({ removeProfile: !args.keepProfile })
      } catch (error) {
        summary.cleanup = { error: String(error && error.message) }
      }
    }
    if (denyProxy) {
      summary.denyProxy = { ...summary.denyProxy, records: denyProxy.records.length }
      try {
        await denyProxy.close()
      } catch {
        /* ignore */
      }
    }
    summary.finishedAt = nowIso()
    summary.durationMs = Date.now() - startedMs
    summary.exitCode = exitCode
    writeJson(path.join(outDir, 'summary.json'), summary)
    console.log('summary:', path.join(outDir, 'summary.json'))
    console.log('status:', summary.status, 'exitCode:', exitCode, 'screenshots:', summary.screenshots.length)
    process.exitCode = exitCode
  }
}

main().catch((error) => {
  console.error('panel-check fatal:', error && error.stack ? error.stack : error)
  process.exitCode = 1
})
