// Stage 2B harness helpers for the hybrid profile (dsh-memory@0.60.2 + harvester).
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import {
  DSH_EXE, DSH_CLI, PATHS, ensureDirs, sanitizedEnv, nowIso, startDenyProxy,
  appendJsonl, processTree, networkSnapshot, writeJson, killTree,
} from '../isolation/lib.mjs'

export const HARVESTER = '<workspace>\\codex记忆插件\\dsh-memory-harvester'
export const PROFILE = 'dme-test-hybrid'
export const PROFILE_DIR = path.join(PATHS.HOME, 'profiles', PROFILE)
export const STAGE2B_DIR = path.join(PATHS.DME_TEST, 'stage2b')
export const STATE_DIR = path.join(PATHS.HOME, 'harvester', 'stage2b')

export function ensureStage2bDirs() {
  ensureDirs()
  for (const directory of [STAGE2B_DIR, STATE_DIR, path.join(STAGE2B_DIR, 'patches'), path.join(STAGE2B_DIR, 'logs'), path.join(STAGE2B_DIR, 'specs')]) {
    fs.mkdirSync(directory, { recursive: true })
  }
  fs.mkdirSync(path.join(PATHS.EVIDENCE), { recursive: true })
}

export function syncHarvesterToProfile() {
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
  const file = path.join(STAGE2B_DIR, 'patches', name + '.patch.yml')
  fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8')
  return file
}

export function harvesterConfigLines({ mode = 'harvest-once', dbPath, evidenceFile, exitAfterRun = true, extractorVersion, maxCandidatesPerScan, scanLimit, sessionIdleMs, idleMs, faultAfterPrepared, faultAfterWrite }) {
  const lines = ['- id: dme-harvester', '  config:']
  const push = (key, value) => lines.push(`    ${key}: ${typeof value === 'string' ? JSON.stringify(value) : value}`)
  push('mode', mode)
  if (dbPath) push('dbPath', dbPath)
  if (evidenceFile) push('evidenceFile', evidenceFile)
  if (exitAfterRun !== undefined) push('exitAfterRun', exitAfterRun)
  if (extractorVersion) push('extractorVersion', extractorVersion)
  if (maxCandidatesPerScan !== undefined) push('maxCandidatesPerScan', maxCandidatesPerScan)
  if (scanLimit !== undefined) push('scanLimit', scanLimit)
  if (sessionIdleMs !== undefined) push('sessionIdleMs', sessionIdleMs)
  if (idleMs !== undefined) push('idleMs', idleMs)
  if (faultAfterPrepared !== undefined) push('faultAfterPrepared', faultAfterPrepared)
  if (faultAfterWrite !== undefined) push('faultAfterWrite', faultAfterWrite)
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

export async function bootHybrid({ label, patches = [], envExtra = {}, waitFiles = [], waitExitMs = 0 }) {
  ensureStage2bDirs()
  const proxy = await startDenyProxy(path.join(PATHS.LOGS, 'stage-2b-deny-proxy.jsonl'))
  const guardLog = path.join(PATHS.LOGS, 'stage-2b-netguard.jsonl')
  const args = ['--expose-internals', DSH_CLI, PROFILE]
  for (const patch of patches) args.push('--patch', patch)
  args.push('--no-open', '--port', '0')
  const child = spawn(DSH_EXE, args, {
    cwd: PATHS.WORK,
    env: sanitizedEnv({ profile: PROFILE, proxyUrl: proxy.url, netguardLog: guardLog, extra: envExtra }),
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  })
  const state = { child, stdout: '', stderr: '', proxy, label, at: nowIso() }
  child.stdout.on('data', (chunk) => { state.stdout += chunk.toString('utf8') })
  child.stderr.on('data', (chunk) => { state.stderr += chunk.toString('utf8') })
  if (waitFiles.length) {
    await waitForFile(waitFiles[0], 120_000)
  } else if (waitExitMs) {
    const deadline = Date.now() + waitExitMs
    while (child.exitCode === null && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 200))
  } else {
    const deadline = Date.now() + 30_000
    while (!/http:\/\/127\.0\.0\.1:\d+/.test(state.stdout) && Date.now() < deadline && child.exitCode === null) {
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  }
  return state
}

export async function finishHybrid(state, extra = {}) {
  const pids = processTree(state.child.pid).map((entry) => entry.ProcessId)
  const net = networkSnapshot(pids)
  if (state.child.exitCode === null) killTree(state.child.pid)
  await new Promise((resolve) => setTimeout(resolve, 1200))
  await state.proxy.close()
  return {
    label: state.label,
    startedAt: state.at,
    exitCode: state.child.exitCode,
    stdoutTail: state.stdout.split('\n').filter(Boolean).slice(-14),
    stderrTail: state.stderr.split('\n').filter(Boolean).slice(-14),
    nonLoopbackTcp: (net.tcp || []).filter((c) => !['127.0.0.1', '::1', '0.0.0.0', '::', 'localhost'].includes(c.RemoteAddress)),
    denyProxyRecords: state.proxy.records.length,
    ...extra,
  }
}

export function writeEvidence(name, value) {
  const file = path.join(PATHS.EVIDENCE, name)
  writeJson(file, value)
  appendJsonl(path.join(PATHS.LOGS, 'stage-2b-runs.jsonl'), { at: nowIso(), name, ok: value && value.ok !== false })
  return file
}

export function writeSpec(name, value) {
  const file = path.join(STAGE2B_DIR, 'specs', name + '.json')
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8')
  return file
}
