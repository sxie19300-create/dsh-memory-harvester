/**
 * writer.test.mjs — CandidateWriter (D3 runtime guard).
 *
 * Pure in-memory: a fake memory facade only, no DSH host, no DB, no network.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  ACCEPTED_SCOPES,
  CANDIDATE_IMPORTANCE,
  CANDIDATE_KIND,
  CANDIDATE_SCOPE,
  CandidateWriterError,
  MAX_CONTENT_LENGTH,
  REQUIRED_TAGS,
  WRITER_ERROR_CODES,
  createCandidateWriter,
  isCandidateWriter,
} from '../src/candidate/writer.mjs'
import { createFakeMemory } from './fixtures/fake-memory.mjs'

const WRITER_PATH = fileURLToPath(new URL('../src/candidate/writer.mjs', import.meta.url))

function makeWriter(t, memoryOptions = {}) {
  const memory = createFakeMemory(memoryOptions)
  return { memory, writer: createCandidateWriter({ memory }) }
}

function codeOf(expected) {
  return (error) => {
    assert.ok(error instanceof CandidateWriterError, `expected CandidateWriterError, got ${error}`)
    assert.equal(error.code, expected, `expected code ${expected}, got ${error.code}`)
    return true
  }
}

test('writer: validates and freezes; no memory call happens on failure', async (t) => {
  const { memory, writer } = makeWriter(t)

  const cases = [
    [{ content: 'x', scope: 'custom:harvest-inbox' }, WRITER_ERROR_CODES.FORMAL_SCOPE],
    [{ content: 'x', scope: 'global' }, WRITER_ERROR_CODES.FORMAL_SCOPE],
    [{ content: 'x', supersedes: ['a'] }, WRITER_ERROR_CODES.FORBIDDEN_FIELD],
    [{ content: 'x', contradicts: 'a' }, WRITER_ERROR_CODES.FORBIDDEN_FIELD],
    [{ content: 'x', initial: true }, WRITER_ERROR_CODES.FORBIDDEN_FIELD],
    [{ content: 'x', id: 'abc' }, WRITER_ERROR_CODES.FORBIDDEN_FIELD],
    [{ content: 'x', tags: ['custom'] }, WRITER_ERROR_CODES.INVALID_TAGS],
    [{ content: 'x', kind: 'fact' }, WRITER_ERROR_CODES.INVALID_KIND],
    [{ content: 'x', kind: 'note' }, WRITER_ERROR_CODES.FORBIDDEN_FIELD],
    [{ content: 'x', extra: 1 }, WRITER_ERROR_CODES.FORBIDDEN_FIELD],
    [{ content: 'x', ruleKind: 'Not A Label' }, WRITER_ERROR_CODES.INVALID_KIND],
    [{ content: 'x', importance: 'high' }, WRITER_ERROR_CODES.INVALID_IMPORTANCE],
    [{ content: '' }, WRITER_ERROR_CODES.INVALID_CONTENT],
    [{ content: '   ' }, WRITER_ERROR_CODES.INVALID_CONTENT],
    [{ content: 42 }, WRITER_ERROR_CODES.INVALID_CONTENT],
    [{ content: 'a'.repeat(MAX_CONTENT_LENGTH + 1) }, WRITER_ERROR_CODES.INVALID_CONTENT],
    ['not-an-object', WRITER_ERROR_CODES.INVALID_CONTENT],
  ]
  for (const [input, code] of cases) {
    assert.throws(() => writer.validateCandidate(input), codeOf(code), JSON.stringify(input).slice(0, 80))
  }
  assert.equal(memory.calls.save.length, 0)
  assert.equal(memory.records.size, 0)

  // The object graph is frozen: no scope/tags mutation can leak through.
  assert.equal(Object.isFrozen(writer), true)
  assert.equal(isCandidateWriter(writer), true)
  assert.equal(Object.isFrozen(writer.requiredTags), true)
  assert.deepEqual(writer.requiredTags, [...REQUIRED_TAGS])
  assert.equal(writer.scope, CANDIDATE_SCOPE)
  assert.equal(writer.kind, CANDIDATE_KIND)
})

test('writer: valid write sends the forced payload and returns the record', async (t) => {
  const { memory, writer } = makeWriter(t)

  const record = await writer.write({ content: '我习惯用 pnpm。', ruleKind: 'preference' })
  assert.equal(memory.calls.save.length, 1)
  const payload = memory.calls.save[0]

  assert.deepEqual(payload, {
    content: '我习惯用 pnpm。',
    scope: 'custom:harvest-inbox',
    kind: 'note',
    tags: ['harvested', 'pending-review', 'rule:preference'],
    importance: CANDIDATE_IMPORTANCE,
  })
  for (const forbidden of ['supersedes', 'contradicts', 'initial', 'id', 'expiresAt', 'ttl']) {
    assert.equal(Object.prototype.hasOwnProperty.call(payload, forbidden), false)
  }

  // Returned record: host-normalized scope accepted, id present, required tags.
  assert.equal(record.scope, 'harvest-inbox')
  assert.equal(record.kind, 'note')
  assert.equal(record.tags.includes('harvested'), true)
  assert.equal(record.tags.includes('pending-review'), true)
  assert.equal(typeof record.id, 'string')
  assert.equal(record.id.length, 36)
  assert.equal(ACCEPTED_SCOPES.includes(record.scope), true)

  // Without ruleKind the tag list stays exactly the two required tags.
  const second = await writer.write({ content: '记住：发布前先备份。' })
  assert.deepEqual(memory.calls.save[1].tags, ['harvested', 'pending-review'])
  assert.equal(second.tags.length, 2)

  // importance is always forced, even when a caller supplies one.
  await writer.write({ content: '统一用 pnpm。', importance: 0.99 })
  assert.equal(memory.calls.save[2].importance, CANDIDATE_IMPORTANCE)
})

test('writer: accepts custom:harvest-inbox and bare harvest-inbox from the host', async (t) => {
  for (const scope of ACCEPTED_SCOPES) {
    const memory = createFakeMemory()
    const writer = createCandidateWriter({ memory })
    memory.state.mutateScope = scope
    const record = await writer.write({ content: '记住：发布前先备份。' })
    assert.equal(record.scope, scope)
  }
})

test('writer: response mismatch throws WRITER_RESPONSE_MISMATCH (no retry, no delete)', async (t) => {
  const scenarios = [
    { mutateScope: 'global' },
    { mutateKind: 'fact' },
    { dropTag: 'pending-review' },
    { dropTag: 'harvested' },
  ]
  for (const scenario of scenarios) {
    const memory = createFakeMemory()
    Object.assign(memory.state, scenario)
    const writer = createCandidateWriter({ memory })
    await assert.rejects(
      writer.write({ content: '记住：发布前先备份。' }),
      codeOf(WRITER_ERROR_CODES.WRITER_RESPONSE_MISMATCH),
      `scenario ${JSON.stringify(scenario)} must mismatch`,
    )
    // The writer does not delete or retry: exactly one save call was attempted.
    assert.equal(memory.saveCount(), 1)
  }

  // A hidden record means the write was accepted but is not readable: also a mismatch.
  const hidden = createFakeMemory()
  hidden.state.hideOnSave = true
  const writer = createCandidateWriter({ memory: hidden })
  // hideOnSave still returns a full record, so verification passes but
  // getById cannot see it: the harvester treats that as submitted-not-visible.
  const record = await writer.write({ content: '记住：发布后检查日志。' })
  assert.equal(await writer.getById(record.id), null)
  assert.equal(await writer.exists(record.id), false)
})

test('writer: save failure is wrapped as WRITER_SAVE_FAILED', async (t) => {
  const { memory, writer } = makeWriter(t)
  memory.state.failNextSave = 'E_SYNTHETIC_MEMORY_SAVE'

  await assert.rejects(writer.write({ content: '记住：发布前先备份。' }), (error) => {
    assert.ok(error instanceof CandidateWriterError)
    assert.equal(error.code, WRITER_ERROR_CODES.WRITER_SAVE_FAILED)
    assert.match(error.message, /E_SYNTHETIC_MEMORY_SAVE/)
    return true
  })
  assert.equal(memory.records.size, 0)
})

test('writer: getById/exists read through getByIds only (exact + prefix)', async (t) => {
  const { memory, writer } = makeWriter(t)
  const record = await writer.write({ content: '记住：发布前先备份。' })

  const exact = await writer.getById(record.id)
  assert.equal(exact.id, record.id)
  const prefix = await writer.getById(record.id.slice(0, 8))
  assert.equal(prefix.id, record.id)
  assert.equal(await writer.exists(record.id), true)
  assert.equal(await writer.getById('00000000-0000-4000-8000-000000000000'), null)
  assert.equal(await writer.exists('00000000-0000-4000-8000-000000000000'), false)

  // Only getByIds is used for reads.
  assert.equal(memory.calls.getByIds.length >= 4, true)
  for (const call of memory.calls.getByIds) {
    assert.equal(Array.isArray(call), true)
    assert.equal(call.length, 1)
  }

  await assert.rejects(writer.getById(''), codeOf(WRITER_ERROR_CODES.INVALID_ARGUMENT))

  memory.state.failGetByIds = 'E_SYNTHETIC_READ'
  await assert.rejects(writer.getById(record.id), codeOf(WRITER_ERROR_CODES.WRITER_READ_FAILED))
})

test('writer: rejects a memory facade without save/getByIds', () => {
  assert.throws(() => createCandidateWriter({}), codeOf(WRITER_ERROR_CODES.WRITER_UNAVAILABLE))
  assert.throws(
    () => createCandidateWriter({ memory: { save: () => {} } }),
    codeOf(WRITER_ERROR_CODES.WRITER_UNAVAILABLE),
  )
})

test('writer: object exposes no record-modifying surface', async (t) => {
  const { writer } = makeWriter(t)
  const keys = Object.keys(writer).sort()
  assert.deepEqual(keys, [
    'exists',
    'getById',
    'importance',
    'kind',
    'requiredTags',
    'scope',
    'validateCandidate',
    'write',
  ])
  const banned = ['delete', 'remove', 'update', 'revise', 'forget', 'wipe', 'import', 'move', 'export']
  for (const name of banned) {
    assert.equal(typeof writer[name], 'undefined', `writer must not expose ${name}`)
  }
  assert.equal(Object.isFrozen(writer), true)
})

test('writer: static guard — only memory.save/getByIds, no fs/http/network', () => {
  const source = fs.readFileSync(WRITER_PATH, 'utf8')

  // §11 grep audit: no other memory API may be named in this file.
  const bannedPattern = /createRecord|reviseRecord|forget|importRecords|wipeAllRecords|store\b|moveRecords|exportAll|panel/
  assert.equal(bannedPattern.test(source), false, `banned token found in writer.mjs`)

  // Only the two allowed memory methods are mentioned.
  assert.match(source, /memory\.save\(/)
  assert.match(source, /memory\.getByIds\(/)

  for (const forbiddenImport of ['node:fs', 'node:http', 'node:https', 'node:net', 'node:dgram']) {
    assert.equal(source.includes(forbiddenImport), false, `unexpected import ${forbiddenImport}`)
  }
  assert.equal(/\bfetch\s*\(/.test(source), false)
  assert.equal(/https?:\/\//.test(source), false)
  assert.equal(source.includes('ctx.llm'), false)
  assert.equal(source.includes('eval('), false)
})
