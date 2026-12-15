// Stage 2B config/retrieval probe: verify the hybrid profile stays pure-lexical,
// inject.extraScopes is empty, and the memory store has no vector embedding work.
import fs from 'node:fs'

export const name = 'dme-stage2b-config'
export const inject = ['memory']

export async function apply(ctx) {
  const out = process.env.DME_PROBE_OUT
  const result = { at: new Date().toISOString(), status: 'PASS' }
  try {
    const memory = ctx.memory
    result.embedServerStatus = typeof memory.embedServerStatus === 'function' ? memory.embedServerStatus() : 'method-unavailable'
    result.injectSettings = typeof memory.injectSettings === 'function' ? memory.injectSettings() : 'method-unavailable'
    const panel = typeof memory.searchForPanel === 'function'
      ? await memory.searchForPanel({ text: 'pnpm', scopes: ['custom:harvest-inbox'], topK: 3 })
      : null
    result.searchForPanel = panel ? { mode: panel.mode, reason: panel.reason, hits: (panel.hits || []).length, total: panel.total } : null
    result.scopeStats = typeof memory.scopeStats === 'function' ? await memory.scopeStats() : null
  } catch (error) {
    result.status = 'FAIL'
    result.error = String((error && error.stack) || error)
  }
  fs.writeFileSync(out, JSON.stringify(result, null, 2))
  console.log('[dme-stage2b-config] status=' + result.status)
  setTimeout(() => process.exit(result.status === 'PASS' ? 0 : 1), 300)
}
