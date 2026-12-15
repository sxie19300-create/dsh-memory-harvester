// Stage 2A fixture creator (test-only probe). Creates synthetic sessions through
// the public ctx.sessions API, appends controlled events, flushes them to
// persistence, then exits. No model calls, no memory plugin, no network.
import fs from 'node:fs'

export const name = 'dme-stage2a-fixtures'
export const inject = ['sessions']

function writeOut(out, value) {
  fs.mkdirSync(out.replace(/[\\/][^\\/]*$/, ''), { recursive: true })
  fs.writeFileSync(out, JSON.stringify(value, null, 2))
}

const okContent = (text) => ({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const injectedContent = (text, kind) => ({ role: 'user', content: [{ type: 'text', text }], source: { kind } })

export async function apply(ctx) {
  const out = process.env.DME_PROBE_OUT
  const result = { at: new Date().toISOString(), status: 'PASS', sessions: [], errors: [] }
  const make = async (id, meta, build) => {
    try {
      const session = ctx.sessions.create(id, { meta })
      await build(session)
      if (typeof ctx.sessions.flush === 'function') await ctx.sessions.flush(session)
      result.sessions.push({ id, meta, events: session.events ? session.events.length : null, seq: session.seq ?? null })
      return session
    } catch (error) {
      result.errors.push({ id, message: String(error && error.message), stack: String(error && error.stack) })
      result.status = 'PARTIAL'
      return null
    }
  }
  const append = (session, type, data, opts) => session.append(type, data, opts)

  // 1) Clean, completed, human-only session (eligible once old enough).
  await make('session-dme2a-clean-0001', { cwd: '<workspace>\\codex记忆插件\\dme-test\\work' }, async (session) => {
    append(session, 'turn/start', { turn: 1 })
    append(session, 'user/message', okContent('DME2A-CLEAN 第一条人类消息：发布前先备份。'), { surfaceOp: 'append' })
    append(session, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    append(session, 'turn/start', { turn: 2 })
    append(session, 'user/message', okContent('DME2A-CLEAN 第二条人类消息：部署后检查日志。'), { surfaceOp: 'append' })
    append(session, 'turn/end', { turn: 2, reason: { kind: 'completed' } })
  })

  // 2) Human turn carrying injected context (must be filtered by pre-cleaning).
  await make('session-dme2a-injected-0002', { cwd: '<workspace>\\codex记忆插件\\dme-test\\work' }, async (session) => {
    append(session, 'turn/start', { turn: 1 })
    append(session, 'user/message', injectedContent('DME2A-INJECTED 插件注入内容，不应进入候选。', 'dme-plugin'), { surfaceOp: 'append' })
    append(session, 'user/message', okContent('DME2A-CLEAN 第三条人类消息：版本号以 package.json 为准。'), { surfaceOp: 'append' })
    append(session, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  })

  // 3) Open turn (not confirmed complete).
  await make('session-dme2a-open-0003', { cwd: '<workspace>\\codex记忆插件\\dme-test\\work' }, async (session) => {
    append(session, 'turn/start', { turn: 1 })
    append(session, 'user/message', okContent('DME2A-OPEN 未闭合轮次。'), { surfaceOp: 'append' })
  })

  // 4) Pending tool call (no result).
  await make('session-dme2a-tool-0004', { cwd: '<workspace>\\codex记忆插件\\dme-test\\work' }, async (session) => {
    append(session, 'turn/start', { turn: 1 })
    append(session, 'user/message', okContent('DME2A-TOOL 待执行工具。'), { surfaceOp: 'append' })
    append(session, 'tool/call', { turn: 1, step: 1, callId: 'call-dme2a-1', name: 'bash', arguments: '{}' })
  })

  // 5) Pending approval.
  await make('session-dme2a-approval-0005', { cwd: '<workspace>\\codex记忆插件\\dme-test\\work' }, async (session) => {
    append(session, 'turn/start', { turn: 1 })
    append(session, 'user/message', okContent('DME2A-APPROVAL 待审批。'), { surfaceOp: 'append' })
    append(session, 'approval/asked', { id: 'approval-dme2a-1', toolName: 'bash', callId: 'call-dme2a-2', reason: 'fixture' })
  })

  // 6) Registered but unsettled background job.
  await make('session-dme2a-job-0006', { cwd: '<workspace>\\codex记忆插件\\dme-test\\work' }, async (session) => {
    append(session, 'turn/start', { turn: 1 })
    append(session, 'user/message', okContent('DME2A-JOB 后台任务未结束。'), { surfaceOp: 'append' })
    append(session, 'job/registered', { jobId: 'job-dme2a-1', kind: 'fixture', label: 'fixture job' })
  })

  // 7) Subagent-origin session (must be excluded).
  await make('session-dme2a-subagent-0007', { cwd: '<workspace>\\codex记忆插件\\dme-test\\work', origin: 'subagent' }, async (session) => {
    append(session, 'turn/start', { turn: 1 })
    append(session, 'user/message', okContent('DME2A-SUBAGENT 子代理消息。'), { surfaceOp: 'append' })
    append(session, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
  })

  writeOut(out, result)
  console.log('[dme-stage2a-fixtures] status=' + result.status + ' sessions=' + result.sessions.length + ' errors=' + result.errors.length)
  setTimeout(() => process.exit(result.status === 'PASS' ? 0 : 1), 100)
}
