// Stage 1 test fixture: pin the *new session* visibility to an absolute level so
// tool-level isolation checks complete without waiting for a UI approval card.
// Mounted only in isolated profiles via a --patch overlay.
import fs from 'node:fs'

export const name = 'dme-visibility-probe'
export const inject = ['memory']

export async function apply(ctx) {
  let spec = {}
  try { spec = JSON.parse(process.env.DME_VISIBILITY_SPEC || '{}') } catch { spec = {} }
  const level = spec.level || 'absolute'
  const lines = []
  const applyFor = (session) => {
    try {
      const id = session?.id ?? session?.header?.id
      if (typeof id !== 'string' || id === '') return
      const cwd = session?.header?.cwd
      const scopes = (spec.scopes && spec.scopes.length
        ? spec.scopes
        : ['$session', '$project', 'global']
      ).map((raw) => {
        if (raw === '$session') return 'session:' + id
        if (raw === '$project') return cwd ? 'project:' + cwd : null
        return raw
      }).filter(Boolean)
      const written = ctx.memory.setSessionVisibility(id, { scopes: scopes.map((scope) => ({ scope })), level })
      lines.push({ at: new Date().toISOString(), sessionId: id, level, scopes, written })
      console.log('[dme-visibility-probe] session=' + id + ' level=' + level + ' scopes=' + scopes.join(','))
    } catch (error) {
      lines.push({ at: new Date().toISOString(), error: String(error && error.message) })
      console.log('[dme-visibility-probe] error ' + String(error && error.message))
    }
  }
  try {
    ctx.on('session/created', (session) => applyFor(session))
  } catch (error) {
    console.log('[dme-visibility-probe] no session event: ' + String(error && error.message))
  }
  // Expose what was applied for the runner (best effort; the runner also reads stdout).
  process.on('exit', () => {
    const out = process.env.DME_VISIBILITY_OUT
    if (!out) return
    try { fs.writeFileSync(out, JSON.stringify({ spec, applied: lines }, null, 2)) } catch { /* best effort */ }
  })
}
