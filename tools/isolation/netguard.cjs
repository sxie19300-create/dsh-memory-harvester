'use strict'
// DME Stage 0 egress guard (preloaded with `node --require`).
//
// Purpose: in the isolated test host and every child that inherits NODE_OPTIONS,
// refuse any socket / DNS / HTTP(S) / fetch activity that is not loopback, and
// append a JSONL record of the attempt. Loopback is allowed because the DSH host
// may talk to its own local helpers; loopback traffic never leaves the machine.
//
// This file is a TEST BOUNDARY, not a patched host interface: it does not change
// the DSH host implementation, it only makes the process fail closed on egress.

const fs = require('node:fs')
const net = require('node:net')
const dns = require('node:dns')
const tls = require('node:tls')
const http = require('node:http')
const https = require('node:https')
const http2 = require('node:http2')

const LOG = process.env.DME_NETGUARD_LOG || ''
function record(entry) {
  if (!LOG) return
  try {
    fs.appendFileSync(
      LOG,
      JSON.stringify(Object.assign({ ts: new Date().toISOString(), pid: process.pid, ppid: process.ppid }, entry)) + '\n',
    )
  } catch {
    /* logging must never break the guard */
  }
}
function blocked(kind, detail) {
  record({ event: 'blocked', kind, detail })
  const error = new Error('DME_EGRESS_BLOCKED: ' + kind + ' ' + JSON.stringify(detail))
  error.code = 'DME_EGRESS_BLOCKED'
  throw error
}
function isLoopbackHost(host) {
  if (host === undefined || host === null || host === '') return true // node defaults to localhost for sockets
  const value = String(host).toLowerCase().replace(/^\[/, '').replace(/\]$/, '')
  if (value === 'localhost' || value === '::1' || value === '0:0:0:0:0:0:0:1') return true
  if (/^127\./.test(value)) return true
  if (value === '::' || value === '0.0.0.0') return true
  return false
}
function hostOfFirstArg(args) {
  // net.Socket.connect overloads:
  //   connect(options[, cb]) | connect(path[, cb]) | connect(port[, host][, cb])
  if (args.length === 0) return { host: 'localhost', path: null }
  const first = args[0]
  if (first && typeof first === 'object') {
    return {
      host: first.host !== undefined ? first.host : first.hostname,
      path: first.path,
    }
  }
  if (typeof first === 'string') return { host: 'localhost', path: first }
  // numeric port
  const host = args.length > 1 && typeof args[1] === 'string' ? args[1] : 'localhost'
  return { host, path: null }
}
function guardConnect(label, original) {
  return function guardedConnect(...args) {
    const { host, path } = hostOfFirstArg(args)
    if (path === undefined || path === null) {
      if (!isLoopbackHost(host)) blocked(label, { host: String(host) })
    }
    return original.apply(this, args)
  }
}
function guardDns(label, original, hostIndex) {
  return function guardedDns(...args) {
    const host = args[hostIndex]
    if (typeof host === 'string' && !isLoopbackHost(host)) blocked(label, { host })
    return original.apply(this, args)
  }
}

// net
net.Socket.prototype.connect = guardConnect('net.Socket.connect', net.Socket.prototype.connect)
net.connect = guardConnect('net.connect', net.connect)
net.createConnection = guardConnect('net.createConnection', net.createConnection)

// TLS
tls.connect = guardConnect('tls.connect', tls.connect)
if (tls.TLSSocket && tls.TLSSocket.prototype && typeof tls.TLSSocket.prototype.connect === 'function') {
  tls.TLSSocket.prototype.connect = guardConnect('tls.TLSSocket.connect', tls.TLSSocket.prototype.connect)
}

// DNS (callback + promises)
for (const name of ['lookup', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCname', 'resolveMx', 'resolveNs', 'resolvePtr', 'resolveSrv', 'resolveTxt']) {
  if (typeof dns[name] === 'function') dns[name] = guardDns('dns.' + name, dns[name], 0)
}
if (dns.promises) {
  for (const name of ['lookup', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCname', 'resolveMx', 'resolveNs', 'resolvePtr', 'resolveSrv', 'resolveTxt']) {
    if (typeof dns.promises[name] === 'function') dns.promises[name] = guardDns('dns.promises.' + name, dns.promises[name], 0)
  }
}
if (typeof dns.reverse === 'function') {
  const originalReverse = dns.reverse
  dns.reverse = function guardedReverse(address, ...rest) {
    if (typeof address === 'string' && !isLoopbackHost(address)) blocked('dns.reverse', { address })
    return originalReverse.apply(this, [address, ...rest])
  }
}

// HTTP / HTTPS request entry points
function guardRequest(label, original) {
  return function guardedRequest(...args) {
    let host
    try {
      const first = args[0]
      if (typeof first === 'string' || first instanceof URL) {
        host = new URL(first).hostname
      } else if (first && typeof first === 'object') {
        host = first.hostname !== undefined ? first.hostname : first.host
      }
    } catch {
      /* unparsable target is blocked below by the original call failing */
    }
    if (!isLoopbackHost(host)) blocked(label, { host: String(host) })
    return original.apply(this, args)
  }
}
http.request = guardRequest('http.request', http.request)
http.get = guardRequest('http.get', http.get)
https.request = guardRequest('https.request', https.request)
https.get = guardRequest('https.get', https.get)
http2.connect = guardRequest('http2.connect', http2.connect)

// global fetch (undici)
if (typeof globalThis.fetch === 'function') {
  const originalFetch = globalThis.fetch
  globalThis.fetch = function guardedFetch(input, init) {
    let host
    try {
      if (typeof input === 'string' || input instanceof URL) host = new URL(input).hostname
      else if (input && typeof input === 'object' && input.url) host = new URL(input.url).hostname
    } catch {
      /* fall through */
    }
    if (!isLoopbackHost(host)) blocked('fetch', { host: String(host) })
    return originalFetch.call(this, input, init)
  }
}

record({ event: 'guard-installed', node: process.version })

module.exports = { __dmeGuardInstalled: true }
