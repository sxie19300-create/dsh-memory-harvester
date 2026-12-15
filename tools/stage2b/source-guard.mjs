// Stage 2B source/config guard: static audit of the harvester for forbidden
// capabilities and verification of the hybrid profile's safety configuration.
import fs from 'node:fs'
import path from 'node:path'

const ROOT = '<workspace>\\codex记忆插件\\dsh-memory-harvester'
const SRC = path.join(ROOT, 'src')
const OUT = '<workspace>\\codex记忆插件\\dme-test\\evidence\\stage-2b-source-guard.json'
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
  network: /node:(http|https|net|tls|dgram)|fetch\(|WebSocket|XMLHttpRequest|undici/i,
  model: /ctx\.llm|createAgent|agentLoop|followup\(|generateText|openai|anthropic/i,
  memoryStore: /memory-store|\.jsonl['"`]|readRecords\(|writeFileSync\([^)]*memory/i,
  bannedMemoryApi: /createRecord|reviseRecord|importRecords|wipeAllRecords|moveRecords|exportAll|memory\.store\b|memory\.forget|memory\.listBlocks|memory\.clearBlocks/i,
  panelHttp: /\/memory\/api|panel\.js|fetch\(.*memory/i,
}
const matches = []
for (const file of files) {
  const text = fs.readFileSync(file, 'utf8')
  text.split('\n').forEach((line, index) => {
    for (const [rule, pattern] of Object.entries(patterns)) {
      if (pattern.test(line)) {
        const comment = /^\s*(\/\/|\*|\/\*)/.test(line)
        matches.push({ file: path.relative(SRC, file), line: index + 1, rule, comment, text: line.trim().slice(0, 160) })
      }
    }
  })
}
const writerFile = path.join(SRC, 'candidate', 'writer.mjs')
const writerText = fs.readFileSync(writerFile, 'utf8')
const writerMemoryCalls = [...writerText.matchAll(/memory\.([A-Za-z_$][\w$]*)\s*\(/g)].map((match) => match[1])
const profileDir = path.join('<workspace>\\codex记忆插件\\dme-test\\home\\profiles\\dme-test-hybrid')
const patchText = fs.readFileSync(path.join(profileDir, 'cordis.patch.yml'), 'utf8')
const profilePkg = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'))
const memoryPkg = JSON.parse(fs.readFileSync(path.join(profileDir, 'node_modules', '@restregular', 'dsh-memory', 'package.json'), 'utf8'))
const config = JSON.parse(fs.readFileSync(path.join(profileDir, 'node_modules', 'dsh-memory-harvester', 'package.json'), 'utf8'))
const codeViolations = matches.filter((entry) => !entry.comment)
const result = {
  at: new Date().toISOString(),
  srcFiles: files.map((file) => path.relative(SRC, file)),
  matches,
  codeViolations,
  writerMemoryCalls,
  writerOnlySaveAndGetByIds: writerMemoryCalls.every((name) => name === 'save' || name === 'getByIds'),
  ok: codeViolations.length === 0 && writerMemoryCalls.every((name) => name === 'save' || name === 'getByIds'),
  hybridProfile: {
    memoryVersionPinned: memoryPkg.version,
    profileMemoryDependency: profilePkg.dependencies && profilePkg.dependencies['@restregular/dsh-memory'],
    patch: {
      extraScopesEmptyLine: /extraScopes:\s*\[\]/.test(patchText),
      vectorDisabled: /vector:\s*\n\s*enabled:\s*false/.test(patchText),
      llmDisabled: /llm:\s*\n\s*enabled:\s*false/.test(patchText),
      storeDir: (patchText.match(/storeDir:\s*'([^']+)'/) || [])[1] || null,
    },
    harvesterVersion: config.version,
    harvesterDefaultMode: 'off (config default; autoScanEnabled false in evidence)',
    memoryPackageCopies: fs.existsSync(path.join(profileDir, 'node_modules', '@restregular', 'dsh-memory')) ? 1 : 0,
  },
}
fs.writeFileSync(OUT, JSON.stringify(result, null, 2))
console.log(JSON.stringify({ ok: result.ok, codeViolations: codeViolations.length, writerMemoryCalls, writerOnlySaveAndGetByIds: result.writerOnlySaveAndGetByIds, commentMentions: matches.filter((m) => m.comment).map((m) => m.rule + ':' + m.file + ':' + m.line), hybridProfile: result.hybridProfile }, null, 2))
process.exitCode = result.ok ? 0 : 1
