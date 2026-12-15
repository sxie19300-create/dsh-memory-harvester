/**
 * dsh-memory-harvester — plugin entry (Stage 2A + 2B + 2C).
 *
 * Stage 2A: read-only offline session scanning, shadow watermark, idle gate.
 * Stage 2B (`mode:'harvest-once'` only): deterministic extraction and 2PC writes
 * of isolated candidates (`custom:harvest-inbox` / `note` /
 * `harvested,pending-review`) through the frozen CandidateWriter.
 * Stage 2C (`mode:'remote-once'` only, opt-in + authorized): one-shot isolated
 * remote extraction with local redaction, D6 budget, independent remote
 * watermark and an abortable provider call.
 *
 * Auto-scan stays permanently off: default `mode` is 'off' and every stage runs
 * only when explicitly configured. No automatic model call, no automatic
 * network, no session write, no direct memory-store access, no panel HTTP.
 *
 * Modes (config.mode):
 *   off          — only register the idle tracker (no evidence, no exit).
 *   scan-once    — one shadow scan pass; writes evidence when evidenceFile is set.
 *   idle-watch   — idle gate test mode; optional longTaskMs simulated task.
 *   harvest-once — one bounded harvest pass: reconcile -> extract -> 2PC -> local.
 *   remote-once  — one bounded remote pass: redact -> reserve -> call -> settle.
 *
 * Test entry: `node src/plugin.mjs --selftest` prints static config only.
 */
import { pathToFileURL } from 'node:url'
import {
  MODES,
  PLUGIN_NAME,
  PLUGIN_VERSION,
  defaultDbPath,
  evidenceConfig,
  normalizeConfig,
  publicConfig,
  resolveDshHome,
} from './config.mjs'
import {
  ERROR_CODES,
  readService,
  writeJsonFileAtomic,
} from './host/contract.mjs'
import { createEvidenceLog, createIdleTracker, sleep } from './idle/tracker.mjs'
import { buildScanEvidenceSkeleton, createScanner } from './scan/scanner.mjs'
import { buildHarvestEvidenceSkeleton, runHarvestOnce } from './harvest/harvester.mjs'
import { createRevocationHub } from './remote/client.mjs'
import { buildRemoteEvidenceSkeleton, runRemoteOnce } from './remote/remote-extract.mjs'

export const name = PLUGIN_NAME
export const version = PLUGIN_VERSION
/** Both host services are required by Cordis' inject contract; a missing service
 * postpones activation (no crash) rather than scanning with unknown state.
 * `llm` is deliberately NOT injected: it is only needed by `remote-once`, and a
 * missing llm service must fail closed instead of postponing plugin activation. */
export const inject = ['sessionQuery', 'agents']

/** Stage 2C: host event that revokes an in-flight remote extraction. */
export const REVOKE_EVENT = 'dme-harvester/remote-revoke'
/** Stage 2C test-only hook: ms after mode start at which the revoke event fires. */
export const REVOKE_AFTER_MS_ENV = 'DME_HARVESTER_REVOKE_AFTER_MS'

const SERVICE_WAIT_MS = 5000
const SERVICE_POLL_MS = 100
const LOG_PREFIX = '[dme-harvester]'

function logLine(line) {
  try {
    console.log(`${LOG_PREFIX} ${line}`)
  } catch {
    /* logging must never break the plugin */
  }
}

function logError(line) {
  try {
    console.error(`${LOG_PREFIX} ${line}`)
  } catch {
    /* logging must never break the plugin */
  }
}

function serviceSnapshot(ctx) {
  return {
    sessionQuery: Boolean(readService(ctx, 'sessionQuery')),
    agents: Boolean(readService(ctx, 'agents')),
    memory: Boolean(readService(ctx, 'memory')),
  }
}

function registerDisposer(ctx, handler) {
  if (!ctx || typeof ctx.on !== 'function') return
  try {
    ctx.on('dispose', handler)
  } catch {
    /* disposal hook is best effort */
  }
}

/**
 * Cordis plugin entry. Never throws: boot failures are logged and reflected in
 * evidence instead of taking the host down.
 */
export function apply(ctx, config) {
  try {
    applyInternal(ctx ?? {}, config)
  } catch (error) {
    logError(`boot error: ${String((error && error.stack) || error)}`)
  }
}

