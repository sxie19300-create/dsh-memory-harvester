/**
 * redact.test.mjs — Stage 2C local secret scan + redaction (pure).
 *
 * Nothing here touches the network, a model, a DB or a host service: the module
 * under test is pure string processing.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  EMAIL_PLACEHOLDER,
  HOME_PLACEHOLDER,
  PII_CATEGORIES,
  SECRET_CATEGORIES,
  redactMessage,
  redactPii,
  redactionSummary,
  scanSecrets,
} from '../src/remote/redact.mjs'
import { buildPrompt } from '../src/remote/prompt.mjs'

/** Build a credential-shaped string without writing it as a literal token. */
function fakeSecret(prefix, length, filler = 'A1b2C3d4E5') {
  return `${prefix}${filler.repeat(Math.ceil(length / filler.length)).slice(0, length)}`
}

test('redact: high-confidence credentials are refused, category names only', () => {
  const cases = [
    ['openai-key', `my key is ${fakeSecret('sk-', 32)} end`],
    ['github-token', `token ${fakeSecret('ghp_', 24)} here`],
    ['aws-access-key', `AKIA${'ABCDEFGH12345678'}`],
    ['bearer-token', `Authorization: Bearer ${fakeSecret('', 32, 'abc.def-GHI_1234567890')}`],
    ['private-key-block', '-----BEGIN RSA ' + 'PRIVATE KEY-----\nMIIEow...\n-----END RSA PRIVATE KEY-----'],
    ['credential-assignment', 'pass' + 'word = "hunter2secret"'],
    ['credential-assignment', 'api_' + 'key: sk-not-really-a-key-but-an-assignment'],
  ]
  for (const [category, text] of cases) {
    const result = redactMessage(text)
    assert.equal(result.blocked, true, `expected blocked for ${category}: ${text.slice(0, 24)}`)
    assert.equal(result.text, null, 'a blocked message must not expose any text')
    assert.ok(
      result.blockCategories.some((hit) => hit.category === category),
      `expected category ${category}, got ${JSON.stringify(result.blockCategories)}`,
    )
    // Evidence-safe summary: names + counts, never the material.
    const summary = JSON.stringify(redactionSummary(result))
    assert.equal(summary.includes(text), false)
  }
})

test('redact: scanSecrets returns counts and no matched material', () => {
  const key = fakeSecret('sk-', 40)
  const scan = scanSecrets(`a ${key} b ${key}`)
  assert.equal(scan.blocked, true)
  assert.deepEqual(scan.categories, [{ category: 'openai-key', count: 2 }])
  assert.equal(JSON.stringify(scan).includes(key), false)
  assert.equal(SECRET_CATEGORIES.includes('openai-key'), true)

  const clean = scanSecrets('今天部署完之后检查日志，然后写总结。')
  assert.deepEqual(clean, { blocked: false, categories: [] })
})

test('redact: home paths (Windows/macOS/Linux) become <HOME>', () => {
  for (const path of [
    'C:\\Users\\<user>\\work\\notes.md',
    'C:/Users/<user>/work',
    '/Users/<user>/projects/app',
    '/home/<user>/app',
  ]) {
    const result = redactMessage(`请打开 ${path} 查看`)
    assert.equal(result.blocked, false)
    assert.equal(result.redacted, true)
    assert.match(result.text, /<HOME>/)
    assert.equal(result.text.includes('alice'), false)
    assert.equal(result.text.includes('bob'), false)
    assert.equal(result.text.includes('carol'), false)
    assert.equal(result.text.includes('dave'), false)
    assert.equal(result.replacements.home, 1)
    assert.deepEqual(result.piiCategories, ['home-path'])
  }
  assert.equal(HOME_PLACEHOLDER, '<HOME>')
})

test('redact: e-mail addresses become <EMAIL>', () => {
  const result = redactMessage('联系我 user.name+tag@example.com 或者 backup@example.com')
  assert.equal(result.blocked, false)
  assert.equal(result.redacted, true)
  assert.equal(result.text.includes('@'), false)
  assert.match(result.text, /<EMAIL>/)
  assert.equal(result.replacements.email, 2)
  assert.deepEqual(result.piiCategories, ['email'])
  assert.equal(EMAIL_PLACEHOLDER, '<EMAIL>')
})

test('redact: clean Chinese/English text is untouched', () => {
  const text = '我习惯用 pnpm 安装依赖，发布前先备份。\nRemember: 部署后检查日志。'
  const result = redactMessage(text)
  assert.equal(result.blocked, false)
  assert.equal(result.redacted, false)
  assert.equal(result.text, text)
  assert.deepEqual(result.blockCategories, [])
  assert.deepEqual(result.piiCategories, [])
  assert.equal(result.replacements.home, 0)
  assert.equal(result.replacements.email, 0)
  assert.equal(result.scannedChars, text.length)
})

test('redact: redactPii keeps non-PII URLs and paths readable', () => {
  const input = 'see https://example.test/docs and D:\\projects\\app\\readme.md'
  const result = redactPii(input)
  assert.equal(result.text, input)
  assert.deepEqual(result.replacements, { home: 0, email: 0 })
  assert.equal(PII_CATEGORIES.includes('email'), true)
})

test('redact: non-string input is handled as empty text', () => {
  for (const value of [undefined, null, 42, {}, []]) {
    const result = redactMessage(value)
    assert.equal(result.blocked, false)
    assert.equal(result.text, '')
    assert.equal(result.redacted, false)
  }
})

test('redact: the prompt built from a redacted message contains no secret/PII', () => {
  const blocked = redactMessage(`sk-${'abcDEF123456'.repeat(3)}`) // 36 chars after sk-
  assert.equal(blocked.blocked, true)
  // A blocked message never reaches the prompt builder with content.
  assert.equal(blocked.text, null)

  const pii = redactMessage('我的邮箱 me@example.com，路径 C:\\Users\\<user>\\app')
  const prompt = buildPrompt(pii.text)
  assert.equal(prompt.includes('me@example.com'), false)
  assert.equal(prompt.includes('alice'), false)
  assert.match(prompt, /<EMAIL>/)
  assert.match(prompt, /<HOME>/)
  assert.match(prompt, /Return ONLY compact JSON/)
})

test('redact: underscore env var assignments and bare token forms block', () => {
  const cases = [
    'DB_PASSWORD' + '=' + 'hunter2secret',
    'GITHUB_TOKEN' + '=' + 'abcdef1234567890',
    'token = ' + 'abcdef123456',
    'MY_API_KEY: ' + 'abcdef123456',
  ]
  for (const text of cases) {
    const result = redactMessage(text)
    assert.equal(result.blocked, true, text)
    assert.equal(result.text, null)
  }
})

test('redact: fine-grained PAT, PGP private key block and temporary ASIA key block', () => {
  const cases = [
    'github_pat_' + 'a'.repeat(30),
    '-----BEGIN PGP PRIVATE KEY BLOCK-----' + String.fromCharCode(10) + 'body' + String.fromCharCode(10) + '-----END PGP PRIVATE KEY BLOCK-----',
    'ASIA' + 'ABCDEFGH12345678',
  ]
  for (const text of cases) {
    const result = redactMessage(text)
    assert.equal(result.blocked, true, text.slice(0, 30))
    assert.equal(result.text, null)
  }
})

test('redact: ordinary prose mentioning tokens/secrets is not blocked', () => {
  for (const text of ['The token counter reached ten.', '请统计 token 的用量。', 'secret: none']) {
    assert.equal(redactMessage(text).blocked, false, text)
  }
})
