// Stage 1 panel acceptance: open the isolated web UI with the local test provider,
// enter the memory panel through the (now enabled) sidebar entry, verify the tab
// set, the 记录 page sub-tabs, and that the candidate records are visible to the
// user in the panel. Screenshots and DOM text are recorded as evidence.
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import {
  DSH_EXE, DSH_CLI, PATHS, HARVESTER, ensureDirs, sanitizedEnv, nowIso, startDenyProxy,
  appendJsonl, processTree, networkSnapshot, writeJson, killTree,
} from '../isolation/lib.mjs'
import { launchAndConnect, ensureDir, BROWSER_TMP } from '../browser/cdp.mjs'

const label = process.argv.includes('--label') ? process.argv[process.argv.indexOf('--label') + 1] : 'panelverify'
const outDir = ensureDir(path.join(BROWSER_TMP, 'stage1-panel-verify-' + label))
ensureDirs()
const overlay = path.join(PATHS.DME_TEST, 'mock', 'test-provider.patch.yml')
const proxy = await startDenyProxy(path.join(PATHS.LOGS, 'stage-1-deny-proxy.jsonl'))
const guardLog = path.join(PATHS.LOGS, 'stage-1-netguard.jsonl')
const mockLog = path.join(PATHS.LOGS, `stage-1-mock-${label}.jsonl`)
try { fs.rmSync(mockLog, { force: true }) } catch { /* best effort */ }
const mock = spawn(process.execPath, [path.join(HARVESTER, 'tools', 'mock', 'mock-llm.mjs'), '--port', '18080', '--log', mockLog], {
  cwd: PATHS.WORK, env: sanitizedEnv({ netguardLog: guardLog }), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
})
let mockOut = ''
mock.stdout.on('data', (chunk) => { mockOut += chunk.toString('utf8') })
const mockDeadline = Date.now() + 15000
while (!mockOut.includes('"port"') && Date.now() < mockDeadline) await new Promise((resolve) => setTimeout(resolve, 100))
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
    const [body, screenshot, tabs] = await Promise.all([
      page.bodyText(40000).catch(() => ''),
      page.screenshot(path.join(outDir, name + '.png')).catch((error) => ({ error: String(error) })),
      page.evaluate(`(() => {
        const out = [];
        for (const el of document.querySelectorAll('button, [role="tab"]')) {
          const text = (el.textContent || '').trim();
          if (['服务','记录','记忆图','记忆树','规则代码','设置','审计','记忆','作用域'].includes(text)) {
            const r = el.getBoundingClientRect();
            out.push({ tag: el.tagName, text, role: el.getAttribute('role'), x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width) });
          }
        }
        return out;
      })()`).catch(() => []),
    ])
    evidence.steps.push({ name, body, tabs })
    if (screenshot && screenshot.path) evidence.screenshots.push(screenshot)
    return { body, tabs }
  }
  await page.navigate(tokenUrl, { timeoutMs: 45000 })
  await page.waitForDocumentReady({ timeoutMs: 20000 })
  await new Promise((resolve) => setTimeout(resolve, 3500))
  await page.clickByText('继续', { timeoutMs: 0 })
  await new Promise((resolve) => setTimeout(resolve, 2500))
  const sidebarWait = await page.waitFor({ text: '记忆系统', timeoutMs: 15000 }).catch(() => ({ found: false }))
  evidence.sidebarEntryFound = sidebarWait.found === true
  await snap('01-home-with-sidebar')

  const openPanel = await page.clickByText('记忆系统', { timeoutMs: 0 })
  await new Promise((resolve) => setTimeout(resolve, 3000))
  const panel = await snap('02-memory-panel')
  evidence.panelOpened = panel.body.includes('记忆系统') && panel.tabs.length > 0
  evidence.panelTabs = panel.tabs

  // Visit each tab and capture its content.
  for (const [tab, name] of [['记录', '03-tab-records'], ['记忆图', '04-tab-graph'], ['规则代码', '05-tab-hooks'], ['设置', '06-tab-settings'], ['审计', '07-tab-audit'], ['服务', '08-tab-service']]) {
    await page.clickByText(tab, { timeoutMs: 0 })
    await new Promise((resolve) => setTimeout(resolve, 1800))
    const state = await snap(name)
    evidence[`tab_${tab}`] = { bodyHead: state.body.slice(0, 2500), tabs: state.tabs }
  }
  // Records page: memory / scope sub-tabs and candidate visibility.
  await page.clickByText('记录', { timeoutMs: 0 })
  await new Promise((resolve) => setTimeout(resolve, 1500))
  const recordsState = await snap('09-records-tab')
  evidence.candidateVisibleInPanel = recordsState.body.includes('DMECAND-7f3a9c21')
  evidence.recordsMentionsCandidate = evidence.candidateVisibleInPanel
  const scopeTab = await page.clickByText('作用域', { timeoutMs: 0 })
  await new Promise((resolve) => setTimeout(resolve, 1500))
  const scopeState = await snap('10-scope-subtab')
  evidence.scopeSubTab = { clicked: scopeTab.hit, body: scopeState.body.slice(0, 2500) }
  evidence.harvestInboxVisible = scopeState.body.includes('harvest-inbox')
  evidence.network = page.networkLog ? page.networkLog().filter((entry) => /memory/i.test(entry.url || '')).map((entry) => entry.url).slice(-30) : []
  evidence.console = page.consoleLogs().slice(-80)
} catch (error) {
  evidence.error = String((error && error.stack) || error)
} finally {
  if (chrome) { try { await chrome.close({ removeProfile: false }) } catch (error) { evidence.chromeCloseError = String(error) } }
  const net = networkSnapshot(processTree(host.pid).map((entry) => entry.ProcessId))
  evidence.nonLoopbackTcp = (net.tcp || []).filter((c) => !['127.0.0.1', '::1', '0.0.0.0', '::', 'localhost'].includes(c.RemoteAddress))
  evidence.denyProxyRecords = proxy.records
  evidence.mockRequests = fs.existsSync(mockLog) ? fs.readFileSync(mockLog, 'utf8').split('\n').filter(Boolean).length : 0
  killTree(host.pid)
  killTree(mock.pid)
  await new Promise((resolve) => setTimeout(resolve, 1200))
  await proxy.close()
  writeJson(path.join(PATHS.EVIDENCE, `stage-1-${label}.json`), evidence)
  appendJsonl(path.join(PATHS.LOGS, 'stage-1-panel-verify.jsonl'), { at: nowIso(), label, panelOpened: evidence.panelOpened, tabs: (evidence.panelTabs || []).map((tab) => tab.text), error: evidence.error || null })
  console.log(JSON.stringify({
    label,
    sidebarEntryFound: evidence.sidebarEntryFound,
    panelOpened: evidence.panelOpened,
    panelTabs: (evidence.panelTabs || []).map((tab) => tab.text),
    candidateVisibleInPanel: evidence.candidateVisibleInPanel,
    harvestInboxVisible: evidence.harvestInboxVisible,
    recordsBody: (evidence.tab_记录?.bodyHead || '').slice(0, 1600),
    settingsBody: (evidence.tab_设置?.bodyHead || '').slice(0, 800),
    scopeBody: (evidence.scopeSubTab?.body || '').slice(0, 800),
    screenshots: evidence.screenshots.map((shot) => shot.path),
    egress: { nonLoopback: evidence.nonLoopbackTcp.length, denyProxy: evidence.denyProxyRecords.length },
    error: evidence.error || null,
    out: path.join(PATHS.EVIDENCE, `stage-1-${label}.json`),
  }, null, 2))
}
