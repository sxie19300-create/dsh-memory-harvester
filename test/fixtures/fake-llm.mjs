/**
 * Fake `ctx.llm` for the Stage 2C unit tests.
 *
 * Records the EXACT options object it receives (so isolation can be asserted),
 * and scripts the chunk stream. It behaves like a real provider iterable:
 *   - yields `{type:'text-delta', text}`, `{type:'usage', usage}`,
 *     `{type:'finish', reason}`;
 *   - honours `options.signal` (throws an AbortError when aborted, can hold a
 *     call open until aborted);
 *   - can throw, omit the usage chunk or return an invalid finish reason.
 *
 * Nothing here touches a real model, network or DSH host.
 */

function abortError() {
  const error = new Error('fake-llm aborted')
  error.name = 'AbortError'
  error.code = 'ABORT_ERR'
  return error
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(abortError())
      return
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    function cleanup() {
      clearTimeout(timer)
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort)
      }
    }
    function onAbort() {
      cleanup()
      reject(abortError())
    }
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}

const DEFAULT_SCRIPT = Object.freeze({
  text: '{"candidates":[]}',
  usage: { inputTokens: 12, outputTokens: 4 },
  finish: 'stop',
  omitUsage: false,
  throwBefore: null,
  throwAfterText: null,
  blockUntilAbort: false,
  startDelayMs: 0,
  chunkDelayMs: 0,
})

/**
 * @param {object} [options]
 * @param {string[]} [options.providers] listed provider ids
 * @param {object} [options.script] initial script overrides
 */
export function createFakeLlm(options = {}) {
  const calls = []
  const state = {
    providers: Array.isArray(options.providers) ? [...options.providers] : ['dme-mock'],
    script: { ...DEFAULT_SCRIPT, ...(options.script ?? {}) },
    providerListError: null,
  }

  function listProviders() {
    if (state.providerListError !== null) return Promise.reject(new Error(state.providerListError))
    return state.providers.map((id) => ({ id }))
  }

  async function* stream(streamOptions) {
    calls.push(streamOptions)
    const script = { ...DEFAULT_SCRIPT, ...state.script }
    const signal = streamOptions && streamOptions.signal
    const checkAbort = () => {
      if (signal && signal.aborted) throw abortError()
    }

    if (script.startDelayMs > 0) await delay(script.startDelayMs, signal)
    checkAbort()
    if (script.throwBefore) throw new Error(script.throwBefore)

    if (script.blockUntilAbort) {
      // Hold the call open until the controller aborts (revocation/timeout test).
      await new Promise((resolve, reject) => {
        if (signal && signal.aborted) {
          reject(abortError())
          return
        }
        let settled = false
        const finish = (fn, value) => {
          if (settled) return
          settled = true
          fn(value)
        }
        const timer = setTimeout(() => finish(resolve), 5000)
        if (typeof timer.unref === 'function') timer.unref()
        if (signal && typeof signal.addEventListener === 'function') {
          signal.addEventListener('abort', () => {
            clearTimeout(timer)
            finish(reject, abortError())
          }, { once: true })
        }
      })
      checkAbort()
    }

    if (script.text) {
      if (script.chunkDelayMs > 0) await delay(script.chunkDelayMs, signal)
      checkAbort()
      yield { type: 'text-delta', text: script.text }
    }
    if (script.throwAfterText) throw new Error(script.throwAfterText)
    checkAbort()
    if (!script.omitUsage && script.usage) {
      yield { type: 'usage', usage: { ...script.usage } }
    }
    checkAbort()
    yield { type: 'finish', reason: script.finish }
  }

  return {
    calls,
    state,
    stream,
    listProviders,
    /** Number of provider calls actually attempted. */
    callCount() {
      return calls.length
    },
    /** Snapshot of the last exact options object. */
    lastOptions() {
      return calls.length > 0 ? calls[calls.length - 1] : null
    },
  }
}
