#!/usr/bin/env node
// DME Stage 1 mock LLM self-test.
//
// Starts real mock-llm.mjs child processes on ephemeral loopback ports and
// exercises the OpenAI-compatible surface with fetch:
//   * GET /v1/models
//   * POST /v1/chat/completions (non-stream JSON and stream SSE)
//   * scripted tool_calls, streamed tool-call arguments, match guards
//   * queue exhaustion -> default content
//   * request logging (JSONL), header redaction, purpose extraction
//   * 404 for unknown paths, 405 for wrong methods
//   * graceful shutdown
// One instance runs with the Stage 0 netguard preloaded to prove the server
// never emits egress.
//
// Evidence is written to dme-test/evidence/notes/mock-llm-selftest.json; all
// transient files live under dme-test/mock/selftest/.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const MOCK_DIR = path.dirname(fileURLToPath(import.meta.url))
const WORKSPACE = '<workspace>\\codex记忆插件'
const DME_TEST = path.join(WORKSPACE, 'dme-test')
const RUN_DIR = path.join(DME_TEST, 'mock', 'selftest')
const EVIDENCE_FILE = path.join(DME_TEST, 'evidence', 'notes', 'mock-llm-selftest.json')
const MOCK_SCRIPT = path.join(MOCK_DIR, 'mock-llm.mjs')
const SCENARIO_DIR = path.join(MOCK_DIR, 'scenarios')
const NETGUARD = path.join(WORKSPACE, 'dsh-memory-harvester', 'tools', 'isolation', 'netguard.cjs')
const AUTH_SECRET = 'sk-dme-selftest-secret-do-not-leak'
const CLI_DEFAULT = 'DME mock CLI default content: queue exhausted.'

const runStartedAt = new Date().toISOString()
const checks = []
const runs = []
const logs = []
const children = new Set()
const artifacts = []

function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

const normalScenario = readJsonFile(path.join(SCENARIO_DIR, 'normal.json'))
const toolcallScenario = readJsonFile(path.join(SCENARIO_DIR, 'toolcall.json'))
const titleScenario = readJsonFile(path.join(SCENARIO_DIR, 'title.json'))

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function check(id, title, pass, detail = {}) {
  // Spread the detail first so a diagnostic key can never override id/title/pass.
  checks.push({ ...detail, id, title, pass: Boolean(pass) })
  console.log('[selftest] ' + (pass ? 'PASS' : 'FAIL') + ' ' + id + ' ' + title)
  return Boolean(pass)
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function truncate(value, max = 600) {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return text.length > max ? text.slice(0, max) + '…' : text
}

function sha256(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  } catch {
    return null
  }
}

function writeJsonFile(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
}

async function fetchJson(url, init = {}, timeoutMs = 15000) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
  const text = await response.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    /* non-json body */
  }
  return { status: response.status, ok: response.ok, headers: Object.fromEntries(response.headers.entries()), text, json }
}

async function fetchRaw(url, init = {}, timeoutMs = 15000) {
  return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
}

function readJsonl(file) {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line) => {
        try {
          return JSON.parse(line)
        } catch {
          return { __unparsable: line }
        }
      })
  } catch {
    return []
  }
}

async function readSse(response) {
  const events = []
  const raw = []
  let buffer = ''
  const decoder = new TextDecoder()
  for await (const chunk of response.body) {
    buffer += decoder.decode(chunk, { stream: true })
    let boundary = buffer.indexOf('\n\n')
    while (boundary >= 0) {
      const block = buffer.slice(0, boundary)
      buffer = buffer.slice(boundary + 2)
      raw.push(block)
      for (const line of block.split('\n')) {
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (payload === '[DONE]') events.push({ done: true })
        else if (payload) {
          try {
            events.push(JSON.parse(payload))
          } catch {
            events.push({ __unparsable: payload })
          }
        }
      }
      boundary = buffer.indexOf('\n\n')
    }
  }
  return { events, raw }
}

