// Stage 1: add the isolated workspace through the web UI and open a session so
// the "记忆范围" (memory permissions) composer button can be verified.
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import {
  DSH_EXE, DSH_CLI, PATHS, HARVESTER, ensureDirs, sanitizedEnv, nowIso, startDenyProxy,
  appendJsonl, processTree, networkSnapshot, writeJson, killTree,
} from '../isolation/lib.mjs'
import { launchAndConnect, ensureDir, BROWSER_TMP } from '../browser/cdp.mjs'

const label = process.argv.includes('--label') ? process.argv[process.argv.indexOf('--label') + 1] : 'session'
const workspace = process.argv.includes('--workspace') ? process.argv[process.argv.indexOf('--workspace') + 1] : PATHS.WORK
const outDir = ensureDir(path.join(BROWSER_TMP, 'stage1-session-' + label))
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

const evidence = { at: nowIso(), label, workspace, url: tokenUrl, steps: [], screenshots: [] }
let chrome = null
try {
  chrome = await launchAndConnect({ proxyPort: proxy.port, width: 1440, height: 900, logPath: path.join(outDir, 'chrome.log') })
  const page = await chrome.connection.attachPage()
  const snap = async (name) => {
    const [body, screenshot] = await Promise.all([
      page.bodyText(40000).catch(() => ''),
      page.screenshot(path.join(outDir, name + '.png')).catch((error) => ({ error: String(error) })),
    ])
    evidence.steps.push({ name, body })
    if (screenshot && screenshot.path) evidence.screenshots.push(screenshot)
    return body
  }
  await page.navigate(tokenUrl, { timeoutMs: 45000 })
  await page.waitForDocumentReady({ timeoutMs: 20000 })
  await new Promise((resolve) => setTimeout(resolve, 3500))
  await page.clickByText('继续', { timeoutMs: 0 })
  await new Promise((resolve) => setTimeout(resolve, 2000))
  await snap('01-base')

  // 1) open the add-workspace dialog and dump its fields/buttons
  const addClick = await page.clickByText('添加工作区', { timeoutMs: 0 })
  await new Promise((resolve) => setTimeout(resolve, 2000))
  const dialogBody = await snap('02-add-workspace-dialog')
  evidence.addWorkspaceDialog = dialogBody.slice(-1800)
  evidence.dialogFields = await page.evaluate(`(() => {
    const out = [];
    for (const el of document.querySelectorAll('input, textarea, button')) {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      out.push({ tag: el.tagName, type: el.getAttribute('type'), placeholder: el.getAttribute('placeholder'), text: (el.textContent || '').trim().slice(0, 30), aria: el.getAttribute('aria-label') });
    }
    return out.slice(0, 60);
  })()`)

  // 2) try to fill a path input (if any) and confirm
  const filled = await page.evaluate(`(() => {
    const inputs = [...document.querySelectorAll('input[type="text"], input:not([type]), textarea')].filter(el => el.getBoundingClientRect().width > 0);
    if (!inputs.length) return { filled: false, reason: 'no text input' };
    const target = inputs[0];
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(target, ${JSON.stringify(workspace)});
    target.dispatchEvent(new Event('input', { bubbles: true }));
    return { filled: true, placeholder: target.getAttribute('placeholder'), value: target.value };
  })()`)
  evidence.filled = filled
  await new Promise((resolve) => setTimeout(resolve, 800))
  const confirmClick = await page.clickByText('添加', { timeoutMs: 0 })
  if (!confirmClick.hit) await page.clickByText('确定', { timeoutMs: 0 })
  await new Promise((resolve) => setTimeout(resolve, 2500))
  await snap('03-after-workspace-confirm')

  // 3) create a new session, send one prompt (mock model), then inspect composer buttons
  await page.clickByText('新会话', { timeoutMs: 0 })
  await new Promise((resolve) => setTimeout(resolve, 2000))
  await snap('04-after-new-session')
  const typed = await page.evaluate(`(() => {
    const area = [...document.querySelectorAll('[contenteditable="true"], textarea')].filter(el => el.getBoundingClientRect().width > 0).pop();
    if (!area) return { typed: false, reason: 'no composer' };
    area.focus();
    return { typed: true, tag: area.tagName, editable: area.getAttribute('contenteditable') };
  })()`)
  evidence.typed = typed
  if (typed.typed) {
    // insert text through CDP so rich editors update correctly
    try { await page.send('Input.insertText', { text: '记录：本次验收使用本地 mock provider。' }) } catch { /* fallback below */ }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  const sendClick = await page.clickByText('发送消息', { timeoutMs: 0 })
  await new Promise((resolve) => setTimeout(resolve, 6000))
  const sessionBody = await snap('05-after-send')
  evidence.sendClick = sendClick
  evidence.memoryPermissionButton = await page.evaluate(`(() => {
    const out = [];
    for (const el of document.querySelectorAll('button, [role="button"]')) {
      const text = (el.textContent || '').trim();
      const aria = el.getAttribute('aria-label') || '';
      const title = el.getAttribute('title') || '';
      if (/记忆/.test(text) || /记忆/.test(aria) || /记忆/.test(title)) {
        const r = el.getBoundingClientRect();
        out.push({ text: text.slice(0, 40), aria, title, w: Math.round(r.width), h: Math.round(r.height) });
      }
    }
    return out;
  })()`)
  const perm = evidence.memoryPermissionButton.find((entry) => /记忆权限/.test(entry.title) || /记忆权限/.test(entry.text) || /记忆权限/.test(entry.aria))
  if (perm) {
    const clickPerm = await page.evaluate(`(() => {
      const el = [...document.querySelectorAll('button, [role="button"]')].find(el => {
        const text = (el.textContent||'').trim(); const title = el.getAttribute('title')||''; const aria = el.getAttribute('aria-label')||'';
        return /记忆权限/.test(text) || /记忆权限/.test(title) || /记忆权限/.test(aria);
      });
      if (!el) return { hit: false };
      el.click(); return { hit: true };
    })()`)
    evidence.clickPerm = clickPerm
    await new Promise((resolve) => setTimeout(resolve, 1800))
    const popupBody = await snap('06-memory-permissions-popup')
    evidence.permissionsPopup = popupBody.slice(-2600)
  }
  evidence.console = page.consoleLogs().slice(-60)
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
  appendJsonl(path.join(PATHS.LOGS, 'stage-1-session.jsonl'), { at: nowIso(), label, perm: Boolean(evidence.permissionsPopup), error: evidence.error || null })
  console.log(JSON.stringify({
    label,
    addWorkspaceDialog: evidence.addWorkspaceDialog,
    dialogFields: evidence.dialogFields,
    filled: evidence.filled,
    memoryPermissionButton: evidence.memoryPermissionButton,
    clickPerm: evidence.clickPerm,
    permissionsPopup: evidence.permissionsPopup,
    afterSendTail: (evidence.steps.find((entry) => entry.name === '05-after-send')?.body || '').slice(-1200),
    mockRequests: evidence.mockRequests,
    egress: { nonLoopback: evidence.nonLoopbackTcp.length, denyProxy: evidence.denyProxyRecords.length },
    error: evidence.error || null,
    out: path.join(PATHS.EVIDENCE, `stage-1-${label}.json`),
  }, null, 2))
}
