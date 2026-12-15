/**
 * Harvester config: defaults, DSH_HOME resolution and lenient normalization.
 *
 * Normalization NEVER throws: a malformed Loader config must not break plugin
 * boot. Invalid values fall back to their defaults and are reported as
 * warnings, which the plugin copies into the evidence file `notes`.
 */
import os from 'node:os'
import path from 'node:path'
import {
  isNonEmptyString,
  isPlainObject,
  toBoolean,
  toFiniteInt,
} from './host/contract.mjs'
import { D6_CAPS } from './remote/budget.mjs'

export const PLUGIN_NAME = 'dme-harvester'
export const PLUGIN_VERSION = '0.1.0'
export const MODES = Object.freeze(['off', 'scan-once', 'idle-watch', 'harvest-once', 'remote-once'])

/**
 * Stage 2B internal constants — NOT user-configurable.
 *
 * `memoryScope` is the fixed isolation scope every harvested candidate is
 * written to; the CandidateWriter hard-codes the same value and the config
 * surface only accepts the exact constant (any override is rejected with a
 * warning and ignored). `extractorVersion` labels rows for evidence only and is
 * deliberately excluded from candidate identity.
 */
export const MEMORY_SCOPE = 'custom:harvest-inbox'
export const DEFAULT_EXTRACTOR_VERSION = 'stage2b-local-v1'
export const MAX_CANDIDATES_PER_SCAN_LIMIT = 50

/**
 * Stage 2C remote defaults — LOCAL-ONLY BY DEFAULT.
 *
 * `enabled`/`authorized` are both `false` and `provider`/`model` are empty, so a
 * default install makes zero `ctx.llm` calls. All limits are clamped to the D6
 * hard caps (`remote/budget.mjs`): config may only LOWER them, never raise them.
 */
export const DEFAULT_REMOTE_CONFIG = Object.freeze({
  enabled: false,
  authorized: false,
  provider: '',
  model: '',
  maxTokensPerCall: D6_CAPS.perCallOutputTokens,
  timeoutMs: 60000,
  providerWaitMs: 8000,
  dailyCallLimit: D6_CAPS.dailyCalls,
  dailyInputTokenLimit: D6_CAPS.dailyInputTokens,
  dailyOutputTokenLimit: D6_CAPS.dailyOutputTokens,
  perCallInputTokenLimit: D6_CAPS.perCallInputTokens,
  perCallOutputTokenLimit: D6_CAPS.perCallOutputTokens,
  concurrency: D6_CAPS.concurrency,
  estimatedTokensPerByte: 1,
})

/** Internal D6 clamp table: [remote field, hard cap, lower bound]. */
const REMOTE_LIMIT_FIELDS = Object.freeze([
  ['maxTokensPerCall', D6_CAPS.perCallOutputTokens, 1],
  ['dailyCallLimit', D6_CAPS.dailyCalls, 1],
  ['dailyInputTokenLimit', D6_CAPS.dailyInputTokens, 1],
  ['dailyOutputTokenLimit', D6_CAPS.dailyOutputTokens, 1],
  ['perCallInputTokenLimit', D6_CAPS.perCallInputTokens, 1],
  ['perCallOutputTokenLimit', D6_CAPS.perCallOutputTokens, 1],
  ['concurrency', D6_CAPS.concurrency, 1],
])

const REMOTE_NUMBER_FIELDS = Object.freeze([
  ['timeoutMs', 60000, { min: 1, max: 600000 }],
  ['providerWaitMs', 8000, { min: 0, max: 60000 }],
])

const KNOWN_REMOTE_KEYS = new Set([
  'enabled',
  'authorized',
  'provider',
  'model',
  'timeoutMs',
  'providerWaitMs',
  'estimatedTokensPerByte',
  ...REMOTE_LIMIT_FIELDS.map(([field]) => field),
])

/**
 * Lenient normalisation of the `remote` block (never throws).
 * @param {unknown} raw
 * @param {string[]} warnings mutated with `config:remote-*` entries
 * @returns {object} effective remote config
 */