function applyInternal(ctx, rawConfig) {
  const normalized = normalizeConfig(rawConfig)
  const state = {
    config: normalized.config,
    warnings: normalized.warnings,
    services: serviceSnapshot(ctx),
    tracker: null,
    store: null,
    scanner: null,
    revocation: createRevocationHub(),
    evidenceLog: createEvidenceLog(),
    notes: [],
    exiting: false,
  }
  for (const warning of normalized.warnings) state.notes.push(warning)

  const tracker = createIdleTracker({
    ctx,
    config: state.config,
    evidenceLog: state.evidenceLog,
    // Only idle-watch exposes tracker evidence. In the default off mode (and
    // one-shot modes) recording every host session event was pure overhead.
    recordEvidence: state.config.mode === 'idle-watch',
  })
  state.tracker = tracker

  // Stage 2C revocation: a host/plugin event aborts the in-flight remote call.
  // Registered for every mode (inert while no call is in flight).
  if (ctx && typeof ctx.on === 'function') {
    try {
      ctx.on(REVOKE_EVENT, (reason) => {
        const revoked = state.revocation.revoke(typeof reason === 'string' && reason ? reason : 'revoked')
        if (revoked) state.notes.push(`remote-revoked:${String(reason ?? 'revoked')}`)
        logLine(`remote revoke event: ${String(reason ?? 'revoked')}`)
      })
    } catch (error) {
      logError(`revoke listener registration failed: ${String((error && error.message) || error)}`)
    }
  }

  registerDisposer(ctx, () => {
    try {
      tracker.dispose()
    } catch (error) {
      logError(`tracker dispose failed: ${String((error && error.message) || error)}`)
    }
    try {
      if (state.store && typeof state.store.close === 'function') state.store.close()
    } catch {
      /* best effort */
    }
  })

  logLine(`loaded v${PLUGIN_VERSION} mode=${state.config.mode} services=${JSON.stringify(state.services)}`)

  const run = dispatchMode(ctx, state)
  if (run && typeof run.catch === 'function') {
    run.catch((error) => {
      logError(`mode run failed: ${String((error && error.stack) || error)}`)
      state.notes.push(`mode-run-failed: ${String((error && error.message) || error)}`)
      if (state.config.exitAfterRun) scheduleExit(state, 1)
    })
  }
}

function dispatchMode(ctx, state) {
  switch (state.config.mode) {
    case 'off':
      return Promise.resolve()
    case 'scan-once':
      return runScanOnce(ctx, state)
    case 'idle-watch':
      return runIdleWatch(ctx, state)
    case 'harvest-once':
      return runHarvestOnceMode(ctx, state)
    case 'remote-once':
      return runRemoteOnceMode(ctx, state)
    default:
      state.notes.push(`unknown-mode:${String(state.config.mode)}`)
      return Promise.resolve()
  }
}

async function waitForServices(ctx, state, options = {}) {
  const requireMemory = options.memory === true
  const deadline = Date.now() + SERVICE_WAIT_MS
  for (;;) {
    state.services = serviceSnapshot(ctx)
    const ready =
      state.services.sessionQuery && state.services.agents && (!requireMemory || state.services.memory)
    if (ready) return state.services
    const remaining = deadline - Date.now()
    if (remaining <= 0) return state.services
    await sleep(Math.min(SERVICE_POLL_MS, Math.max(1, remaining)))
  }
}

async function openStateStore(state, options = {}) {
  if (state.store) return state.store
  // Dynamic import keeps the node:sqlite module out of `off` mode / --selftest.
  const { openStore } = await import('./store/store.mjs')
  // allowStage2B is true ONLY for harvest-once / remote-once (the only modes that
  // may write seen_digests, budget_ledger rows or advance the local/remote lanes).
  // Every other mode passes false, keeping the Stage 2A guards in force.
  const writableMode = state.config.mode === 'harvest-once' || state.config.mode === 'remote-once'
  state.store = openStore({
    path: state.config.dbPath,
    allowStage2B: options.allowStage2B === true && writableMode,
    now: () => Date.now(),
  })
  return state.store
}

async function runScanOnce(ctx, state) {
  const services = await waitForServices(ctx, state)
  if (!services.sessionQuery || !services.agents) {
    state.notes.push(`services-partial:sessionQuery=${services.sessionQuery},agents=${services.agents}`)
  }

  let evidence
  try {
    const store = await openStateStore(state)
    const scanner = createScanner({
      sessionQuery: readService(ctx, 'sessionQuery'),
      store,
      now: () => Date.now(),
      config: state.config,
      availability: () => ({ ...state.services }),
      log: (line) => logLine(`scan: ${line}`),
    })
    state.scanner = scanner
    evidence = await scanner.scanOnce({ mode: 'scan-once', notes: [...state.notes] })
  } catch (error) {
    state.notes.push(`scan-failed: ${String((error && error.message) || error)}`)
    evidence = buildScanEvidenceSkeleton({
      mode: 'scan-once',
      config: state.config,
      services: { ...state.services },
      notes: [...state.notes],
      nowMs: Date.now(),
    })
    evidence.ok = false
    evidence.db = readDbFactsSafe(state)
  }

  publishScanEvidence(state, evidence)
  return evidence
}

