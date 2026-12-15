#!/usr/bin/env node
// DME Stage 1 mock LLM server: an OpenAI-compatible endpoint for the isolated
// DSH host. It replaces the real model so Stage 1 can run with zero egress.
//
// Contract:
//   - listens on 127.0.0.1:0 (ephemeral port) and prints exactly one JSON line:
//       {"port":N,"url":"http://127.0.0.1:N/v1"}
//   - writes the same info (plus pid/host/scenario) to --port-file
//   - appends one JSONL record per request to --log:
//       {ts, method, url, headers, body, ...diagnostics}
//     `authorization` (and a few other credential headers) are replaced with
//     "[redacted]" before anything is written.
//   - GET  /v1/models            -> {"object":"list","data":[{...}]}
//   - POST /v1/chat/completions  -> scenario-driven, stream (SSE) or plain JSON
//   - POST /__admin/shutdown     -> local graceful-exit helper for self-tests
//   - anything else              -> 404 and still logged
//
// The server only *accepts* loopback connections; it never opens an outbound
// connection itself. Run it with the Stage 0 netguard preloaded to prove that.
//
// Scenario format (see scenarios/):
//   { "name": "...", "default_content": "...", "responses": [ entry, ... ] }
// or just an array of entries. Each entry supports:
//   content           string   assistant text (omit for tool-call-only turns)
//   tool_calls        array    OpenAI tool calls; arguments may be an object or
//                              a JSON string
//   finish_reason     string   default: "tool_calls" when tool_calls present,
//                              otherwise "stop"
//   usage             object   {prompt_tokens, completion_tokens, total_tokens}
//   delay_ms          number   wait this long before answering (default 0)
//   chunk_size        number   split streamed content/arguments into N-char
//                              deltas (default: one delta)
//   chunk_delay_ms    number   pause between streamed deltas (default 0)
//   stream_arguments  boolean  stream tool-call arguments incrementally
//   match             object   consume this entry only when the request
//                              matches; otherwise it stays queued for a later
//                              request. Keys: last_role, has_tools,
//                              last_contains, last_name, tool_name, purpose,
//                              stream, model.
//
// Queue rules: entries are consumed in order. An entry without `match` is
// consumed when it reaches the head of the queue. An entry with `match` is
// consumed only when its conditions hold; while it waits, later entries are
// not consumed. When nothing is left (or nothing matches), the fallback text
// is --default-content, else scenario.default_content, else a built-in line.

import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import process from 'node:process'

const HOST = '127.0.0.1'
const MODEL_ID = 'dme-mock-model'
const MAX_BODY_BYTES = 32 * 1024 * 1024
const REDACTED = '[redacted]'
const REDACT_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'api-key',
  'cookie',
  'set-cookie',
])
const BUILTIN_DEFAULT_CONTENT = 'DME mock LLM: no scenario response is configured for this request.'
const MATCH_KEYS = new Set([
  'last_role',
  'has_tools',
  'last_contains',
  'last_name',
  'tool_name',
  'purpose',
  'stream',
  'model',
])

const state = {
  options: null,
  scenario: { name: null, defaultContent: null, responses: [] },
  cursor: 0,
  completions: 0,
  requests: 0,
  server: null,
  startedAt: new Date().toISOString(),
  closing: false,
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function fail(message) {
  console.error('[mock-llm] ' + message)
  process.exit(2)
}

function parseArgs(argv) {
  const options = { scenario: null, log: null, portFile: null, defaultContent: null, port: 0, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    const takeValue = () => {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) fail('missing value for ' + flag)
      index += 1
      return value
    }
    if (flag === '--scenario') options.scenario = takeValue()
    else if (flag === '--log') options.log = takeValue()
    else if (flag === '--port-file') options.portFile = takeValue()
    else if (flag === '--default-content') options.defaultContent = takeValue()
    else if (flag === '--port') {
      const port = Number(takeValue())
      if (!Number.isInteger(port) || port < 0 || port > 65535) fail('--port must be an integer 0..65535')
      options.port = port
    } else if (flag === '--help' || flag === '-h') options.help = true
    else fail('unknown argument: ' + flag)
  }
  return options
}

