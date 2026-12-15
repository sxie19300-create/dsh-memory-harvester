// Stage 2B delete probe: physically delete candidate records via ctx.memory.forget
// (panel-equivalent deletion) for the anti-resurrection acceptance.
import fs from 'node:fs'

export const name = 'dme-stage2b-delete'
export const inject = ['memory']

export async function apply(ctx) {
  const out = process.env.DME_PROBE_OUT
  const specFile = process.env.DME_PROBE_SPEC_FILE
  const spec = specFile && fs.existsSync(specFile) ? JSON.parse(fs.readFileSync(specFile, 'utf8')) : { ids: [] }
  const result = { at: new Date().toISOString(), status: 'PASS', deleted: [], before: [], after: [] }
  try {
    const memory = ctx.memory
    const before = await memory.getByIds(spec.ids || [])
    result.before = before.map((record) => ({ id: record.id, scope: record.scope, content: record.content }))
    for (const id of spec.ids || []) {
      const removed = await memory.forget({ id })
      result.deleted.push({ id, removed: removed.removed, ids: removed.ids })
    }
    const after = await memory.getByIds(spec.ids || [])
    result.after = after.map((record) => ({ id: record.id }))
  } catch (error) {
    result.status = 'FAIL'
    result.error = String((error && error.stack) || error)
  }
  fs.writeFileSync(out, JSON.stringify(result, null, 2))
  console.log('[dme-stage2b-delete] status=' + result.status + ' deleted=' + result.deleted.length)
  // dsh-memory persistence is bounded write-behind: give it time to flush the
  // physical deletion before the probe host exits (test-only harness behavior).
  setTimeout(() => process.exit(result.status === 'PASS' ? 0 : 1), 1500)
}
