// Stage 2B probe: verify the public ctx.memory write/read/delete path used by
// CandidateWriter (save -> getByIds -> forget) inside the isolated hybrid profile.
import fs from 'node:fs'

export const name = 'dme-stage2b-memory-write-probe'
export const inject = ['memory']

const CANDIDATE_SCOPE = 'custom:harvest-inbox'
const CANDIDATE_TAGS = ['harvested', 'pending-review']

export async function apply(ctx) {
  const out = process.env.DME_PROBE_OUT
  const result = { at: new Date().toISOString(), status: 'PASS', steps: [], errors: [] }
  const memory = ctx.memory
  result.service = { type: typeof memory, hasSave: typeof memory.save, hasGetByIds: typeof memory.getByIds, hasForget: typeof memory.forget, hasList: typeof memory.list }

  try {
    const record = await memory.save({
      content: 'DME2B-PROBE 候选写入探针：使用隔离 profile 验证 CandidateWriter 的 save 路径。',
      scope: CANDIDATE_SCOPE,
      kind: 'note',
      tags: CANDIDATE_TAGS,
      importance: 0.5,
    })
    result.steps.push({ step: 'save', id: record.id, scope: record.scope, kind: record.kind, tags: record.tags, source: record.source })
    const found = await memory.getByIds([record.id])
    result.steps.push({ step: 'getByIds', count: found.length, ids: found.map((entry) => entry.id), tags: found.map((entry) => entry.tags) })
    const byPrefix = await memory.getByIds([record.id.slice(0, 8)])
    result.steps.push({ step: 'getByIdsPrefix', count: byPrefix.length })
    const listed = await memory.list({ scope: CANDIDATE_SCOPE, limit: 20 })
    result.steps.push({ step: 'list', count: listed.length, ids: listed.map((entry) => entry.id) })
    const removed = await memory.forget({ id: record.id })
    result.steps.push({ step: 'forget', removed: removed.removed, ids: removed.ids })
    const afterDelete = await memory.getByIds([record.id])
    result.steps.push({ step: 'getByIdsAfterForget', count: afterDelete.length })
    // Probe a formal-scope save to prove the raw provider allows it (the writer must forbid it).
    const formal = await memory.save({ content: 'DME2B-PROBE 正式作用域探针（仅用于证明原生 save 不限制 scope）。', scope: 'global', kind: 'fact', tags: ['dme-probe'] })
    result.steps.push({ step: 'saveFormalScope', id: formal.id, scope: formal.scope })
    await memory.forget({ id: formal.id })
  } catch (error) {
    result.status = 'FAIL'
    result.errors.push({ message: String(error && error.message), stack: String(error && error.stack) })
  }
  fs.writeFileSync(out, JSON.stringify(result, null, 2))
  console.log('[dme-stage2b-memory-write-probe] status=' + result.status + ' steps=' + result.steps.length)
  setTimeout(() => process.exit(result.status === 'PASS' ? 0 : 1), 100)
}
