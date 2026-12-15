// Stage 1 panel UI acceptance: drives the isolated `dsh web` instance in an
// isolated headless Chrome (loopback-only, deny-proxy + resolver rules), and
// records what the real Web UI renders for the memory panel.
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import {
  DSH_EXE, DSH_CLI, PATHS, ensureDirs, sanitizedEnv, nowIso, startDenyProxy,
  appendJsonl, processTree, networkSnapshot, writeJson, killTree,
} from '../isolation/lib.mjs'
import {
  launchAndConnect, BROWSER_TMP, ensureDir, sampleTcpForPids, findProfileProcesses,
} from '../browser/cdp.mjs'

const label = process.argv.includes('--label') ? process.argv[process.argv.indexOf('--label') + 1] : 'panelui'
const exploreOnly = process.argv.includes('--explore')
const outDir = ensureDir(path.join(BROWSER_TMP, 'stage1-panel-' + label))
const outFile = path.join(PATHS.EVIDENCE, `stage-1-${label}.json`)
ensureDirs()

// 1. isolated web host
const denyProxy = await startDenyProxy(path.join(PATHS.LOGS, 'stage-1-deny-proxy.jsonl'))
const guardLog = path.join(PATHS.LOGS, 'stage-1-netguard.jsonl')
const host = spawn(DSH_EXE, ['--expose-internals', DSH_CLI, 'dme-test', '--no-open', '--port', '0'], {
  cwd: PATHS.WORK,
  env: sanitizedEnv({ profile: 'dme-test', proxyUrl: denyProxy.url, netguardLog: guardLog }),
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
  await denyProxy.close()
  console.error('web host did not start:\n' + hostOut + hostErr)
  process.exit(3)
}

const evidence = {
  at: nowIso(),
  label,
  host: { pid: host.pid, url: tokenUrl, stdoutTail: hostOut.split('\n').filter(Boolean).slice(-5) },
  chrome: null,
  steps: [],
  page: {},
  console: [],
  screenshots: [],
  egress: {},
  cleanup: {},
}
const step = (name, detail) => evidence.steps.push({ at: nowIso(), name, ...detail })

let chrome = null
try {
  chrome = await launchAndConnect({ proxyPort: denyProxy.port, width: 1440, height: 900, logPath: path.join(outDir, 'chrome.log') })
  evidence.chrome = {
    exe: chrome.exe, family: chrome.family, browserPid: chrome.browserPid,
    debugPort: chrome.debugPort, proxy: chrome.proxy, args: chrome.args,
    version: chrome.versionInfo?.Browser || null,
  }
  const page = await chrome.connection.attachPage()
  evidence.page.sessionId = page.sessionId
  const nav = await page.navigate(tokenUrl, { timeoutMs: 45000 })
  step('navigate-token-url', nav)
  await page.waitForDocumentReady({ timeoutMs: 20000 })
  // SPA boot: wait until the shell or a known UI string appears.
  const boot = await page.waitFor({ text: 'DeepSeek Harness', timeoutMs: 20000 }).catch(() => ({ found: false }))
  step('shell-boot', boot.found ? { found: true, elapsedMs: boot.elapsedMs } : { found: false })
  await new Promise((resolve) => setTimeout(resolve, 4000))

  evidence.page.url = await page.url()
  evidence.page.title = await page.title()
  evidence.page.bodyText = await page.bodyText(20000)
  evidence.page.clickable = await page.collectClickable({ limit: 400 })
  evidence.screenshots.push(await page.screenshot(path.join(outDir, '01-home.png')))

  if (!exploreOnly) {
    // Try to open the memory panel entry from the sidebar / settings.
    const candidates = ['记忆系统', '记忆', 'memory']
    let clicked = null
    for (const text of candidates) {
      const result = await page.clickByText(text, { timeoutMs: 0 })
      if (result.hit) { clicked = { text, result }; break }
    }
    step('open-memory-entry', clicked ? { clicked: true, text: clicked.text } : { clicked: false })
    await new Promise((resolve) => setTimeout(resolve, 2500))
    evidence.page.afterOpen = {
      bodyText: await page.bodyText(20000),
      clickable: await page.collectClickable({ limit: 400 }),
    }
    evidence.screenshots.push(await page.screenshot(path.join(outDir, '02-after-open.png')))

    // Tab labels as rendered (role=tab or common tab classes).
    evidence.page.tabs = await page.evaluate(`(() => {
      const texts = [];
      for (const el of document.querySelectorAll('[role="tab"], [role="tablist"] *, button, [data-tab]')) {
        const t = (el.innerText || '').trim();
        if (t && t.length <= 16) texts.push({ tag: el.tagName, role: el.getAttribute('role'), text: t });
      }
      return texts.slice(0, 200);
    })()`)
    // Candidate text visibility in the panel (panel = user authority).
    evidence.page.candidateVisible = (await page.bodyText(60000)).includes('DMECAND-7f3a9c21')
  }

  evidence.console = page.consoleLogs().slice(-80)
  evidence.egress.pageNetworkFailures = page.networkFailures ? page.networkFailures().slice(-40) : []
} catch (error) {
  evidence.error = String((error && error.stack) || error)
} finally {
  if (chrome) {
    try { evidence.cleanup.chrome = await chrome.close({ removeProfile: false }) } catch (error) { evidence.cleanup.chromeError = String(error) }
  }
  const pids = [host.pid]
  const net = networkSnapshot(processTree(host.pid).map((entry) => entry.ProcessId))
  evidence.egress.nonLoopbackTcp = (net.tcp || []).filter((c) => !['127.0.0.1', '::1', '0.0.0.0', '::', 'localhost'].includes(c.RemoteAddress))
  evidence.egress.denyProxyRecords = denyProxy.records
  evidence.egress.hostPids = pids
  killTree(host.pid)
  await new Promise((resolve) => setTimeout(resolve, 1200))
  await denyProxy.close()
  writeJson(outFile, evidence)
  appendJsonl(path.join(PATHS.LOGS, 'stage-1-panel-ui.jsonl'), { at: nowIso(), label, steps: evidence.steps.length, error: evidence.error || null })
  console.log(JSON.stringify({
    label,
    url: evidence.page.url,
    title: evidence.page.title,
    steps: evidence.steps,
    clickable: (evidence.page.clickable?.items || []).map((item) => item.text).slice(0, 80),
    bodyHead: (evidence.page.bodyText || '').slice(0, 1200),
    tabs: evidence.page.tabs,
    candidateVisible: evidence.page.candidateVisible,
    screenshots: evidence.screenshots.map((shot) => ({ path: shot.path, png: shot.isPng, bytes: shot.bytes })),
    error: evidence.error || null,
    out: outFile,
  }, null, 2))
}
