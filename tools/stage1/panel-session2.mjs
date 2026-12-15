// Stage 1: open an existing isolated session from the sidebar so the composer's
// "记忆范围" (memory permissions) button can be verified.
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import {
  DSH_EXE, DSH_CLI, PATHS, HARVESTER, ensureDirs, sanitizedEnv, nowIso, startDenyProxy,
  appendJsonl, processTree, networkSnapshot, writeJson, killTree,
} from '../isolation/lib.mjs'
import { launchAndConnect, ensureDir, BROWSER_TMP } from '../browser/cdp.mjs'

const label = process.argv.includes('--label') ? process.argv[process.argv.indexOf('--label') + 1] : 'session2'
const outDir = ensureDir(path.join(BROWSER_TMP, 'stage1-session-' + label))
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
let chrome = null
try {
  chrome = await launchAndConnect({ proxyPort: proxy.port, width: 1440, height: 900, logPath: path.join(outDir, 'chrome.log') })
  const page = await chrome.connection.attachPage()
  const snap = async (name) => {
    const [body, screenshot, sessions] = await Promise.all([
      page.bodyText(40000).catch(() => ''),
      page.screenshot(path.join(outDir, name + '.png')).catch((error) => ({ error: String(error) })),
      page.evaluate(`(() => {
        const out = [];
        for (const el of document.querySelectorAll('button, [role="button"], a, [role="treeitem"], [role="option"]')) {
          const text = (el.textContent || '').trim();
          if (!text || text.length > 60) continue;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          out.push({ tag: el.tagName, text, aria: el.getAttribute('aria-label'), slot: el.closest('[data-slot]')?.getAttribute('data-slot') || null, x: Math.round(r.x), y: Math.round(r.y) });
        }
        return out;
      })()`).catch(() => []),
    ])
    evidence.steps.push({ name, body, sessions })
    if (screenshot && screenshot.path) evidence.screenshots.push(screenshot)
    return { body, sessions }
  }
  await page.navigate(tokenUrl, { timeoutMs: 45000 })
  await page.waitForDocumentReady({ timeoutMs: 20000 })
  await new Promise((resolve) => setTimeout(resolve, 3500))
  await page.clickByText('继续', { timeoutMs: 0 })
  await new Promise((resolve) => setTimeout(resolve, 2500))
  const base = await snap('01-base')
  evidence.sessionCandidates = base.sessions.filter((entry) => /session-|会话|未分组/.test(entry.text) || /会话|session/i.test(entry.aria || ''))

  // click the 未分组 group to expand
  const groupClick = await page.clickByText('未分组', { timeoutMs: 0 })
  await new Promise((resolve) => setTimeout(resolve, 1500))
  await page.clickByText('展开其余 3 个会话', { timeoutMs: 0 })
  await new Promise((resolve) => setTimeout(resolve, 1500))
  const grouped = await snap('02-group-expanded')
  evidence.groupClick = groupClick
  evidence.sessionCandidatesAfter = grouped.sessions.filter((entry) => entry.slot === 'sidebar.workspaces' || /session-|会话/.test(entry.text))

  // click the first real session row inside the sidebar session list
  const rows = grouped.sessions.filter((entry) => entry.slot === 'sidebar.workspaces' && !/展开|收起|未分组|新会话|更多/.test(entry.text))
  evidence.sessionRows = rows
  const sessionText = rows[0]?.text || null
  evidence.sessionText = sessionText
  if (sessionText) {
    const rowRect = await page.evaluate(`(() => {
      const rows = [...document.querySelectorAll('[data-slot="sidebar.workspaces"] div')].filter(el => /今天需要发布|DME mock|记住：/.test(el.textContent || ''));
      if (!rows.length) return null;
      const target = rows.find(el => { const r = el.getBoundingClientRect(); return r.height > 20 && r.height < 60; }) || rows[0];
      const r = target.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: (target.textContent || '').trim().slice(0, 50) };
    })()`)
    evidence.openSession = rowRect
    if (rowRect) {
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rowRect.x, y: rowRect.y, button: 'left', clickCount: 1 })
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rowRect.x, y: rowRect.y, button: 'left', clickCount: 1 })
    }
    await new Promise((resolve) => setTimeout(resolve, 4000))
    const sessionState = await snap('03-session-open')
    evidence.permButtons = sessionState.sessions.filter((entry) => /记忆权限|记忆范围/.test(entry.text + (entry.aria || '') + (entry.slot || '')))
    evidence.composerRightSlot = await page.evaluate(`(() => { const el = document.querySelector('[data-slot="conversation.input.right"]'); return el ? el.outerHTML.slice(0, 1800) : null; })()`)
    if (evidence.permButtons.length) {
      await page.evaluate(`(() => { const el=[...document.querySelectorAll('button,[role="button"]')].find(el => /记忆权限/.test((el.textContent||'')+(el.getAttribute('aria-label')||'')+(el.getAttribute('title')||''))); if (el) { el.click(); return true; } return false; })()`)
      await new Promise((resolve) => setTimeout(resolve, 1800))
      const popup = await snap('04-permissions-popup')
      evidence.permissionsPopup = popup.body.slice(-3000)
    }
  }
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
  writeJson(path.join(PATHS.EVIDENCE, `stage-1-${label}.json`), evidence)
  appendJsonl(path.join(PATHS.LOGS, 'stage-1-session2.jsonl'), { at: nowIso(), label, sessionText: evidence.sessionText || null, perm: Boolean(evidence.permissionsPopup), error: evidence.error || null })
  console.log(JSON.stringify({
    label,
    sessionCandidates: (evidence.sessionCandidates || []).slice(0, 20),
    sessionCandidatesAfter: (evidence.sessionCandidatesAfter || []).slice(0, 30),
    sessionText: evidence.sessionText,
    openSession: evidence.openSession,
    permButtons: evidence.permButtons,
    permissionsPopup: evidence.permissionsPopup,
    egress: { nonLoopback: evidence.nonLoopbackTcp.length, denyProxy: evidence.denyProxyRecords.length },
    error: evidence.error || null,
    out: path.join(PATHS.EVIDENCE, `stage-1-${label}.json`),
  }, null, 2))
}