export function normalizeRemoteConfig(raw, warnings = []) {
  const config = { ...DEFAULT_REMOTE_CONFIG }
  if (raw === undefined || raw === null) return config
  if (!isPlainObject(raw)) {
    warnings.push('config:remote-not-an-object')
    return config
  }
  for (const key of Object.keys(raw)) {
    if (!KNOWN_REMOTE_KEYS.has(key)) warnings.push(`config:remote-unknown-key:${key}`)
  }
  for (const field of ['enabled', 'authorized']) {
    const value = raw[field]
    if (value === undefined || value === null) continue
    config[field] = toBoolean(value, false)
    if (typeof value !== 'boolean') warnings.push(`config:remote-coerced-${field}:${String(value)}`)
  }
  for (const field of ['provider', 'model']) {
    const value = raw[field]
    if (value === undefined || value === null) continue
    if (typeof value === 'string') config[field] = value.trim()
    else warnings.push(`config:remote-invalid-${field}:${String(value)}`)
  }
  for (const [field, fallback, bounds] of REMOTE_NUMBER_FIELDS) {
    const value = raw[field]
    if (value === undefined || value === null) continue
    const parsed = toFiniteInt(value, fallback, bounds)
    config[field] = parsed
    if (parsed === fallback && value !== fallback) {
      warnings.push(`config:remote-invalid-${field}:${String(value)}`)
    }
  }
  if (raw.estimatedTokensPerByte !== undefined && raw.estimatedTokensPerByte !== null) {
    const value = raw.estimatedTokensPerByte
    const numeric = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
    if (typeof numeric === 'number' && Number.isFinite(numeric)) {
      const clamped = Math.min(64, Math.max(1, numeric))
      config.estimatedTokensPerByte = clamped
      if (clamped !== numeric) {
        warnings.push('config:remote-clamped-estimatedTokensPerByte:' + String(value) + '->' + clamped)
      }
    } else {
      warnings.push('config:remote-invalid-estimatedTokensPerByte:' + String(value))
    }
  }
  for (const [field, hard, lower] of REMOTE_LIMIT_FIELDS) {
    const value = raw[field]
    if (value === undefined || value === null) continue
    const numeric = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
    if (typeof numeric !== 'number' || !Number.isFinite(numeric)) {
      config[field] = hard
      warnings.push('config:remote-invalid-' + field + ':' + String(value))
      continue
    }
    const truncated = Math.trunc(numeric)
    if (truncated > hard) {
      config[field] = hard
      warnings.push('config:remote-clamped-' + field + ':' + String(value) + '->' + hard)
    } else if (truncated < lower) {
      config[field] = lower
      warnings.push('config:remote-floor-' + field + ':' + String(value) + '->' + lower)
    } else {
      config[field] = truncated
    }
  }
  return config
}

/**
 * DSH_HOME: explicit env wins, otherwise <home>/.dsh.
 * (Read-only: used to derive the default state DB path.)
 */
export function resolveDshHome(env = process.env) {
  const fromEnv = env && typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  if (fromEnv) return path.resolve(fromEnv)
  const home = (env && (env.USERPROFILE || env.HOME)) || os.homedir()
  return path.join(home, '.dsh')
}

/** Default own state DB: <DSH_HOME>/harvester/state.sqlite3 */
export function defaultDbPath(env = process.env) {
  return path.join(resolveDshHome(env), 'harvester', 'state.sqlite3')
}

export const DEFAULT_CONFIG = Object.freeze({
  dbPath: null, // resolved at normalization time
  mode: 'off',
  evidenceFile: null,
  exitAfterRun: false,
  idleMs: 120000,
  sessionIdleMs: 21600000,
  scanLimit: 200,
  maxMessageChars: 2000,
  maxSessionChars: 8000,
  longTaskMs: 0,
  // --- Stage 2B ---
  extractorVersion: DEFAULT_EXTRACTOR_VERSION,
  maxCandidatesPerScan: 5,
  eventLoopResolutionMs: 20,
  memoryScope: MEMORY_SCOPE, // internal constant, user override rejected
  faultAfterPrepared: false, // test-only mirror of DME_HARVESTER_FAULT=after-prepared
  faultAfterWrite: false, // test-only mirror of DME_HARVESTER_FAULT=after-write
  // --- Stage 2C (local-only by default: enabled+authorized false, empty route) ---
  remote: DEFAULT_REMOTE_CONFIG,
})

const NUMBER_FIELDS = Object.freeze([
  ['idleMs', 120000, { min: 0 }],
  ['sessionIdleMs', 21600000, { min: 0 }],
  ['scanLimit', 200, { min: 0 }],
  ['maxMessageChars', 2000, { min: 1 }],
  ['maxSessionChars', 8000, { min: 1 }],
  ['longTaskMs', 0, { min: 0 }],
  ['maxCandidatesPerScan', 5, { min: 1, max: MAX_CANDIDATES_PER_SCAN_LIMIT }],
  ['eventLoopResolutionMs', 20, { min: 1, max: 1000 }],
])

const BOOLEAN_FIELDS = Object.freeze([
  ['exitAfterRun', false],
  ['faultAfterPrepared', false],
  ['faultAfterWrite', false],
])

const KNOWN_KEYS = new Set([
  'dbPath',
  'mode',
  'evidenceFile',
  'extractorVersion',
  'memoryScope',
  'remote',
  ...NUMBER_FIELDS.map(([field]) => field),
  ...BOOLEAN_FIELDS.map(([field]) => field),
])

function resolvePathValue(value, baseDir) {
  if (!isNonEmptyString(value)) return null
  return path.isAbsolute(value) ? path.normalize(value) : path.resolve(baseDir, value)
}

/**
 * Normalize a raw Loader/apply config.
 * @param {object} raw
 * @param {object} [options]
 * @param {object} [options.env] environment (defaults to process.env)
 * @param {string} [options.cwd] base dir for relative paths (defaults to process.cwd())
 * @returns {{ config: object, warnings: string[] }}
 */
