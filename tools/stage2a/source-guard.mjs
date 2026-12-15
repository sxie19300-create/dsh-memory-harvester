// Stage 2A source guard evidence: static scan of the harvester plugin for
// forbidden capabilities (network, model, dsh-memory writes) plus environment
// invariants (memory store untouched, production DSH_HOME untouched).
import fs from 'node:fs'
import path from 'node:path'

const SRC = '<workspace>\\codex记忆插件\\dsh-memory-harvester\\src'
const OUT = '<workspace>\\codex记忆插件\\dme-test\\evidence\\stage-2a-source-guard.json'
const files = []
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full)
    else files.push(full)
  }
}
walk(SRC)
const patterns = {
  network: /node:(http|https|net|tls|dgram)|fetch\(|WebSocket|XMLHttpRequest|axios|undici/i,
  model: /createAgent|ctx\.llm|agentLoop|followup\(|generateText|completions/i,
  memoryPlugin: /@restregular\/dsh-memory|ctx\.memory|memory_store|memory-store/i,
  sessionWrite: /sessions\.create\(|sessions\.append\(|session\.append\(|appendPluginRecord|writeFileSync\([^)]*sessions/i,
  productionHome: /C:\\Users\\<user>\\\.dsh/i,
}
const matches = []
for (const file of files) {
  const text = fs.readFileSync(file, 'utf8')
  for (const [name, pattern] of Object.entries(patterns)) {
    const lines = text.split('\n')
    lines.forEach((line, index) => {
      if (pattern.test(line)) {
        // Comments that only name the forbidden capability for documentation are allowed;
        // they are reported separately so the reviewer can see them.
        const comment = /^\s*(\/\/|\*|\/\*)/.test(line)
        matches.push({ file: path.relative(SRC, file), line: index + 1, rule: name, comment, text: line.trim().slice(0, 160) })
      }
    })
  }
}
const codeViolations = matches.filter((entry) => !entry.comment)
const commentMentions = matches.filter((entry) => entry.comment)
const memoryStore = '<workspace>\\codex记忆插件\\dme-test\\home\\memory-store'
const latestMemory = fs.existsSync(memoryStore)
  ? fs.readdirSync(memoryStore, { recursive: true })
    .map((entry) => path.join(memoryStore, entry))
    .filter((entry) => fs.existsSync(entry) && fs.statSync(entry).isFile())
    .map((entry) => fs.statSync(entry).mtimeMs)
    .sort((a, b) => b - a)[0]
  : null
const productionHome = 'C:\\Users\\<user>\\.dsh'
const productionHarvester = path.join(productionHome, 'harvester')
const evidence = {
  at: new Date().toISOString(),
  srcFiles: files.map((file) => path.relative(SRC, file)),
  matches,
  codeViolations,
  commentMentions,
  ok: codeViolations.length === 0,
  environment: {
    memoryStoreLatestMtime: latestMemory ? new Date(latestMemory).toISOString() : null,
    productionHarvesterDirExists: fs.existsSync(productionHarvester),
    productionHomeExists: fs.existsSync(productionHome),
  },
}
fs.writeFileSync(OUT, JSON.stringify(evidence, null, 2))
console.log(JSON.stringify({ ok: evidence.ok, codeViolations: codeViolations.length, commentMentions: commentMentions.map((entry) => entry.rule + ':' + entry.file + ':' + entry.line), files: files.length, environment: evidence.environment }, null, 2))
process.exitCode = evidence.ok ? 0 : 1
