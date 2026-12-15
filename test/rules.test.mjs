/**
 * rules.test.mjs — deterministic preference/remember/decision extraction.
 *
 * Pure functions only: no DB, no host, no model, no network.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import {
  MAX_CANDIDATE_CONTENT_CHARS,
  contentDigestOf,
  deriveCandidateKey,
  deriveSourceKey,
  extractCandidates,
  flattenText,
  matchMessage,
  normalizeContent,
} from '../src/extract/rules.mjs'

const SESSION = 'session-2b-rules-0001'

function messagesOf(texts, startSeq = 2) {
  return texts.map((text, index) => ({
    seq: startSeq + index * 2,
    time: 1000 + index,
    text,
    sourceKind: 'user',
  }))
}

function sha256(value) {
  return `sha256:${crypto.createHash('sha256').update(value, 'utf8').digest('hex')}`
}

test('rules: remember instruction (Chinese) yields one remember candidate', () => {
  const candidates = extractCandidates({ messages: messagesOf(['记住：发布前先备份。']) }, { sessionId: SESSION })
  assert.equal(candidates.length, 1)
  const [candidate] = candidates
  assert.equal(candidate.ruleKind, 'remember')
  assert.equal(candidate.content, '发布前先备份。')
  assert.equal(candidate.sessionId, SESSION)
  assert.equal(candidate.messageSeq, 2)
  assert.equal(candidate.truncated, false)
  assert.equal(candidate.contentDigest, sha256('发布前先备份。'))
  assert.equal(
    candidate.sourceKey,
    sha256(`dme2b:source:${SESSION}:seq:2:rule:remember`),
  )
  assert.equal(candidate.candidateKey, sha256(`dme2b:candidate:${candidate.sourceKey}`))
})

test('rules: remember instruction (English) is case-insensitive', () => {
  const candidates = extractCandidates(
    { messages: messagesOf(['Remember that we deploy on Friday.']) },
    { sessionId: SESSION },
  )
  assert.equal(candidates.length, 1)
  assert.equal(candidates[0].ruleKind, 'remember')
  assert.equal(candidates[0].content, 'we deploy on Friday.')
})

test('rules: too-short remember body produces no candidate', () => {
  assert.equal(matchMessage('记住：好的。'), null)
  assert.deepEqual(extractCandidates({ messages: messagesOf(['记住：好的。']) }, { sessionId: SESSION }), [])
  assert.equal(matchMessage('记住：'), null)
})

test('rules: explicit preference markers take the sentence containing the marker', () => {
  const candidates = extractCandidates(
    { messages: messagesOf(['我习惯用 pnpm 安装依赖。另外我偏好小写目录名。']) },
    { sessionId: SESSION },
  )
  assert.equal(candidates.length, 1)
  assert.equal(candidates[0].ruleKind, 'preference')
  // The first sentence in the message is used, not every matching sentence.
  assert.equal(candidates[0].content, '我习惯用 pnpm 安装依赖')

  for (const markerText of [
    '我偏好小写目录名。',
    '我更喜欢函数式写法。',
    '我一般用 pnpm。',
    '我通常用 PowerShell。',
    '以后都用 pnpm。',
    '请统一用 2 空格缩进。',
    '请优先用本地缓存。',
    '优先使用 pnpm。',
    '不要用 npm install。',
    '以后不要提交 node_modules。',
    '我要求用 ESM。',
    '统一用 分号结尾。',
  ]) {
    const result = extractCandidates({ messages: messagesOf([markerText]) }, { sessionId: SESSION })
    assert.equal(result.length, 1, `expected a preference candidate for ${markerText}`)
    assert.equal(result[0].ruleKind, 'preference', markerText)
  }
})

test('rules: preference shorter than 8 characters is rejected', () => {
  assert.equal(matchMessage('优先使用 x。'), null)
  assert.deepEqual(extractCandidates({ messages: messagesOf(['优先使用 x。']) }, { sessionId: SESSION }), [])
})

test('rules: decision markers yield a decision candidate', () => {
  const markers = [
    '我们决定：采用方案二。',
    '决定：数据库用 SQLite。',
    '最后决定走隔离 profile。',
    '方案定为方案二，先做隔离验收。',
    '结论是保持默认关闭。',
    '约定：所有路径都显式传入。',
    '以后统一：用 pnpm 安装。',
    '这个需求已经拍板了。',
    '最终选择方案二，下个阶段再评审。',
  ]
  for (const text of markers) {
    const candidates = extractCandidates({ messages: messagesOf([text]) }, { sessionId: SESSION })
    assert.equal(candidates.length, 1, `expected a decision candidate for ${text}`)
    assert.equal(candidates[0].ruleKind, 'decision', text)
    assert.ok(candidates[0].content.length >= 8)
  }
})

test('rules: messages without an explicit marker produce nothing', () => {
  const none = [
    '今天天气不错。',
    '帮我看一下这个报错。',
    '这个函数返回 undefined。',
    '',
    '   ',
  ]
  const candidates = extractCandidates({ messages: messagesOf(none) }, { sessionId: SESSION })
  assert.deepEqual(candidates, [])
})

test('rules: injected envelopes (non-user source) are never candidates', () => {
  const messages = [
    { seq: 2, time: 1, text: '记住：插件注入的内容。', sourceKind: 'memory' },
    { seq: 4, time: 2, text: '记住：代理注入的内容。', sourceKind: 'agent-message' },
    { seq: 6, time: 3, text: '记住：记得用 pnpm。', sourceKind: 'user' },
  ]
  const candidates = extractCandidates({ messages }, { sessionId: SESSION })
  assert.equal(candidates.length, 1)
  assert.equal(candidates[0].messageSeq, 6)
  assert.equal(candidates[0].content, '记得用 pnpm。')
})

test('rules: identical normalized content is deduped, keeping the first message', () => {
  const messages = messagesOf(['记住：发布前先备份。', '记住：  发布前先备份。 '])
  const candidates = extractCandidates({ messages }, { sessionId: SESSION })
  assert.equal(candidates.length, 1)
  assert.equal(candidates[0].messageSeq, 2)
})

test('rules: maxCandidates caps the result', () => {
  const messages = messagesOf(['记住：第一条要求。', '记住：第二条要求。', '记住：第三条要求。'])
  const two = extractCandidates({ messages }, { sessionId: SESSION, maxCandidates: 2 })
  assert.equal(two.length, 2)
  assert.deepEqual(two.map((candidate) => candidate.content), ['第一条要求。', '第二条要求。'])
  const all = extractCandidates({ messages }, { sessionId: SESSION, maxCandidates: 10 })
  assert.equal(all.length, 3)
})

test('rules: per-message content cap truncates with an ellipsis', () => {
  const longBody = `记住：${'长'.repeat(MAX_CANDIDATE_CONTENT_CHARS + 40)}`
  const [candidate] = extractCandidates({ messages: messagesOf([longBody]) }, { sessionId: SESSION })
  assert.equal(candidate.truncated, true)
  assert.equal(candidate.content.length, MAX_CANDIDATE_CONTENT_CHARS)
  assert.equal(candidate.content.endsWith('…'), true)
  assert.equal(candidate.contentDigest, sha256(candidate.content))
  assert.equal(candidate.contentLength, MAX_CANDIDATE_CONTENT_CHARS)
})

test('rules: identity is stable across a content rewrite and a version bump', () => {
  const [first] = extractCandidates(
    { messages: messagesOf(['记住：发布前先备份。']) },
    { sessionId: SESSION },
  )
  const [rewritten] = extractCandidates(
    { messages: messagesOf(['记住：部署后要检查日志。']) },
    { sessionId: SESSION },
  )

  // Same session + same seq + same rule kind => same identity, despite new body.
  assert.equal(rewritten.sourceKey, first.sourceKey)
  assert.equal(rewritten.candidateKey, first.candidateKey)
  // ... while the body digest tracks the body.
  assert.notEqual(rewritten.contentDigest, first.contentDigest)

  // The identity formula mentions ONLY sessionId/seq/ruleKind: no version, no
  // timestamp, no body. This is what keeps 2B idempotent across extractor bumps.
  const explicit = sha256(`dme2b:source:${SESSION}:seq:2:rule:remember`)
  assert.equal(deriveSourceKey({ sessionId: SESSION, messageSeq: 2, ruleKind: 'remember' }), explicit)
  assert.equal(deriveCandidateKey(explicit), sha256(`dme2b:candidate:${explicit}`))
  assert.equal(explicit.includes('stage2b'), false)
  assert.equal(explicit.includes('v1'), false)

  // A different seq or rule kind is a different identity.
  assert.notEqual(
    deriveSourceKey({ sessionId: SESSION, messageSeq: 3, ruleKind: 'remember' }),
    explicit,
  )
  assert.notEqual(
    deriveSourceKey({ sessionId: SESSION, messageSeq: 2, ruleKind: 'preference' }),
    explicit,
  )
})

test('rules: one candidate per message, strongest rule wins', () => {
  const [candidate] = extractCandidates(
    { messages: messagesOf(['记住：请优先用 pnpm 安装，我们决定统一用 pnpm。']) },
    { sessionId: SESSION },
  )
  assert.equal(candidate.ruleKind, 'remember')
  assert.equal(candidate.content, '请优先用 pnpm 安装，我们决定统一用 pnpm。')
})

test('rules: normalization collapses whitespace, strips list bullets', () => {
  assert.equal(flattenText('  第一行\r\n第二行  '), '第一行 第二行')
  assert.equal(normalizeContent('- 发布前先备份。'), '发布前先备份。')
  assert.equal(normalizeContent('* 发布前先备份。'), '发布前先备份。')
  assert.equal(normalizeContent('1. 发布前先备份。'), '发布前先备份。')

  const [candidate] = extractCandidates(
    { messages: messagesOf(['记住：-   发布前\n先备份。 ']) },
    { sessionId: SESSION },
  )
  assert.equal(candidate.content, '发布前 先备份。')
})

test('rules: messages without a usable seq are skipped (identity cannot be built)', () => {
  const messages = [
    { seq: -1, time: 1, text: '记住：没有序号的消息。', sourceKind: 'user' },
    { seq: 5, time: 2, text: '记住：有清晰序号的消息。', sourceKind: 'user' },
  ]
  const candidates = extractCandidates({ messages }, { sessionId: SESSION })
  assert.equal(candidates.length, 1)
  assert.equal(candidates[0].messageSeq, 5)
})

test('rules: contentDigest and helpers agree with sha256', () => {
  assert.equal(contentDigestOf('abc'), sha256('abc'))
  const candidates = extractCandidates(
    { messages: messagesOf(['记住：发布前先备份。']) },
    { sessionId: SESSION },
  )
  for (const candidate of candidates) {
    assert.equal(candidate.contentDigest, sha256(candidate.content))
    assert.match(candidate.candidateKey, /^sha256:[0-9a-f]{64}$/)
    assert.match(candidate.sourceKey, /^sha256:[0-9a-f]{64}$/)
  }
  assert.throws(() => extractCandidates({ messages: [] }, {}), /sessionId/)
})
