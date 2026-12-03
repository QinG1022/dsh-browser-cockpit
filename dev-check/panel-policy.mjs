/**
 * Regression checks for the panel's loopback/same-origin request policy.
 * No Chrome process is needed; a fake session answers `/state`.
 *
 * v1.7.6 additions (OI-24 / OI-27):
 * - invalid JSON bodies answer 400, oversized bodies answer 413 that the
 *   client must be able to read end-to-end (no ECONNRESET), non-JSON stays 415.
 * - when the web server origin is unknown the same-origin check derives the
 *   expected authority from the already-validated Host header, including
 *   uppercase hosts, default ports and bracketed IPv6 loopback.
 *
 * v1.7.7 additions (A4 / `?origin=` binding):
 * - a loopback `?origin=` hint is registered only when it equals the request's
 *   Origin header or, without that header, the Host-derived origin.
 * - mismatched, malformed and non-loopback hints are ignored while the panel
 *   request itself still succeeds.
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import { registerPanelRoutes } from '../lib/routes.js'

const BASE = '/plugin/browser-control'
const state = `${BASE}/state`
const action = `${BASE}/action`
const overviewAction = `${BASE}/overview/action`
const MAX_BODY = 64 * 1024

let failed = 0
async function check(name, fn) {
  try {
    await fn()
    console.log(`ok ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}: ${error.message}`)
  }
}

const fakeActivity = {
  begin: () => ({ id: 1 }),
  finish: () => {},
  snapshot: () => ({ entries: [] }),
  thumbnail: () => null,
}

function makeFakeSession() {
  const selfOrigins = new Set()
  const session = {
    getState: () => ({ running: false, phase: 'stopped', errorCount: 0 }),
    getStateForSession: () => ({ running: false, phase: 'stopped', errorCount: 0, sessionActive: true }),
    capture: async () => Buffer.from('jpeg'),
    close: async () => {},
    addSelfOrigin: (value) => {
      selfOrigins.add(value)
      return true
    },
  }
  return { session, selfOrigins }
}

/**
 * Build a panel handler. `origin` omitted means `webServer.getOrigin()` throws,
 * which is the OI-27 unknown-origin case.
 */
function makeHarness({ origin } = {}) {
  const { session, selfOrigins } = makeFakeSession()
  let handler
  const ctx = {
    webServer: {
      getOrigin: origin === undefined ? () => { throw new Error('web server origin is unavailable') } : () => origin,
      register: ({ handler: routeHandler }) => {
        handler = routeHandler
        return () => {}
      },
    },
  }
  registerPanelRoutes(ctx, session, (url) => ({ target: url, cleanAfterLoad: false }), fakeActivity)
  return { handler, selfOrigins }
}

/**
 * Request one route. The result records transport failures explicitly so a
 * destroyed socket cannot masquerade as a missing status code.
 * @returns {Promise<{status?: number, text?: string, complete?: boolean, transportError?: string, timeout?: boolean}>}
 */
