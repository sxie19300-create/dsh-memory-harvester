// Stage 1 panel exploration #3: find the memory panel entry via the sidebar
// "更多" menu and the plugin-manager detail page, and record what the UI shows.
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import {
  DSH_EXE, DSH_CLI, PATHS, ensureDirs, sanitizedEnv, nowIso, startDenyProxy,
  appendJsonl, processTree, networkSnapshot, writeJson, killTree,
} from '../isolation/lib.mjs'
import { launchAndConnect, ensureDir, BROWSER_TMP } from '../browser/cdp.mjs'

const label = process.argv.includes('--label') ? process.argv[process.argv.indexOf('--label') + 1] : 'explore3'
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
const clickSelector = (page, selector) => page.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return { hit: false }; el.click(); return { hit: true, tag: el.tagName, text: (el.textContent||'').trim().slice(0,40) }; })()`)
try {
  chrome = await launchAndConnect({ proxyPort: proxy.port, width: 1440, height: 900, logPath: path.join(outDir, 'chrome.log') })
  const page = await chrome.connection.attachPage()
  const snap = async (name, extra = {}) => {
    const [body, clickable, screenshot] = await Promise.all([
      page.bodyText(30000).catch(() => ''),
      page.collectClickable({ limit: 500 }).catch(() => ({ items: [] })),
      page.screenshot(path.join(outDir, name + '.png')).catch((error) => ({ error: String(error) })),
    ])
    evidence.steps.push({ name, body, clickable, ...extra })
    if (screenshot && screenshot.path) evidence.screenshots.push(screenshot)
    return { body, clickable }
  }
  await page.navigate(tokenUrl, { timeoutMs: 45000 })
  await page.waitForDocumentReady({ timeoutMs: 20000 })
  await new Promise((resolve) => setTimeout(resolve, 3000))
  await page.clickByText('继续', { timeoutMs: 0 })
  await new Promise((resolve) => setTimeout(resolve, 2000))
  await snap('01-base')

  // sidebar "更多" menu
  const moreButtons = page.collectClickable ? null : null
  void moreButtons
  const more = await page.evaluate(`(() => { const els=[...document.querySelectorAll('button')].filter(b => (b.textContent||'').trim()==='更多'); if(!els.length) return {hit:false}; els[0].click(); return {hit:true,count:els.length}; })()`)
  await new Promise((resolve) => setTimeout(resolve, 1500))
  await snap('02-more-menu', { more })
  // close any menu with Escape
  await page.evaluate(`document.body.click()`)
  await new Promise((resolve) => setTimeout(resolve, 500))

  // plugin manager -> memory plugin row
  await page.clickByText('插件', { timeoutMs: 0 })
  await new Promise((resolve) => setTimeout(resolve, 2500))
  const pluginsState = await snap('03-plugins')
  const memoryRow = await page.evaluate(`(() => { const els=[...document.querySelectorAll('button, [role="button"], li, div')].filter(el => (el.textContent||'').includes('记忆系统') && el.getBoundingClientRect().width>0); if(!els.length) return {hit:false}; const el=els[els.length-1]; el.click(); return {hit:true, tag:el.tagName, text:(el.textContent||'').trim().slice(0,80)}; })()`)
  await new Promise((resolve) => setTimeout(resolve, 2500))
  await snap('04-memory-plugin-detail', { memoryRow })
  evidence.network = page.networkLog ? page.networkLog().filter((entry) => /memory|client|plugin/i.test(entry.url || '')).map((entry) => entry.url).slice(-40) : []
  evidence.console = page.consoleLogs().slice(-60)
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
  appendJsonl(path.join(PATHS.LOGS, 'stage-1-explore3.jsonl'), { at: nowIso(), label, error: evidence.error || null })
  console.log(JSON.stringify({
    label,
    steps: evidence.steps.map((entry) => ({ name: entry.name, bodyHead: (entry.body || '').slice(0, 1100), clickable: (entry.clickable?.items || []).map((item) => item.text).slice(0, 50), more: entry.more, memoryRow: entry.memoryRow })),
    error: evidence.error || null,
    outDir,
  }, null, 2))
}