// Reassemble OpenAI chat.completion.chunk events the way a real client does.
function assembleStream(events) {
  let content = ''
  const toolCalls = []
  const roles = []
  let finishReason = null
  let usage = null
  let sawDone = false
  let chunks = 0
  for (const event of events) {
    if (event.done) {
      sawDone = true
      continue
    }
    if (!event || event.object !== 'chat.completion.chunk') continue
    chunks += 1
    if (Array.isArray(event.choices)) {
      for (const choice of event.choices) {
        if (choice.delta && choice.delta.role) roles.push(choice.delta.role)
        if (choice.delta && typeof choice.delta.content === 'string') content += choice.delta.content
        if (choice.delta && Array.isArray(choice.delta.tool_calls)) {
          for (const part of choice.delta.tool_calls) {
            const index = typeof part.index === 'number' ? part.index : toolCalls.length
            if (!toolCalls[index]) toolCalls[index] = { id: null, type: null, name: '', arguments: '', argumentDeltas: 0 }
            const target = toolCalls[index]
            if (part.id) target.id = part.id
            if (part.type) target.type = part.type
            if (part.function) {
              if (part.function.name) target.name = part.function.name
              if (typeof part.function.arguments === 'string' && part.function.arguments.length >= 0) {
                target.arguments += part.function.arguments
                if (part.function.arguments.length > 0) target.argumentDeltas += 1
              }
            }
          }
        }
        if (choice.finish_reason) finishReason = choice.finish_reason
      }
    }
    if (event.usage) usage = event.usage
  }
  return { content, toolCalls: toolCalls.filter(Boolean), roles, finishReason, usage, sawDone, chunks }
}

// ---------------------------------------------------------------------------
// Mock lifecycle
// ---------------------------------------------------------------------------

function startMock({ label, scenario, log, portFile, defaultContent = null, netguardLog = null }) {
  const args = [MOCK_SCRIPT]
  if (scenario) args.push('--scenario', scenario)
  if (log) args.push('--log', log)
  if (portFile) args.push('--port-file', portFile)
  if (defaultContent !== null) args.push('--default-content', defaultContent)
  const env = { ...process.env }
  if (netguardLog) {
    env.NODE_OPTIONS = '--require "' + NETGUARD.replace(/\\/g, '/') + '"'
    env.DME_NETGUARD_LOG = netguardLog
  } else {
    delete env.NODE_OPTIONS
  }
  const child = spawn(process.execPath, args, {
    cwd: MOCK_DIR,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  children.add(child)
  const state = { label, scenario, child, stdout: '', stderr: '', port: null, url: null, exit: null, requestCount: 0 }
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    state.stdout += chunk
    if (state.port !== null) return
    const line = state.stdout.split(/\r?\n/).find((entry) => entry.trim().startsWith('{'))
    if (!line) return
    try {
      const info = JSON.parse(line)
      if (typeof info.port === 'number' && typeof info.url === 'string') {
        state.port = info.port
        state.url = info.url
      }
    } catch {
      /* startup line is not complete yet */
    }
  })
  child.stderr.on('data', (chunk) => {
    state.stderr += chunk
  })
  state.exitPromise = new Promise((resolve) => {
    child.on('exit', (code, signal) => {
      state.exit = { code, signal }
      children.delete(child)
      resolve(state.exit)
    })
  })
  state.ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      clearInterval(poll)
      reject(new Error('mock "' + label + '" did not print its startup line in time: ' + truncate(state.stderr.slice(-500))))
    }, 20000)
    const poll = setInterval(() => {
      if (state.port !== null) {
        clearTimeout(timer)
        clearInterval(poll)
        resolve()
      }
    }, 10)
    child.once('error', (error) => {
      clearTimeout(timer)
      clearInterval(poll)
      reject(error)
    })
    child.once('exit', () => {
      if (state.port === null) {
        clearTimeout(timer)
        clearInterval(poll)
        reject(new Error('mock "' + label + '" exited before startup: ' + truncate(state.stderr.slice(-500))))
      }
    })
  })
  return state
}

