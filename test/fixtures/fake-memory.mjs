/**
 * Fake `ctx.memory` for Stage 2B unit tests.
 *
 * Mirrors the verified host behaviour (2026-12-11 probe) closely enough for the
 * CandidateWriter / harvester tests:
 *   - save() returns a created record with a 36-char id;
 *   - the returned scope is normalized to the bare custom name
 *     (`custom:harvest-inbox` -> `harvest-inbox`);
 *   - tags are returned exactly as passed, source is `{origin:'explicit'}`;
 *   - getByIds() accepts a full id or a prefix and returns [] when missing.
 *
 * Fault switches (state.*) let a test simulate host failures and mismatches.
 * Nothing here touches a real memory service.
 */

function uuidFromCounter(counter) {
  const part = String(counter).padStart(12, '0')
  const head = String(counter).padStart(8, '0')
  return `${head}-1111-4222-8333-${part}`
}

function cloneRecord(record) {
  return {
    ...record,
    tags: [...record.tags],
    source: { ...record.source },
  }
}

export function createFakeMemory(options = {}) {
  const clock = typeof options.now === 'function' ? options.now : () => Date.now()
  const records = new Map()
  const calls = { save: [], getByIds: [] }
  const state = {
    counter: 0,
    failNextSave: null,
    failGetByIds: null,
    saveDelayMs: 0,
    mutateScope: null,
    mutateKind: null,
    dropTag: null,
    hideOnSave: false,
  }

  function findRecord(id) {
    if (records.has(id)) return records.get(id)
    for (const record of records.values()) {
      if (record.id.startsWith(id) || id.startsWith(record.id)) return record
    }
    return null
  }

  return {
    records,
    calls,
    state,
    async save(payload) {
      calls.save.push(payload)
      if (state.saveDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, state.saveDelayMs))
      }
      if (state.failNextSave !== null) {
        const message = state.failNextSave
        state.failNextSave = null
        throw new Error(message)
      }
      state.counter += 1
      const tags = payload.tags
        .filter((tag) => tag !== state.dropTag)
        .map((tag) => String(tag))
      const record = {
        id: uuidFromCounter(state.counter),
        content: payload.content,
        scope: state.mutateScope ?? (payload.scope === 'custom:harvest-inbox' ? 'harvest-inbox' : payload.scope),
        kind: state.mutateKind ?? payload.kind,
        tags,
        importance: payload.importance,
        source: { origin: 'explicit' },
        createdAt: clock(),
      }
      if (state.hideOnSave !== true) records.set(record.id, record)
      return cloneRecord(record)
    },
    async getByIds(ids) {
      calls.getByIds.push([...ids])
      if (state.failGetByIds !== null) {
        const message = state.failGetByIds
        state.failGetByIds = null
        throw new Error(message)
      }
      const result = []
      for (const id of ids) {
        const found = findRecord(String(id))
        if (found) result.push(cloneRecord(found))
      }
      return result
    },
    /** Test-only physical deletion (the host's forget, used to simulate loss). */
    async forget(input = {}) {
      const id = input && input.id
      const found = id ? findRecord(String(id)) : null
      if (!found) return { removed: 0 }
      records.delete(found.id)
      return { removed: 1 }
    },
    drop(id) {
      const found = findRecord(String(id))
      if (found) records.delete(found.id)
      return Boolean(found)
    },
    all() {
      return [...records.values()].map(cloneRecord)
    },
    contents() {
      return [...records.values()].map((record) => record.content)
    },
    saveCount() {
      return calls.save.length
    },
  }
}
