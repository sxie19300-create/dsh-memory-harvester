// Stage 1 panel exploration #4: run the web UI with the local test provider
// configured (fixed mock port) and check whether the onboarding gate clears and
// the memory panel entry appears in the sidebar.
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import {
  DSH_EXE, DSH_CLI, PATHS, HARVESTER, ensureDirs, sanitizedEnv, nowIso, startDenyProxy,
  appendJsonl, processTree, networkSnapshot, writeJson, killTree,
} from '../isolation/lib.mjs'
import { launchAndConnect, ensureDir, BROWSER_TMP } from '../browser/cdp.mjs'

const label = process.argv.includes('--label') ? process.argv[process.argv.indexOf('--label') + 1] : 'explore4'
const outDir = ensureDir(path.join(BROWSER_TMP, 'stage1-explore-' + label))
ensureDirs()
const overlay = path.join(PATHS.DME_TEST, 'mock', 'test-provider.patch.yml')

const proxy = await startDenyProxy(path.join(PATHS.LOGS, 'stage-1-deny-proxy.jsonl'))
const guardLog = path.join(PATHS.LOGS, 'stage-1-netguard.jsonl')
// 1) local mock model on the fixed port the profile overlay expects
const mockLog = path.join(PATHS.LOGS, `stage-1-mock-${label}.jsonl`)
try { fs.rmSync(mockLog, { force: true }) } catch { /* best effort */ }
const mock = spawn(process.execPath, [path.join(HARVESTER, 'tools', 'mock', 'mock-llm.mjs'), '--port', '18080', '--log', mockLog], {
  cwd: PATHS.WORK, env: sanitizedEnv({ netguardLog: guardLog }), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
})
let mockOut = ''
mock.stdout.on('data', (chunk) => { mockOut += chunk.toString('utf8') })
const mockDeadline = Date.now() + 15000
while (!mockOut.includes('"port"') && Date.now() < mockDeadline) await new Promise((resolve) => setTimeout(resolve, 100))
if (!mockOut.includes('"port"')) { killTree(mock.pid); await proxy.close(); console.error('mock failed: ' + mockOut); process.exit(3) }

// 2) isolated web host with the test provider overlay
const host = spawn(DSH_EXE, ['--expose-internals', DSH_CLI, 'dme-test', '--patch', overlay, '--no-open', '--port', '0'], {
  cwd: PATHS.WORK,
  env: sanitizedEnv({ profile: 'dme-test', proxyUrl: proxy.url, netguardLog: guardLog, extra: { DME_MOCK_API_KEY: 'dme-mock-test-key' } }),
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
if (!tokenUrl) { killTree(host.pid); killTree(mock.pid); await proxy.close(); console.error(hostOut); process.exit(3) }

const evidence = { at: nowIso(), label, url: tokenUrl, steps: [], screenshots: [] }
let chrome = null
try {
  chrome = await launchAndConnect({ proxyPort: proxy.port, width: 1440, height: 900, logPath: path.join(outDir, 'chrome.log') })
  const page = await chrome.connection.attachPage()
  const snap = async (name) => {
    const [body, clickable, slots, screenshot] = await Promise.all([
      page.bodyText(30000).catch(() => ''),
      page.collectClickable({ limit: 500 }).catch(() => ({ items: [] })),
      page.evaluate(`(() => { const out=[]; for (const el of document.querySelectorAll('[data-slot]')) out.push(el.getAttribute('data-slot')); return [...new Set(out)].sort(); })()`).catch(() => []),
      page.screenshot(path.join(outDir, name + '.png')).catch((error) => ({ error: String(error) })),
    ])
    evidence.steps.push({ name, body, clickable, slots })
    if (screenshot && screenshot.path) evidence.screenshots.push(screenshot)
    return { body, clickable, slots }
  }
  await page.navigate(tokenUrl, { timeoutMs: 45000 })
  await page.waitForDocumentReady({ timeoutMs: 20000 })
  await new Promise((resolve) => setTimeout(resolve, 3500))
  await snap('01-initial')
  await page.clickByText('继续', { timeoutMs: 0 })
  await new Promise((resolve) => setTimeout(resolve, 2500))
  const after = await snap('02-after-continue')
  // Try opening a new session (composer should now be usable with the test provider).
  await page.clickByText('新会话', { timeoutMs: 0 })
  await new Promise((resolve) => setTimeout(resolve, 2500))
  await snap('03-new-session')
  evidence.memoryRequests = fs.existsSync(mockLog) ? fs.readFileSync(mockLog, 'utf8').split('\n').filter(Boolean).length : 0
  evidence.console = page.consoleLogs().slice(-60)
} catch (error) {
  evidence.error = String((error && error.stack) || error)
} finally {
  if (chrome) { try { await chrome.close({ removeProfile: false }) } catch (error) { evidence.chromeCloseError = String(error) } }
  const net = networkSnapshot(processTree(host.pid).map((entry) => entry.ProcessId))
  evidence.nonLoopbackTcp = (net.tcp || []).filter((c) => !['127.0.0.1', '::1', '0.0.0.0', '::', 'localhost'].includes(c.RemoteAddress))
  evidence.denyProxyRecords = proxy.records
  killTree(host.pid)
  killTree(mock.pid)
  await new Promise((resolve) => setTimeout(resolve, 1200))
  await proxy.close()
  writeJson(path.join(PATHS.EVIDENCE, `stage-1-explore-${label}.json`), evidence)
  appendJsonl(path.join(PATHS.LOGS, 'stage-1-explore4.jsonl'), { at: nowIso(), label, error: evidence.error || null, mockRequests: evidence.memoryRequests })
  console.log(JSON.stringify({
    label,
    steps: evidence.steps.map((entry) => ({ name: entry.name, bodyHead: (entry.body || '').slice(0, 1000), clickable: (entry.clickable?.items || []).map((item) => item.text).slice(0, 60), slots: entry.slots })),
    error: evidence.error || null,
    mockRequests: evidence.memoryRequests,
    outDir,
  }, null, 2))
}
