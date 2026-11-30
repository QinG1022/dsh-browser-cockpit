/**
 * Regression checks for the panel's loopback/same-origin request policy.
 * No Chrome process is needed; a fake session answers `/state`.
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import { registerPanelRoutes } from '../lib/routes.js'

let handler
const selfOrigins = new Set()
const fakeSession = {
  getState: () => ({ running: false, phase: 'stopped', errorCount: 0 }),
  getStateForSession: () => ({ running: false, phase: 'stopped', errorCount: 0, sessionActive: true }),
  capture: async () => Buffer.from('jpeg'),
  close: async () => {},
  addSelfOrigin: (value) => {
    selfOrigins.add(value)
    return true
  },
}
const fakeActivity = { begin: () => ({ id: 1 }), finish: () => {}, snapshot: () => ({ entries: [] }), thumbnail: () => null }
const origin = 'http://127.0.0.1:1'
const ctx = {
  webServer: {
    getOrigin: () => origin,
    register: ({ handler: routeHandler }) => { handler = routeHandler; return () => {} },
  },
}
registerPanelRoutes(ctx, fakeSession, (url) => ({ target: url, cleanAfterLoad: false }), fakeActivity)

const server = http.createServer((req, res) => handler(req, res))
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const base = `http://127.0.0.1:${port}`
const request = (path, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const all = { host: `127.0.0.1:${port}`, ...headers }
  if (body !== undefined) all['content-type'] = 'application/json'
  const req = http.request(`${base}${path}`, { method, headers: all }, (res) => {
    let text = ''
    res.on('data', (chunk) => { text += chunk })
    res.on('end', () => resolve({ status: res.statusCode, body: text }))
  })
  req.on('error', reject)
  if (body !== undefined) req.write(JSON.stringify(body))
  req.end()
})
const state = '/plugin/browser-control/state'
const action = '/plugin/browser-control/action'
let result = await request(state, { headers: { 'sec-fetch-site': 'same-origin' } })
assert.equal(result.status, 200, 'same-origin GET')
result = await request(state, { headers: { 'sec-fetch-site': 'same-site' } })
assert.equal(result.status, 403, 'same-site GET')
result = await request(state, { headers: { 'x-forwarded-for': '203.0.113.1' } })
assert.equal(result.status, 403, 'forwarded GET')
result = await request(state, { headers: { forwarded: 'for=203.0.113.1' } })
assert.equal(result.status, 403, 'forwarded header')
result = await request(state, { headers: { origin: 'http://evil.example' } })
assert.equal(result.status, 403, 'foreign Origin')
result = await request(state, { headers: { origin } })
assert.equal(result.status, 200, 'same Origin')
result = await request(action, { method: 'POST', headers: { 'sec-fetch-site': 'same-origin' }, body: { action: 'unknown' } })
assert.equal(result.status, 400, 'same-origin POST reaches handler')
result = await request(action, { method: 'POST', headers: { 'sec-fetch-site': 'same-site' }, body: { action: 'close' } })
assert.equal(result.status, 403, 'same-site POST')
const originQuery = encodeURIComponent('http://localhost:5173')
result = await request(`${state}?origin=${originQuery}`, { headers: { 'sec-fetch-site': 'same-site' } })
assert.equal(result.status, 403, 'rejected request still answers 403')
assert.equal(selfOrigins.size, 0, 'rejected request must not register a self origin')
result = await request(`${state}?origin=${originQuery}`, { headers: { 'sec-fetch-site': 'same-origin' } })
assert.equal(result.status, 200, 'same-origin request registers its origin')
assert.equal(selfOrigins.has('http://localhost:5173'), true, 'accepted origin is registered')
server.close()
console.log('ok panel source policy')