function printUsage() {
  console.log(
    [
      'Usage: node mock-llm.mjs [options]',
      '',
      '  --scenario <file>        scenario JSON (queue of scripted responses)',
      '  --log <file>             append one JSONL record per request',
      '  --port-file <file>       write {port,url,host,address,pid,...} JSON here',
      '  --default-content <txt>  fallback text when the scenario queue is done',
      '  --port <n>               listen port (default 0 = ephemeral)',
      '  -h, --help               show this help',
      '',
      'Always binds 127.0.0.1 only. Prints one JSON line {"port":N,"url":...} on',
      'start, then serves GET /v1/models and POST /v1/chat/completions.',
    ].join('\n'),
  )
}

// ---------------------------------------------------------------------------
// Scenario loading
// ---------------------------------------------------------------------------

function normalizeScenarioToolCall(raw, where) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(where + ' must be an object')
  const source = raw.function && typeof raw.function === 'object' ? raw.function : raw
  const name = source.name
  if (typeof name !== 'string' || !name.trim()) fail(where + ': function.name must be a non-empty string')
  let args = source.arguments
  if (args === undefined || args === null) args = '{}'
  else if (typeof args !== 'string') args = JSON.stringify(args)
  const type = raw.type === undefined ? 'function' : raw.type
  if (type !== 'function') fail(where + ': type must be "function"')
  const id = typeof raw.id === 'string' && raw.id ? raw.id : null
  return { id, type: 'function', function: { name, arguments: args } }
}

function validateMatch(raw, where) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(where + ': match must be an object')
  for (const [key, value] of Object.entries(raw)) {
    if (!MATCH_KEYS.has(key)) fail(where + ': unsupported match key "' + key + '"')
    if (key === 'has_tools' || key === 'stream') {
      if (typeof value !== 'boolean') fail(where + ': match.' + key + ' must be a boolean')
    } else if (key === 'last_role' || key === 'purpose') {
      const ok = typeof value === 'string' || (Array.isArray(value) && value.every((item) => typeof item === 'string'))
      if (!ok) fail(where + ': match.' + key + ' must be a string or an array of strings')
    } else if (typeof value !== 'string') {
      fail(where + ': match.' + key + ' must be a string')
    }
  }
  return raw
}

function normalizeUsage(raw, where) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(where + ': usage must be an object')
  const usage = {}
  for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens']) {
    const value = raw[key]
    if (value === undefined) continue
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) fail(where + ': usage.' + key + ' must be a non-negative number')
    usage[key] = value
  }
  if (usage.prompt_tokens !== undefined && usage.completion_tokens !== undefined && usage.total_tokens === undefined) {
    usage.total_tokens = usage.prompt_tokens + usage.completion_tokens
  }
  return usage
}

