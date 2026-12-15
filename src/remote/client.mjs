/**
 * Stage 2C — isolated one-shot `ctx.llm.stream` client.
 *
 * Hard contract (spec §0.3):
 *   - one call per message, with EXACTLY these options:
 *       provider, model, messages (one user text block), maxTokens, signal
 *     and nothing else: no system, no tools, no toolHistory, no sessionId, no
 *     history, no stop, no temperature.
 *   - provider/model come from explicit config only (never inferred);
 *   - a fresh AbortController per call; the call is aborted on revocation or
 *     timeout;
 *   - the call is only made after `ctx.llm.listProviders()` lists the configured
 *     provider (read-only readiness probe, no model traffic);
 *   - usage is captured from `usage` chunks and normalised; a missing usage chunk
 *     is reported as `usage:null` so the caller can settle at the reservation.
 *
 * This module performs no network I/O of its own: the only model-facing call is
 * `llm.stream`, and the only registry call is `llm.listProviders`.
 */
import { D6_CAPS } from './budget.mjs'
import { isNonEmptyString, toFiniteInt } from '../host/contract.mjs'

export const CLIENT_DEFAULTS = Object.freeze({
  timeoutMs: 60000,
  providerWaitMs: 8000,
  providerPollMs: 100,
})

/** Error codes/messages are strings: this module returns results, never throws. */
export const CALL_FAILURE_REASONS = Object.freeze([
  'llm-unavailable',
  'llm-listproviders-unavailable',
  'provider-not-configured',
  'provider-list-invalid',
  'provider-unavailable',
  'stream-failed',
  'invalid-finish',
  'revoked',
  'timeout',
  'aborted',
])

/** Abortable sleep (used for provider polling only). */
export function sleep(ms, signal) {
  const delay = Number.isFinite(ms) ? Math.max(0, ms) : 0
  return new Promise((resolve) => {
    if (signal && signal.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, delay)
    function cleanup() {
      clearTimeout(timer)
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort)
      }
    }
    function onAbort() {
      cleanup()
      resolve()
    }
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}

/**
 * Revocation hub: the plugin's `dme-harvester/remote-revoke` listener calls
 * `revoke(reason)`; every in-flight call is attached and is aborted immediately.
 */
export function createRevocationHub() {
  const controllers = new Set()
  const state = { revoked: false, reason: null, revokedAt: null }

  function abortAll() {
    for (const controller of [...controllers]) {
      try {
        controller.abort(state.reason ?? 'revoked')
      } catch {
        /* abort must never throw */
      }
    }
    controllers.clear()
  }

  return {
    /** Revoke once (idempotent). Returns true when this call actually revoked. */
    revoke(reason = 'revoked') {
      if (state.revoked) return false
      state.revoked = true
      state.reason = isNonEmptyString(reason) ? reason : 'revoked'
      state.revokedAt = Date.now()
      abortAll()
      return true
    },
    /** Attach an in-flight controller; aborts it right away when already revoked. */
    attach(controller) {
      if (!controller || typeof controller.abort !== 'function') {
        return () => {}
      }
      if (state.revoked) {
        try {
          controller.abort(state.reason ?? 'revoked')
        } catch {
          /* abort must never throw */
        }
        return () => {}
      }
      controllers.add(controller)
      return () => {
        controllers.delete(controller)
      }
    },
    isRevoked() {
      return state.revoked
    },
    snapshot() {
      return { revoked: state.revoked, reason: state.reason }
    },
  }
}

/** Normalise a provider usage chunk: `{input, output}` or null when unknown. */
export function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null
  const pick = (...keys) => {
    let sawZero = false
    for (const key of keys) {
      const value = usage[key]
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        const number = Math.trunc(value)
        if (number > 0) return number
        sawZero = true
      }
    }
    return sawZero ? 0 : null
  }
  const input = pick('inputTokens', 'promptTokens', 'input_tokens', 'prompt_tokens')
  const output = pick('outputTokens', 'completionTokens', 'output_tokens', 'completion_tokens')
  // A one-sided report is NOT a complete reported usage: the missing side must
  // settle at its reservation (fail-closed), never silently at zero.
  if (input === null || output === null) return null
  return { input, output }
}

