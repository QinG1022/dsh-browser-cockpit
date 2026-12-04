import assert from 'node:assert/strict'
import path from 'node:path'
import { CdpConnection } from '../../lib/cdp.js'
import { BrowserSession, normalizeUrl } from '../../lib/browser.js'
import { openTarget } from '../../lib/targets.js'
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
    res.writeHead(302, { location: 'http://blocked.invalid/page' })
    res.end()
  },
  '/iframe-page': (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<!doctype html><title>iframe page</title><iframe src="http://blocked.invalid/page"></iframe><main>top stays</main>')
  },
  '/signin-start': (req, res, url) => {
    if (url.searchParams.get('token') !== 'LOGIN-TOKEN-1234') {
      res.writeHead(401, { 'content-type': 'text/plain' })
      res.end('unauthorized')
      return
    }
    res.writeHead(302, { location: '/signin-app?token=LOGIN-TOKEN-1234&tab=1#section' })
    res.end()
  },
  '/signin-app': (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<!doctype html><title>signed in</title><h1>signed in</h1>')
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
  assert.equal(isLoopbackHostname('app.localhost'), true)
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

  await session.evaluate("location.href='http://blocked.invalid/page'").catch(() => {})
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

  await check('localhost is allowed', async () => {
    const state = await session.open(`http://localhost:${server.port}/page`)
    assert.equal(state.title, 'security')
  })

  await check('blocked document rejected before navigation', async () => {
    const started = Date.now()
    await assert.rejects(session.open('http://blocked.invalid/'), /allowedHosts|blocked/u)
    assert.ok(Date.now() - started < 4000, 'block should not wait for a network timeout')
    assert.equal(String(session.getState().error ?? '').length, 0)
  })

  await check('blocked iframe does not blank the top page', async () => {
    const state = await session.open(`${server.origin}/iframe-page`)
    await new Promise((resolve) => setTimeout(resolve, 1200))
    const after = session.getState()
    assert.match(after.url, /\/iframe-page$/u)
    assert.equal(after.url, `${server.origin}/iframe-page`)
    assert.equal(after.title, 'iframe page')
    assert.equal(await session.evaluate('document.querySelector("main")?.textContent'), 'top stays')
  })

  await check('sign-in cleanup keeps the app redirected path', async () => {
    const requested = `${server.origin}/signin-start`
    const state = await openTarget(
      session,
      () => ({ target: `${requested}?token=LOGIN-TOKEN-1234`, cleanAfterLoad: true }),
      requested,
    )
    assert.equal(state.url, `${server.origin}/signin-app?tab=1#section`)
    assert.equal(state.title, 'signed in')
    assert.equal(await session.evaluate('location.search.includes("token")'), false)
  })

  await check('failed navigation hides the token and redacts the error', async () => {
    const requested = 'http://127.0.0.1:1/oi38-probe'
    const token = 'FAILED-NAV-TOKEN-1234'
    const target = `${requested}?token=${token}`
    const error = await openTarget(
      session,
      () => ({ target, cleanAfterLoad: true }),
      requested,
      { timeoutMs: 5000 },
    ).then(() => undefined, (caught) => caught)
    assert.ok(error instanceof Error)
    assert.match(error.message, /token=<redacted>/u)
    assert.equal(error.message.includes(token), false, 'the navigation error must not echo the token value')
    const failed = session.getState()
    assert.equal(String(failed.url ?? '').includes(token), false)
    assert.equal(String(failed.error ?? '').includes(token), false)
    const address = await session.evaluate('location.href')
    assert.equal(String(address).includes(token), false, 'the address bar must not keep the token')
  })
} finally {
  await session.dispose()
  await server.close()
  await cleanupTempDir(profileDir)
  console.log(`security e2e: ${profileDir}`)
}
