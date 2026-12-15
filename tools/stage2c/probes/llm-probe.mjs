// Stage 2C probe: exercise a one-shot ctx.llm.stream call through the local mock
// provider and record chunks/usage/finish (no history, no system, no tools).
import fs from 'node:fs'

export const name = 'dme-stage2c-llm-probe'
export const inject = ['llm']

export async function apply(ctx) {
  const out = process.env.DME_PROBE_OUT
  const result = { at: new Date().toISOString(), status: 'PASS', chunks: [], text: '', usage: null, finish: null, error: null, providersAtStart: null, providersAfterWait: null }
  try {
    const llm = ctx.llm
    result.service = { type: typeof llm, hasStream: typeof llm.stream }
    result.providersAtStart = typeof llm.listProviders === 'function' ? llm.listProviders().map((entry) => entry.id) : null
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
      const providers = typeof llm.listProviders === 'function' ? llm.listProviders().map((entry) => entry.id) : []
      result.providersAfterWait = providers
      if (providers.includes('dme-mock')) break
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    const iterator = llm.stream({
      provider: 'dme-mock',
      model: 'dme-mock-model',
      messages: [{ role: 'user', content: [{ type: 'text', text: '请只回复 JSON：{"items":[]}' }] }],
      maxTokens: 200,
      signal: AbortSignal.timeout(20000),
    })
    for await (const chunk of iterator) {
      result.chunks.push(chunk.type)
      if (chunk.type === 'text-delta') result.text += chunk.text
      if (chunk.type === 'usage') result.usage = chunk.usage
      if (chunk.type === 'finish') result.finish = chunk.reason
    }
  } catch (error) {
    result.status = 'FAIL'
    result.error = String((error && error.stack) || error)
  }
  fs.writeFileSync(out, JSON.stringify(result, null, 2))
  console.log('[dme-stage2c-llm-probe] status=' + result.status + ' chunks=' + result.chunks.length)
  setTimeout(() => process.exit(result.status === 'PASS' ? 0 : 1), 1500)
}
