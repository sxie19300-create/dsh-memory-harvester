// Stage 2C source guard: exact-capability audit (no network, one llm.stream site,
// no forbidden memory APIs, no direct store/JSONL/panel access).
import fs from 'node:fs'
import path from 'node:path'

const ROOT = '<workspace>\\codex记忆插件\\dsh-memory-harvester'
const SRC = path.join(ROOT, 'src')
const OUT = '<workspace>\\codex记忆插件\\dme-test\\evidence\\stage-2c-source-guard.json'
const files = []
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full)
    else files.push(full)
  }
}
walk(SRC)
const findings = []
const add = (file, line, rule, text) => findings.push({ file: path.relative(SRC, file), line, rule, text: text.trim().slice(0, 160) })
for (const file of files) {
  const lines = fs.readFileSync(file, 'utf8').split('\n')
  lines.forEach((line, index) => {
    const number = index + 1
    if (/node:(http|https|net|tls|dgram)\b|require\(['"](http|https|net)['"]\)/.test(line)) add(file, number, 'network-import', line)
    if (/(^|[^.\w])fetch\s*\(|new WebSocket\s*\(|XMLHttpRequest/.test(line)) add(file, number, 'network-call', line)
    if (/\/memory\/api|memory\.store\b|MemoryStore|readRecords\(|importRecords|wipeAllRecords|createRecord|reviseRecord|moveRecords|exportAll|memory\.forget\b/.test(line)) add(file, number, 'forbidden-memory-api', line)
    if (/readFileSync\([^)]*memory-store|writeFileSync\([^)]*memory-store|\.jsonl['"`]/.test(line)) add(file, number, 'direct-jsonl', line)
    if (/ctx\.llm\s*\.\s*\w+\s*\(/.test(line)) add(file, number, 'ctx-llm-call-site', line)
  })
}
const llmSites = findings.filter((entry) => entry.rule === 'ctx-llm-call-site')
const onlyClientUsesLlm = llmSites.every((entry) => entry.file === path.join('remote', 'client.mjs'))
const writerFile = path.join(SRC, 'candidate', 'writer.mjs')
const writerText = fs.readFileSync(writerFile, 'utf8')
const writerMemoryCalls = [...writerText.matchAll(/memory\.([A-Za-z_$][\w$]*)\s*\(/g)].map((match) => match[1])
const hardViolations = findings.filter((entry) => entry.rule !== 'ctx-llm-call-site')
const result = {
  at: new Date().toISOString(),
  srcFiles: files.map((file) => path.relative(SRC, file)),
  findings,
  hardViolations,
  llmSites,
  onlyClientUsesLlm,
  writerMemoryCalls,
  writerOnlySaveAndGetByIds: writerMemoryCalls.every((name) => name === 'save' || name === 'getByIds'),
  ok: hardViolations.length === 0 && onlyClientUsesLlm && writerMemoryCalls.every((name) => name === 'save' || name === 'getByIds'),
}
fs.writeFileSync(OUT, JSON.stringify(result, null, 2))
console.log(JSON.stringify({ ok: result.ok, hardViolations: hardViolations.length, llmSites, writerMemoryCalls, writerOnlySaveAndGetByIds: result.writerOnlySaveAndGetByIds, findings: findings.length }, null, 2))
process.exitCode = result.ok ? 0 : 1
