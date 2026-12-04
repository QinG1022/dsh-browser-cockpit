/**
 * Regression checks for the Harness sign-in flow. A token may be used for the
 * initial navigation, but the address rewrite must remove only the injected
 * token from the *current* address: an app that redirects after sign-in keeps
 * its actual pathname/query/hash, and a location that no longer carries the
 * token is left alone.
 */
import assert from 'node:assert/strict'
import { openTarget } from '../lib/targets.js'

const origin = 'http://127.0.0.1:1'

/**
 * A fake page whose location is what a post-redirect browser would expose.
 * Runs the rewrite expression against that location so the test observes the
 * same read-current-location behavior as the live page.
 * @param {string} landed - location.href after the tokenized navigation settles.
 * @param {() => Promise<void>} [open] - navigation override for failure tests.
 */
function fakePage(landed, open) {
  const calls = []
  let href = landed
  const session = {
    open: async (url) => {
      calls.push(['open', url])
      if (open !== undefined) await open()
    },
    evaluate: async (expression) => {
      calls.push(['evaluate', expression])
      const location = { get href() { return href } }
      const history = {
        replaceState: (_state, _title, next) => {
          calls.push(['replaceState', next])
          href = new URL(next, href).href
        },
      }
      const run = new Function('location', 'history', 'URL', 'URLSearchParams', `return (${expression})`)
      return run(location, history, URL, URLSearchParams)
    },
    refreshIdentity: async () => { calls.push(['refresh']) },
    getState: () => ({ url: href }),
  }
  return { session, calls, get href() { return href } }
}

const kinds = (calls) => calls.map(([kind]) => kind)

// The original regression: a tokenized URL must not leave the token behind.
{
  const page = fakePage(`${origin}/app?x=1&token=SECRET#section`)
  const state = await openTarget(
    page.session,
    () => ({ target: `${origin}/app?x=1&token=SECRET#section`, cleanAfterLoad: true }),
    `${origin}/app?x=1#section`,
  )
  assert.equal(state.url, `${origin}/app?x=1#section`)
  assert.equal(kinds(page.calls)[0], 'open')
  assert.match(page.calls[0][1], /token=SECRET/u)
  assert.equal(kinds(page.calls).includes('replaceState'), true)
  assert.ok(kinds(page.calls).indexOf('replaceState') < kinds(page.calls).indexOf('refresh'))
  console.log('ok sign-in URL cleanup')
}

// An app that redirects after sign-in keeps the path it actually landed on;
// only the injected token disappears, never the app's own query or hash.
{
  const requested = `${origin}/app?x=1`
  const target = `${origin}/app?x=1&token=SECRET`
  const page = fakePage(`${origin}/app/home?token=SECRET&tab=2#section`)
  const state = await openTarget(
    page.session,
    () => ({ target, cleanAfterLoad: true }),
    requested,
  )
  assert.equal(state.url, `${origin}/app/home?tab=2#section`)
  const expression = page.calls.find(([kind]) => kind === 'evaluate')?.[1] ?? ''
  assert.match(expression, /"token"/u)
  assert.doesNotMatch(expression, /SECRET/u, 'the token value never enters the rewrite expression')
  assert.equal(kinds(page.calls).includes('replaceState'), true)
  console.log('ok sign-in keeps the redirected path')
}

// A token that is the only query parameter must not leave a trailing "?".
{
  const page = fakePage(`${origin}/?token=SECRET`)
  const state = await openTarget(
    page.session,
    () => ({ target: `${origin}/?token=SECRET`, cleanAfterLoad: true }),
    `${origin}/`,
  )
  assert.equal(state.url, `${origin}/`)
  assert.equal(page.href.includes('token'), false)
  console.log('ok sign-in drops a token-only query')
}

// A location where the app already removed the token must not be rewritten.
{
  const page = fakePage(`${origin}/app?x=1`)
  const state = await openTarget(
    page.session,
    () => ({ target: `${origin}/app`, cleanAfterLoad: true }),
    `${origin}/app`,
  )
  assert.equal(state.url, `${origin}/app?x=1`)
  assert.equal(kinds(page.calls).includes('evaluate'), false)
  assert.equal(kinds(page.calls).includes('refresh'), true)
  console.log('ok sign-in leaves a token-free location alone')
}

// Older Hosts put the token in the fragment; removal keeps the other fragment
// parameters and does not touch a plain #section.
{
  const requested = `${origin}/app#view=1`
  const target = `${origin}/app#view=1&token=SECRET`
  const page = fakePage(target)
  const state = await openTarget(
    page.session,
    () => ({ target, cleanAfterLoad: true }),
    requested,
  )
  assert.equal(state.url, `${origin}/app#view=1`)
  console.log('ok sign-in cleans a legacy hash token')
}

// A failed navigation still leaves the tokenized address behind. The failure
// path must clean that address (when it is readable) and must never echo the
// token value in the error text.
{
  const token = 'FAILED-NAV-TOKEN-9876'
  const target = `${origin}/app?token=${token}`
  const page = fakePage(target, async () => {
    throw new Error(`cannot open ${target}: net::ERR_CONNECTION_REFUSED`)
  })
  const error = await openTarget(
    page.session,
    () => ({ target, cleanAfterLoad: true }),
    `${origin}/app`,
  ).then(() => undefined, (caught) => caught)
  assert.ok(error instanceof Error)
  assert.match(error.message, /token=<redacted>/u)
  assert.equal(error.message.includes(token), false, 'the navigation error must not echo the token value')
  assert.equal(page.href.includes(token), false, 'the failed navigation must not leave the token in the address bar')
  assert.equal(kinds(page.calls).includes('evaluate'), true)
  console.log('ok failed navigation cleans the token and redacts the error')
}

// If the address cannot be read after the failure, the cleanup failure must
// not replace the navigation error: one sanitized error reaches the caller.
{
  const token = 'UNREADABLE-TOKEN-5432'
  const target = `${origin}/app?token=${token}`
  const page = fakePage(target, async () => {
    throw new Error(`cannot open ${target}: net::ERR_CONNECTION_REFUSED`)
  })
  page.session.evaluate = async () => { throw new Error('evaluate failed') }
  const error = await openTarget(
    page.session,
    () => ({ target, cleanAfterLoad: true }),
    `${origin}/app`,
  ).then(() => undefined, (caught) => caught)
  assert.ok(error instanceof Error)
  assert.match(error.message, /cannot open/u)
  assert.match(error.message, /token=<redacted>/u)
  assert.equal(error.message.includes(token), false, 'a failed cleanup must not leak the token value')
  console.log('ok failed cleanup keeps the sanitized navigation error')
}