function normalizeEntry(raw, index) {
  const where = 'scenario response #' + index
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(where + ' must be an object')
  const forcedStatus = raw.status === undefined ? 0 : raw.status
  if (!Number.isInteger(forcedStatus) || forcedStatus < 0 || forcedStatus > 599) fail(where + ': status must be an integer 0..599')

  let content
  if (raw.content === undefined || raw.content === null) content = undefined
  else if (typeof raw.content === 'string') content = raw.content
  else fail(where + ': content must be a string')

  let toolCalls = []
  if (raw.tool_calls !== undefined) {
    if (!Array.isArray(raw.tool_calls)) fail(where + ': tool_calls must be an array')
    toolCalls = raw.tool_calls.map((call, callIndex) => normalizeScenarioToolCall(call, where + ' tool_calls[' + callIndex + ']'))
  }
  if (content === undefined && toolCalls.length === 0 && !(forcedStatus >= 400)) fail(where + ': needs "content" or "tool_calls"')

  let finishReason = null
  if (raw.finish_reason !== undefined) {
    if (typeof raw.finish_reason !== 'string' || !raw.finish_reason) fail(where + ': finish_reason must be a non-empty string')
    finishReason = raw.finish_reason
  }

  const delayMs = raw.delay_ms === undefined ? 0 : raw.delay_ms
  if (typeof delayMs !== 'number' || !Number.isFinite(delayMs) || delayMs < 0) fail(where + ': delay_ms must be a non-negative number')

  // Stage 2C additions: forced HTTP error and usage suppression for anomaly tests.
  const status = forcedStatus
  const omitUsage = raw.omit_usage === undefined ? false : raw.omit_usage
  if (typeof omitUsage !== 'boolean') fail(where + ': omit_usage must be a boolean')

  const chunkSize = raw.chunk_size === undefined ? 0 : raw.chunk_size
  if (!Number.isInteger(chunkSize) || chunkSize < 0) fail(where + ': chunk_size must be a non-negative integer')

  const chunkDelayMs = raw.chunk_delay_ms === undefined ? 0 : raw.chunk_delay_ms
  if (typeof chunkDelayMs !== 'number' || !Number.isFinite(chunkDelayMs) || chunkDelayMs < 0) fail(where + ': chunk_delay_ms must be a non-negative number')

  const streamArguments = raw.stream_arguments === undefined ? false : raw.stream_arguments
  if (typeof streamArguments !== 'boolean') fail(where + ': stream_arguments must be a boolean')

  return {
    content,
    toolCalls,
    finishReason,
    usage: raw.usage === undefined ? null : normalizeUsage(raw.usage, where),
    status,
    omitUsage,
    delayMs,
    chunkSize,
    chunkDelayMs,
    streamArguments,
    match: raw.match === undefined ? null : validateMatch(raw.match, where),
  }
}

function loadScenario(file) {
  if (!file) return { name: null, defaultContent: null, responses: [] }
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    fail('cannot read scenario ' + file + ': ' + String((error && error.message) || error))
  }
  let entriesRaw
  let defaultContent = null
  let name = path.basename(file, path.extname(file))
  if (Array.isArray(raw)) {
    entriesRaw = raw
  } else if (raw && typeof raw === 'object') {
    if (typeof raw.name === 'string') name = raw.name
    if (typeof raw.default_content === 'string') defaultContent = raw.default_content
    const list = raw.responses !== undefined ? raw.responses : raw.queue !== undefined ? raw.queue : raw.items
    if (!Array.isArray(list)) fail('scenario ' + file + ' must be a JSON array or an object with a "responses" array')
    entriesRaw = list
  } else {
    fail('scenario ' + file + ' must be a JSON array or an object')
  }
  return { name, defaultContent, responses: entriesRaw.map(normalizeEntry) }
}

// ---------------------------------------------------------------------------
// Request helpers
// ---------------------------------------------------------------------------

function logEvent(event, detail) {
  if (detail === undefined) console.error('[mock-llm] ' + event)
  else console.error('[mock-llm] ' + event + ' ' + JSON.stringify(detail))
}

function redactHeaders(rawHeaders) {
  const headers = {}
  for (const [name, value] of Object.entries(rawHeaders || {})) {
    const lower = name.toLowerCase()
    if (REDACT_HEADERS.has(lower)) {
      headers[lower] = REDACTED
      continue
    }
    headers[lower] = Array.isArray(value) ? value.map((item) => String(item)) : String(value === undefined ? '' : value)
  }
  return headers
}

