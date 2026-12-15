import fs from 'node:fs'
export const name = 'dme-stage2a-read-direct'
export const inject = ['sessionQuery']
export async function apply(ctx) {
  const ids = ['session-dme2a2-clean-0001', 'session-dme2a2-subagent-0007', 'session-c1696e53-9772-4f28-be18-66ac7a45a1a3']
  const result = { status: 'PASS', sessions: [] }
  for (const id of ids) {
    try { const snap = await ctx.sessionQuery.readSession(id); result.sessions.push({ id, ok: true, events: snap.events.length, types: snap.events.map(e => e.type) }) }
    catch (error) { result.sessions.push({ id, ok: false, error: String(error && error.message) }) }
  }
  fs.writeFileSync(process.env.DME_PROBE_OUT, JSON.stringify(result, null, 2))
  setTimeout(() => process.exit(0), 100)
}
