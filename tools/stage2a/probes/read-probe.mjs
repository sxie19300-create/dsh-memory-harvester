// Stage 2A read probe (test-only): read the synthetic sessions back through the
// public sessionQuery service in a *new* host process (cold read path).
import fs from 'node:fs'

export const name = 'dme-stage2a-read'
export const inject = ['sessionQuery']

function writeOut(out, value) {
  fs.mkdirSync(out.replace(/[\\/][^\\/]*$/, ''), { recursive: true })
  fs.writeFileSync(out, JSON.stringify(value, null, 2))
}

export async function apply(ctx) {
  const out = process.env.DME_PROBE_OUT
  const result = { at: new Date().toISOString(), status: 'PASS', sessions: [], errors: [] }
  try {
    const records = await ctx.sessionQuery.listSessions()
    result.totalSessions = records.length
    result.listed = records.map((record) => ({
      id: record.header.id,
      live: record.live,
      persisted: record.persisted,
      origin: record.header.origin ?? null,
      cwd: record.header.cwd ?? null,
      createdAt: record.header.createdAt,
    }))
    const wanted = records.map((record) => record.header.id).filter((id) => String(id).startsWith('session-dme2a'))
    for (const id of wanted) {
      try {
        const snapshot = await ctx.sessionQuery.readSession(id)
        result.sessions.push({
          id,
          header: snapshot.session,
          inheritedEventCount: snapshot.inheritedEventCount,
          events: snapshot.events.map((event) => ({
            type: event.type,
            seq: event.seq,
            time: event.time,
            data: event.type === 'user/message'
              ? { role: event.data.role, source: event.data.source, content: event.data.content }
              : event.data,
          })),
        })
      } catch (error) {
        result.errors.push({ id, message: String(error && error.message) })
        result.status = 'PARTIAL'
      }
    }
  } catch (error) {
    result.status = 'FAIL'
    result.error = String((error && error.stack) || error)
  }
  writeOut(out, result)
  console.log('[dme-stage2a-read] status=' + result.status + ' sessions=' + result.sessions.length)
  setTimeout(() => process.exit(result.status === 'PASS' ? 0 : 1), 100)
}