// PURPOSE is not part of the OpenAI protocol, but the DSH host may carry the
// call site in a header or in an extra body field. Record whatever we find so a
// later stage can prove which purpose each model call had.
function extractPurpose(headers, body) {
  const candidates = []
  for (const [name, value] of Object.entries(headers || {})) {
    if (/purpose/i.test(name)) candidates.push({ source: 'header:' + name, value: String(value) })
  }
  const walk = (node, depth, prefix) => {
    if (!node || typeof node !== 'object' || depth > 3 || candidates.length >= 12) return
    for (const [key, value] of Object.entries(node)) {
      if (/purpose/i.test(key) && (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')) {
        candidates.push({ source: prefix + key, value: String(value) })
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        walk(value, depth + 1, prefix + key + '.')
      }
    }
  }
  walk(body, 1, 'body.')
  return { purpose: candidates.length ? candidates[0].value : null, candidates }
}

function summarizeMessages(body) {
  const messages = Array.isArray(body && body.messages) ? body.messages : []
  const last = messages.length ? messages[messages.length - 1] : null
  return {
    count: messages.length,
    lastRole: last && typeof last === 'object' ? last.role !== undefined ? last.role : null : null,
  }
}

function summarizeTools(body) {
  const tools = Array.isArray(body && body.tools) ? body.tools : []
  const names = tools.map((tool) => {
    if (tool && tool.function && typeof tool.function.name === 'string') return tool.function.name
    if (tool && typeof tool.name === 'string') return tool.name
    return 'unknown'
  })
  return { count: tools.length, names: names.slice(0, 100) }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        settled = true
        reject(Object.assign(new Error('request body exceeds ' + MAX_BODY_BYTES + ' bytes'), { status: 413 }))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', (error) => {
      if (settled) return
      settled = true
      reject(error)
    })
  })
}

// ---------------------------------------------------------------------------
// Scenario queue + matching
// ---------------------------------------------------------------------------

const FALLBACK_ENTRY = {
  content: undefined,
  toolCalls: [],
  finishReason: null,
  usage: null,
  delayMs: 0,
  chunkSize: 0,
  chunkDelayMs: 0,
  streamArguments: false,
  match: null,
}

function matchContext(body, purpose) {
  const messages = Array.isArray(body && body.messages) ? body.messages : []
  const last = messages.length ? messages[messages.length - 1] : null
  let lastText = ''
  if (last && typeof last === 'object') {
    if (typeof last.content === 'string') lastText = last.content
    else if (last.content !== undefined) lastText = JSON.stringify(last.content)
  }
  return {
    last_role: last && typeof last === 'object' ? last.role !== undefined ? last.role : null : null,
    last_name: last && typeof last === 'object' ? last.name !== undefined ? last.name : last.tool_name !== undefined ? last.tool_name : null : null,
    last_contains_text: lastText,
    has_tools: Array.isArray(body && body.tools) && body.tools.length > 0,
    model: body && typeof body.model === 'string' ? body.model : null,
    stream: Boolean(body && body.stream === true),
    purpose,
  }
}

function matchesConditions(match, context) {
  for (const [key, expected] of Object.entries(match)) {
    if (key === 'last_role') {
      if (Array.isArray(expected) ? !expected.includes(context.last_role) : context.last_role !== expected) return false
    } else if (key === 'has_tools') {
      if (context.has_tools !== expected) return false
    } else if (key === 'last_contains') {
      if (!context.last_contains_text.includes(expected)) return false
    } else if (key === 'last_name' || key === 'tool_name') {
      if (context.last_name !== expected) return false
    } else if (key === 'purpose') {
      if (Array.isArray(expected) ? !expected.includes(context.purpose) : context.purpose !== expected) return false
    } else if (key === 'stream') {
      if (context.stream !== expected) return false
    } else if (key === 'model') {
      if (context.model !== expected) return false
    } else {
      return false
    }
  }
  return true
}

function takeEntry(body, purpose) {
  const entries = state.scenario.responses
  const context = matchContext(body, purpose)
  for (let index = state.cursor; index < entries.length; index += 1) {
    const entry = entries[index]
    if (entry.match) {
      if (matchesConditions(entry.match, context)) {
        state.cursor = index + 1
        return { entry, index }
      }
      continue
    }
    if (index !== state.cursor) break
    state.cursor = index + 1
    return { entry, index }
  }
  return { entry: FALLBACK_ENTRY, index: null }
}

function defaultContentFor() {
  if (state.options.defaultContent !== null) return state.options.defaultContent
  if (state.scenario.defaultContent !== null) return state.scenario.defaultContent
  return BUILTIN_DEFAULT_CONTENT
}

// ---------------------------------------------------------------------------
// Response construction
// ---------------------------------------------------------------------------

function estimateUsage(body, text) {
  const messages = Array.isArray(body && body.messages) ? body.messages : []
  let promptChars = 0
  try {
    promptChars = JSON.stringify(messages).length
  } catch {
    promptChars = 0
  }
  const prompt = Math.max(1, Math.ceil(promptChars / 4))
  const completion = Math.max(0, Math.ceil(String(text === undefined || text === null ? '' : text).length / 4))
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion }
}

