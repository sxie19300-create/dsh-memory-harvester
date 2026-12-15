/**
 * Stage 2C — D6 remote budget (hard caps, estimation, reserve/settle facade).
 *
 * The immutable numbers live here AND are re-clamped inside the store
 * (`store.reserveRemoteBudget`), so neither a bad config nor a buggy caller can
 * raise them. Configuration may only *lower* a limit; every clamp is reported to
 * the caller as a warning instead of failing the pass.
 *
 * Semantics implemented here (spec §0.7, §0.8, §2):
 *   - UTC calendar-day buckets (`YYYY-MM-DD`) derived from the reservation time;
 *     settlement never changes the bucket, so a settlement after UTC midnight
 *     still belongs to the reservation's day;
 *   - reserve = input upper bound (UTF-8 bytes * estimatedTokensPerByte + 64) and
 *     the per-call output cap;
 *   - settle = reported usage clamped to the reservation (fail-closed), or the
 *     reserved values when usage is missing / the call failed;
 *   - no refunds, no automatic retry, no ledger pruning.
 *
 * Nothing here performs network or model I/O.
 */
import { toFiniteInt } from '../host/contract.mjs'

/** D6 hard caps. Constants — config may only go lower. */
export const D6_CAPS = Object.freeze({
  dailyCalls: 3,
  dailyInputTokens: 24000,
  dailyOutputTokens: 4000,
  perCallInputTokens: 8000,
  perCallOutputTokens: 1300,
  concurrency: 1,
})

export const D6_CAP_KEYS = Object.freeze(Object.keys(D6_CAPS))

/** Extra fixed overhead added to the UTF-8 byte estimate (spec §0.7). */
export const INPUT_BOUND_OVERHEAD = 64

/** Usage sources accepted by `settleRemoteBudget` (also copied into evidence). */
export const USAGE_SOURCES = Object.freeze(['reported', 'reserved-fallback', 'failure-fallback'])

/**
 * UTC calendar day of a timestamp as `YYYY-MM-DD`.
 * @param {number} [atMs]
 * @returns {string}
 */
export function utcDateOf(atMs = Date.now()) {
  const time = Number.isFinite(atMs) ? atMs : Date.now()
  return new Date(time).toISOString().slice(0, 10)
}

/** UTF-8 byte length of a string (0 for non-strings). */
export function utf8ByteLength(value) {
  if (typeof value !== 'string') return 0
  return Buffer.byteLength(value, 'utf8')
}

/**
 * Resolve effective caps from the remote config block.
 *
 * Missing / invalid values fall back to the D6 constant. Values above the
 * constant are clamped and a `remote-clamped-<field>` warning is appended (the
 * config normalizer does the same, this is the second, independent guard).
 *
 * @param {object} remoteConfig `config.remote`
 * @param {string[]} [warnings] collected warnings (mutated)
 * @returns {{dailyCalls:number,dailyInputTokens:number,dailyOutputTokens:number,
 *            perCallInputTokens:number,perCallOutputTokens:number,concurrency:number}}
 */
export function effectiveCaps(remoteConfig = {}, warnings = []) {
  const config = remoteConfig && typeof remoteConfig === 'object' ? remoteConfig : {}
  const fields = [
    ['dailyCalls', 'dailyCallLimit'],
    ['dailyInputTokens', 'dailyInputTokenLimit'],
    ['dailyOutputTokens', 'dailyOutputTokenLimit'],
    ['perCallInputTokens', 'perCallInputTokenLimit'],
    ['perCallOutputTokens', 'perCallOutputTokenLimit'],
    ['concurrency', 'concurrency'],
  ]
  const caps = {}
  for (const [capKey, configKey] of fields) {
    const hard = D6_CAPS[capKey]
    const raw = config[configKey]
    if (raw === undefined || raw === null) {
      caps[capKey] = hard
      continue
    }
    const numeric = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw
    if (typeof numeric !== 'number' || !Number.isFinite(numeric)) {
      caps[capKey] = hard
      warnings.push('remote-invalid-' + configKey + ':' + String(raw))
      continue
    }
    const truncated = Math.trunc(numeric)
    if (truncated > hard) {
      caps[capKey] = hard
      warnings.push('remote-clamped-' + configKey + ':' + String(raw) + '->' + hard)
    } else if (truncated < 1) {
      caps[capKey] = 1
      warnings.push('remote-floor-' + configKey + ':' + String(raw) + '->1')
    } else {
      caps[capKey] = truncated
    }
  }
  return caps
}

/**
 * Per-call input upper bound: UTF-8 bytes * estimatedTokensPerByte + 64.
 * `estimatedTokensPerByte` is clamped to >= 1, which keeps the bound an actual
 * upper bound of `bytes + 64` (the spec's floor) or higher.
 * @param {string} text the exact prompt that would be sent
 * @param {object} [remoteConfig]
 * @returns {{bytes:number, factor:number, upperBound:number}}
 */
export function estimateInputBound(text, remoteConfig = {}) {
  const config = remoteConfig && typeof remoteConfig === 'object' ? remoteConfig : {}
  const rawFactor = config.estimatedTokensPerByte
  const numericFactor = typeof rawFactor === 'string' && rawFactor.trim() !== '' ? Number(rawFactor) : rawFactor
  const factor = Number.isFinite(numericFactor) ? Math.min(64, Math.max(1, numericFactor)) : 1
  const bytes = utf8ByteLength(text)
  return { bytes, factor, upperBound: Math.ceil(bytes * factor) + INPUT_BOUND_OVERHEAD }
}

