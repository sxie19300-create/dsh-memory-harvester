import fs from 'node:fs'
export const name = 'dme-s2a-svcprobe'
export const inject = { optional: ['sessionQuery', 'agents'] }
export async function apply(ctx){
  const snap=(tag)=>({tag, props:{sessionQuery:typeof ctx.sessionQuery, agents:typeof ctx.agents}, get:{sessionQuery:typeof (ctx.get&&ctx.get('sessionQuery')), agents:typeof (ctx.get&&ctx.get('agents'))}, on: typeof ctx.on})
  fs.writeFileSync(process.env.DME_PROBE_OUT, JSON.stringify([snap('immediate')],null,2))
  setTimeout(()=>process.exit(0),100)
}
