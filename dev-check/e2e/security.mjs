import assert from 'node:assert/strict'
import path from 'node:path'
import { CdpConnection } from '../../lib/cdp.js'
import { BrowserSession, normalizeUrl } from '../../lib/browser.js'
import { parseLocator } from '../../lib/locators.js'
import { isLoopbackHost, isLoopbackHostname } from '../../lib/security.js'
import { check, cleanupTempDir, makeTempDir, startServer } from './helpers.mjs'

const profileDir = await makeTempDir('dsh-bc-e2e-security-')
const server = await startServer({
  '/page': (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'sid=abc123; Path=/' })
    res.end('<!doctype html><title>security</title><div>SUPER-SECRET-1234</div>')
  },
  '/redirect': (req, res) => {
    res.writeHead(302, { location: `http://blocked.localhost:${server.port}/page` })
    res.end()
  },
})

await check('normalize localhost:3000', () => {
  assert.equal(normalizeUrl('localhost:3000'), 'http://localhost:3000/')
})
await check('normalize example.com:8080/app', () => {
  assert.equal(normalizeUrl('example.com:8080/app'), 'http://example.com:8080/app')
})
await check('loopback exact', () => {
  assert.equal(isLoopbackHostname('127.0.0.1'), true)
  assert.equal(isLoopbackHostname('127.1.2.3'), true)
  assert.equal(isLoopbackHostname('127.evil.com'), false)
  assert.equal(isLoopbackHostname('::1'), true)
  assert.equal(isLoopbackHost('localhost:3000'), true)
  assert.equal(isLoopbackHost('127.evil.com:3000'), false)
})
await check('bare CSS with equals', () => {
  assert.equal(parseLocator('input[type=text]').kind, 'css')
  assert.equal(parseLocator('a[href="/x"]').kind, 'css')
  assert.equal(parseLocator('role=button[name="Save"]').kind, 'role')
})
await check('CDP close closes socket', async () => {
  const original = globalThis.WebSocket
  let closed = 0
  class FakeSocket extends EventTarget {
    constructor(url) {
      super()
      this.url = url
      setTimeout(() => this.dispatchEvent(new Event('open')), 0)
    }
    send() {}
    close() {
      closed += 1
      this.dispatchEvent(new Event('close'))
    }
  }
  globalThis.WebSocket = FakeSocket
  try {
    const connection = await CdpConnection.open('ws://example.test/devtools')
    connection.close()
    assert.equal(closed, 1)
  } finally {
    globalThis.WebSocket = original
  }
})

const session = new BrowserSession({
  headless: true,
  profileDir,
  width: 900,
  height: 700,
  secrets: { apiKey: 'SUPER-SECRET-1234' },
})
try {
  await session.open(`${server.origin}/page`)
  const cookies = await session.listCookies()
  await check('http cookie visible', () => {
    assert.equal(cookies.some((cookie) => cookie.name === 'sid'), true)
  })

  await session.open('about:blank')
  const blankCookies = await session.listCookies()
  await check('about:blank cookies empty', () => assert.deepEqual(blankCookies, []))

  await session.open(`${server.origin}/page`)
  session.addRedaction('HARNESS-TOKEN-123456')
  await check('redaction works', () => {
    assert.equal(session.redact('x SUPER-SECRET-1234 y HARNESS-TOKEN-123456'), 'x [redacted] y [redacted]')
  })

  await session.evaluate(`location.href='http://blocked.localhost:${server.port}/page'`).catch(() => {})
  await new Promise((resolve) => setTimeout(resolve, 1800))
  const blocked = session.getState()
  await check('script navigation blocked', () => {
    assert.equal(blocked.url, 'about:blank')
    assert.match(blocked.error ?? '', /navigation blocked/u)
  })

  await session.open(`${server.origin}/redirect`).catch(() => {})
  await new Promise((resolve) => setTimeout(resolve, 1800))
  const redirected = session.getState()
  await check('302 navigation blocked', () => {
    assert.equal(redirected.url, 'about:blank')
    assert.match(redirected.error ?? '', /navigation blocked/u)
  })
} finally {
  await session.dispose()
  await server.close()
  await cleanupTempDir(profileDir)
  console.log(`security e2e: ${profileDir}`)
}
