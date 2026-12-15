/**
 * Test-only fault injection for the Stage 2B 2PC and the Stage 2C remote call.
 *
 * `DME_HARVESTER_FAULT=after-prepared|after-write` makes the harvester call
 * process.exit(9) exactly at the corresponding 2PC hook, simulating a crash
 * between "prepared" and "submitted" (after-prepared) or after the memory write
 * but before "submitted" (after-write). Nothing else is affected.
 *
 * `DME_HARVESTER_FAULT=remote-after-reserve` (Stage 2C) exits right AFTER the D6
 * reservation was committed and BEFORE the provider call, simulating a crash that
 * leaves an outstanding `reserved` budget row (which the next pass must pause on).
 *
 * The hook is INERT unless all of:
 *   - `config.mode` is the mode that owns the hook (`harvest-once` / `remote-once`)
 *   - the environment variable is set to a hook supported by that mode
 *   - no explicit injector was supplied by the caller (tests inject a recorder)
 *
 * No extra state is written: a fault is a process exit, and recovery is proven by
 * the next pass seeing the leftover rows.
 */
export const FAULT_ENV = 'DME_HARVESTER_FAULT'
export const FAULT_MODES = Object.freeze(['after-prepared', 'after-write', 'remote-after-reserve'])
export const FAULT_EXIT_CODE = 9

/** Which hooks may fire in which mode. */
export const FAULT_MODES_BY_MODE = Object.freeze({
  'harvest-once': Object.freeze(['after-prepared', 'after-write']),
  'remote-once': Object.freeze(['remote-after-reserve']),
})

/**
 * Resolve the active fault mode.
 *
 * `DME_HARVESTER_FAULT` wins over the test-only config flags
 * `faultAfterPrepared` / `faultAfterWrite`. Nothing is armed outside the owning
 * mode, and a hook that belongs to another mode is ignored (with a warning).
 * @param {{env?:object, config?:object}} [input]
 * @returns {{mode:string|null, warning:string|null}}
 */
export function resolveFaultMode(input = {}) {
  const env = input.env ?? process.env
  const config = input.config ?? {}
  const raw = env && typeof env[FAULT_ENV] === 'string' ? env[FAULT_ENV].trim() : ''
  const allowed = FAULT_MODES_BY_MODE[config.mode]
  const fromConfig =
    config.faultAfterPrepared === true
      ? 'after-prepared'
      : config.faultAfterWrite === true
        ? 'after-write'
        : null

  if (raw) {
    if (!allowed) {
      // Legacy wording kept stable: every non-owning mode reports the same ignore.
      return { mode: null, warning: `fault-env-ignored-outside-harvest-once:${raw}` }
    }
    if (!FAULT_MODES.includes(raw)) {
      return { mode: null, warning: `fault-env-unknown:${raw}` }
    }
    if (!allowed.includes(raw)) {
      return { mode: null, warning: `fault-env-wrong-mode:${raw}:${config.mode}` }
    }
    return { mode: raw, warning: null }
  }

  if (fromConfig === null) return { mode: null, warning: null }
  if (config.mode !== 'harvest-once') {
    return { mode: null, warning: `fault-config-ignored-outside-harvest-once:${fromConfig}` }
  }
  return { mode: fromConfig, warning: null }
}

/**
 * Create a fault injector.
 * @param {object} [options]
 * @param {object} [options.env]
 * @param {object} [options.config]
 * @param {(code:number)=>void} [options.exit] test seam; defaults to process.exit
 * @param {(line:string)=>void} [options.log]
 * @returns {{mode:string|null, armed:boolean, at:(hook:string)=>void, warnings:string[]}}
 */
export function createFaultInjector(options = {}) {
  const resolved = resolveFaultMode({ env: options.env, config: options.config })
  const exit = typeof options.exit === 'function' ? options.exit : (code) => process.exit(code)
  const log = typeof options.log === 'function' ? options.log : () => {}
  const warnings = resolved.warning ? [resolved.warning] : []

  function at(hook) {
    if (resolved.mode === null || resolved.mode !== hook) return
    log(`fault-injection: ${hook} -> exit(${FAULT_EXIT_CODE})`)
    exit(FAULT_EXIT_CODE)
  }

  return {
    mode: resolved.mode,
    armed: resolved.mode !== null,
    warnings,
    at,
  }
}

/** Inert injector (used when the caller disables fault handling explicitly). */
export function createInertFaultInjector() {
  return { mode: null, armed: false, warnings: [], at() {} }
}
