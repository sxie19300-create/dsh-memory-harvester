// Scratch validation for the egress guard and Node's env-proxy behavior.
// Run under the bundled Electron binary with ELECTRON_RUN_AS_NODE=1,
// NODE_OPTIONS=--require <netguard.cjs>, DME_NETGUARD_LOG pointing into dme-test.
const log = (...parts) => console.log('[canary]', ...parts)

log('node', process.version)

let fetchBlocked = false
try {
  await fetch('https://example.com/')
  log('FETCH_UNEXPECTEDLY_ALLOWED')
} catch (error) {
  fetchBlocked = true
  log('fetch blocked ->', error && error.message)
}

let rawBlocked = false
try {
  const net = await import('node:net')
  await new Promise((resolve, reject) => {
    const socket = net.connect({ host: '1.1.1.1', port: 443 })
    socket.on('connect', () => { socket.destroy(); resolve() })
    socket.on('error', reject)
    setTimeout(() => reject(new Error('timeout')), 1500)
  })
  log('RAW_CONNECT_UNEXPECTEDLY_ALLOWED')
} catch (error) {
  rawBlocked = true
  log('raw connect blocked ->', error && error.message)
}

let dnsBlocked = false
try {
  const dns = await import('node:dns')
  await new Promise((resolve, reject) => {
    dns.lookup('example.com', (error, address) => {
      if (error) reject(error)
      else { log('dns resolved', address); resolve() }
    })
  })
  log('DNS_UNEXPECTEDLY_ALLOWED')
} catch (error) {
  dnsBlocked = true
  log('dns blocked ->', error && error.message)
}

// Loopback must stay usable (host-internal traffic is allowed).
let loopbackOk = false
try {
  const http = await import('node:http')
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' })
    response.end('ok')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const body = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/' }, (response) => {
      const chunks = []
      response.on('data', (chunk) => chunks.push(chunk))
      response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    }).on('error', reject)
  })
  server.close()
  loopbackOk = body === 'ok'
  log('loopback http ok ->', body)
} catch (error) {
  log('loopback http failed ->', error && error.message)
}

console.log(JSON.stringify({
  guardActive: Boolean(process.env.DME_NETGUARD_LOG),
  fetchBlocked,
  rawBlocked,
  dnsBlocked,
  loopbackOk,
}))
