// Stage 1 seed/operate probe. Runs inside the isolated host (dme-test profile via
// --patch) and exercises the public ctx.memory service: create records in named
// scopes, archive a project scope, delete a record, then read back with getByIds.
// It is a TEST FIXTURE, not Harvester product code; no direct JSONL access.
import fs from 'node:fs'

export const name = 'dme-memory-seed-probe'
export const inject = ['memory']

function writeOut(out, value) {
  fs.mkdirSync(out.replace(/[\\/][^\\/]*$/, ''), { recursive: true })
  fs.writeFileSync(out, JSON.stringify(value, null, 2))
}

export async function apply(ctx) {
  const out = process.env.DME_PROBE_OUT
  let spec = {}
  try {
    const specFile = process.env.DME_PROBE_SPEC_FILE
    if (specFile && fs.existsSync(specFile)) spec = JSON.parse(fs.readFileSync(specFile, 'utf8'))
    else spec = JSON.parse(process.env.DME_PROBE_SPEC || '{}')
  } catch { spec = {} }
  const result = { at: new Date().toISOString(), status: 'PASS', spec, created: [], getByIds: [], lists: [], errors: [] }
  try {
    for (const entry of spec.creates || []) {
      try {
        const saved = await ctx.memory.createRecord(entry)
        const record = saved?.record ?? saved
        result.created.push({
          id: record?.id ?? null,
          scope: record?.scope ?? entry.scope,
          kind: record?.kind ?? entry.kind,
          tags: record?.tags ?? record?.record?.tags ?? null,
          source: record?.source ?? null,
          deduped: saved?.deduped ?? null,
          content: record?.content ?? null,
        })
      } catch (error) {
        result.errors.push({ step: 'create', entry, message: String(error && error.message), code: error && error.code })
      }
    }
    if (spec.autoGetByIds) {
      try {
        const ids = result.created.map((entry) => entry.id).filter(Boolean)
        const hits = await ctx.memory.getByIds(ids)
        result.getByIds.push({ ids, auto: true, hits: (hits || []).map((hit) => ({ id: hit.id, scope: hit.scope, kind: hit.kind, tags: hit.tags, source: hit.source, content: hit.content })) })
      } catch (error) {
        result.getByIds.push({ auto: true, error: String(error && error.message) })
      }
    }
    for (const ids of spec.getByIds || []) {
      try {
        const hits = await ctx.memory.getByIds(ids)
        result.getByIds.push({ ids, hits: (hits || []).map((hit) => ({ id: hit.id, scope: hit.scope, kind: hit.kind, tags: hit.tags, source: hit.source, content: hit.content })) })
      } catch (error) {
        result.getByIds.push({ ids, error: String(error && error.message) })
      }
    }
    for (const query of spec.lists || []) {
      try {
        const records = await ctx.memory.list(query)
        result.lists.push({ query, count: records?.length ?? 0, records: (records || []).map((record) => ({ id: record.id, scope: record.scope, kind: record.kind, tags: record.tags, content: record.content })) })
      } catch (error) {
        result.lists.push({ query, error: String(error && error.message) })
      }
    }
    for (const deletion of spec.deleteIds || []) {
      try {
        const outcome = await ctx.memory.forget({ scope: deletion.scope, id: deletion.id })
        result.deleted = result.deleted || []
        result.deleted.push({ request: deletion, outcome })
      } catch (error) {
        result.errors.push({ step: 'delete', deletion, message: String(error && error.message) })
      }
    }
    for (const scope of spec.archiveScopes || []) {
      try {
        const outcome = await ctx.memory.archiveScope(scope, 'probe', 'stage1 archive semantics probe')
        result.archived = result.archived || []
        result.archived.push({ scope, outcome })
      } catch (error) {
        result.errors.push({ step: 'archive', scope, message: String(error && error.message) })
      }
    }
    for (const ids of spec.getByIdsAfter || []) {
      try {
        const hits = await ctx.memory.getByIds(ids)
        result.getByIdsAfter = result.getByIdsAfter || []
        result.getByIdsAfter.push({ ids, count: hits?.length ?? 0, hits: (hits || []).map((hit) => ({ id: hit.id, scope: hit.scope })) })
      } catch (error) {
        result.getByIdsAfter = result.getByIdsAfter || []
        result.getByIdsAfter.push({ ids, error: String(error && error.message) })
      }
    }
  } catch (error) {
    result.status = 'FAIL'
    result.error = String((error && error.stack) || error)
  }
  writeOut(out, result)
  // The store flushes on a debounce; the probe owns the host lifetime here, so
  // wait (and ask for a synchronous flush when the service exposes one) before
  // exiting — otherwise records stay in memory and never reach the JSONL files.
  try { ctx.memory.flushSync?.() } catch { /* optional */ }
  await new Promise((resolve) => setTimeout(resolve, Number(spec.waitMs ?? 2500)))
  console.log('[dme-memory-seed-probe] status=' + result.status + ' created=' + result.created.length)
  setTimeout(() => process.exit(0), 50)
}
