// Stage 2A harness helpers: isolated host boot for the harvester plugin, patch
// generation, evidence collection, exact-PID cleanup. No model calls, no network.
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import {
  DSH_EXE, DSH_CLI, PATHS, ensureDirs, sanitizedEnv, nowIso, startDenyProxy,
  appendJsonl, processTree, networkSnapshot, writeJson, killTree,
} from '../isolation/lib.mjs'

export const HARVESTER = '<workspace>\\codex记忆插件\\dsh-memory-harvester'
export const PROFILE = 'dme-test-harvester'
export const PROFILE_DIR = path.join(PATHS.HOME, 'profiles', PROFILE)
export const STAGE2A_DIR = path.join(PATHS.DME_TEST, 'stage2a')
export const STATE_DIR = path.join(PATHS.HOME, 'harvester')

export function ensureStage2aDirs() {
  ensureDirs()
  for (const directory of [STAGE2A_DIR, STATE_DIR, path.join(STAGE2A_DIR, 'patches'), path.join(STAGE2A_DIR, 'logs')]) {
    fs.mkdirSync(directory, { recursive: true })
  }
  fs.mkdirSync(path.join(PATHS.EVIDENCE), { recursive: true })
}

export function syncPluginToProfile() {
  const target = path.join(PROFILE_DIR, 'node_modules', 'dsh-memory-harvester')
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.rmSync(target, { recursive: true, force: true })
  fs.cpSync(HARVESTER, target, {
    recursive: true,
    filter: (source) => !/[\\/](test|docs|tools|\.git)$/.test(source) && !/[\\/](test|docs|tools|\.git)[\\/]/.test(source),
  })
  return target
}

export function writePatch(name, lines) {
  const file = path.join(STAGE2A_DIR, 'patches', name + '.patch.yml')
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8')
  return file
}

export function harvesterConfigPatch({ mode, dbPath, evidenceFile, exitAfterRun = false, idleMs, sessionIdleMs, longTaskMs, scanLimit }) {
  const lines = ['# Stage 2A acceptance overlay (isolated dme-test-harvester profile only).', '- id: dme-harvester', '  config:']
  const push = (key, value) => lines.push(`    ${key}: ${typeof value === 'string' ? JSON.stringify(value) : value}`)
  if (mode) push('mode', mode)
  if (dbPath) push('dbPath', dbPath)
  if (evidenceFile) push('evidenceFile', evidenceFile)
  if (exitAfterRun !== undefined) push('exitAfterRun', exitAfterRun)
  if (idleMs !== undefined) push('idleMs', idleMs)
  if (sessionIdleMs !== undefined) push('sessionIdleMs', sessionIdleMs)
  if (longTaskMs !== undefined) push('longTaskMs', longTaskMs)
  if (scanLimit !== undefined) push('scanLimit', scanLimit)
  return lines
}

export function waitForFile(file, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve) => {
    const tick = () => {
      if (fs.existsSync(file)) return resolve(true)
      if (Date.now() > deadline) return resolve(false)
      setTimeout(tick, 250)
    }
    tick()
  })
}

// Boot one isolated host with the given patch overlays; returns a session handle.
export async function bootHost({ label, patches = [], envExtra = {}, keepAliveMs = 0, watchFiles = [] }) {
  ensureStage2aDirs()
  const proxy = await startDenyProxy(path.join(PATHS.LOGS, 'stage-2a-deny-proxy.jsonl'))
  const guardLog = path.join(PATHS.LOGS, 'stage-2a-netguard.jsonl')
  const args = ['--expose-internals', DSH_CLI, PROFILE]
  for (const patch of patches) args.push('--patch', patch)
  args.push('--no-open', '--port', '0')
  const child = spawn(DSH_EXE, args, {
    cwd: PATHS.WORK,
    env: sanitizedEnv({ profile: PROFILE, proxyUrl: proxy.url, netguardLog: guardLog, extra: envExtra }),
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  })
  const state = { child, stdout: '', stderr: '', proxy, guardLog, label, at: nowIso() }
  child.stdout.on('data', (chunk) => { state.stdout += chunk.toString('utf8') })
  child.stderr.on('data', (chunk) => { state.stderr += chunk.toString('utf8') })
  const deadline = Date.now() + 30_000
  while (!/http:\/\/127\.0\.0\.1:\d+/.test(state.stdout) && Date.now() < deadline && child.exitCode === null) {
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  if (keepAliveMs) await new Promise((resolve) => setTimeout(resolve, keepAliveMs))
  for (const file of watchFiles) {
    await waitForFile(file, 120_000)
  }
  return state
}

export async function finishHost(state, extra = {}) {
  const pids = processTree(state.child.pid).map((entry) => entry.ProcessId)
  const net = networkSnapshot(pids)
  killTree(state.child.pid)
  await new Promise((resolve) => setTimeout(resolve, 1200))
  await state.proxy.close()
  return {
    label: state.label,
    startedAt: state.at,
    exitCode: state.child.exitCode,
    stdoutTail: state.stdout.split('\n').filter(Boolean).slice(-12),
    stderrTail: state.stderr.split('\n').filter(Boolean).slice(-12),
    nonLoopbackTcp: (net.tcp || []).filter((c) => !['127.0.0.1', '::1', '0.0.0.0', '::', 'localhost'].includes(c.RemoteAddress)),
    denyProxyRecords: state.proxy.records.length,
    ...extra,
  }
}

export function writeEvidence(name, value) {
  const file = path.join(PATHS.EVIDENCE, name)
  writeJson(file, value)
  appendJsonl(path.join(PATHS.LOGS, 'stage-2a-runs.jsonl'), { at: nowIso(), name, ok: value && value.ok !== false })
  return file
}
