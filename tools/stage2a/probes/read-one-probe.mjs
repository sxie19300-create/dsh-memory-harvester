import fs from 'node:fs'
export const name = 'dme-stage2a-read-one'
export const inject = ['sessionQuery']
export async function apply(ctx) {
  const ids = ['session-dme2a2-tool-0004']
  const result = { sessions: [] }
  for (const id of ids) {
    try { const snap = await ctx.sessionQuery.readSession(id); result.sessions.push({ id, ok: true, types: snap.events.map(e=>e.type), last: JSON.stringify(snap.events[snap.events.length-1]).slice(0,200) }) }
    catch (error) { result.sessions.push({ id, ok: false, error: String(error && error.message) }) }
  }
  fs.writeFileSync(process.env.DME_PROBE_OUT, JSON.stringify(result, null, 2))
  setTimeout(() => process.exit(0), 100)
}