async function stopMock(state, graceful = true) {
  if (!state) return null
  if (state.exit) return state.exit
  if (graceful && state.url) {
    const base = state.url.replace(/\/v1$/, '')
    try {
      await fetchJson(base + '/__admin/shutdown', { method: 'POST' })
    } catch {
      /* fall through to a hard stop */
    }
    const result = await Promise.race([state.exitPromise, delay(8000).then(() => ({ timedOut: true }))])
    if (result && result.timedOut) {
      state.child.kill('SIGTERM')
      return Promise.race([state.exitPromise, delay(5000).then(() => ({ timedOut: true }))])
    }
    return result
  }
  state.child.kill('SIGTERM')
  return Promise.race([state.exitPromise, delay(5000).then(() => ({ timedOut: true }))])
}

function recordLog(file, label) {
  const records = readJsonl(file)
  const summary = {
    label,
    path: file,
    records: records.length,
    bytes: (() => {
      try {
        return fs.statSync(file).size
      } catch {
        return 0
      }
    })(),
    urls: records.map((record) => record && record.url).filter(Boolean),
    statuses: records.map((record) => (record && record.response ? record.response.status : null)),
  }
  logs.push(summary)
  return summary
}

// ---------------------------------------------------------------------------
// Run A: normal text scenario (non-stream, stream, default fallback, 404/405,
// logging, redaction, purpose, graceful shutdown)
// ---------------------------------------------------------------------------