function makeRequester(server) {
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`
  return (pathname, { method = 'GET', headers = {}, body, contentType = 'application/json', host = `127.0.0.1:${port}` } = {}) => new Promise((resolve) => {
    const outgoing = { host, ...headers }
    let payload
    if (body !== undefined) {
      payload = typeof body === 'string' ? body : JSON.stringify(body)
      const hasContentType = Object.keys(headers).some((key) => key.toLowerCase() === 'content-type')
      if (!hasContentType) outgoing['content-type'] = contentType
      outgoing['content-length'] = Buffer.byteLength(payload)
    }
    let settled = false
    let sawResponse = false
    let timer
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    timer = setTimeout(() => finish({ timeout: true }), 5000)
    const req = http.request(`${base}${pathname}`, { method, headers: outgoing, agent: false }, (res) => {
      sawResponse = true
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { text += chunk })
      res.on('aborted', () => finish({ status: res.statusCode, text, complete: false }))
      res.on('error', (error) => finish({ status: res.statusCode, text, complete: false, transportError: error.code ?? error.message }))
      res.on('close', () => finish({ status: res.statusCode, text, complete: res.complete === true }))
    })
    req.on('error', (error) => {
      if (!sawResponse) finish({ transportError: error.code ?? error.message })
    })
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

async function withServer(harness, fn) {
  const server = http.createServer((req, res) => harness.handler(req, res))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    return await fn({ request: makeRequester(server), port: server.address().port })
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

/**
 * Assert a response status and that the response was transport-clean: a body
 * error must never arrive as a missing status or a reset connection.
 */
function expectStatus(result, status, label) {
  assert.equal(result.transportError, undefined, `${label}: transport error ${result.transportError}`)
  assert.equal(result.timeout, undefined, `${label}: no response within 5s`)
  assert.equal(result.complete, true, `${label}: response was not readable end-to-end (complete=${result.complete})`)
  assert.equal(result.status, status, `${label}: expected ${status}, got ${result.status}`)
  try {
    return JSON.parse(result.text)
  } catch {
    return {}
  }
}

// ---------------------------------------------------------------- known origin
const knownOrigin = 'http://127.0.0.1:1'
const known = makeHarness({ origin: knownOrigin })
await withServer(known, async ({ request, port }) => {
  await check('same-origin GET', async () => {
    expectStatus(await request(state, { headers: { 'sec-fetch-site': 'same-origin' } }), 200, 'same-origin GET')
  })
  await check('same-site GET is refused', async () => {
    expectStatus(await request(state, { headers: { 'sec-fetch-site': 'same-site' } }), 403, 'same-site GET')
  })
  await check('A4: existing source-policy 403 wording is kept', async () => {
    const body = expectStatus(await request(state, { headers: { 'sec-fetch-site': 'same-site' } }), 403, 'same-origin wording')
    assert.equal(body.error, 'the browser panel only accepts same-origin requests')
  })
  await check('x-forwarded-for is refused', async () => {
    expectStatus(await request(state, { headers: { 'x-forwarded-for': '203.0.113.1' } }), 403, 'x-forwarded-for')
  })
  await check('forwarded header is refused', async () => {
    expectStatus(await request(state, { headers: { forwarded: 'for=203.0.113.1' } }), 403, 'forwarded')
  })
  await check('foreign Origin is refused', async () => {
    expectStatus(await request(state, { headers: { origin: 'http://evil.example' } }), 403, 'foreign Origin')
  })
  await check('same Origin is accepted', async () => {
    expectStatus(await request(state, { headers: { origin: knownOrigin } }), 200, 'same Origin')
  })
  await check('same-origin POST reaches the handler', async () => {
    expectStatus(await request(action, { method: 'POST', headers: { 'sec-fetch-site': 'same-origin' }, body: { action: 'unknown' } }), 400, 'same-origin POST')
  })
  await check('same-site POST is refused', async () => {
    expectStatus(await request(action, { method: 'POST', headers: { 'sec-fetch-site': 'same-site' }, body: { action: 'close' } }), 403, 'same-site POST')
  })
  const rejectedQuery = `${state}?origin=${encodeURIComponent('http://localhost:5173')}`
  await check('rejected request still answers 403', async () => {
    expectStatus(await request(rejectedQuery, { headers: { 'sec-fetch-site': 'same-site' } }), 403, 'rejected ?origin=')
  })
  await check('rejected request must not register a self origin', async () => {
    assert.equal(known.selfOrigins.size, 0)
  })

  // A4: the `?origin=` hint is bound to the request that carries it. A
  // same-origin request alone is not enough to register an unrelated loopback
  // server as the Harness UI.
  await check('A4: loopback hint without a matching request origin is ignored', async () => {
    expectStatus(await request(rejectedQuery, { headers: { 'sec-fetch-site': 'same-origin' } }), 200, 'unbound ?origin=')
    assert.equal(known.selfOrigins.has('http://localhost:5173'), false, 'unbound hint is not registered')
  })
  await check('A4: hint equal to the request Origin header is registered', async () => {
    const boundQuery = `${state}?origin=${encodeURIComponent(knownOrigin)}`
    expectStatus(await request(boundQuery, { headers: { origin: knownOrigin } }), 200, 'Origin-bound ?origin=')
    assert.equal(known.selfOrigins.has(knownOrigin), true, 'Origin-bound hint is registered')
  })
  await check('A4: hint differing from a present Origin header is ignored', async () => {
    expectStatus(await request(rejectedQuery, { headers: { origin: knownOrigin } }), 200, 'mismatched ?origin=')
    assert.equal(known.selfOrigins.has('http://localhost:5173'), false, 'mismatched hint is not registered')
  })
  await check('A4: hint equal to the Host-derived origin is registered', async () => {
    const hostOrigin = `http://127.0.0.1:${port}`
    expectStatus(await request(`${state}?origin=${encodeURIComponent(hostOrigin)}`), 200, 'Host-bound ?origin=')
    assert.equal(known.selfOrigins.has(hostOrigin), true, 'Host-bound hint is registered')
  })
  await check('A4: https hint with the Host authority is registered for a TLS proxy', async () => {
    const tlsOrigin = `https://127.0.0.1:${port}`
    expectStatus(await request(`${state}?origin=${encodeURIComponent(tlsOrigin)}`), 200, 'TLS ?origin=')
    assert.equal(known.selfOrigins.has(tlsOrigin), true, 'TLS-proxy hint is registered')
  })
  await check('A4: hint matching an uppercase Host is registered', async () => {
    const hostOrigin = `http://localhost:${port}`
    expectStatus(await request(`${state}?origin=${encodeURIComponent(hostOrigin)}`, { host: `LOCALHOST:${port}` }), 200, 'uppercase Host-bound ?origin=')
    assert.equal(known.selfOrigins.has(hostOrigin), true, 'uppercase Host hint is registered')
  })
  await check('A4: hint with a different port from Host is ignored', async () => {
    const otherOrigin = `http://127.0.0.1:${port + 1}`
    expectStatus(await request(`${state}?origin=${encodeURIComponent(otherOrigin)}`), 200, 'wrong-port ?origin=')
    assert.equal(known.selfOrigins.has(otherOrigin), false, 'wrong-port hint is not registered')
  })
  await check('A4: non-loopback hint is ignored', async () => {
    const remoteOrigin = 'http://evil.example:5173'
    expectStatus(await request(`${state}?origin=${encodeURIComponent(remoteOrigin)}`), 200, 'remote ?origin=')
    assert.equal(known.selfOrigins.has(remoteOrigin), false, 'remote hint is not registered')
  })
  await check('A4: malformed hint is ignored', async () => {
    expectStatus(await request(`${state}?origin=not-a-url`), 200, 'malformed ?origin=')
    assert.equal(known.selfOrigins.has('not-a-url'), false, 'malformed hint is not registered')
  })

  // ------------------------------------------------------------- OI-24 bodies
  await check('invalid JSON body answers 400', async () => {
    const body = expectStatus(await request(action, { method: 'POST', body: '{not valid json' }), 400, 'invalid JSON')
    assert.match(String(body.error), /not valid JSON/u)
  })
  await check('empty JSON body answers 400 without a 500', async () => {
    expectStatus(await request(action, { method: 'POST', body: '' }), 400, 'empty body')
  })
  await check('array JSON body answers 400 without a 500', async () => {
    expectStatus(await request(action, { method: 'POST', body: [1, 2] }), 400, 'array body')
  })
  await check('non-JSON content type answers 415', async () => {
    const body = expectStatus(await request(action, { method: 'POST', body: 'hello', contentType: 'text/plain' }), 415, '415')
    assert.match(String(body.error), /JSON request body/u)
  })
  await check('oversized body answers 413 that the client can read', async () => {
    const result = await request(action, { method: 'POST', body: 'x'.repeat(MAX_BODY + 1024) })
    const body = expectStatus(result, 413, 'oversized body')
    assert.match(String(body.error), /too large/u)
  })
  await check('oversized body answers 413 on the overview action', async () => {
    const body = expectStatus(await request(overviewAction, { method: 'POST', body: 'x'.repeat(MAX_BODY + 1024) }), 413, 'oversized overview body')
    assert.match(String(body.error), /too large/u)
  })
  await check('panel still answers after a 413', async () => {
    expectStatus(await request(state), 200, 'state after 413')
  })
  // OI-34: `fetch` on Windows must observe the 413 instead of a reset. A thrown
  // fetch error (ECONNRESET) fails this check; the assertion is not a fake.
  await check('oversized fetch body answers 413 without a transport error', async () => {
    const response = await fetch(`http://127.0.0.1:${port}${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'x'.repeat(MAX_BODY + 1024),
    })
    assert.equal(response.status, 413, 'fetch sees the 413 status')
    assert.match(await response.text(), /too large/u)
  })
  await check('overview action invalid JSON answers 400', async () => {
    expectStatus(await request(overviewAction, { method: 'POST', body: '{nope' }), 400, 'overview invalid JSON')
  })
})

// -------------------------------------------------------------- unknown origin
// `getOrigin()` throws: the derived expected authority comes from the Host
// header that the handler has already validated as loopback.
const unknown = makeHarness({})
await withServer(unknown, async ({ request, port }) => {
  const authority = `127.0.0.1:${port}`
  await check('unknown origin: no Origin header is accepted', async () => {
    expectStatus(await request(state), 200, 'unknown origin no Origin')
  })
  await check('unknown origin: Host-derived Origin is accepted', async () => {
    expectStatus(await request(state, { headers: { origin: `http://${authority}` } }), 200, 'unknown origin same')
  })
  await check('unknown origin: foreign Origin is refused', async () => {
    expectStatus(await request(state, { headers: { origin: 'http://evil.example' } }), 403, 'unknown origin foreign')
  })
  await check('unknown origin: cross-site sec-fetch-site is refused', async () => {
    expectStatus(await request(state, { headers: { origin: `http://${authority}`, 'sec-fetch-site': 'cross-site' } }), 403, 'unknown origin cross-site')
  })
  await check('unknown origin: uppercase loopback Host is accepted', async () => {
    expectStatus(await request(state, { host: `LOCALHOST:${port}`, headers: { origin: `http://localhost:${port}` } }), 200, 'uppercase Host')
  })
  await check('unknown origin: Host without port derives the default port', async () => {
    expectStatus(await request(state, { host: '127.0.0.1', headers: { origin: 'http://127.0.0.1' } }), 200, 'default port Host')
  })
  await check('unknown origin: Host without port refuses an explicit non-80 Origin', async () => {
    expectStatus(await request(state, { host: '127.0.0.1', headers: { origin: `http://127.0.0.1:${port}` } }), 403, 'default port mismatch')
  })
  await check('unknown origin: bracketed IPv6 loopback Host is accepted', async () => {
    expectStatus(await request(state, { host: `[::1]:${port}`, headers: { origin: `http://[::1]:${port}` } }), 200, 'IPv6 Host')
  })
  await check('unknown origin: bracketed IPv6 Host refuses an IPv4 Origin', async () => {
    expectStatus(await request(state, { host: `[::1]:${port}`, headers: { origin: `http://${authority}` } }), 403, 'IPv6 mismatch')
  })
  await check('unknown origin: non-loopback Host is refused', async () => {
    expectStatus(await request(state, { host: 'evil.example', headers: { origin: 'http://evil.example' } }), 403, 'non-loopback Host')
  })
  await check('unknown origin: existing loopback 403 wording is kept', async () => {
    const body = expectStatus(await request(state, { host: 'evil.example', headers: { origin: 'http://evil.example' } }), 403, 'loopback wording')
    assert.equal(body.error, 'only loopback hosts may use the browser panel')
  })
  await check('unknown origin: malformed loopback Host keeps the panel reachable', async () => {
    // A Host the handler cannot parse must not lock the panel; the loopback
    // check has already passed, so the fallback stays permissive.
    expectStatus(await request(state, { host: '127.0.0.1:notaport' }), 200, 'malformed Host reachable')
  })
  await check('unknown origin: rejected requests register no self origin', async () => {
    assert.equal(unknown.selfOrigins.size, 0, 'refused requests registered a self origin')
  })

  // A4: even in the unknown-origin fallback the hint is bound to the request.
  await check('unknown origin: hint equal to the Host-derived origin is registered', async () => {
    const hostOrigin = `http://${authority}`
    expectStatus(await request(`${state}?origin=${encodeURIComponent(hostOrigin)}`), 200, 'unknown origin Host-bound ?origin=')
    assert.equal(unknown.selfOrigins.has(hostOrigin), true, 'Host-bound hint is registered')
  })
  await check('unknown origin: hint equal to the request Origin header is registered', async () => {
    const originHeader = `http://localhost:${port}`
    expectStatus(await request(`${state}?origin=${encodeURIComponent(originHeader)}`, { host: `localhost:${port}`, headers: { origin: originHeader } }), 200, 'unknown origin Origin-bound ?origin=')
    assert.equal(unknown.selfOrigins.has(originHeader), true, 'Origin-bound hint is registered')
  })
  await check('unknown origin: bracketed IPv6 hint equal to Host is registered', async () => {
    const ipv6Origin = `http://[::1]:${port}`
    expectStatus(await request(`${state}?origin=${encodeURIComponent(ipv6Origin)}`, { host: `[::1]:${port}` }), 200, 'unknown origin IPv6 Host-bound ?origin=')
    assert.equal(unknown.selfOrigins.has(ipv6Origin), true, 'IPv6 hint is registered')
  })
  await check('unknown origin: hint differing from a present Origin header is ignored', async () => {
    const before = unknown.selfOrigins.size
    expectStatus(await request(`${state}?origin=${encodeURIComponent('http://localhost:5173')}`, { headers: { origin: `http://${authority}` } }), 200, 'unknown origin mismatch ?origin=')
    assert.equal(unknown.selfOrigins.has('http://localhost:5173'), false, 'mismatched hint is not registered')
    assert.equal(unknown.selfOrigins.size, before, 'self origin set is unchanged')
  })
  await check('unknown origin: hint differing from Host is ignored', async () => {
    const otherOrigin = `http://127.0.0.1:${port + 1}`
    expectStatus(await request(`${state}?origin=${encodeURIComponent(otherOrigin)}`), 200, 'unknown origin Host mismatch ?origin=')
    assert.equal(unknown.selfOrigins.has(otherOrigin), false, 'Host-mismatched hint is not registered')
  })
})

if (failed > 0) {
  console.error(`panel policy: ${failed} check(s) failed`)
  process.exitCode = 1
} else {
  console.log('ok panel source policy')
}
