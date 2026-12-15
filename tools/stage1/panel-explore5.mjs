// Stage 1 panel exploration #5: inspect slot hosts (settings launcher/sidebar
// footer), open Settings, and look for the memory settings section + workspace
// picker behaviour.
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import {
  DSH_EXE, DSH_CLI, PATHS, HARVESTER, ensureDirs, sanitizedEnv, nowIso, startDenyProxy,
  appendJsonl, processTree, networkSnapshot, writeJson, killTree,
} from '../isolation/lib.mjs'
import { launchAndConnect, ensureDir, BROWSER_TMP } from '../browser/cdp.mjs'

const label = process.argv.includes('--label') ? process.argv[process.argv.indexOf('--label') + 1] : 'explore5'
const outDir = ensureDir(path.join(BROWSER_TMP, 'stage1-explore-' + label))
ensureDirs()
const overlay = path.join(PATHS.DME_TEST, 'mock', 'test-provider.patch.yml')
const proxy = await startDenyProxy(path.join(PATHS.LOGS, 'stage-1-deny-proxy.jsonl'))
const guardLog = path.join(PATHS.LOGS, 'stage-1-netguard.jsonl')
const mock = spawn(process.execPath, [path.join(HARVESTER, 'tools', 'mock', 'mock-llm.mjs'), '--port', '18080'], {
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
let slotHosts = null
let chrome = null
try {
  chrome = await launchAndConnect({ proxyPort: proxy.port, width: 1440, height: 900, logPath: path.join(outDir, 'chrome.log') })
  const page = await chrome.connection.attachPage()
  const snap = async (name, extra = {}) => {
    const [body, clickable, screenshot] = await Promise.all([
      page.bodyText(30000).catch(() => ''),
      page.collectClickable({ limit: 600 }).catch(() => ({ items: [] })),
      page.screenshot(path.join(outDir, name + '.png')).catch((error) => ({ error: String(error) })),
    ])
    evidence.steps.push({ name, body, clickable, ...extra })
    if (screenshot && screenshot.path) evidence.screenshots.push(screenshot)
    return { body, clickable }
  }
  await page.navigate(tokenUrl, { timeoutMs: 45000 })
  await page.waitForDocumentReady({ timeoutMs: 20000 })
  await new Promise((resolve) => setTimeout(resolve, 3500))
  await page.clickByText('继续', { timeoutMs: 0 })
  await new Promise((resolve) => setTimeout(resolve, 2000))
  const slotHostsResult = await page.evaluate(`(() => {
    const out = {};
    for (const name of ['sidebar.settings','sidebar.footer.action','sidebar.panellist','settings.launcher','main','main.conversation']) {
      const el = document.querySelector('[data-slot="' + name + '"]');
      out[name] = el ? { html: el.outerHTML.slice(0, 1200), buttons: [...el.querySelectorAll('button')].map(b => ({ label: b.getAttribute('aria-label'), text: (b.textContent||'').trim().slice(0,30), title: b.getAttribute('title') })) } : null;
    }
    return out;
  })()`)
  slotHosts = slotHostsResult
  evidence.slotHosts = slotHosts
  // Click settings launcher / footer action buttons and see what opens.
  const clicks = await page.evaluate(`(() => {
    const results = [];
    for (const selector of ['[data-slot="settings.launcher"] button', '[data-slot="sidebar.settings"] button', '[data-slot="sidebar.footer.action"] button']) {
      const el = document.querySelector(selector);
      if (el) { el.click(); results.push({ selector, ok: true, label: el.getAttribute('aria-label') || (el.textContent||'').trim().slice(0,30) }); }
      else results.push({ selector, ok: false });
    }
    return results;
  })()`)
  await new Promise((resolve) => setTimeout(resolve, 3000))
  const afterClicks = await snap('01-after-settings-buttons', { clicks })
  // try to find a settings entry containing 记忆系统 in the sidebar/nav now
  const memoryNav = await page.evaluate(`(() => {
    const hits = [];
    for (const el of document.querySelectorAll('button, [role="button"], a, div')) {
      const text = (el.textContent || '').trim();
      if (text === '记忆系统' || text === '记忆' || text === '设置') {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) hits.push({ tag: el.tagName, text, role: el.getAttribute('role'), slot: el.closest('[data-slot]')?.getAttribute('data-slot') || null });
      }
    }
    return hits.slice(0, 40);
  })()`)
  evidence.memoryNav = memoryNav
  const opened = evidence
  void opened
  const clickedMemory = await page.evaluate(`(() => { const els=[...document.querySelectorAll('button, [role="button"], a')].filter(el => (el.textContent||'').trim()==='记忆系统' && el.getBoundingClientRect().width>0); if(!els.length) return {hit:false}; els[0].click(); return {hit:true, tag: els[0].tagName}; })()`)
  await new Promise((resolve) => setTimeout(resolve, 2500))
  await snap('02-after-memory-click', { clickedMemory })
  evidence.network = page.networkLog ? page.networkLog().filter((entry) => /memory/i.test(entry.url || '')).map((entry) => entry.url).slice(-30) : []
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
  appendJsonl(path.join(PATHS.LOGS, 'stage-1-explore5.jsonl'), { at: nowIso(), label, error: evidence.error || null })
  console.log(JSON.stringify({
    label,
    slotHosts,
    steps: evidence.steps.map((entry) => ({ name: entry.name, bodyHead: (entry.body || '').slice(0, 1400), clicks: entry.clicks, memoryClick: entry.clickedMemory })),
    memoryNav: evidence.memoryNav,
    network: evidence.network,
    error: evidence.error || null,
    outDir,
  }, null, 2))
}