/** Per-call `maxTokens` for the isolated call: clamped to the D6 output cap. */
export function effectiveMaxTokens(remoteConfig = {}) {
  const config = remoteConfig && typeof remoteConfig === 'object' ? remoteConfig : {}
  const requested = toFiniteInt(config.maxTokensPerCall, D6_CAPS.perCallOutputTokens, { min: 1 })
  return Math.min(requested, D6_CAPS.perCallOutputTokens)
}

function budgetCodeOf(error) {
  return error && typeof error.code === 'string' ? error.code : null
}

/** True for the store's D6 cap rejections (a cap is a stop condition, not a bug). */
export function isBudgetCapError(error) {
  return [
    'BUDGET_DAILY_CALL_CAP',
    'BUDGET_DAILY_INPUT_CAP',
    'BUDGET_DAILY_OUTPUT_CAP',
    'BUDGET_PER_CALL_INPUT_CAP',
    'BUDGET_PER_CALL_OUTPUT_CAP',
    'BUDGET_CONCURRENCY',
    'DUPLICATE_REQUEST_ID',
  ].includes(budgetCodeOf(error))
}

/**
 * Ledger facade over `store` for one remote pass.
 *
 * @param {object} deps
 * @param {import('../store/store.mjs').StateStore} deps.store opened with allowStage2B:true
 * @param {object} deps.caps effective D6 caps (`effectiveCaps`)
 * @param {()=>number} [deps.now]
 */
export function createRemoteLedger(deps = {}) {
  const store = deps.store
  const caps = deps.caps && typeof deps.caps === 'object' ? deps.caps : D6_CAPS
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const warnings = []

  function assertStore() {
    if (!store || typeof store.reserveRemoteBudget !== 'function') {
      throw new TypeError('createRemoteLedger requires an open StateStore with the Stage 2C budget API')
    }
  }

  /** Aggregated committed + reserved usage of one UTC day. */
  function usage(utcDate) {
    assertStore()
    return store.remoteDailyUsage(utcDate)
  }

  /** Outstanding remote reservations (crash leftovers). */
  function outstanding() {
    assertStore()
    return typeof store.listReservedBudgets === 'function' ? store.listReservedBudgets() : []
  }

  /**
   * Reserve one call. Throws the store's budget error codes (never swallows them).
   * @param {{requestId:string, utcDate:string, inputUpperBound:number, now?:number}} input
   * @returns {{row:object, usage:object}}
   */
  function reserve(input = {}) {
    assertStore()
    return store.reserveRemoteBudget({
      requestId: input.requestId,
      utcDate: input.utcDate,
      inputTokens: input.inputUpperBound,
      outputTokens: caps.perCallOutputTokens,
      caps,
      now: Number.isFinite(input.now) ? input.now : now(),
    })
  }

  /**
   * Settle a reservation fail-closed.
   *
   * - `usage` present (reported by the provider): `usageSource='reported'`, values
   *   clamped to the reservation so D6 can never be exceeded by a bogus report;
   * - `usage` missing but the call succeeded: reserved values,
   *   `usageSource='reserved-fallback'`;
   * - call failed / aborted / invalid finish: reserved values,
   *   `usageSource='failure-fallback'`.
   *
   * @param {{requestId:string, row:object, usage?:{input:number,output:number}|null,
   *          failed?:boolean, now?:number}} input
   * @returns {object} settled row with `usageSource` and clamp info attached
   */
  function settle(input = {}) {
    assertStore()
    const row = input.row && typeof input.row === 'object' ? input.row : {}
    const reservedInput = toFiniteInt(row.reserved_input, 0, { min: 0 })
    const reservedOutput = toFiniteInt(row.reserved_output, 0, { min: 0 })
    const failed = input.failed === true
    const reported = input.usage && typeof input.usage === 'object' ? input.usage : null
    // A zero/zero usage report is treated as "usage missing": some adapters
    // synthesize a zero usage chunk when the provider omits it, and D6 requires
    // a conservative reservation-based settlement in that case.
    const hasReported =
      reported !== null &&
      Number.isFinite(reported.input) &&
      Number.isFinite(reported.output) &&
      reported.input + reported.output > 0
    const usageSource = failed ? 'failure-fallback' : hasReported ? 'reported' : 'reserved-fallback'
    let settledInput = reservedInput
    let settledOutput = reservedOutput
    let clamped = false
    if (hasReported && !failed) {
      if (reported.input > reservedInput || reported.output > reservedOutput) {
        clamped = true
        warnings.push(`usage-exceeds-reservation:${String(reported.input)}/${String(reported.output)}`)
      }
      settledInput = Math.min(Math.max(0, Math.trunc(reported.input)), reservedInput)
      settledOutput = Math.min(Math.max(0, Math.trunc(reported.output)), reservedOutput)
    }
    const settled = store.settleRemoteBudget({
      requestId: input.requestId,
      settledInput,
      settledOutput,
      usageSource,
      now: Number.isFinite(input.now) ? input.now : now(),
    })
    if (settled) {
      settled.usageSource = usageSource
      settled.clamped = clamped
      settled.reported = hasReported && !failed ? { input: reported.input, output: reported.output } : null
    }
    return settled
  }

  return Object.freeze({ caps, usage, outstanding, reserve, settle, warnings })
}
