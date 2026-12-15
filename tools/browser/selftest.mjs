// DME Stage 1 browser harness self-test.
//
// Proves the CDP harness end to end against a fixed local page, with no
// third-party dependencies and no outbound network:
//   * loopback-only HTTP fixture server (2 buttons + text)
//   * deny proxy for any Chrome egress attempt
//   * launch / navigate / waitFor / clickByText / textContent / screenshot
//   * console capture, clickable collection, PNG really written to disk
//   * external egress probe is blocked, loopback still works
//   * exact-PID tree cleanup (browser must be fully gone, profile removed)
//
// Usage: node selftest.mjs
// Evidence: <workspace>\dme-test\evidence\notes\browser-harness-selftest.json

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'

import {
  BROWSER_TMP,
  BROWSER_EVIDENCE_NOTES,
  ensureDir,
  launchAndConnect,
  nowIso,
  processAlive,
  sampleTcpForPids,
  writeJson,
  findChromeProcesses,
} from './cdp.mjs'
import { startDenyProxy, processTree } from '../isolation/lib.mjs'

const EVIDENCE_FILE = path.join(BROWSER_EVIDENCE_NOTES, 'browser-harness-selftest.json')
const ARTIFACT_DIR = path.join(BROWSER_TMP, 'selftest')

const HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>DME Harness Selftest</title>
<style>
  body { font-family: system-ui, "Segoe UI", sans-serif; margin: 24px; }
  button { margin: 8px 8px 8px 0; padding: 8px 18px; font-size: 15px; }
  #status { font-weight: 600; }
</style>
</head>
<body>
  <h1 id="heading">DME 浏览器验收工具自测</h1>
  <p id="status">booting</p>
  <p id="count">clicks=0</p>
  <div><button id="btn-alpha" type="button">Alpha</button><button id="btn-beta" type="button">Beta</button></div>
  <a id="details-link" href="#details">详情链接</a>
  <div id="details">details-block</div>
  <script>
    window.__clicks = 0;
    window.__errors = [];
    document.getElementById('btn-alpha').addEventListener('click', function () {
      window.__clicks += 1;
      document.getElementById('count').textContent = 'clicks=' + window.__clicks;
      console.log('alpha-clicked-' + window.__clicks);
    });
    document.getElementById('btn-beta').addEventListener('click', function () {
      document.getElementById('status').textContent = 'beta-clicked';
      console.log('beta-clicked');
    });
    window.addEventListener('error', function (event) { window.__errors.push(String(event.message)); });
    document.getElementById('status').textContent = 'ready';
    console.log('selftest-console-ok');
  </script>