function normalizeToolCall(raw, index) {
  return {
    id: raw.id || 'call_dme_mock_' + (index + 1),
    type: 'function',
    function: { name: raw.function.name, arguments: raw.function.arguments },
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function splitString(text, size) {
  const value = String(text === undefined || text === null ? '' : text)
  if (!Number.isInteger(size) || size <= 0 || value.length <= size) return value.length ? [value] : []
  const pieces = []
  for (let offset = 0; offset < value.length; offset += size) pieces.push(value.slice(offset, offset + size))
  return pieces
}

function writeJson(res, status, payload, headOnly) {
  const text = JSON.stringify(payload)
  if (!res.headersSent) {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
    })
  }
  if (headOnly) res.end()
  else res.end(text)
}

function errorBody(code, message) {
  return { error: { message, type: 'invalid_request_error', code } }
}

async function sendStream(res, { id, created, model, content, toolCalls, finishReason, usage, entry, includeUsage }) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  if (typeof res.flushHeaders === 'function') res.flushHeaders()

  const base = { id, object: 'chat.completion.chunk', created, model, system_fingerprint: 'dme-mock' }
  const alive = () => !res.writableEnded && !res.destroyed
  const emit = (chunk) => {
    if (!alive()) return false
    res.write('data: ' + JSON.stringify(chunk) + '\n\n')
    return true
  }
  const emitChoices = (delta, finish = null) => emit({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })

  emitChoices({ role: 'assistant' })

  for (let index = 0; index < toolCalls.length && alive(); index += 1) {
    const call = toolCalls[index]
    if (entry.streamArguments) {
      emitChoices({ tool_calls: [{ index, id: call.id, type: 'function', function: { name: call.function.name, arguments: '' } }] })
      for (const piece of splitString(call.function.arguments, entry.chunkSize)) {
        if (entry.chunkDelayMs > 0) await sleep(entry.chunkDelayMs)
        if (!alive()) break
        emitChoices({ tool_calls: [{ index, function: { arguments: piece } }] })
      }
    } else {
      emitChoices({
        tool_calls: [{ index, id: call.id, type: 'function', function: { name: call.function.name, arguments: call.function.arguments } }],
      })
    }
  }

  if (typeof content === 'string' && content.length > 0) {
    for (const piece of splitString(content, entry.chunkSize)) {
      if (entry.chunkDelayMs > 0) await sleep(entry.chunkDelayMs)
      if (!alive()) break
      emitChoices({ content: piece })
    }
  }

  emitChoices({}, finishReason)

  // OpenAI only sends usage on a stream when stream_options.include_usage is set.
  if (includeUsage) emit({ ...base, choices: [], usage })

  if (alive()) {
    res.write('data: [DONE]\n\n')
    res.end()
  }
}