async function runHarvestOnceMode(ctx, state) {
  const services = await waitForServices(ctx, state, { memory: true })
  if (!services.sessionQuery || !services.agents) {
    state.notes.push(`services-partial:sessionQuery=${services.sessionQuery},agents=${services.agents}`)
  }

  let evidence
  try {
    const store = await openStateStore(state, { allowStage2B: true })
    evidence = await runHarvestOnce({
      sessionQuery: readService(ctx, 'sessionQuery'),
      memory: readService(ctx, 'memory'),
      store,
      config: state.config,
      now: () => Date.now(),
      logger: (line) => logLine(`harvest: ${line}`),
      services: { ...state.services },
      notes: [...state.notes],
    })
  } catch (error) {
    state.notes.push(`harvest-failed: ${String((error && error.message) || error)}`)
    evidence = buildHarvestEvidenceSkeleton({
      config: state.config,
      services: { ...state.services },
      notes: [...state.notes],
      nowMs: Date.now(),
    })
    evidence.ok = false
    evidence.db = readDbFactsSafe(state)
  }

  publishHarvestEvidence(state, evidence)
  return evidence
}

function publishHarvestEvidence(state, evidence) {
  logLine(
    `harvest-once ok=${evidence.ok} eligible=${evidence.extraction.eligibleSessions} ` +
      `candidates=${evidence.extraction.candidates} written=${evidence.extraction.written} ` +
      `deferred=${evidence.extraction.deferred} ` +
      `reconcile(checked=${evidence.reconcile.checked},confirmed=${evidence.reconcile.confirmed},` +
      `orphaned=${evidence.reconcile.orphaned},paused=${evidence.reconcile.paused.length}) ` +
      `eventLoopMaxMs=${evidence.eventLoop.maxMs}`,
  )
  if (state.config.evidenceFile) {
    try {
      const written = writeJsonFileAtomic(state.config.evidenceFile, evidence)
      logLine(`evidence written: ${written}`)
    } catch (error) {
      logError(`evidence write failed: ${String((error && error.message) || error)}`)
    }
  }
  // Test-only exit path: dsh-memory's persistence uses a bounded write-behind
  // window, so a hard process.exit immediately after the pass can drop the
  // just-written candidates. Production never exits here (mode is off); the
  // acceptance harness waits for this delay to observe durable records.
  if (state.config.exitAfterRun) setTimeout(() => scheduleExit(state, 0), 1500)
}

/**
 * Stage 2C `mode:'remote-once'`: one bounded, isolated remote pass.
 *
 * Zero calls unless `remote.enabled && remote.authorized && provider && model`.
 * The revocation hub is shared with the plugin-level event listener, so a
 * `dme-harvester/remote-revoke` event aborts the in-flight request immediately.
 */
async function runRemoteOnceMode(ctx, state) {
  const services = await waitForServices(ctx, state, { memory: true })
  if (!services.sessionQuery || !services.agents) {
    state.notes.push(`services-partial:sessionQuery=${services.sessionQuery},agents=${services.agents}`)
  }
  const llm = readService(ctx, 'llm')
  if (!llm) state.notes.push('llm-service-unavailable')
  armRevokeTestHook(ctx, state)

  let evidence
  try {
    const store = await openStateStore(state, { allowStage2B: true })
    evidence = await runRemoteOnce({
      sessionQuery: readService(ctx, 'sessionQuery'),
      memory: readService(ctx, 'memory'),
      llm,
      store,
      config: state.config,
      now: () => Date.now(),
      logger: (line) => logLine(`remote: ${line}`),
      notes: [...state.notes],
      revocation: state.revocation,
      env: process.env,
    })
  } catch (error) {
    state.notes.push(`remote-failed: ${String((error && error.message) || error)}`)
    evidence = buildRemoteEvidenceSkeleton({
      config: state.config,
      notes: [...state.notes],
      provider: state.config.remote.provider,
      model: state.config.remote.model,
      enabled: state.config.remote.enabled,
      authorized: state.config.remote.authorized,
    })
    evidence.ok = false
    evidence.failure = `remote-pass-threw:${String((error && error.message) || error)}`
    evidence.db = readDbFactsSafe(state)
  }

  publishRemoteEvidence(state, evidence)
  return evidence
}

