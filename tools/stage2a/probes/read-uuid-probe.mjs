import fs from 'node:fs'
export const name = 'dme-stage2a-read-uuid'
export const inject = ['sessionQuery']
export async function apply(ctx) {
  const ids = ['11111111-2222-4333-8444-555555555555']
  const result = { sessions: [] }
  for (const id of ids) {
    try { const snap = await ctx.sessionQuery.readSession(id); result.sessions.push({ id, ok: true, events: snap.events.map(e=>e.type) }) }
    catch (error) { result.sessions.push({ id, ok: false, error: String(error && error.message) }) }
  }
  fs.writeFileSync(process.env.DME_PROBE_OUT, JSON.stringify(result, null, 2))
  setTimeout(() => process.exit(0), 100)
}
