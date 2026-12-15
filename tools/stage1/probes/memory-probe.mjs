// DME Stage 1 probe: dump the real runtime surface of ctx.memory.
// Mounted only inside dme-test through a --patch overlay; never in production.
import fs from 'node:fs'

export const name = 'dme-memory-probe'

export const inject = ['memory']

function describeFunction(fn) {
  const source = String(fn)
  return {
    arity: fn.length,
    // First line of the function body is enough to recognise an arrow/async form.
    head: source.split('\n').slice(0, 1)[0].slice(0, 240),
    async: fn.constructor?.name === 'AsyncFunction',
  }
}

export async function apply(ctx) {
  const out = process.env.DME_PROBE_OUT
  const result = {
    at: new Date().toISOString(),
    status: 'PASS',
    serviceType: typeof ctx.memory,
    constructorName: ctx.memory?.constructor?.name ?? null,
    layers: [],
    methods: [],
    properties: [],
  }
  try {
    let object = ctx.memory
    let depth = 0
    while (object && object !== Object.prototype && depth < 6) {
      const proto = Object.getPrototypeOf(object)
      const layer = {
        depth,
        constructorName: object?.constructor?.name ?? null,
        ownPropertyNames: Object.getOwnPropertyNames(object).slice(0, 200),
        ownSymbols: Object.getOwnPropertySymbols(object).map((symbol) => String(symbol)).slice(0, 50),
      }
      if (proto && proto !== Object.prototype) {
        for (const name of Object.getOwnPropertyNames(proto)) {
          const descriptor = Object.getOwnPropertyDescriptor(proto, name)
          if (typeof descriptor?.value === 'function') {
            result.methods.push({ name, ...describeFunction(descriptor.value) })
          } else {
            result.properties.push({
              name,
              type: typeof descriptor?.value,
              hasGetter: Boolean(descriptor?.get),
              hasSetter: Boolean(descriptor?.set),
            })
          }
        }
      }
      result.layers.push(layer)
      object = proto
      depth += 1
    }
    const known = ['getByIds', 'list', 'listSync', 'search', 'searchSync', 'visibility', 'authorize', 'grants', 'approve', 'create', 'save', 'revise', 'delete', 'forget', 'export', 'import', 'audit', 'scopes', 'scopeMeta', 'ensureSessionScope', 'snapshot', 'subscribe']
    result.knownMethodTypes = Object.fromEntries(known.map((name) => [name, typeof ctx.memory?.[name]]))
  } catch (error) {
    result.status = 'FAIL'
    result.error = String((error && error.stack) || error)
  }
  fs.mkdirSync(out.replace(/[\\/][^\\/]*$/, ''), { recursive: true })
  fs.writeFileSync(out, JSON.stringify(result, null, 2))
  console.log('[dme-memory-probe] wrote ' + out + ' status=' + result.status)
  setTimeout(() => process.exit(0), 50)
}