export function normalizeConfig(raw = {}, options = {}) {
  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  const warnings = []
  const input = isPlainObject(raw) ? raw : {}
  if (!isPlainObject(raw) && raw !== undefined && raw !== null) warnings.push('config:not-an-object')

  for (const key of Object.keys(input)) {
    if (!KNOWN_KEYS.has(key)) warnings.push(`config:unknown-key:${key}`)
  }

  const mode = typeof input.mode === 'string' && MODES.includes(input.mode) ? input.mode : null
  if (input.mode !== undefined && mode === null) warnings.push(`config:invalid-mode:${String(input.mode)}`)

  const dbPath = resolvePathValue(input.dbPath, cwd) ?? defaultDbPath(env)
  const evidenceFile = resolvePathValue(input.evidenceFile, cwd)

  const config = {
    dbPath,
    mode: mode ?? 'off',
    evidenceFile,
    exitAfterRun: false,
    idleMs: 120000,
    sessionIdleMs: 21600000,
    scanLimit: 200,
    maxMessageChars: 2000,
    maxSessionChars: 8000,
    longTaskMs: 0,
    extractorVersion: DEFAULT_EXTRACTOR_VERSION,
    maxCandidatesPerScan: 5,
    eventLoopResolutionMs: 20,
    memoryScope: MEMORY_SCOPE,
    faultAfterPrepared: false,
    faultAfterWrite: false,
    remote: { ...DEFAULT_REMOTE_CONFIG },
  }

  for (const [field, fallback, bounds] of NUMBER_FIELDS) {
    const rawValue = input[field]
    if (rawValue === undefined || rawValue === null) continue
    const parsed = toFiniteInt(rawValue, fallback, bounds)
    if (parsed !== fallback || rawValue === fallback) {
      config[field] = parsed
    }
    if (parsed === fallback && rawValue !== fallback) {
      warnings.push(`config:invalid-${field}:${String(rawValue)}`)
    }
  }

  // extractorVersion is a free-form label used for evidence only (never identity).
  if (input.extractorVersion !== undefined && input.extractorVersion !== null) {
    if (isNonEmptyString(input.extractorVersion) && input.extractorVersion.length <= 64) {
      config.extractorVersion = input.extractorVersion.trim()
    } else {
      warnings.push(`config:invalid-extractorVersion:${String(input.extractorVersion)}`)
    }
  }

  // memoryScope is an internal constant: any attempted override is rejected and
  // the hard-coded scope wins. This keeps Stage 2B isolated by construction.
  if (input.memoryScope !== undefined && input.memoryScope !== null && input.memoryScope !== MEMORY_SCOPE) {
    warnings.push(`config:memoryScope-not-overridable:${String(input.memoryScope)}`)
  }

  for (const [field, fallback] of BOOLEAN_FIELDS) {
    const rawValue = input[field]
    if (rawValue === undefined || rawValue === null) continue
    const parsed = toBoolean(rawValue, fallback)
    config[field] = parsed
    if (typeof rawValue !== 'boolean') warnings.push(`config:coerced-${field}:${String(rawValue)}`)
  }

  // Stage 2C: `remote` is a nested, lenient block (invalid values fall back to
  // local-only defaults and are reported; caps above D6 are clamped downwards).
  config.remote = normalizeRemoteConfig(input.remote, warnings)

  return { config, warnings }
}

/**
 * The config subset written into evidence files.
 * Paths live in dedicated fields (`db.path`), so they are not repeated here.
 */
export function evidenceConfig(config) {
  return {
    mode: config.mode,
    idleMs: config.idleMs,
    sessionIdleMs: config.sessionIdleMs,
    scanLimit: config.scanLimit,
    maxMessageChars: config.maxMessageChars,
    maxSessionChars: config.maxSessionChars,
    longTaskMs: config.longTaskMs,
    exitAfterRun: config.exitAfterRun,
    // Stage 2B. `autoScan` is always false: automatic scanning stays opt-in/off.
    extractorVersion: config.extractorVersion ?? DEFAULT_EXTRACTOR_VERSION,
    maxCandidatesPerScan: config.maxCandidatesPerScan ?? 5,
    autoScan: false,
  }
}

/** Full effective config (selftest/debug output). */
export function publicConfig(config) {
  return {
    dbPath: config.dbPath,
    mode: config.mode,
    evidenceFile: config.evidenceFile,
    exitAfterRun: config.exitAfterRun,
    idleMs: config.idleMs,
    sessionIdleMs: config.sessionIdleMs,
    scanLimit: config.scanLimit,
    maxMessageChars: config.maxMessageChars,
    maxSessionChars: config.maxSessionChars,
    longTaskMs: config.longTaskMs,
    extractorVersion: config.extractorVersion,
    maxCandidatesPerScan: config.maxCandidatesPerScan,
    eventLoopResolutionMs: config.eventLoopResolutionMs,
    memoryScope: config.memoryScope,
    faultAfterPrepared: config.faultAfterPrepared,
    faultAfterWrite: config.faultAfterWrite,
    // Stage 2C: remote is local-only by default (enabled/authorized false, empty route).
    remote: { ...(config.remote ?? DEFAULT_REMOTE_CONFIG) },
  }
}
