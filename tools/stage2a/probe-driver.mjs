// Stage 2A idle-watch driver (test-only probe inserted via --patch). It produces
// REAL host session events (ctx.sessions + session.append) so the harvester's
// idle tracker is verified against the verified event path, with no model calls.
import fs from 'node:fs'

export const name = 'dme-s2a-idle-driver'
export const inject = ['sessions']

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export async function apply(ctx) {
  const out = process.env.DME_DRIVER_OUT
  const log = []
  const write = () => { try { fs.writeFileSync(out, JSON.stringify(log, null, 2)) } catch { /* best effort */ } }
  write()
  await sleep(2000)
  const id = 'session-dme2a3-idle-0001'
  let session
  try {
    session = ctx.sessions.create(id, { meta: { cwd: '<workspace>\\codex记忆插件\\dme-test\\work' } })
    session.append('turn/start', { turn: 1 })
    session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'DME2A3-IDLE 交互一：开始安静窗口。' }], source: { kind: 'user' }, id: 'msg-idle-1' }, { surfaceOp: 'append' })
    log.push({ at: new Date().toISOString(), event: 'interaction1', sessionId: id })
    write()
  } catch (error) {
    log.push({ at: new Date().toISOString(), event: 'error', message: String(error && error.message) })
    write()
    return
  }
  // Second real interaction while the idle task is expected to be running.
  await sleep(122_500)
  try {
    session.append('user/message', { role: 'user', content: [{ type: 'text', text: 'DME2A3-IDLE 交互二：应取消进行中的任务。' }], source: { kind: 'user' }, id: 'msg-idle-2' }, { surfaceOp: 'append' })
    log.push({ at: new Date().toISOString(), event: 'interaction2', sessionId: id })
  } catch (error) {
    log.push({ at: new Date().toISOString(), event: 'error', message: String(error && error.message) })
  }
  write()
}