async function runNormal() {
  const logFile = path.join(RUN_DIR, 'normal.jsonl')
  const portFile = path.join(RUN_DIR, 'normal-port.json')
  fs.writeFileSync(logFile, '')
  const mock = startMock({
    label: 'normal',
    scenario: path.join(SCENARIO_DIR, 'normal.json'),
    log: logFile,
    portFile,
    defaultContent: CLI_DEFAULT,
  })
  const run = { label: 'normal', scenario: 'scenarios/normal.json', netguard: false, port: null, url: null, pid: mock.child.pid, exit: null }
  runs.push(run)

  try {
    await mock.ready
    run.port = mock.port
    run.url = mock.url
    run.pid = mock.child.pid

    // MOCK-1: startup contract — exactly one JSON line on stdout.
    const stdoutLines = mock.stdout.split(/\r?\n/).filter((line) => line.trim())
    check('MOCK-1', 'startup prints exactly one JSON line {port,url} on stdout', stdoutLines.length === 1 && mock.port > 0 && mock.url === 'http://127.0.0.1:' + mock.port + '/v1', {
      stdoutLines,
      port: mock.port,
      url: mock.url,
    })

    // MOCK-2: port file mirrors stdout and proves loopback binding.
    let portInfo = null
    try {
      portInfo = JSON.parse(fs.readFileSync(portFile, 'utf8'))
    } catch {
      portInfo = null
    }
    check('MOCK-2', 'port file matches stdout and address is 127.0.0.1', Boolean(portInfo) && portInfo.port === mock.port && portInfo.url === mock.url && portInfo.address === '127.0.0.1' && portInfo.pid === mock.child.pid, {
      portFile,
      portInfo,
    })

    // MOCK-3: GET /v1/models
    const models = await fetchJson(mock.url + '/models')
    const model = models.json && Array.isArray(models.json.data) ? models.json.data[0] : null
    check('MOCK-3', 'GET /v1/models returns the OpenAI model list', models.status === 200 && models.json && models.json.object === 'list' && model && model.id === 'dme-mock-model' && model.object === 'model' && model.owned_by === 'dme-mock' && String(models.headers['content-type'] || '').includes('application/json'), {
      status: models.status,
      body: truncate(models.text, 400),
    })

    // MOCK-4: non-stream chat, scenario entry #0, auth header + purpose header.
    const chat1 = await fetchJson(mock.url + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + AUTH_SECRET, 'x-dsh-purpose': 'memory_extract' },
      body: JSON.stringify({
        model: 'dme-mock-model',
        messages: [{ role: 'user', content: '请提炼这段会话。' }],
        stream: false,
      }),
    })
    const choice1 = chat1.json && Array.isArray(chat1.json.choices) ? chat1.json.choices[0] : null
    check('MOCK-4', 'non-stream chat returns the scripted text, finish_reason and usage', chat1.status === 200 && chat1.json && chat1.json.object === 'chat.completion' && chat1.json.model === 'dme-mock-model' && choice1 && choice1.message.role === 'assistant' && choice1.message.content === normalScenario.responses[0].content && choice1.finish_reason === 'stop' && chat1.json.usage && chat1.json.usage.total_tokens > 0 && String(chat1.json.id).startsWith('chatcmpl-'), {
      status: chat1.status,
      body: truncate(chat1.text, 600),
    })

    // MOCK-5 + MOCK-6 + MOCK-7: streamed SSE (entry #1 with delay_ms=60, chunked content).
    const startedStream = Date.now()
    const streamResponse = await fetchRaw(mock.url + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'dme-mock-model',
        messages: [{ role: 'user', content: '会话标题用哪个？' }],
        stream: true,
        stream_options: { include_usage: true },
        purpose: 'session_title',
      }),
    })
    const contentType = String(streamResponse.headers.get('content-type') || '')
    const { events } = await readSse(streamResponse)
    const streamElapsed = Date.now() - startedStream
    const assembled = assembleStream(events)
    const contentDeltas = events.filter((event) => event && event.object === 'chat.completion.chunk' && Array.isArray(event.choices) && event.choices.some((c) => c.delta && typeof c.delta.content === 'string')).length

    check('MOCK-5', 'stream SSE yields role delta, chunked content, finish_reason and [DONE]', streamResponse.status === 200 && contentType.includes('text/event-stream') && assembled.roles.includes('assistant') && assembled.content === normalScenario.responses[1].content && contentDeltas > 1 && assembled.finishReason === 'stop' && assembled.sawDone, {
      status: streamResponse.status,
      contentType,
      contentDeltas,
      content: assembled.content,
      finishReason: assembled.finishReason,
      sawDone: assembled.sawDone,
    })
    check('MOCK-6', 'stream sends a usage chunk when stream_options.include_usage is set', Boolean(assembled.usage) && assembled.usage.total_tokens > 0, {
      usage: assembled.usage,
    })
    check('MOCK-7', 'delay_ms is honoured before the response starts streaming', streamElapsed >= 50, {
      elapsedMs: streamElapsed,
      expectedAtLeastMs: 50,
    })

    // MOCK-8: queue exhausted -> --default-content wins over scenario default.
    const chat3 = await fetchJson(mock.url + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'dme-mock-model', messages: [{ role: 'user', content: '第三次请求' }], stream: false }),
    })
    const choice3 = chat3.json && chat3.json.choices ? chat3.json.choices[0] : null
    check('MOCK-8', 'exhausted queue falls back to --default-content', chat3.status === 200 && choice3 && choice3.message.content === CLI_DEFAULT, {
      content: choice3 && choice3.message ? choice3.message.content : null,
      expected: CLI_DEFAULT,
    })

    // MOCK-9: unknown path 404.
    const notFound = await fetchJson(mock.url.replace(/\/v1$/, '') + '/v1/nope')
    check('MOCK-9', 'unknown path returns 404 with an OpenAI-style error body', notFound.status === 404 && notFound.json && notFound.json.error && notFound.json.error.code === 'unknown_path', {
      status: notFound.status,
      body: truncate(notFound.text, 300),
    })

    // MOCK-10: wrong method 405.
    const wrongMethod = await fetchJson(mock.url + '/chat/completions')
    check('MOCK-10', 'wrong method on chat completions returns 405', wrongMethod.status === 405 && wrongMethod.json && wrongMethod.json.error && wrongMethod.json.error.code === 'method_not_allowed', {
      status: wrongMethod.status,
    })

    // MOCK-11..14: request log.
    const exit = await stopMock(mock)
    run.exit = exit
    const summary = recordLog(logFile, 'normal')
    run.requests = summary.records
    const records = readJsonl(logFile)
    const chatRecords = records.filter((record) => record.url === '/v1/chat/completions')
    const logText = (() => {
      try {
        return fs.readFileSync(logFile, 'utf8')
      } catch {
        return ''
      }
    })()

    const requiredKeys = records.every((record) => record && typeof record.ts === 'string' && !Number.isNaN(Date.parse(record.ts)) && typeof record.method === 'string' && typeof record.url === 'string' && record.headers && typeof record.headers === 'object' && Object.prototype.hasOwnProperty.call(record, 'body'))
    check('MOCK-11', 'every request is logged as JSONL with {ts,method,url,headers,body}', records.length === 7 && requiredKeys, {
      recordCount: records.length,
      expected: 7,
      urls: records.map((record) => record.method + ' ' + record.url),
    })

    const authRecord = chatRecords[0]
    check('MOCK-12', 'authorization header is redacted in the log and the secret never appears', Boolean(authRecord) && authRecord.headers.authorization === '[redacted]' && !logText.includes(AUTH_SECRET) && !logText.includes('Bearer ' + AUTH_SECRET), {
      authorization: authRecord ? authRecord.headers.authorization : null,
      secretLeaked: logText.includes(AUTH_SECRET),
    })

    check('MOCK-13', 'purpose header is captured on the request record', Boolean(chatRecords[0]) && chatRecords[0].purpose === 'memory_extract', {
      purpose: chatRecords[0] ? chatRecords[0].purpose : null,
      candidates: chatRecords[0] ? chatRecords[0].purposeCandidates : null,
    })

    check('MOCK-14', 'purpose body field is captured and queue indices are recorded', Boolean(chatRecords[1]) && chatRecords[1].purpose === 'session_title' && chatRecords[0].response.scenarioIndex === 0 && chatRecords[1].response.scenarioIndex === 1 && chatRecords[2].response.scenarioIndex === null, {
      purposes: chatRecords.map((record) => record.purpose),
      scenarioIndexes: chatRecords.map((record) => record.response.scenarioIndex),
    })

    // MOCK-15: graceful shutdown via the admin endpoint.
    check('MOCK-15', 'admin shutdown exits gracefully with code 0 and a shutdown log line', Boolean(exit) && exit.code === 0 && /shutdown/.test(mock.stderr), {
      exit,
      stderrTail: truncate(mock.stderr.slice(-400), 400),
    })
  } catch (error) {
    await stopMock(mock)
    check('MOCK-RUN-NORMAL', 'normal scenario run completed without errors', false, { error: String((error && error.message) || error) })
  }
}

