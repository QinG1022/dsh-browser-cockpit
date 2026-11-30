/**
 * Regression checks for the Harness sign-in flow. A token may be used for the
 * initial navigation, but the address rewrite must preserve only the address
 * the user asked for, never the tokenized current location.
 */
import assert from 'node:assert/strict'
import { openTarget } from '../lib/targets.js'

const calls = []
const session = {
  open: async (url) => { calls.push(['open', url]) },
  evaluate: async (expression) => { calls.push(['evaluate', expression]) },
  refreshIdentity: async () => { calls.push(['refresh']) },
  getState: () => ({ url: 'http://127.0.0.1:1/app?x=1#section' }),
}

const resolve = () => ({
  target: 'http://127.0.0.1:1/app?x=1&token=SECRET#section',
  cleanAfterLoad: true,
})
await openTarget(session, resolve, 'http://127.0.0.1:1/app?x=1#section')
const rewrite = calls.find(([kind]) => kind === 'evaluate')?.[1] ?? ''
assert.equal(calls[0][0], 'open')
assert.match(calls[0][1], /token=SECRET/u)
assert.match(rewrite, /\/app\?x=1#section/u, 'rewrite keeps requested path/query/hash')
assert.doesNotMatch(rewrite, /token|SECRET|127\.0\.0\.1/u, 'rewrite never keeps the token or origin')
assert.equal(calls.some(([kind]) => kind === 'refresh'), true)
console.log('ok sign-in URL cleanup')