function providerIdsOf(list) {
  if (!Array.isArray(list)) return null
  return list
    .map((entry) => {
      if (typeof entry === 'string') return entry
      if (entry && typeof entry === 'object') {
        if (typeof entry.id === 'string') return entry.id
        if (typeof entry.provider === 'string') return entry.provider
      }
      return null
    })
    .filter((id) => isNonEmptyString(id))
}

/**
 * Poll `llm.listProviders()` until the configured provider appears.
 * This is a read-only registry query: no model call is made here.
 * @returns {Promise<{ok:boolean, reason?:string, providers?:string[]}>}
 */
export async function waitForProvider(deps = {}) {
  const { llm } = deps
  const provider = deps.provider
  const waitMs = toFiniteInt(deps.waitMs, CLIENT_DEFAULTS.providerWaitMs, { min: 0, max: 60000 })
  const pollMs = toFiniteInt(deps.pollMs, CLIENT_DEFAULTS.providerPollMs, { min: 1, max: 5000 })
  const signal = deps.signal && typeof deps.signal === 'object' ? deps.signal : null
  if (!llm || typeof llm.listProviders !== 'function') {
    return { ok: false, reason: 'llm-listproviders-unavailable' }
  }
  if (!isNonEmptyString(provider)) return { ok: false, reason: 'provider-not-configured' }
  const deadline = Date.now() + waitMs
  for (;;) {
    if (signal && signal.aborted) return { ok: false, reason: 'revoked' }
    let listed
    try {
      listed = await llm.listProviders()
    } catch {
      return { ok: false, reason: 'provider-list-invalid' }
    }
    const ids = providerIdsOf(listed)
    if (ids === null) return { ok: false, reason: 'provider-list-invalid' }
    if (ids.includes(provider)) return { ok: true, providers: ids }
    const remaining = deadline - Date.now()
    if (remaining <= 0) return { ok: false, reason: 'provider-unavailable', providers: ids }
    await sleep(Math.min(pollMs, remaining), signal)
  }
}

/**
 * Build the isolated stream options. Exported so tests can assert the EXACT
 * shape that goes over the wire.
 * @param {{provider:string, model:string, prompt:string, maxTokens?:number, signal?:AbortSignal}} input
 */
export function buildStreamOptions(input = {}) {
  const { provider, model, prompt } = input
  if (!isNonEmptyString(provider)) throw new TypeError('buildStreamOptions requires a non-empty provider')
  if (!isNonEmptyString(model)) throw new TypeError('buildStreamOptions requires a non-empty model')
  if (!isNonEmptyString(prompt)) throw new TypeError('buildStreamOptions requires a non-empty prompt')
  const requested = toFiniteInt(input.maxTokens, D6_CAPS.perCallOutputTokens, { min: 1 })
  const maxTokens = Math.min(requested, D6_CAPS.perCallOutputTokens)
  const options = {
    provider,
    model,
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
    maxTokens,
    signal: input.signal,
  }
  // Freeze so no later stage can smuggle a field (system/tools/sessionId/...).
  return Object.freeze(options)
}

function isAbortError(error) {
  if (!error) return false
  return error.name === 'AbortError' || error.name === 'TimeoutError' || error.code === 'ABORT_ERR'
}

const VALID_FINISH_REASONS = Object.freeze(['stop', 'end', 'completed', 'complete', 'stop-sequence', 'max-tokens'])

/**
 * Consume one `llm.stream` iterable.
 * @param {{llm:object, options:object}} deps
 * @returns {Promise<{ok:boolean, text:string, usage:{input:number,output:number}|null,
 *   finish:string|null, reason?:string, aborted?:boolean, detail?:string}>}
 */
