// Stage 1 panel exploration: open the isolated dsh web UI, dismiss the welcome
// screen, and dump the rendered shell (slots, clickable entries, network) so the
// memory panel entry can be located without guessing.
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import {
  DSH_EXE, DSH_CLI, PATHS, ensureDirs, sanitizedEnv, nowIso, startDenyProxy,
  appendJsonl, processTree, networkSnapshot, writeJson, killTree,
} from '../isolation/lib.mjs'
import { launchAndConnect, ensureDir, BROWSER_TMP } from '../browser/cdp.mjs'

const label = process.argv.includes('--label') ? process.argv[process.argv.indexOf('--label') + 1] : 'explore'
const outDir = ensureDir(path.join(BROWSER_TMP, 'stage1-explore-' + label))
ensureDirs()

const proxy = await startDenyProxy(path.join(PATHS.LOGS, 'stage-1-deny-proxy.jsonl'))
const guardLog = path.join(PATHS.LOGS, 'stage-1-netguard.jsonl')
const host = spawn(DSH_EXE, ['--expose-internals', DSH_CLI, 'dme-test', '--no-open', '--port', '0'], {
  cwd: PATHS.WORK,
  env: sanitizedEnv({ profile: 'dme-test', proxyUrl: proxy.url, netguardLog: guardLog }),
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
})
let hostOut = ''
host.stdout.on('data', (chunk) => { hostOut += chunk.toString('utf8') })
let tokenUrl = null
const deadline = Date.now() + 30_000
while (!tokenUrl && Date.now() < deadline) {
  tokenUrl = /http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+/.exec(hostOut)?.[0] || null
  if (!tokenUrl) await new Promise((resolve) => setTimeout(resolve, 200))
}
if (!tokenUrl) {
  killTree(host.pid)
  await proxy.close()
  console.error('host did not start: ' + hostOut)
  process.exit(3)
}

const evidence = { at: nowIso(), label, url: tokenUrl, steps: [], screenshots: [] }
let chrome = null
try {
  chrome = await launchAndConnect({ proxyPort: proxy.port, width: 1440, height: 900, logPath: path.join(outDir, 'chrome.log') })
  const page = await chrome.connection.attachPage()
  const snap = async (name) => {
    const [title, body, clickable, screenshot, slots] = await Promise.all([
      page.title().catch(() => ''),
      page.bodyText(20000).catch(() => ''),
      page.collectClickable({ limit: 500 }).catch(() => ({ items: [] })),
      page.screenshot(path.join(outDir, name + '.png')).catch((error) => ({ error: String(error) })),
      page.evaluate(`(() => {
        const slots = [];
        for (const el of document.querySelectorAll('[data-slot]')) slots.push(el.getAttribute('data-slot'));
        return [...new Set(slots)].sort();
      })()`).catch(() => []),
    ])
    evidence.steps.push({ name, title, body, clickable, slots })
    if (screenshot && screenshot.path) evidence.screenshots.push(screenshot)
    return { title, body, clickable, slots }
  }
  await page.navigate(tokenUrl, { timeoutMs: 45000 })
  await page.waitForDocumentReady({ timeoutMs: 20000 })
  await new Promise((resolve) => setTimeout(resolve, 3000))
  const initial = await snap('01-initial')
  // dismiss the preview welcome
  const clickedContinue = await page.clickByText('继续', { timeoutMs: 0 })
  await new Promise((resolve) => setTimeout(resolve, 2500))
  const afterContinue = await snap('02-after-continue')
  // open the plugin manager panel to see whether plugin list includes the memory plugin
  const clickedPlugins = await page.clickByText('插件', { timeoutMs: 0 })
  await new Promise((resolve) => setTimeout(resolve, 2500))
  const afterPlugins = await snap('03-plugins')
  evidence.network = page.networkLog ? page.networkLog().filter((entry) => /memory|client|plugin/i.test(entry.url || '')) .slice(-80) : []
  evidence.console = page.consoleLogs().slice(-80)
  evidence.initialText = initial.body.slice(0, 2000)
  evidence.afterContinueText = afterContinue.body.slice(0, 2000)
  evidence.afterPluginsText = afterPlugins.body.slice(0, 4000)
  evidence.slotUnion = [...new Set([...(initial.slots || []), ...(afterContinue.slots || []), ...(afterPlugins.slots || [])])]
  evidence.clicked = { continue: clickedContinue, plugins: clickedPlugins }
} catch (error) {
  evidence.error = String((error && error.stack) || error)
} finally {
  if (chrome) {
    try { await chrome.close({ removeProfile: false }) } catch (error) { evidence.chromeCloseError = String(error) }
  }
  const net = networkSnapshot(processTree(host.pid).map((entry) => entry.ProcessId))
  evidence.nonLoopbackTcp = (net.tcp || []).filter((c) => !['127.0.0.1', '::1', '0.0.0.0', '::', 'localhost'].includes(c.RemoteAddress))
  evidence.denyProxyRecords = proxy.records
  killTree(host.pid)
  await new Promise((resolve) => setTimeout(resolve, 1200))
  await proxy.close()
  writeJson(path.join(PATHS.EVIDENCE, `stage-1-explore-${label}.json`), evidence)
  appendJsonl(path.join(PATHS.LOGS, 'stage-1-explore.jsonl'), { at: nowIso(), label, steps: evidence.steps.length, error: evidence.error || null })
  console.log(JSON.stringify({
    label,
    clicked: evidence.clicked,
    slotUnion: evidence.slotUnion,
    initialText: evidence.initialText?.slice(0, 600),
    afterContinueText: evidence.afterContinueText?.slice(0, 1200),
    afterPluginsText: evidence.afterPluginsText?.slice(0, 2000),
    memoryNetwork: (evidence.network || []).map((entry) => entry.url).slice(0, 30),
    console: evidence.console,
    error: evidence.error || null,
    outDir,
    screenshots: evidence.screenshots.map((shot) => shot.path),
  }, null, 2))
}
