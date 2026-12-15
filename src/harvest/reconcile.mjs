/**
 * Stage 2B reconciliation + conservative 2PC recovery.
 *
 * Runs before every harvest pass and only READS memory (`getByIds`). It never
 * writes, deletes, forgets, re-writes or retries anything.
 *
 * Semantics (spec §7):
 *   - submitted / confirmed rows with a memory_record_id: read it back.
 *       found      -> markConfirmed (idempotent);
 *       not found  -> markOrphaned + report. The store cannot distinguish
 *                     "deleted" from "archived/not visible", so a missing record
 *                     is treated as permanently unavailable and NEVER re-written.
 *   - prepared rows (crash leftovers): never retried. They are reported as
 *     `paused` on every pass and require manual review.
 *   - a read error is NOT "not found": the row is reported as an error and its
 *     status is left untouched (no orphan, no rewrite).
 */
import { isNonEmptyString } from '../host/contract.mjs'

export const RECONCILE_LIST_LIMIT = 2000

const PREPARED_PAUSE_REASON = 'crash-leftover prepared state; manual review required'

function recordsFrom(result) {
  if (Array.isArray(result)) return result
  if (result && Array.isArray(result.records)) return result.records
  if (result && Array.isArray(result.items)) return result.items
  return []
}

function recordMatchesId(record, id) {
  if (!record || typeof record !== 'object') return false
  if (typeof record.id !== 'string' || record.id.length === 0) return false
  return record.id === id || record.id.startsWith(id) || id.startsWith(record.id)
}

/** Read one record through memory.getByIds (the only reconciler memory call). */
export async function lookupMemoryRecord(memory, memoryRecordId) {
  if (!isNonEmptyString(memoryRecordId)) return null
  const result = await memory.getByIds([memoryRecordId])
  const records = recordsFrom(result)
  return records.find((record) => recordMatchesId(record, memoryRecordId)) ?? null
}

/**
 * @param {object} deps
 * @param {object} deps.store StateStore opened with allowStage2B:true
 * @param {object} deps.memory memory facade (getByIds only)
 * @param {() => number} [deps.now]
 * @param {(line:string)=>void} [deps.logger]
 * @returns {Promise<{checked:number,confirmed:number,orphaned:number,orphanedRecords:Array<object>,paused:Array<object>,errors:Array<object>,ok:boolean}>}
 */
export async function reconcile(deps = {}) {
  const { store, memory } = deps
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const log = typeof deps.logger === 'function' ? deps.logger : () => {}
  const at = now()
  const result = {
    checked: 0,
    confirmed: 0,
    orphaned: 0,
    orphanedRecords: [],
    paused: [],
    errors: [],
    ok: true,
  }

  if (!store || typeof store.listSeenDigests !== 'function') {
    result.ok = false
    result.errors.push({ reason: 'state-store-unavailable' })
    return result
  }
  if (!memory || typeof memory.getByIds !== 'function') {
    result.ok = false
    result.errors.push({ reason: 'memory-unavailable' })
    return result
  }

  let submitted = []
  let confirmed = []
  let prepared = []
  try {
    submitted = store.listSeenDigests({ status: 'submitted', limit: RECONCILE_LIST_LIMIT })
    confirmed = store.listSeenDigests({ status: 'confirmed', limit: RECONCILE_LIST_LIMIT })
    prepared = store.listSeenDigests({ status: 'prepared', limit: RECONCILE_LIST_LIMIT })
  } catch (error) {
    result.ok = false
    result.errors.push({ reason: `list-failed: ${String((error && error.message) || error)}` })
    return result
  }

  for (const row of [...submitted, ...confirmed]) {
    const candidateKey = row.candidate_key
    const memoryRecordId = row.memory_record_id
    if (!isNonEmptyString(memoryRecordId)) {
      // A submitted/confirmed row without a record id cannot be verified.
      result.paused.push({
        candidateKey,
        sourceKey: row.source_key,
        memoryRecordId: null,
        status: 'paused',
        reason: `${row.status} row without memory_record_id; manual review required`,
      })
      continue
    }
    result.checked += 1
    let record
    try {
      record = await lookupMemoryRecord(memory, memoryRecordId)
    } catch (error) {
      // Unknown != missing: never orphan on a read error.
      result.ok = false
      result.errors.push({
        candidateKey,
        memoryRecordId,
        reason: `read-failed: ${String((error && error.message) || error)}`,
      })
      continue
    }
    if (record) {
      if (row.status === 'confirmed') {
        // Already terminal and verified again: do not rewrite updated_at on
        // every pass (this used to be one UPDATE per confirmed row per pass).
        result.confirmed += 1
        continue
      }
      // submitted -> confirmed
      try {
        store.markConfirmed(candidateKey, at)
      } catch (error) {
        result.ok = false
        result.errors.push({
          candidateKey,
          memoryRecordId,
          reason: `confirm-failed: ${String((error && error.message) || error)}`,
        })
        continue
      }
      result.confirmed += 1
      continue
    }
    try {
      store.markOrphaned(candidateKey, 'record-not-found', at)
    } catch (error) {
      result.ok = false
      result.errors.push({
        candidateKey,
        memoryRecordId,
        reason: `orphan-failed: ${String((error && error.message) || error)}`,
      })
      continue
    }
    result.orphaned += 1
    result.orphanedRecords.push({
      candidateKey,
      memoryRecordId,
      reason: 'record-not-found (deleted or archived)',
    })
    log(`reconcile: orphaned ${String(candidateKey)} (record ${String(memoryRecordId)} not found)`)
  }

  for (const row of prepared) {
    result.paused.push({
      candidateKey: row.candidate_key,
      sourceKey: row.source_key,
      memoryRecordId: row.memory_record_id ?? null,
      status: 'paused',
      reason: PREPARED_PAUSE_REASON,
    })
    log(`reconcile: paused prepared leftover ${String(row.candidate_key)} (not retried)`)
  }

  return result
}