export async function streamOnce(deps = {}) {
  const { llm, options } = deps
  if (!llm || typeof llm.stream !== 'function') {
    return { ok: false, text: '', usage: null, finish: null, reason: 'llm-unavailable' }
  }
  let iterator
  try {
    iterator = llm.stream(options)
  } catch (error) {
    return {
      ok: false,
      text: '',
      usage: null,
      finish: null,
      reason: options && options.signal && options.signal.aborted ? 'revoked' : 'stream-failed',
      detail: String((error && error.message) || error),
    }
  }
  let text = ''
  let usage = null
  let finish = null
  let finishFailure = null
  try {
    for await (const chunk of iterator) {
      if (!chunk || typeof chunk !== 'object') continue
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      else if (chunk.type === 'usage') {
        const normalised = normalizeUsage(chunk.usage)
        if (normalised) {
          usage = usage
            ? {
                input: Math.max(usage.input, normalised.input),
                output: Math.max(usage.output, normalised.output),
              }
            : normalised
        }
      } else if (chunk.type === 'finish') {
        // FinishReason is a tagged object ({kind:'stop'|'error'|...}) in the
        // StreamChunk contract; accept a plain string too for forward tolerance.
        const reason = chunk.reason
        const kind = reason && typeof reason === 'object' ? reason.kind : reason
        if (typeof kind === 'string') finish = kind
        if (reason && typeof reason === 'object' && reason.failure) finishFailure = reason.failure
      }
    }
  } catch (error) {
    const aborted = Boolean(options && options.signal && options.signal.aborted) || isAbortError(error)
    return {
      ok: false,
      text,
      usage,
      finish,
      aborted,
      reason: aborted ? 'revoked' : 'stream-failed',
      detail: String((error && error.message) || error),
    }
  }
  if (options && options.signal && options.signal.aborted) {
    return { ok: false, text, usage, finish, aborted: true, reason: 'revoked' }
  }
  if (finish === 'error') {
    const detail = finishFailure ? `provider-error:${String(finishFailure.code || finishFailure.message)}` : 'provider-error'
    return { ok: false, text, usage, finish, reason: 'provider-error', detail }
  }
  if (finish === 'aborted') {
    return { ok: false, text, usage, finish, aborted: true, reason: 'aborted' }
  }
  // A stream that ends without an explicit finish marker is not a confirmed
  // success; tool-calls would mean the provider ignored the tools-free request.
  if (finish === null || !VALID_FINISH_REASONS.includes(finish)) {
    return { ok: false, text, usage, finish, reason: 'invalid-finish', detail: `finish=${String(finish)}` }
  }
  return { ok: true, text, usage, finish }
}

/**
 * One isolated call: fresh AbortController, revocation binding, timeout, cleanup.
 *
 * @param {object} deps
 * @param {object} deps.llm ctx.llm
 * @param {string} deps.provider explicit config provider
 * @param {string} deps.model explicit config model
 * @param {string} deps.prompt already-redacted prompt
 * @param {number} [deps.maxTokens] clamped to <= 1300
 * @param {number} [deps.timeoutMs]
 * @param {object} [deps.revocation] revocation hub (createRevocationHub)
 * @param {(options:object)=>void} [deps.onOptions] test hook to snapshot exact options
 * @returns {Promise<object>} streamOnce result + { options, timedOut }
 */
export async function runIsolatedCall(deps = {}) {
  const hub = deps.revocation && typeof deps.revocation.attach === 'function' ? deps.revocation : null
  const external = deps.signal && typeof deps.signal === 'object' ? deps.signal : null
  if (hub && hub.isRevoked()) {
    return { ok: false, text: '', usage: null, finish: null, reason: 'revoked', aborted: true }
  }
  if (external && external.aborted) {
    return { ok: false, text: '', usage: null, finish: null, reason: 'aborted', aborted: true }
  }
  const controller = new AbortController()
  const timeoutMs = toFiniteInt(deps.timeoutMs, CLIENT_DEFAULTS.timeoutMs, { min: 1, max: 600000 })
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    try {
      controller.abort('timeout')
    } catch {
      /* abort must never throw */
    }
  }, timeoutMs)
  if (typeof timer.unref === 'function') timer.unref()
  const detach = hub ? hub.attach(controller) : () => {}
  const onExternalAbort = () => {
    try {
      controller.abort('aborted')
    } catch {
      /* abort must never throw */
    }
  }
  if (external && typeof external.addEventListener === 'function') {
    external.addEventListener('abort', onExternalAbort, { once: true })
  }
  const options = buildStreamOptions({
    provider: deps.provider,
    model: deps.model,
    prompt: deps.prompt,
    maxTokens: deps.maxTokens,
    signal: controller.signal,
  })
  if (typeof deps.onOptions === 'function') {
    try {
      deps.onOptions(options)
    } catch {
      /* a test hook must never break the call path */
    }
  }
  try {
    const result = await streamOnce({ llm: deps.llm, options })
    if (!result.ok && timedOut) return { ...result, reason: 'timeout', timedOut: true }
    return { ...result, timedOut }
  } finally {
    clearTimeout(timer)
    detach()
    if (external && typeof external.removeEventListener === 'function') {
      external.removeEventListener('abort', onExternalAbort)
    }
  }
}
