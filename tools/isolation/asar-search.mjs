// Bounded documentation search inside the installed DSH archive (read-only).
// Runs under `ELECTRON_RUN_AS_NODE=1 "DeepSeek Harness.exe"` so ASAR reads work.
// Only Markdown files (docs + package READMEs) are scanned; no source files.
import fs from 'node:fs'
import path from 'node:path'

const root = process.argv[2]
const keywords = process.argv.slice(3).filter(Boolean)
if (!root || keywords.length === 0) {
  console.error('usage: asar-search.mjs <root> <keyword...>')
  process.exit(2)
}
const MAX_BYTES = 1024 * 1024
const hits = []
let scanned = 0
const walk = (dir, depth) => {
  if (depth > 8) return
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'lib' || entry.name === 'src' || entry.name === 'dist') continue
      walk(full, depth + 1)
      continue
    }
    if (!/\.md$/i.test(entry.name)) continue
    let stat
    try { stat = fs.statSync(full) } catch { continue }
    if (stat.size > MAX_BYTES) continue
    scanned++
    let text
    try { text = fs.readFileSync(full, 'utf8') } catch { continue }
    const lines = text.split('\n')
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      for (const keyword of keywords) {
        if (line.includes(keyword)) {
          hits.push({ file: full, line: i + 1, keyword, text: line.trim().slice(0, 220) })
        }
      }
    }
  }
}
walk(root, 0)
console.log(JSON.stringify({ scannedMarkdown: scanned, hitCount: hits.length, hits: hits.slice(0, 200) }, null, 2))
