import assert from 'node:assert/strict'
import { apply } from '../index.js'
import { CdpConnection } from '../lib/cdp.js'
import { BrowserSession, normalizeUrl } from '../lib/browser.js'
import { parseLocator } from '../lib/locators.js'
import { isLoopbackAddress, isLoopbackHost, isLoopbackHostname } from '../lib/security.js'

const checks = []
const check = async (name, fn) => {
  await fn()
  checks.push(`ok ${name}`)
}

await check('normalize host:port', () => {
  assert.equal(normalizeUrl('localhost:3000'), 'http://localhost:3000/')
  assert.equal(normalizeUrl('example.com:8080/app'), 'http://example.com:8080/app')
  assert.equal(normalizeUrl('http://127.0.0.1:1/x'), 'http://127.0.0.1:1/x')
})
await check('loopback exact', () => {
  assert.equal(isLoopbackHostname('127.0.0.1'), true)
  assert.equal(isLoopbackHostname('127.1.2.3'), true)
  assert.equal(isLoopbackHostname('127.evil.com'), false)
  assert.equal(isLoopbackHostname('127.0.0.1.attacker.net'), false)
  assert.equal(isLoopbackHostname('::1'), true)
  assert.equal(isLoopbackHostname('app.localhost'), true)
  assert.equal(isLoopbackHostname('evil.localhost.'), true)
  assert.equal(isLoopbackHost('localhost:3000'), true)
  assert.equal(isLoopbackHost('[::1]:3000'), true)
  assert.equal(isLoopbackHost('127.evil.com:3000'), false)
  assert.equal(isLoopbackAddress('127.0.0.1'), true)
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true)
  assert.equal(isLoopbackAddress('::1'), true)
  assert.equal(isLoopbackAddress('203.0.113.10'), false)
})
await check('bare CSS with equals', () => {
  assert.equal(parseLocator('input[type=text]').kind, 'css')
  assert.equal(parseLocator('a[href="/x"]').kind, 'css')
  assert.equal(parseLocator('role=button[name="Save"]').kind, 'role')
})
await check('CdpConnection.close closes socket', async () => {
  const original = globalThis.WebSocket
  let closed = 0
  class FakeSocket extends EventTarget {
    constructor() {
      super()
      setTimeout(() => this.dispatchEvent(new Event('open')), 0)
    }
    send() {}
    close() { closed += 1; this.dispatchEvent(new Event('close')) }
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
await check('parseSecrets drops invalid string-form entries by name', () => {
  const session = new BrowserSession({
    secrets: {
      good: 'long-enough',
      short: 'abc',
      empty: '',
      number: 12345,
      nil: null,
      missing: {},
      list: ['a'],
    },
  })
  assert.deepEqual([...session.droppedSecretNames].sort(), ['empty', 'list', 'missing', 'nil', 'number', 'short'].sort())
})
await check('parseSecrets drops invalid object-form entries by name', () => {
  const session = new BrowserSession({
    secrets: [
      { name: 'kept', value: 'long-enough', domains: ['example.test'] },
      { name: 'domained', value: 'abcd', domains: ['EXAMPLE.test'] },
      { name: 'short', value: 'abc' },
      { name: 'empty', value: '' },
      { name: 'missing' },
      { name: 'numeric', value: 12345 },
      null,
      'bare',
      7,
    ],
  })
  assert.deepEqual([...session.droppedSecretNames].sort(), ['empty', 'missing', 'numeric', 'short'].sort())
})
await check('plugin startup warns dropped secret names without values', async () => {
  const warnings = []
  const disposers = []
  const fakeCtx = {
    tools: { register() {} },
    effect(callback) {
      const disposer = callback()
      if (typeof disposer === 'function') disposers.push(disposer)
    },
    inject() {},
    get(name) {
      if (name === 'logger') return { warn: (message) => warnings.push(message) }
      return undefined
    },
  }
  apply(fakeCtx, {
    secrets: { good: 'keep-this-value', short: 'abc', empty: '', number: 42 },
  })
  try {
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /^browser-control: ignored 3 invalid secret\(s\): short, empty, number$/)
    assert.equal(warnings[0].includes('keep-this-value'), false)
    assert.equal(warnings[0].includes('abc'), false)
  } finally {
    for (const disposer of disposers.reverse()) disposer()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
})
console.log(checks.join('\n'))