// ---------------------------------------------------------------------------
// Run B: tool-call scenario under the Stage 0 netguard
// ---------------------------------------------------------------------------

async function runToolcall() {
  const logFile = path.join(RUN_DIR, 'toolcall.jsonl')
  const portFile = path.join(RUN_DIR, 'toolcall-port.json')
  const netguardLog = path.join(RUN_DIR, 'toolcall-netguard.jsonl')
  fs.writeFileSync(logFile, '')
  fs.writeFileSync(netguardLog, '')
  const mock = startMock({
    label: 'toolcall',
    scenario: path.join(SCENARIO_DIR, 'toolcall.json'),
    log: logFile,
    portFile,
    netguardLog,
  })
  const run = { label: 'toolcall', scenario: 'scenarios/toolcall.json', netguard: true, port: null, url: null, pid: mock.child.pid, exit: null }
  runs.push(run)

  try {
    await mock.ready
    run.port = mock.port
    run.url = mock.url
    run.pid = mock.child.pid

    const scriptedCall = toolcallScenario.responses[0].tool_calls[0]
    const scriptedArgs = scriptedCall.function.arguments

    // MOCK-16: a title/probe request arriving first must NOT consume the
    // guarded tool-call entry. This is the interleaving the real host can
    // produce (title generation, provider probes) while the agent turn runs.
    const probe = await fetchJson(mock.url + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-purpose': 'title' },
      body: JSON.stringify({ model: 'dme-mock-model', messages: [{ role: 'user', content: '给这个会话起个标题' }], stream: false }),
    })
    const probeChoice = probe.json && probe.json.choices ? probe.json.choices[0] : null
    check('MOCK-16', 'an interleaved non-tool request does not consume the guarded tool-call entry', probe.status === 200 && probeChoice && probeChoice.message.content === toolcallScenario.default_content, {
      status: probe.status,
      content: probeChoice && probeChoice.message ? probeChoice.message.content : null,
      expected: toolcallScenario.default_content,
    })

    // MOCK-17 + MOCK-18: streamed tool call, arguments split across deltas.
    const toolResponse = await fetchRaw(mock.url + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'dme-mock-model',
        messages: [{ role: 'user', content: '请读取 dme.mock.probe 的记忆。' }],
        tools: [
          { type: 'function', function: { name: 'memory_get', description: 'read one memory', parameters: { type: 'object', properties: { key: { type: 'string' } } } } },
          { type: 'function', function: { name: 'memory_save', description: 'save one memory', parameters: { type: 'object', properties: {} } } },
        ],
        tool_choice: 'auto',
        stream: true,
      }),
    })
    const { events } = await readSse(toolResponse)
    const assembled = assembleStream(events)
    const call = assembled.toolCalls[0]
    let parsedArguments = null
    try {
      parsedArguments = call ? JSON.parse(call.arguments) : null
    } catch {
      parsedArguments = null
    }
    check('MOCK-17', 'streamed tool_calls reassemble into the scripted call with chunked arguments', Boolean(call) && call.name === scriptedCall.function.name && call.id === scriptedCall.id && call.type === 'function' && call.argumentDeltas > 1 && parsedArguments && parsedArguments.key === scriptedArgs.key && parsedArguments.limit === scriptedArgs.limit, {
      toolCallId: call ? call.id : null,
      name: call ? call.name : null,
      argumentDeltas: call ? call.argumentDeltas : 0,
      arguments: call ? call.arguments : null,
    })
    check('MOCK-18', 'tool-call stream finishes with finish_reason=tool_calls and no content deltas', assembled.finishReason === 'tool_calls' && assembled.content === '' && assembled.sawDone, {
      finishReason: assembled.finishReason,
      content: assembled.content,
    })

    // MOCK-19: after the tool result the final text is returned.
    const finalResponse = await fetchJson(mock.url + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'dme-mock-model',
        messages: [
          { role: 'user', content: '请读取 dme.mock.probe 的记忆。' },
          { role: 'assistant', content: null, tool_calls: [{ id: scriptedCall.id, type: 'function', function: { name: scriptedCall.function.name, arguments: JSON.stringify(scriptedArgs) } }] },
          { role: 'tool', tool_call_id: scriptedCall.id, content: '{"value":42}' },
        ],
        stream: false,
      }),
    })
    const finalChoice = finalResponse.json && finalResponse.json.choices ? finalResponse.json.choices[0] : null
    check('MOCK-19', 'the tool-result turn consumes the next scenario entry and returns final text', finalResponse.status === 200 && finalChoice && finalChoice.message.content === toolcallScenario.responses[1].content && finalChoice.finish_reason === 'stop', {
      status: finalResponse.status,
      content: finalChoice && finalChoice.message ? finalChoice.message.content : null,
      expected: toolcallScenario.responses[1].content,
    })

    const exit = await stopMock(mock)
    run.exit = exit
    const summary = recordLog(logFile, 'toolcall')
    run.requests = summary.records

    // MOCK-20: declared tools are echoed into the request record.
    const records = readJsonl(logFile)
    const toolRecord = records.find((record) => record.stream === true)
    check('MOCK-20', 'declared tool names, stream flag and scenario indices are recorded per request', records.length === 4 && Boolean(toolRecord) && toolRecord.declaredTools && toolRecord.declaredTools.names.includes('memory_get') && toolRecord.declaredTools.names.includes('memory_save') && toolRecord.messages.lastRole === 'user' && toolRecord.response.scenarioIndex === 0 && records.filter((record) => record.url === '/v1/chat/completions')[2].response.scenarioIndex === 1, {
      records: records.length,
      declaredTools: toolRecord ? toolRecord.declaredTools : null,
      messages: toolRecord ? toolRecord.messages : null,
      stream: toolRecord ? toolRecord.stream : null,
      scenarioIndexes: records.filter((record) => record.url === '/v1/chat/completions').map((record) => record.response.scenarioIndex),
    })

    // MOCK-21: netguard proves zero egress from the mock process.
    const guardEvents = readJsonl(netguardLog)
    const blocked = guardEvents.filter((event) => event && event.event === 'blocked')
    const installed = guardEvents.filter((event) => event && event.event === 'guard-installed')
    check('MOCK-21', 'netguard is active in the mock process and records zero blocked egress attempts', installed.length >= 1 && blocked.length === 0, {
      netguardLog,
      guardInstalled: installed.length,
      blocked,
    })

    check('MOCK-22', 'tool-call run exits gracefully after admin shutdown', Boolean(exit) && exit.code === 0, { exit })
  } catch (error) {
    await stopMock(mock)
    check('MOCK-RUN-TOOLCALL', 'toolcall scenario run completed without errors', false, { error: String((error && error.message) || error) })
  }
}