async function handleChat({ res, body, record, purpose }) {
  const selection = takeEntry(body, purpose)
  const entry = selection.entry
  record.response.scenarioIndex = selection.index

  if (entry.delayMs > 0) {
    record.response.delayMs = entry.delayMs
    await sleep(entry.delayMs)
  }

  if (entry.status >= 400) {
    record.response.kind = 'error'
    record.response.status = entry.status
    writeJson(res, entry.status, errorBody('mock_forced_error', 'scenario forced HTTP ' + entry.status, entry.status))
    return
  }

  const model = typeof body.model === 'string' && body.model.trim() ? body.model : MODEL_ID
  const id = 'chatcmpl-dme-mock-' + (state.completions += 1)
  const created = Math.floor(Date.now() / 1000)
  const toolCalls = entry.toolCalls.map(normalizeToolCall)

  let content
  if (typeof entry.content === 'string') content = entry.content
  else if (toolCalls.length > 0) content = null
  else content = defaultContentFor()

  const finishReason = entry.finishReason || (toolCalls.length > 0 ? 'tool_calls' : 'stop')
  const usage = entry.usage || estimateUsage(body, content !== null ? content : JSON.stringify(toolCalls))
  const streaming = body.stream === true
  const includeUsage = Boolean(body.stream_options && body.stream_options.include_usage === true) && !entry.omitUsage

  record.response.kind = streaming ? 'chat.completion.chunk' : 'chat.completion'
  record.response.status = 200
  record.response.finishReason = finishReason
  record.response.usage = entry.omitUsage ? null : usage

  if (streaming) {
    await sendStream(res, { id, created, model, content, toolCalls, finishReason, usage, entry, includeUsage })
    return
  }

  const message = { role: 'assistant', content: content === null ? null : content }
  if (toolCalls.length > 0) message.tool_calls = toolCalls
  const payload = {
    id,
    object: 'chat.completion',
    created,
    model,
    system_fingerprint: 'dme-mock',
    choices: [{ index: 0, message, logprobs: null, finish_reason: finishReason }],
  }
  if (!entry.omitUsage) payload.usage = usage
  writeJson(res, 200, payload)
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

function resolveRoute(method, url) {
  const pathname = String(url || '/').split('?')[0].split('#')[0].replace(/\/+$/, '') || '/'
  const lower = pathname.toLowerCase()
  if (lower === '/v1/models' || lower === '/models') return 'models'
  if (lower === '/v1/chat/completions' || lower === '/chat/completions') return 'chat'
  if (lower === '/__admin/shutdown') return 'shutdown'
  return 'unknown'
}

async function dispatch({ res, method, url, body, route, record, purpose }) {
  if (route === 'models') {
    if (method !== 'GET' && method !== 'HEAD') {
      record.response.kind = 'error'
      record.response.status = 405
      writeJson(res, 405, errorBody('method_not_allowed', 'GET /v1/models only'))
      return
    }
    record.response.kind = 'models'
    record.response.status = 200
    writeJson(
      res,
      200,
      { object: 'list', data: [{ id: MODEL_ID, object: 'model', created: 0, owned_by: 'dme-mock' }] },
      method === 'HEAD',
    )
    return
  }

  if (route === 'chat') {
    if (method !== 'POST') {
      record.response.kind = 'error'
      record.response.status = 405
      writeJson(res, 405, errorBody('method_not_allowed', 'POST /v1/chat/completions only'))
      return
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      record.response.kind = 'error'
      record.response.status = 400
      writeJson(res, 400, errorBody('invalid_json', record.bodyParseError ? 'request body is not valid JSON' : 'request body must be a JSON object'))
      return
    }
    await handleChat({ res, body, record, purpose })
    return
  }

  if (route === 'shutdown') {
    record.response.kind = 'admin-shutdown'
    record.response.status = 200
    writeJson(res, 200, { ok: true, willExit: true, pid: process.pid })
    setImmediate(() => shutdown('admin-shutdown'))
    return
  }

  record.response.kind = 'error'
  record.response.status = 404
  writeJson(res, 404, errorBody('unknown_path', 'no route for ' + method + ' ' + url))
}

// ---------------------------------------------------------------------------
// Logging + lifecycle
// ---------------------------------------------------------------------------

function appendRecord(record) {
  const file = state.options.log
  if (!file) return
  try {
    fs.appendFileSync(file, JSON.stringify(record) + '\n')
  } catch (error) {
    logEvent('log-write-failed', { message: String((error && error.message) || error) })
  }
}

function shutdown(reason) {
  if (state.closing) return
  state.closing = true
  logEvent('shutdown', { reason })
  const timer = setTimeout(() => {
    logEvent('shutdown-forced', { reason, requests: state.requests })
    process.exit(0)
  }, 3000)
  timer.unref()
  state.server.close(() => {
    clearTimeout(timer)
    logEvent('closed', { reason, requests: state.requests, completions: state.completions })
    process.exit(0)
  })
  if (typeof state.server.closeIdleConnections === 'function') state.server.closeIdleConnections()
}

async function handleRequest(req, res) {
  const startedAt = Date.now()
  const requestIndex = (state.requests += 1)
  const method = req.method || 'GET'
  const url = req.url || '/'
  const headers = redactHeaders(req.headers)
  const route = resolveRoute(method, url)
  const record = {
    ts: new Date().toISOString(),
    method,
    url,
    headers,
    body: null,
    requestIndex,
    route,
    purpose: null,
    purposeCandidates: [],
    model: null,
    stream: false,
    messages: null,
    declaredTools: null,
    response: { kind: null, status: null, scenarioIndex: null, finishReason: null, delayMs: 0, ms: null },
  }

  let bodyText = ''
  try {
    bodyText = await readBody(req)
  } catch (error) {
    record.bodyReadError = String((error && error.message) || error)
    record.response.kind = 'error'
    record.response.status = 413
    if (!res.headersSent) writeJson(res, 413, errorBody('body_too_large', 'request body exceeds ' + MAX_BODY_BYTES + ' bytes or could not be read'))
    else {
      try {
        res.end()
      } catch {
        /* socket already gone */
      }
    }
    record.response.ms = Date.now() - startedAt
    appendRecord(record)
    return
  }

  let body = null
  if (bodyText.trim()) {
    try {
      body = JSON.parse(bodyText)
    } catch (error) {
      record.bodyParseError = String((error && error.message) || error)
    }
  }
  record.body = body !== null ? body : bodyText ? bodyText.slice(0, 8000) : null

  const purposeInfo = extractPurpose(headers, body)
  record.purpose = purposeInfo.purpose
  record.purposeCandidates = purposeInfo.candidates
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    record.model = typeof body.model === 'string' ? body.model : null
    record.stream = body.stream === true
    record.messages = summarizeMessages(body)
    record.declaredTools = summarizeTools(body)
  }

  try {
    await dispatch({ res, method, url, body, route, record, purpose: record.purpose })
  } catch (error) {
    record.response.kind = 'error'
    record.response.error = String((error && error.message) || error)
    if (!res.headersSent) {
      writeJson(res, 500, errorBody('internal_error', 'mock handler failed: ' + record.response.error))
    } else {
      try {
        res.end()
      } catch {
        /* socket already gone */
      }
    }
  } finally {
    record.response.ms = Date.now() - startedAt
    appendRecord(record)
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    printUsage()
    return
  }
  state.options = options
  state.scenario = loadScenario(options.scenario)
  if (options.log) fs.mkdirSync(path.dirname(path.resolve(options.log)), { recursive: true })
  if (options.portFile) fs.mkdirSync(path.dirname(path.resolve(options.portFile)), { recursive: true })

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((error) => {
      logEvent('handler-error', { message: String((error && error.message) || error) })
      try {
        if (!res.headersSent) writeJson(res, 500, errorBody('internal_error', 'mock handler failed'))
        else res.end()
      } catch {
        /* socket already gone */
      }
    })
  })
  state.server = server

  server.on('clientError', (error, socket) => {
    logEvent('client-error', { message: String((error && error.message) || error) })
    try {
      socket.destroy()
    } catch {
      /* already destroyed */
    }
  })
  server.on('close', () => {
    if (!state.closing) logEvent('server-closed')
  })
  server.on('error', (error) => {
    console.error('[mock-llm] server error: ' + String((error && error.message) || error))
    process.exit(1)
  })

  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGBREAK', () => shutdown('SIGBREAK'))

  server.listen(options.port, HOST, () => {
    const address = server.address()
    const info = { port: address.port, url: 'http://' + HOST + ':' + address.port + '/v1' }
    if (options.portFile) {
      const portFile = {
        ...info,
        host: HOST,
        address: address.address,
        pid: process.pid,
        scenario: state.scenario.name,
        startedAt: state.startedAt,
      }
      try {
        fs.writeFileSync(options.portFile, JSON.stringify(portFile, null, 2) + '\n')
      } catch (error) {
        logEvent('port-file-write-failed', { message: String((error && error.message) || error) })
      }
    }
    // Exactly one JSON line on stdout: the machine-readable startup contract.
    process.stdout.write(JSON.stringify(info) + '\n')
    logEvent('listening', { port: info.port, scenario: state.scenario.name, log: options.log })
  })
}

main()
