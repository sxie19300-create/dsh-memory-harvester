// Stage 1: boot the isolated profile with the introspection probe overlay,
// wait for the probe to dump ctx.memory's runtime surface, then stop exactly
// this test host's PID tree. Zero egress (guard + local deny proxy).
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import {
  DSH_EXE, DSH_CLI, PATHS, HARVESTER, ensureDirs, sanitizedEnv, nowIso,
  startDenyProxy, appendJsonl, processTree, networkSnapshot, writeJson, killTree,
} from '../isolation/lib.mjs'

const profile = process.argv[2] || 'dme-test'
const probePatch = path.join(HARVESTER, 'tools', 'stage1', 'probes', 'probe.patch.yml')
const probeOut = path.join(PATHS.EVIDENCE, 'stage-1-memory-api.json')
ensureDirs()
for (const file of [probeOut]) {
  try { fs.rmSync(file, { force: true }) } catch { /* best effort */ }
}

const proxy = await startDenyProxy(path.join(PATHS.LOGS, 'stage-1-deny-proxy.jsonl'))
const guardLog = path.join(PATHS.LOGS, 'stage-1-netguard.jsonl')
const child = spawn(DSH_EXE, ['--expose-internals', DSH_CLI, profile, '--patch', probePatch, '--no-open', '--port', '0'], {
  cwd: PATHS.WORK,
  env: sanitizedEnv({ profile, proxyUrl: proxy.url, netguardLog: guardLog, extra: { DME_PROBE_OUT: probeOut } }),
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
})
let stdout = ''
let stderr = ''
child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })

const deadline = Date.now() + 30_000
let exited = false
child.on('exit', () => { exited = true })
while (!fs.existsSync(probeOut) && !exited && Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 200))
}
await new Promise((resolve) => setTimeout(resolve, 500))
const tree = processTree(child.pid)
const net = networkSnapshot(tree.map((entry) => entry.ProcessId))
if (!exited) killTree(child.pid)
await new Promise((resolve) => setTimeout(resolve, 1000))
await proxy.close()

const probe = fs.existsSync(probeOut) ? JSON.parse(fs.readFileSync(probeOut, 'utf8')) : null
const summary = {
  at: nowIso(),
  profile,
  pid: child.pid,
  probeWritten: Boolean(probe),
  probe,
  stdoutTail: stdout.split('\n').filter(Boolean).slice(-10),
  stderrTail: stderr.split('\n').filter(Boolean).slice(-10),
  nonLoopbackTcp: (net.tcp || []).filter((c) => !['127.0.0.1', '::1', '0.0.0.0', '::', 'localhost'].includes(c.RemoteAddress)),
  denyProxyRecords: proxy.records,
}
writeJson(path.join(PATHS.EVIDENCE, 'stage-1-introspect.json'), summary)
appendJsonl(path.join(PATHS.LOGS, 'stage-1-introspect.jsonl'), { at: nowIso(), written: summary.probeWritten, pid: child.pid })
console.log(JSON.stringify(summary, null, 2))