</body>
</html>`

function startFixtureServer() {
  const requests = []
  const server = http.createServer((req, res) => {
    requests.push({ ts: nowIso(), method: req.method, url: req.url })
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(HTML)
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        url: 'http://127.0.0.1:' + server.address().port + '/',
        requests,
        close: () => new Promise((done) => server.close(done)),
      })
    })
  })
}

async function fetchText(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) })
  return { status: response.status, body: await response.text() }
}

const evidence = {
  tool: 'dme-browser-harness-selftest',
  startedAt: nowIso(),
  node: process.version,
  platform: process.platform + ' ' + process.arch,
  workspace: BROWSER_TMP,
  checks: [],
  artifacts: {},
  environment: {},
  cleanup: null,
  error: null,
  pass: false,
}
const startedMs = Date.now()

function check(name, pass, detail) {
  evidence.checks.push({ name, pass: Boolean(pass), detail })
  const mark = pass ? 'PASS' : 'FAIL'
  console.log('[' + mark + '] ' + name + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail).slice(0, 400)))
  if (!pass) evidence.failedCheck = evidence.failedCheck || name
}

let chromeHandle = null
let fixture = null
let denyProxy = null
let page = null
let connection = null

try {
  ensureDir(BROWSER_TMP)
  ensureDir(ARTIFACT_DIR)
  ensureDir(BROWSER_EVIDENCE_NOTES)

  // 1. local fixture
  fixture = await startFixtureServer()
  evidence.environment.fixture = { url: fixture.url, port: fixture.port }
  const served = await fetchText(fixture.url)
  check('local-fixture-served', served.status === 200 && served.body.includes('btn-alpha'), {
    status: served.status,
    bytes: served.body.length,
  })

  // 2. deny proxy (any Chrome egress lands here and is refused)
  denyProxy = await startDenyProxy(path.join(BROWSER_TMP, 'selftest', 'deny-proxy.jsonl'))
  evidence.environment.denyProxy = { port: denyProxy.port, url: denyProxy.url }

  // 3. launch isolated Chrome
  chromeHandle = await launchAndConnect({
    proxyPort: denyProxy.port,
    width: 1440,
    height: 900,
    logPath: path.join(ARTIFACT_DIR, 'chrome-stderr.log'),
  })
  evidence.environment.chrome = {
    exe: chromeHandle.exe,
    family: chromeHandle.family,
    runId: chromeHandle.runId,
    launcherPid: chromeHandle.launcherPid,
    browserPid: chromeHandle.browserPid || null,
    debugPort: chromeHandle.debugPort,
    wsUrl: chromeHandle.wsUrl,
    proxy: chromeHandle.proxy,
    version: chromeHandle.versionInfo ? chromeHandle.versionInfo.Browser : null,
    protocolVersion: chromeHandle.versionInfo ? chromeHandle.versionInfo['Protocol-Version'] : null,
    userAgent: chromeHandle.versionInfo ? chromeHandle.versionInfo['User-Agent'] : null,
    args: chromeHandle.args,
    debugPortLoopback: chromeHandle.debugPortLoopback,
  }
  check('chrome-browser-pid-resolved', Boolean(chromeHandle.browserPid) && processAlive(chromeHandle.browserPid), {
    browserPid: chromeHandle.browserPid,
  })
  check('debug-endpoint-loopback-only', chromeHandle.debugPortLoopback.ok, chromeHandle.debugPortLoopback.addresses)

  connection = chromeHandle.connection
  page = await connection.attachPage()
  check('page-attached', Boolean(page.sessionId), { sessionId: page.sessionId, targetId: page.targetId })

  // 4. navigate + document ready + text assertions
  const nav = await page.navigate(fixture.url, { timeoutMs: 30000 })
  check('navigate-fixture', nav.ok, { url: nav.url, elapsedMs: nav.elapsedMs })
  const ready = await page.waitForDocumentReady({ timeoutMs: 10000 })
  check('document-ready', ready.ok, ready)
  const readyText = await page.waitFor({ text: 'ready', timeoutMs: 8000 })
  check('wait-for-text-ready', readyText.found, readyText.found ? { elapsedMs: readyText.elapsedMs } : readyText)
  const title = await page.title()
  check('title', title === 'DME Harness Selftest', { title })
  const status = await page.textContent('#status')
  check('text-content-status', status === 'ready', { status })
  const body = await page.innerText('body')
  check('body-inner-text', body.includes('DME 浏览器验收工具自测') && body.includes('Alpha') && body.includes('Beta'), {
    length: body.length,
  })

  const clickable = await page.collectClickable()
  const texts = clickable.items.map((item) => item.text)
  evidence.artifacts.clickable = clickable
  check(
    'collect-clickable-buttons',
    clickable.items.some((item) => item.tag === 'button' && item.text === 'Alpha') &&
      clickable.items.some((item) => item.tag === 'button' && item.text === 'Beta'),
    { total: clickable.total, texts: texts.slice(0, 20) },
  )

  // 5. screenshot before clicks
  const shotBefore = await page.screenshot(path.join(ARTIFACT_DIR, 'selftest-page-initial.png'))
  check('screenshot-initial-png', shotBefore.isPng && shotBefore.bytes > 1000 && fs.existsSync(shotBefore.path), {
    path: shotBefore.path,
    bytes: shotBefore.bytes,
    sha256: shotBefore.sha256,
  })

  // 6. click by text + resulting state
  const alpha = await page.clickByText('Alpha')
  check('click-by-text-alpha', alpha.hit === true, { matchedText: alpha.matchedText, tag: alpha.tag, candidateCount: alpha.candidateCount })
  const countText = await page.textContent('#count')
  check('click-alpha-effect', countText === 'clicks=1', { countText })

  const beta = await page.clickByText('Beta')
  check('click-by-text-beta', beta.hit === true, { matchedText: beta.matchedText, tag: beta.tag })
  const statusAfter = await page.textContent('#status')
  check('click-beta-effect', statusAfter === 'beta-clicked', { statusAfter })

  // 7. screenshot after clicks (must be a real, changed render)
  const shotAfter = await page.screenshot(path.join(ARTIFACT_DIR, 'selftest-page-after-click.png'))
  evidence.artifacts.screenshots = {
    initial: shotBefore,
    afterClick: shotAfter,
  }
  const existsOnDisk = fs.existsSync(shotAfter.path) && fs.statSync(shotAfter.path).size === shotAfter.bytes
  check('screenshot-after-click-png', shotAfter.isPng && shotAfter.bytes > 1000 && existsOnDisk, {
    path: shotAfter.path,
    bytes: shotAfter.bytes,
    sha256: shotAfter.sha256,
  })
  check('screenshots-differ', shotBefore.sha256 !== shotAfter.sha256, {
    before: shotBefore.sha256.slice(0, 16),
    after: shotAfter.sha256.slice(0, 16),
  })

  // 8. console capture
  const logs = page.consoleLogs()
  evidence.artifacts.console = logs
  const consoleTexts = logs.map((entry) => entry.text)
  check(
    'console-capture',
    consoleTexts.some((text) => text.includes('selftest-console-ok')) && consoleTexts.some((text) => text.includes('alpha-clicked-1')),
    { entries: logs.length, texts: consoleTexts.slice(0, 10) },
  )

  // 9. egress must be impossible, loopback must still work
  const egress = await page.navigate('http://egress-probe.dme.invalid/', { timeoutMs: 15000 })
  let egressBody = ''
  try {
    egressBody = await page.bodyText(2000)
  } catch {
    egressBody = ''
  }
  const egressRecords = denyProxy.records.filter((record) =>
    String(record.target || record.url || record.host || '').includes('egress-probe.dme.invalid'),
  )
  // A blocked egress can surface three ways: a navigation error, Chrome's error
  // page, or (normal for plain HTTP through the deny proxy) our 403 denial body.
  const egressBlocked =
    egress.ok === false || /DME_EGRESS_DENIED|ERR_/.test(egressBody) || egressRecords.length > 0
  evidence.artifacts.egressProbe = {
    url: 'http://egress-probe.dme.invalid/',
    navigateOk: egress.ok,
    errorText: egress.errorText || null,
    bodyHead: egressBody.slice(0, 400),
    denyProxyRecords: egressRecords,
  }
  check('external-egress-blocked', egressBlocked, {
    errorText: egress.errorText || null,
    bodyHead: egressBody.slice(0, 120),
    denyProxyRecords: egressRecords.length,
  })

  const back = await page.navigate(fixture.url, { timeoutMs: 20000 })
  check('loopback-still-reachable', back.ok, { url: back.url, errorText: back.errorText || null })

  // 10. no external TCP endpoints on the isolated browser process tree
  const tree = processTree(chromeHandle.browserPid)
  const tcp = sampleTcpForPids(tree.map((entry) => entry.ProcessId))
  evidence.artifacts.processTree = tree.map((entry) => ({ pid: entry.ProcessId, name: entry.Name }))
  evidence.artifacts.tcp = tcp
  check('no-external-tcp-endpoints', tcp.external.length === 0, {
    sampled: tcp.rows.length,
    external: tcp.external,
  })

  // 11. deny proxy should not have needed to allow anything
  evidence.environment.denyProxy.records = denyProxy.records.length
  check('deny-proxy-only-refused', denyProxy.records.every((record) => record.type !== 'allow'), {
    records: denyProxy.records.slice(0, 5),
  })

  evidence.pass = evidence.checks.every((entry) => entry.pass)
} catch (error) {
  evidence.error = {
    message: String(error && error.message),
    stack: error && error.stack ? String(error.stack).split('\n').slice(0, 12) : null,
    diagnostics: error && error.diagnostics ? error.diagnostics : null,
  }
  check('run-without-exception', false, evidence.error.message)
  if (page) {
    try {
      evidence.artifacts.failureBodyText = await page.bodyText(4000)
      evidence.artifacts.failureScreenshot = await page.screenshot(path.join(ARTIFACT_DIR, 'selftest-failure.png'))
    } catch {
      /* best effort diagnostics */
    }
  }
} finally {
  // Exact-PID cleanup always runs, even after a failure.
  if (page) {
    try {
      await page.close()
    } catch {
      /* ignore */
    }
  }
  if (chromeHandle) {
    const profileDir = chromeHandle.profileDir
    const browserPid = chromeHandle.browserPid
    evidence.cleanup = await chromeHandle.close({ removeProfile: true })
    evidence.cleanup.browserPid = browserPid || evidence.cleanup.browserPid || null
    evidence.cleanup.browserPidAliveAfter = processAlive(browserPid)
    evidence.cleanup.leftoverByProfile = findChromeProcesses({
      runId: chromeHandle.runId,
      profileDir,
    }).map((entry) => ({ pid: entry.ProcessId, name: entry.Name }))
    evidence.cleanup.profileExistsAfter = fs.existsSync(profileDir)
    check('cleanup-browser-pid-gone', !processAlive(browserPid), { browserPid })
    check('cleanup-no-profile-processes', evidence.cleanup.leftoverByProfile.length === 0, evidence.cleanup.leftoverByProfile)
    check('cleanup-profile-removed', evidence.cleanup.profileExistsAfter === false, { profileDir })
  }
  if (denyProxy) {
    try {
      await denyProxy.close()
    } catch {
      /* ignore */
    }
  }
  if (fixture) {
    try {
      await fixture.close()
    } catch {
      /* ignore */
    }
  }

  evidence.finishedAt = nowIso()
  evidence.durationMs = Date.now() - startedMs
  evidence.pass = Boolean(evidence.pass) && evidence.checks.every((entry) => entry.pass) && !evidence.error
  evidence.summary = {
    total: evidence.checks.length,
    passed: evidence.checks.filter((entry) => entry.pass).length,
    failed: evidence.checks.filter((entry) => !entry.pass).map((entry) => entry.name),
    pngWritten:
      Boolean(evidence.artifacts.screenshots && evidence.artifacts.screenshots.afterClick) &&
      Boolean(evidence.artifacts.screenshots.afterClick.isPng) &&
      fs.existsSync(evidence.artifacts.screenshots.afterClick.path),
  }
  writeJson(EVIDENCE_FILE, evidence)
  console.log('evidence:', EVIDENCE_FILE)
  console.log('pass:', evidence.pass, 'checks:', evidence.summary.passed + '/' + evidence.summary.total)
  if (!evidence.pass) process.exitCode = 1
}
