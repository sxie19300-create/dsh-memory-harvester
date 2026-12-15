// Compose a profile with the public CLI (--dump-config) under the Stage 0
// isolation boundary: sanitized env + egress guard + local deny proxy.
import path from 'node:path'
import {
  DSH_EXE, DSH_CLI, PATHS, ensureDirs, sanitizedEnv, spawnWithTimeout,
  startDenyProxy, appendJsonl, nowIso, networkSnapshot, processTree,
} from '../isolation/lib.mjs'

const profile = process.argv[2]
if (!profile) {
  console.error('usage: node dump-config.mjs <profile>')
  process.exit(2)
}
ensureDirs()
const stamp = nowIso().replace(/[:.]/g, '-')
const logDir = PATHS.LOGS
const proxyLog = path.join(logDir, 'stage-1-deny-proxy.jsonl')
const guardLog = path.join(logDir, 'stage-1-netguard.jsonl')
const outFile = path.join(PATHS.EVIDENCE, `stage-1-dump-${profile}.yml`)

const proxy = await startDenyProxy(proxyLog)
const { result } = spawnWithTimeout({
  file: DSH_EXE,
  args: ['--expose-internals', DSH_CLI, profile, '--dump-config'],
  env: sanitizedEnv({ profile, proxyUrl: proxy.url, netguardLog: guardLog }),
  cwd: PATHS.WORK,
  timeoutMs: 40_000,
})
const outcome = await result
const tree = processTree(outcome.pid)
const net = networkSnapshot(tree.map((entry) => entry.ProcessId))
await proxy.close()

const fs = await import('node:fs')
fs.writeFileSync(outFile, outcome.stdout)
const lines = outcome.stdout.split('\n')
const ids = [...outcome.stdout.matchAll(/^- id:\s*(\S+)/gm)].map((m) => m[1])
const names = [...outcome.stdout.matchAll(/^\s*name:\s*'?([^'\n]+)'?\s*$/gm)].map((m) => m[1])
const memoryEntry = lines.filter((line) => line.includes('dsh-memory')).slice(0, 6)
const storeDirHits = lines.filter((line) => line.includes('memory-store')).slice(0, 4)
const external = names.filter((name) => !name.startsWith('@deepseek-ai/'))
const duplicateIds = ids.filter((id, index) => ids.indexOf(id) !== index)
const summary = {
  at: nowIso(),
  profile,
  exitCode: outcome.code,
  timedOut: outcome.timedOut,
  stderrTail: outcome.stderr.split('\n').slice(-8),
  stdoutBytes: outcome.stdout.length,
  entryCount: ids.length,
  externalBundles: external,
  duplicateIds,
  hasMemoryEntry: memoryEntry.length > 0,
  memoryEntry,
  storeDirConfigured: storeDirHits.length > 0,
  storeDirHits,
  nonLoopbackTcp: net.tcp.filter((c) => !['127.0.0.1', '::1', '0.0.0.0', '::', 'localhost'].includes(c.RemoteAddress)),
  denyProxyRecords: proxy.records.length,
  output: outFile,
}
appendJsonl(path.join(PATHS.LOGS, 'stage-1-dump-config.jsonl'), summary)
console.log(JSON.stringify(summary, null, 2))
if (outcome.code !== 0 || outcome.timedOut) process.exitCode = 1