/** Test-only revocation hook: fire the real event after N ms (documented). */
function armRevokeTestHook(ctx, state) {
  const raw = process.env[REVOKE_AFTER_MS_ENV]
  if (raw === undefined || raw === null || String(raw).trim() === '') return
  if (state.config.mode !== 'remote-once') {
    state.notes.push(`test-hook-ignored-outside-remote-once:${REVOKE_AFTER_MS_ENV}`)
    return
  }
  const ms = Number(String(raw).trim())
  if (!Number.isFinite(ms) || ms <= 0) {
    state.notes.push(`test-hook-invalid:${REVOKE_AFTER_MS_ENV}=${String(raw)}`)
    return
  }
  const delay = Math.min(Math.trunc(ms), 60000)
  state.notes.push(`test-hook:${REVOKE_AFTER_MS_ENV}=${delay}`)
  const timer = setTimeout(() => {
    let emitted = false
    try {
      if (ctx && typeof ctx.emit === 'function') {
        ctx.emit(REVOKE_EVENT, 'test-hook')
        emitted = true
      }
    } catch {
      emitted = false
    }
    if (!emitted) state.revocation.revoke('test-hook')
    state.notes.push('test-hook:revoke-fired')
  }, delay)
  if (typeof timer.unref === 'function') timer.unref()
}

function publishRemoteEvidence(state, evidence) {
  logLine(
    `remote-once ok=${evidence.ok} calls=${evidence.remote.calls} written=${evidence.written.length} ` +
      `blockedRedaction=${evidence.redaction.blocked} skippedAll=${evidence.remote.skippedAll} ` +
      `failure=${String(evidence.failure)} eventLoopMaxMs=${evidence.eventLoop.maxMs}`,
  )
  if (state.config.evidenceFile) {
    try {
      const written = writeJsonFileAtomic(state.config.evidenceFile, evidence)
      logLine(`evidence written: ${written}`)
    } catch (error) {
      logError(`evidence write failed: ${String((error && error.message) || error)}`)
    }
  }
  // Same bounded write-behind flush delay as harvest-once: dsh-memory persists
  // candidates asynchronously, so an immediate process.exit can drop them.
  if (state.config.exitAfterRun) setTimeout(() => scheduleExit(state, 0), 1500)
}

function readDbFactsSafe(state) {
  try {
    if (!state.store || typeof state.store.schemaInfo !== 'function') return null
    const info = state.store.schemaInfo()
    const timing = typeof state.store.timingSnapshot === 'function' ? state.store.timingSnapshot() : null
    return { ...info, maxOpMs: timing ? timing.maxOpMs : 0 }
  } catch {
    return null
  }
}

function publishScanEvidence(state, evidence) {
  logLine(
    `scan-once ok=${evidence.ok} listed=${evidence.stats.listed} eligible=${evidence.stats.eligible} ` +
      `candidates=${evidence.stats.candidates} advanced=${evidence.stats.watermarkAdvanced} ` +
      `stable=${evidence.stats.watermarkStable}`,
  )
  if (state.config.evidenceFile) {
    try {
      const written = writeJsonFileAtomic(state.config.evidenceFile, evidence)
      logLine(`evidence written: ${written}`)
    } catch (error) {
      logError(`evidence write failed: ${String((error && error.message) || error)}`)
    }
  }
  if (state.config.exitAfterRun) scheduleExit(state, 0)
}

async function runIdleWatch(ctx, state) {
  const tracker = state.tracker
  if (!tracker) return
  const { exitAfterRun, longTaskMs, evidenceFile } = state.config

  if (exitAfterRun && evidenceFile) {
    // Final flush on process exit (test mode only).
    process.once('exit', () => {
      try {
        tracker.flush(evidenceFile)
      } catch {
        /* best effort on exit */
      }
    })
  }

  if (longTaskMs > 0) {
    logLine(`idle-watch waiting for idle to run a ${longTaskMs}ms task`)
    const task = tracker.runWhenIdle(async ({ signal }) => {
      await sleep(longTaskMs, { signal })
    })
    task.then(
      () => finalizeIdleWatch(state, 'completed'),
      (error) => {
        const aborted =
          (error && error.name === 'AbortError') || (error && error.code === ERROR_CODES.TASK_ABORTED)
        finalizeIdleWatch(state, aborted ? 'aborted' : `error:${String((error && error.message) || error)}`)
      },
    )
    return
  }

  // No simulated task: publish the current snapshot so acceptance has a file.
  if (evidenceFile) {
    try {
      tracker.flush(evidenceFile)
      logLine(`idle-watch evidence written (no longTaskMs): ${evidenceFile}`)
    } catch (error) {
      logError(`evidence write failed: ${String((error && error.message) || error)}`)
    }
  }
  if (exitAfterRun) {
    setTimeout(() => scheduleExit(state, 0), 300)
  }
}

