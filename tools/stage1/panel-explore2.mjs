// Stage 1 panel exploration #2: after the welcome screen, open Settings and the
// installed-plugin entry to find where the memory panel/settings section lives.
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import {
  DSH_EXE, DSH_CLI, PATHS, ensureDirs, sanitizedEnv, nowIso, startDenyProxy,
  appendJsonl, processTree, networkSnapshot, writeJson, killTree,
} from '../isolation/lib.mjs'
import { launchAndConnect, ensureDir, BROWSER_TMP } from '../browser/cdp.mjs'

const label = process.argv.includes('--label') ? process.argv[process.argv.indexOf('--label') + 1] : 'explore2'
const outDir = ensureDir(path.join(BROWSER_TMP, 'stage1-explore-' + label))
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

const evidence = { at: nowIso(), label, url: tokenUrl, steps: [], screenshots: [] }
let chrome = null
const clickSelector = (page, selector) => page.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return { hit: false, selector: ${JSON.stringify(selector)} }; el.click(); return { hit: true, selector: ${JSON.stringify(selector)}, tag: el.tagName, label: el.getAttribute('aria-label') || el.textContent?.trim().slice(0,30) }; })()`)
try {
  chrome = await launchAndConnect({ proxyPort: proxy.port, width: 1440, height: 900, logPath: path.join(outDir, 'chrome.log') })
  const page = await chrome.connection.attachPage()
  const snap = async (name, extra = {}) => {
    const [body, clickable, screenshot, slots, aria] = await Promise.all([
      page.bodyText(30000).catch(() => ''),
      page.collectClickable({ limit: 500 }).catch(() => ({ items: [] })),
      page.screenshot(path.join(outDir, name + '.png')).catch((error) => ({ error: String(error) })),
      page.evaluate(`(() => { const out=[]; for (const el of document.querySelectorAll('[data-slot]')) out.push(el.getAttribute('data-slot')); return [...new Set(out)].sort(); })()`).catch(() => []),
      page.evaluate(`(() => { const out=[]; for (const el of document.querySelectorAll('[aria-label]')) { const r=el.getBoundingClientRect(); if (r.width>0 && r.height>0) out.push({ tag: el.tagName, label: el.getAttribute('aria-label'), text: (el.textContent||'').trim().slice(0,40) }); } return out.slice(0,120); })()`).catch(() => []),
    ])
    evidence.steps.push({ name, body, clickable, slots, aria, ...extra })
    if (screenshot && screenshot.path) evidence.screenshots.push(screenshot)
    return { body, clickable, slots, aria }
  }
  await page.navigate(tokenUrl, { timeoutMs: 45000 })
  await page.waitForDocumentReady({ timeoutMs: 20000 })
  await new Promise((resolve) => setTimeout(resolve, 3000))
  await page.clickByText('继续', { timeoutMs: 0 })
  await new Promise((resolve) => setTimeout(resolve, 2000))
  await snap('01-after-welcome')

  // open the settings launcher (gear) by aria-label or slot
  const gear = await clickSelector(page, '[data-slot="settings.launcher"] button, button[aria-label="设置"], [data-slot="settings.launcher"]')
  await new Promise((resolve) => setTimeout(resolve, 2500))
  const afterGear = await snap('02-after-settings-click', { gear })
  // If settings page opened, look for the memory section entry and click it.
  const memorySection = afterGear.clickable.items.find((item) => /记忆系统/.test(item.text))
  let clickedMemorySection = null
  if (memorySection) {
    clickedMemorySection = await page.clickByText(memorySection.text, { timeoutMs: 0 })
    await new Promise((resolve) => setTimeout(resolve, 2500))
    await snap('03-memory-section', { clickedMemorySection })
  }
  evidence.network = page.networkLog ? page.networkLog().filter((entry) => /memory|client|plugin/i.test(entry.url || '')).map((entry) => entry.url).slice(-60) : []
  evidence.console = page.consoleLogs().slice(-80)
} catch (error) {
  evidence.error = String((error && error.stack) || error)
} finally {
  if (chrome) { try { await chrome.close({ removeProfile: false }) } catch (error) { evidence.chromeCloseError = String(error) } }
  const net = networkSnapshot(processTree(host.pid).map((entry) => entry.ProcessId))
  evidence.nonLoopbackTcp = (net.tcp || []).filter((c) => !['127.0.0.1', '::1', '0.0.0.0', '::', 'localhost'].includes(c.RemoteAddress))
  evidence.denyProxyRecords = proxy.records
  killTree(host.pid)
  await new Promise((resolve) => setTimeout(resolve, 1200))
  await proxy.close()
  writeJson(path.join(PATHS.EVIDENCE, `stage-1-explore-${label}.json`), evidence)
  appendJsonl(path.join(PATHS.LOGS, 'stage-1-explore2.jsonl'), { at: nowIso(), label, error: evidence.error || null })
  console.log(JSON.stringify({
    label,
    steps: evidence.steps.map((entry) => ({ name: entry.name, bodyHead: (entry.body || '').slice(0, 900), clickable: (entry.clickable?.items || []).map((item) => item.text).slice(0, 60), aria: entry.aria?.slice(0, 40), gear: entry.gear, memorySection: entry.clickedMemorySection })),
    network: (evidence.network || []).slice(0, 20),
    error: evidence.error || null,
    outDir,
  }, null, 2))
}
