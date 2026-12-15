// Stage 1 resource gate: 60s steady-state delta between the web baseline profile
// (no memory plugin) and the dme-test profile (memory plugin loaded), both idle,
// both under the egress guard. Fuse: extra RSS > 150 MiB aborts.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn, execFileSync } from 'node:child_process'
import {
  DSH_EXE, DSH_CLI, PATHS, ensureDirs, sanitizedEnv, nowIso, startDenyProxy,
  appendJsonl, processTree, networkSnapshot, writeJson, killTree,
} from '../isolation/lib.mjs'

const seconds = Number(process.argv[2] || 60)
const settleMs = Number(process.argv[3] || 12_000)
const cores = os.cpus().length
ensureDirs()

function psFetch(script) {
  const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, maxBuffer: 4 * 1024 * 1024 })
  try { return JSON.parse(out) } catch { return null }
}

function sample(pids) {
  if (!pids.length) return null
  const data = psFetch(`Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | Select-Object Id,WorkingSet64,CPU | ConvertTo-Json -Compress`)
  const list = data ? (Array.isArray(data) ? data : [data]) : []
  if (!list.length) return null
  return {
    rss: list.reduce((sum, entry) => sum + Number(entry.WorkingSet64 || 0), 0),
    cpu: list.reduce((sum, entry) => sum + Number(entry.CPU || 0), 0),
  }
}
function median(values) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

async function runProfile(profile) {
  const proxy = await startDenyProxy(path.join(PATHS.LOGS, 'stage-1-deny-proxy.jsonl'))
  const guardLog = path.join(PATHS.LOGS, 'stage-1-netguard.jsonl')
  const child = spawn(DSH_EXE, ['--expose-internals', DSH_CLI, profile, '--no-open', '--port', '0'], {
    cwd: PATHS.WORK,
    env: sanitizedEnv({ profile, proxyUrl: proxy.url, netguardLog: guardLog }),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
  let url = null
  const urlDeadline = Date.now() + 30_000
  while (!url && Date.now() < urlDeadline) {
    url = /http:\/\/127\.0\.0\.1:\d+/.exec(stdout)?.[0] || null
    if (!url) await new Promise((resolve) => setTimeout(resolve, 200))
  }
  await new Promise((resolve) => setTimeout(resolve, settleMs))
  const samples = []
  const startCpu = sample(processTree(child.pid).map((entry) => entry.ProcessId))?.cpu ?? null
  const startedAt = Date.now()
  for (let tick = 0; tick < seconds; tick++) {
    await new Promise((resolve) => setTimeout(resolve, 1000))
    const tree = processTree(child.pid)
    const pids = tree.map((entry) => entry.ProcessId)
    const at = Date.now()
    const current = sample(pids)
    if (current) samples.push({ atMs: at - startedAt, rss: current.rss, cpu: current.cpu, pids })
  }
  const net = networkSnapshot(processTree(child.pid).map((entry) => entry.ProcessId))
  const endCpu = sample(processTree(child.pid).map((entry) => entry.ProcessId))?.cpu ?? null
  const last = samples.at(-1)
  killTree(child.pid)
  await new Promise((resolve) => setTimeout(resolve, 1200))
  await proxy.close()

  const steadyWindow = samples.slice(-Math.min(45, samples.length))
  const steadyRss = median(steadyWindow.map((entry) => entry.rss))
  const elapsed = last ? last.atMs / 1000 : null
  const cpuDelta = startCpu !== null && endCpu !== null ? endCpu - startCpu : null
  const cpuPercentAllCores = cpuDelta !== null && elapsed ? (cpuDelta / elapsed) * 100 : null
  return {
    profile,
    url,
    pid: child.pid,
    sampleCount: samples.length,
    steadyRssMiB: steadyRss === null ? null : Number((steadyRss / 1048576).toFixed(2)),
    peakRssMiB: samples.length ? Number((Math.max(...samples.map((entry) => entry.rss)) / 1048576).toFixed(2)) : null,
    cpuSecondsDelta: cpuDelta === null ? null : Number(cpuDelta.toFixed(3)),
    cpuPercentAllCores: cpuPercentAllCores === null ? null : Number(cpuPercentAllCores.toFixed(3)),
    cpuPercentPerCoreNormalized: cpuPercentAllCores === null ? null : Number((cpuPercentAllCores / cores).toFixed(4)),
    nonLoopbackTcp: (net.tcp || []).filter((c) => !['127.0.0.1', '::1', '0.0.0.0', '::', 'localhost'].includes(c.RemoteAddress)),
    denyProxyRecords: proxy.records.length,
    stdoutTail: stdout.split('\n').filter(Boolean).slice(-6),
    stderrTail: stderr.split('\n').filter(Boolean).slice(-6),
    samples: samples.map((entry) => ({ atMs: entry.atMs, rssMiB: Number((entry.rss / 1048576).toFixed(2)), pids: entry.pids })),
  }
}

const baseline = await runProfile('dme-test-base')
const loaded = await runProfile('dme-test')
const idleRssDelta = loaded.steadyRssMiB !== null && baseline.steadyRssMiB !== null ? Number((loaded.steadyRssMiB - baseline.steadyRssMiB).toFixed(2)) : null
const peakRssDelta = loaded.peakRssMiB !== null && baseline.peakRssMiB !== null ? Number((loaded.peakRssMiB - baseline.peakRssMiB).toFixed(2)) : null
const cpuDelta = loaded.cpuPercentPerCoreNormalized !== null && baseline.cpuPercentPerCoreNormalized !== null
  ? Number((loaded.cpuPercentPerCoreNormalized - baseline.cpuPercentPerCoreNormalized).toFixed(4)) : null

const budgets = {
  idleRssDeltaMiB: { measured: idleRssDelta, limit: 30, pass: idleRssDelta !== null && idleRssDelta <= 30 },
  idleCpuPerCorePercentDelta: { measured: cpuDelta, limit: 0.5, pass: cpuDelta !== null && cpuDelta <= 0.5 },
  fuseExtraRssMiB: { measured: peakRssDelta, limit: 150, tripped: peakRssDelta !== null && peakRssDelta > 150 },
}
const verdict = Object.values(budgets).every((budget) => budget.pass !== false && budget.tripped !== true) ? 'PASS' : 'FAIL'
const report = {
  at: nowIso(),
  seconds,
  settleMs,
  cores,
  baseline,
  loaded,
  deltas: { idleRssDeltaMiB: idleRssDelta, peakRssDeltaMiB: peakRssDelta, cpuPerCorePercentDelta: cpuDelta },
  budgets,
  verdict,
}
writeJson(path.join(PATHS.EVIDENCE, 'stage-1-resource.json'), report)
appendJsonl(path.join(PATHS.LOGS, 'stage-1-resource.jsonl'), { at: nowIso(), verdict, deltas: report.deltas })
console.log(JSON.stringify({ verdict, deltas: report.deltas, budgets, baseline: { steadyRssMiB: baseline.steadyRssMiB, cpu: baseline.cpuPercentPerCoreNormalized, tcp: baseline.nonLoopbackTcp.length }, loaded: { steadyRssMiB: loaded.steadyRssMiB, cpu: loaded.cpuPercentPerCoreNormalized, tcp: loaded.nonLoopbackTcp.length, samples: loaded.sampleCount } }, null, 2))