// ---------------------------------------------------------------------------
// Run C: title scenario matched by purpose
// ---------------------------------------------------------------------------

async function runTitle() {
  const logFile = path.join(RUN_DIR, 'title.jsonl')
  const portFile = path.join(RUN_DIR, 'title-port.json')
  fs.writeFileSync(logFile, '')
  const mock = startMock({
    label: 'title',
    scenario: path.join(SCENARIO_DIR, 'title.json'),
    log: logFile,
    portFile,
  })
  const run = { label: 'title', scenario: 'scenarios/title.json', netguard: false, port: null, url: null, pid: mock.child.pid, exit: null }
  runs.push(run)

  try {
    await mock.ready
    run.port = mock.port
    run.url = mock.url
    run.pid = mock.child.pid

    const expected = titleScenario.responses[0]
    const response = await fetchJson(mock.url + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-purpose': 'title' },
      body: JSON.stringify({ model: 'dme-mock-model', messages: [{ role: 'user', content: '给这个会话起个标题' }], max_tokens: 64, stream: false }),
    })
    const choice = response.json && response.json.choices ? response.json.choices[0] : null
    const usage = response.json ? response.json.usage : null

    check('MOCK-23', 'purpose-matched title entry returns a short title and passes custom usage through', response.status === 200 && choice && choice.message.content === expected.content && choice.message.content.length <= 20 && usage && usage.prompt_tokens === 12 && usage.completion_tokens === 5 && usage.total_tokens === 17, {
      status: response.status,
      content: choice && choice.message ? choice.message.content : null,
      usage,
    })

    const exit = await stopMock(mock)
    run.exit = exit
    const summary = recordLog(logFile, 'title')
    run.requests = summary.records
    // MOCK-24: title run logs the purpose (plus its own admin-shutdown record) and exits gracefully.
    const records = readJsonl(logFile)
    const titleRecords = records.filter((record) => record.url === '/v1/chat/completions')
    const shutdownRecords = records.filter((record) => record.route === 'shutdown')
    check('MOCK-24', 'title run logs the purpose and exits gracefully', titleRecords.length === 1 && titleRecords[0].purpose === 'title' && shutdownRecords.length === 1 && Boolean(exit) && exit.code === 0, {
      records: records.length,
      titleRecords: titleRecords.length,
      shutdownRecords: shutdownRecords.length,
      purpose: titleRecords.length ? titleRecords[0].purpose : null,
      exit,
    })
  } catch (error) {
    await stopMock(mock)
    check('MOCK-RUN-TITLE', 'title scenario run completed without errors', false, { error: String((error && error.message) || error) })
  }
}

