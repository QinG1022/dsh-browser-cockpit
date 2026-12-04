/**
 * Regression checks for activity-log URL redaction (OI-40).
 *
 * Every agent tool call and human panel action is written to the activity log,
 * and the panel labels entries with `detail.url`. A failed navigation keeps the
 * requested address, so a `token` query or fragment value must be removed before
 * the entry is stored: the activity API and the panel label must never expose it.
 */
import assert from 'node:assert/strict'
import { ActivityLog } from '../lib/activity.js'

const SESSION = 'session-0123456789abcdef'
const TOKEN = 'V177-ACTIVITY-TOKEN-42'

/**
 * One finished entry for a failed navigation.
 * @param {string} url - the requested address.
 * @param {string} [error] - failure text.
 * @returns {object} the published entry.
 */
function record(log, url, error = `cannot open ${url}: net::ERR_UNSAFE_PORT`) {
  const handle = log.begin({ tool: 'panel:open', source: 'human', kind: 'open', detail: { url }, errorCount: 0, sessionId: SESSION })
  return log.finish(handle, { status: 'error', error, page: { url: 'about:blank', title: '页面 A' }, errorCount: 0 })
}

const log = new ActivityLog()

// 1. A short query token is redacted before the entry is written, and the raw
//    value appears nowhere in the activity snapshot.
const shortUrl = `http://127.0.0.1:9/y?token=${TOKEN}`
const shortEntry = record(log, shortUrl)
assert.equal(shortEntry.detail.url, 'http://127.0.0.1:9/y?token=<redacted>', 'query token must be redacted in the finished entry')
assert.equal(JSON.stringify(log.snapshot()).includes(TOKEN), false, 'the activity snapshot must not contain the raw token')
assert.equal(shortEntry.error, 'cannot open http://127.0.0.1:9/y?token=<redacted> net::ERR_UNSAFE_PORT', 'the stored error text is redacted as well')

// 2. Fragment tokens and case-insensitive parameter names are covered too.
const fragment = record(log, `http://127.0.0.1:9/y#token=${TOKEN}&tab=1`)
assert.equal(fragment.detail.url, 'http://127.0.0.1:9/y#token=<redacted>&tab=1', 'fragment token must be redacted')
const upper = record(log, `http://127.0.0.1:9/y?TOKEN=${TOKEN}`)
assert.equal(upper.detail.url, 'http://127.0.0.1:9/y?TOKEN=<redacted>', 'parameter matching is case-insensitive')

// 3. Other detail fields and token-free addresses are preserved verbatim.
const plain = record(log, 'http://127.0.0.1:8137/a.html')
assert.equal(plain.detail.url, 'http://127.0.0.1:8137/a.html', 'a token-free address is unchanged')
const click = log.begin({ tool: 'panel:click', source: 'human', kind: 'click', detail: { target: 'button[name="Sign in"]', url: shortUrl }, errorCount: 0, sessionId: SESSION })
log.finish(click, { status: 'ok', page: { url: `http://127.0.0.1:9/y?token=${TOKEN}`, title: 'home' }, errorCount: 0 })
assert.equal(click.detail.url, 'http://127.0.0.1:9/y?token=<redacted>', 'every URL field is redacted, not only open actions')
assert.equal(click.detail.target, 'button[name="Sign in"]', 'non-URL detail fields are untouched')

// 4. The action still running (`current`) is redacted before the panel can
//    label it, and annotate() cannot reintroduce a secret.
const pending = log.begin({ tool: 'panel:open', source: 'human', kind: 'open', detail: { url: shortUrl }, errorCount: 0, sessionId: SESSION })
assert.equal(pending.detail.url, 'http://127.0.0.1:9/y?token=<redacted>', 'pending detail is redacted before it is served')
pending.annotate({ url: `${shortUrl}&tab=9`, label: 'opened' })
assert.equal(pending.detail.url, 'http://127.0.0.1:9/y?token=<redacted>&tab=9', 'annotate redacts a replacement URL')
const current = log.current()
assert.equal(current.detail.url, 'http://127.0.0.1:9/y?token=<redacted>&tab=9', 'current() serves the redacted detail')
log.finish(pending, { status: 'ok', page: { url: `http://127.0.0.1:9/y?token=${TOKEN}`, title: 'home' }, errorCount: 0 })

// 5. The page left behind is redacted as well; a successful navigation must not
//    leak a token through the page field either.
const pageUrl = log.snapshot().entries.at(-1).page
assert.equal(pageUrl.url, 'http://127.0.0.1:9/y?token=<redacted>', 'the page address is redacted')

// 6. Missing details do not throw and stay an empty object.
const bare = log.begin({ tool: 'browser_snapshot', source: 'agent', kind: 'read-page' })
const bareEntry = log.finish(bare, { status: 'ok', page: null, errorCount: 0 })
assert.deepEqual(bareEntry.detail, {}, 'missing detail becomes an empty object')

console.log('activity unit: 13 checks passed')