function finalizeIdleWatch(state, outcome) {
  state.notes.push(`idle-watch-outcome:${outcome}`)
  logLine(`idle-watch finished: ${outcome} state=${state.tracker ? state.tracker.state : 'unknown'}`)
  if (state.config.evidenceFile) {
    try {
      const written = state.tracker.flush(state.config.evidenceFile)
      logLine(`evidence written: ${written}`)
    } catch (error) {
      logError(`evidence write failed: ${String((error && error.message) || error)}`)
    }
  }
  if (state.config.exitAfterRun) scheduleExit(state, 0)
}

function scheduleExit(state, code) {
  if (state.exiting) return
  state.exiting = true
  const finalCode = Number.isInteger(code) ? code : 0
  setTimeout(() => {
    try {
      if (state.store && typeof state.store.close === 'function') state.store.close()
    } catch {
      /* best effort */
    }
    try {
      if (state.tracker && typeof state.tracker.dispose === 'function') state.tracker.dispose()
    } catch {
      /* best effort */
    }
    process.exit(finalCode)
  }, 20)
}

// ---------------------------------------------------------------------------
// One-shot self test entry: `node src/plugin.mjs --selftest`
// Prints static configuration only; it never opens the DB, never touches the
// host, never writes anything.
// ---------------------------------------------------------------------------

function runCli(argv) {
  const flags = new Set(argv)
  const normalized = normalizeConfig({})
  if (flags.has('--selftest')) {
    const report = {
      ok: true,
      command: '--selftest',
      plugin: PLUGIN_NAME,
      version: PLUGIN_VERSION,
      stage: '2A+2B+2C',
      node: process.version,
      platform: process.platform,
      modes: [...MODES],
      defaultConfig: publicConfig(normalized.config),
      evidenceConfig: evidenceConfig(normalized.config),
      configWarnings: normalized.warnings,
      dshHome: resolveDshHome(),
      defaultDbPath: defaultDbPath(),
      hostServices: ['sessionQuery', 'agents', 'memory', 'llm (remote-once only, never injected)'],
      remote: {
        default: 'disabled (enabled=false, authorized=false, empty provider/model)',
        mode: 'remote-once',
        requires: ['remote.enabled===true', 'remote.authorized===true', 'remote.provider', 'remote.model'],
        call: 'exactly one isolated ctx.llm.stream per message (no system/tools/history/sessionId)',
        budget: 'D6 hard caps 3/day, 24000 in/day, 4000 out/day, 8000 in/call, 1300 out/call, concurrency 1',
        revokeEvent: REVOKE_EVENT,
        testHooks: ['DME_HARVESTER_FAULT=remote-after-reserve', `${REVOKE_AFTER_MS_ENV}=<ms>`],
      },
      writeScope: {
        stateDb: '<DSH_HOME>/harvester/state.sqlite3 (configurable)',
        tables: [
          'scan_watermarks (shadow lane always; local lane only in harvest-once; remote lane only in remote-once)',
          'seen_digests (prepared/submitted/confirmed/orphaned; harvest-once / remote-once only)',
          'budget_ledger (lane=remote, reserved/settled; remote-once only; no schema change)',
        ],
        memoryCandidates:
          "custom:harvest-inbox / kind=note / tags=harvested,pending-review[,rule:<kind>][,origin:remote] " +
          '(via CandidateWriter only)',
        forbidden: [
          'sessions and session files',
          'formal memory scopes (global/project/session)',
          'any memory API except save/getByIds',
          'any ctx.llm call without an explicit configured provider/model',
          'ctx.llm calls with system/tools/toolHistory/sessionId/history',
          'raising a D6 cap above its hard constant',
        ],
      },
      autoScan: false,
      note:
        'static self-test only: no DB opened, no host service contacted, no evidence written, ' +
        'no model call, no network',
    }
    console.log(JSON.stringify(report, null, 2))
    process.exit(0)
  }
  console.log(`${LOG_PREFIX} v${PLUGIN_VERSION} — Stage 2A+2B+2C core plugin`)
  console.log('usage: node src/plugin.mjs --selftest')
  if (argv.length > 0) console.log(`unknown command: ${argv.join(' ')}`)
  process.exit(0)
}

const invokedDirectly = (() => {
  try {
    const entry = process.argv[1]
    if (!entry) return false
    return pathToFileURL(entry).href === import.meta.url
  } catch {
    return false
  }
})()

if (invokedDirectly) runCli(process.argv.slice(2))