// ---------------------------------------------------------------------------
// Artifacts + evidence
// ---------------------------------------------------------------------------

function runArtifacts() {
  const files = [
    MOCK_SCRIPT,
    path.join(MOCK_DIR, 'selftest.mjs'),
    path.join(SCENARIO_DIR, 'normal.json'),
    path.join(SCENARIO_DIR, 'toolcall.json'),
    path.join(SCENARIO_DIR, 'title.json'),
    path.join(MOCK_DIR, 'README.md'),
  ]
  let allPresent = true
  const problems = []
  for (const file of files) {
    let stat = null
    try {
      stat = fs.statSync(file)
    } catch {
      stat = null
    }
    const exists = Boolean(stat && stat.isFile())
    if (!exists) {
      allPresent = false
      problems.push('missing: ' + file)
    }
    artifacts.push({ path: file, exists, bytes: exists ? stat.size : null, sha256: exists ? sha256(file) : null })
  }
  let scenariosValid = true
  for (const [name, parsed] of [
    ['normal.json', normalScenario],
    ['toolcall.json', toolcallScenario],
    ['title.json', titleScenario],
  ]) {
    const ok = Array.isArray(parsed.responses) && parsed.responses.length > 0
    if (!ok) {
      scenariosValid = false
      problems.push('invalid scenario structure: ' + name)
    }
  }
  check('MOCK-25', 'deliverable files exist and all scenario files are valid JSON', allPresent && scenariosValid, {
    files: artifacts.map((entry) => ({ name: path.basename(entry.path), exists: entry.exists, bytes: entry.bytes })),
    problems,
  })
}

