// Stage 2B memory-state probe: read the hybrid memory store through ctx.memory
// (harvest-inbox records, tags, scope stats) for acceptance evidence.
import fs from 'node:fs'

export const name = 'dme-stage2b-read-state'
export const inject = ['memory']

export async function apply(ctx) {
  const out = process.env.DME_PROBE_OUT
  const specFile = process.env.DME_PROBE_SPEC_FILE
  const spec = specFile && fs.existsSync(specFile) ? JSON.parse(fs.readFileSync(specFile, 'utf8')) : {}
  const result = { at: new Date().toISOString(), status: 'PASS', ids: spec.ids || [], records: [], scopes: {}, lists: {} }
  try {
    const memory = ctx.memory
    const inbox = await memory.list({ scope: 'custom:harvest-inbox', limit: 100 })
    result.records = inbox.map((record) => ({ id: record.id, scope: record.scope, kind: record.kind, tags: record.tags, content: record.content, importance: record.importance, source: record.source }))
    if (spec.ids && spec.ids.length) {
      const found = await memory.getByIds(spec.ids)
      result.getByIds = found.map((record) => ({ id: record.id, scope: record.scope, content: record.content }))
    }
    try {
      result.scopeStats = memory.scopeStats ? await memory.scopeStats() : null
    } catch (error) {
      result.scopeStatsError = String(error && error.message)
    }
    for (const scope of ['global', 'all']) {
      try {
        const listed = await memory.list({ scope, limit: 100 })
        result.lists[scope] = { count: listed.length, records: listed.map((record) => ({ id: record.id, scope: record.scope, kind: record.kind, tags: record.tags })) }
      } catch (error) {
        result.lists[scope] = { error: String(error && error.message) }
      }
    }
  } catch (error) {
    result.status = 'FAIL'
    result.error = String((error && error.stack) || error)
  }
  fs.writeFileSync(out, JSON.stringify(result, null, 2))
  console.log('[dme-stage2b-read-state] status=' + result.status + ' inboxRecords=' + result.records.length)
  setTimeout(() => process.exit(result.status === 'PASS' ? 0 : 1), 100)
}