function buildEvidence() {
  const failedCheckIds = checks.filter((entry) => !entry.pass).map((entry) => entry.id)
  return {
    stage: '1',
    tool: 'dme-mock-llm',
    generatedAt: new Date().toISOString(),
    startedAt: runStartedAt,
    verdict: failedCheckIds.length === 0 ? 'GO' : 'NO-GO',
    environment: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      workspace: WORKSPACE,
      mockDir: MOCK_DIR,
    },
    mock: {
      script: MOCK_SCRIPT,
      modelId: 'dme-mock-model',
      bindHost: '127.0.0.1',
      egressPolicy: 'accepts loopback connections only; never opens an outbound connection (verified under the Stage 0 netguard)',
      endpoints: ['GET /v1/models', 'POST /v1/chat/completions', 'POST /__admin/shutdown'],
    },
    runs,
    checks,
    failedCheckIds,
    logs,
    artifacts,
    requestTotals: {
      loggedRequests: logs.reduce((total, entry) => total + entry.records, 0),
      normal: logs.find((entry) => entry.label === 'normal')?.records ?? 0,
      toolcall: logs.find((entry) => entry.label === 'toolcall')?.records ?? 0,
      title: logs.find((entry) => entry.label === 'title')?.records ?? 0,
    },
    notes: [
      'Streaming assertions reassemble chat.completion.chunk deltas like a real client, including tool-call arguments split over multiple deltas.',
      'Authorization is redacted before the request record is written; the self-test asserts the sentinel secret never reaches the log.',
      'The toolcall run starts the mock with NODE_OPTIONS=--require netguard.cjs; a guard-installed event with zero blocked events proves the mock never attempted egress.',
      'Transient logs and port files are written under dme-test/mock/selftest/.',
    ],
  }
}

function finish() {
  const evidence = buildEvidence()
  writeJsonFile(EVIDENCE_FILE, evidence)
  console.log('[selftest] evidence: ' + EVIDENCE_FILE)
  console.log(
    'SELFTEST_RESULT ' +
      JSON.stringify({
        verdict: evidence.verdict,
        checks: checks.length,
        failed: evidence.failedCheckIds,
        requestTotals: evidence.requestTotals,
        runs: runs.map((run) => ({ label: run.label, port: run.port, exit: run.exit })),
        evidence: EVIDENCE_FILE,
      }),
  )
  process.exit(evidence.verdict === 'GO' ? 0 : 1)
}

async function main() {
  fs.mkdirSync(RUN_DIR, { recursive: true })
  fs.mkdirSync(path.dirname(EVIDENCE_FILE), { recursive: true })
  for (const file of [MOCK_SCRIPT, NETGUARD]) {
    if (!fs.existsSync(file)) throw new Error('missing required file: ' + file)
  }
  await runNormal()
  await runToolcall()
  await runTitle()
  runArtifacts()
}

process.on('exit', () => {
  for (const child of children) {
    try {
      child.kill('SIGTERM')
    } catch {
      /* already gone */
    }
  }
})

const hardTimeout = setTimeout(() => {
  console.error('[selftest] hard timeout after 180s')
  process.exit(2)
}, 180000)
hardTimeout.unref()

main()
  .catch((error) => {
    check('MOCK-FATAL', 'self-test completed without an unexpected fatal error', false, {
      error: String((error && error.stack) || error),
    })
  })
  .finally(() => {
    clearTimeout(hardTimeout)
    for (const child of children) {
      try {
        child.kill('SIGTERM')
      } catch {
        /* already gone */
      }
    }
    finish()
  })
