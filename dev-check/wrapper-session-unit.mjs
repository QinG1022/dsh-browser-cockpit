/**
 * B3/OI-35 regression: the Host tool wrapper must bind every browser tool call
 * to the record of the conversation that made it (`exec.agent.id`).
 *
 * The BrowserSession-level isolation checks in dev-check/e2e/sessions.mjs drive
 * the record methods directly. They cannot catch a broken wrapper, because a
 * tool that drops the caller id still lands on whichever conversation is active
 * and every record-level assertion keeps passing. This harness fakes the Host
 * tool service and a BrowserSession double that records the session id of every
 * session-scoped call, then drives two coexisting conversations through
 * browser_tabs, browser_close, and browser_route.
 *
 * The fake deliberately keeps conversation A active while conversation B calls:
 * a wrapper that forgets to pass the caller id (or uses the active record) makes
 * these checks fail.
 */
import assert from 'node:assert/strict'
import { registerBrowserTools } from '../lib/tools.js'

const SESSION_A = 'session-aaaa1111'
const SESSION_B = 'session-bbbb2222'

/** tabSummary renders the last eight characters of each page owner. */
const tagOf = (sessionId) => sessionId.slice(-8)

/**
 * A BrowserSession double with the same session scoping as the real one:
 * page and route mutations read `activeSessionId`, while the explicit
 * `*ForSession(sessionId, ...)` methods use the id handed to them.
 */
class FakeBrowserSession {
  #chain = Promise.resolve()
  #tabSeq = 0
  #routeSeq = 0

  constructor() {
    this.activeSessionId = SESSION_A
    this.calls = []
    this.wholeClosed = false
    this.records = new Map([
      [SESSION_A, this.#record([this.#tab('page-a1', 'about:blank')])],
      [SESSION_B, this.#record([this.#tab('page-b1', 'about:blank')])],
    ])
  }

  #record(tabs) {
    return { tabs, current: tabs[0]?.targetId ?? null, routes: [] }
  }

  #tab(targetId, url) {
    return { targetId, url, title: targetId }
  }

  #log(method, args = []) {
    this.calls.push({ method, args, active: this.activeSessionId })
  }

  #ownerOf(targetId) {
    for (const [sessionId, record] of this.records) {
      if (record.tabs.some((tab) => tab.targetId === targetId)) return sessionId
    }
    return null
  }

  #assertOwner(sessionId, targetId) {
    if (typeof sessionId !== 'string' || sessionId === '') {
      if (this.records.size > 0) throw new Error('browser_tabs needs an active conversation to control one of its pages')
      return
    }
    if (this.#ownerOf(targetId) !== sessionId) {
      throw new Error(`page ${targetId} belongs to another conversation; browser_tabs only controls the current conversation`)
    }
  }

  #listFor(sessionId) {
    const record = this.records.get(sessionId)
    assert.ok(record !== undefined, `no record for ${sessionId}`)
    return {
      current: record.current,
      tabs: record.tabs.map((tab) => ({ ...tab, sessionId })),
    }
  }

  /** The BrowserSession surface the wrapper and these three tools use. */
  getState() {
    const record = this.records.get(this.activeSessionId) ?? null
    const current = record?.tabs.find((tab) => tab.targetId === record.current) ?? null
    return {
      running: true,
      phase: 'running',
      url: current?.url ?? '',
      title: current?.title ?? '',
      errorCount: 0,
      dialog: null,
      activeSessionId: this.activeSessionId,
      sessionCount: this.records.size,
      routes: record?.routes.length ?? 0,
      sessions: [...this.records.keys()].map((sessionId) => ({ sessionId })),
    }
  }

  redact(value) {
    return value
  }

  runExclusive(task) {
    const run = this.#chain.then(task, task)
    this.#chain = run.then(() => {}, () => {})
    return run
  }

  async enterSession(sessionId) {
    this.#log('enterSession', [sessionId])
    if (typeof sessionId !== 'string' || sessionId === '') return this.getState()
    if (!this.records.has(sessionId)) this.records.set(sessionId, this.#record([]))
    this.activeSessionId = sessionId
    return this.getState()
  }

  claimCurrentTab(sessionId) {
    this.#log('claimCurrentTab', [sessionId])
    if (typeof sessionId !== 'string' || sessionId === '') return
    const record = this.records.get(sessionId)
    if (record === undefined || record.current === null) return
    record.url = this.getState().url
  }

  listTabs() {
    this.#log('listTabs')
    const tabs = []
    for (const [sessionId, record] of this.records) {
      for (const tab of record.tabs) tabs.push({ ...tab, sessionId })
    }
    return { current: this.records.get(this.activeSessionId)?.current ?? null, tabs }
  }

  async listTabsForSession(sessionId) {
    this.#log('listTabsForSession', [sessionId])
    const all = this.listTabs()
    if (typeof sessionId !== 'string' || sessionId === '') {
      if (this.records.size > 0) throw new Error('browser_tabs needs an active conversation to list that conversation\'s pages')
      return all
    }
    const tabs = all.tabs.filter((tab) => tab.sessionId === sessionId)
    return { current: tabs.some((tab) => tab.targetId === all.current) ? all.current : null, tabs }
  }

  async selectTabForSession(sessionId, targetId) {
    this.#log('selectTabForSession', [sessionId, targetId])
    this.#assertOwner(sessionId, targetId)
    this.records.get(sessionId).current = targetId
    return this.#listFor(sessionId)
  }

  async closeTabForSession(sessionId, targetId) {
    this.#log('closeTabForSession', [sessionId, targetId])
    const record = this.records.get(sessionId) ?? null
    const closing = typeof targetId === 'string' && targetId !== '' ? targetId : record?.current ?? null
    if (closing === null) throw new Error('there is no page to close')
    this.#assertOwner(sessionId, closing)
    record.tabs = record.tabs.filter((tab) => tab.targetId !== closing)
    if (record.current === closing) record.current = record.tabs[0]?.targetId ?? null
    return this.#listFor(sessionId)
  }

  async newTab(url = 'about:blank') {
    this.#log('newTab', [url])
    const record = this.records.get(this.activeSessionId)
    if (record === undefined) throw new Error('the browser is not connected')
    const targetId = `page-new${++this.#tabSeq}`
    record.tabs.push(this.#tab(targetId, typeof url === 'string' && url !== '' ? url : 'about:blank'))
    record.current = targetId
    return this.#listFor(this.activeSessionId)
  }

  async closeSession(sessionId) {
    this.#log('closeSession', [sessionId])
    if (!this.records.has(sessionId)) return this.getOverview()
    this.records.delete(sessionId)
    if (this.activeSessionId === sessionId) {
      this.activeSessionId = this.records.keys().next().value ?? null
    }
    return this.getOverview()
  }

  async close() {
    this.#log('close')
    this.wholeClosed = true
    this.activeSessionId = null
  }

  getOverview() {
    return {
      sessions: [...this.records.keys()].map((sessionId) => ({ sessionId })),
      activeSessionId: this.activeSessionId,
      updatedAt: Date.now(),
    }
  }

  async addRoute(options = {}) {
    this.#log('addRoute', [options])
    const record = this.records.get(this.activeSessionId)
    if (record === undefined) throw new Error('the browser is not connected')
    const route = {
      id: `route-${++this.#routeSeq}`,
      sessionId: this.activeSessionId,
      urlPattern: typeof options.urlPattern === 'string' && options.urlPattern !== '' ? options.urlPattern : '*',
      method: typeof options.method === 'string' && options.method !== '' ? options.method.toUpperCase() : null,
      status: Number.isFinite(options.status) ? options.status : 200,
      delayMs: Number.isFinite(options.delayMs) ? options.delayMs : 0,
      errorReason: typeof options.errorReason === 'string' ? options.errorReason : null,
      bodyBytes: typeof options.body === 'string' ? options.body.length : 0,
    }
    record.routes.push(route)
    return { ...route }
  }

  listRoutes() {
    this.#log('listRoutes')
    return (this.records.get(this.activeSessionId)?.routes ?? []).map((route) => ({ ...route }))
  }

  async removeRoute(id) {
    this.#log('removeRoute', [id])
    const record = this.records.get(this.activeSessionId) ?? null
    if (record === null) return { removed: 0 }
    const before = record.routes.length
    record.routes = id === undefined || id === 'all'
      ? []
      : record.routes.filter((route) => route.id !== id)
    return { removed: before - record.routes.length }
  }
}

/**
 * Fake Host context that runs the real registration path and lets a test invoke
 * one registered tool the way the Host does: `execute(args, { agent: { id } })`.
 * @returns {{ session: FakeBrowserSession, activity: Array<object>, run: (name: string, args: object, sessionId: string | null) => Promise<object> }}
 */
function makeHarness() {
  const session = new FakeBrowserSession()
  const definitions = new Map()
  const activity = []
  const ctx = {
    tools: { register: (definition) => definitions.set(definition.name, definition) },
    get: () => undefined,
  }
  registerBrowserTools(ctx, session, (url) => ({ target: String(url), cleanAfterLoad: false }), {
    begin(entry) {
      const handle = { entry, result: null }
      activity.push(handle)
      return handle
    },
    finish(handle, result) {
      handle.result = result
    },
  })
  const run = (name, args, sessionId) => {
    const definition = definitions.get(name)
    assert.ok(definition !== undefined, `the Host did not register ${name}`)
    const exec = typeof sessionId === 'string' ? { agent: { id: sessionId } } : {}
    return definition.execute(args, exec)
  }
  return { session, activity, run }
}

let failed = 0
async function check(name, fn) {
  try {
    await fn()
    console.log(`ok ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

const ownershipError = (sessionId, targetId) => new RegExp(`page ${targetId} belongs to another conversation`, 'u')

await check('browser_tabs lists only the caller conversation pages', async () => {
  const { session, activity, run } = makeHarness()
  const mark = session.calls.length
  const result = await run('browser_tabs', { action: 'list' }, SESSION_B)
  assert.match(result.text, /Pages \(1\)/u)
  assert.match(result.text, new RegExp(`\\[session=${tagOf(SESSION_B)}\\]`, 'u'))
  assert.doesNotMatch(result.text, new RegExp(`\\[session=${tagOf(SESSION_A)}\\]`, 'u'))
  assert.doesNotMatch(result.text, /page-a1/u, 'conversation A pages must not leak into B\'s list')
  const calls = session.calls.slice(mark)
  assert.deepEqual(calls.filter((call) => call.method === 'listTabsForSession').map((call) => call.args[0]), [SESSION_B])
  assert.deepEqual(calls.filter((call) => call.method === 'enterSession'), [], 'a tab read must not switch the active conversation')
  assert.equal(session.activeSessionId, SESSION_A, 'the read must leave the other conversation active')
  assert.equal(activity[0].entry.sessionId, SESSION_B, 'the activity entry carries the caller session')
})

await check('browser_tabs close uses the caller page, not the active page', async () => {
  const { session, run } = makeHarness()
  const mark = session.calls.length
  const result = await run('browser_tabs', { action: 'close', targetId: 'page-b1' }, SESSION_B)
  assert.match(result.text, /Pages \(0\)/u)
  assert.deepEqual(session.records.get(SESSION_B).tabs, [])
  assert.deepEqual(session.records.get(SESSION_A).tabs.map((tab) => tab.targetId), ['page-a1'], 'A\'s page must survive a B close')
  assert.equal(session.activeSessionId, SESSION_A)
  const calls = session.calls.slice(mark)
  assert.deepEqual(calls.filter((call) => call.method === 'closeTabForSession').map((call) => call.args), [[SESSION_B, 'page-b1']])
  assert.deepEqual(calls.filter((call) => call.method === 'enterSession'), [])
})

await check('browser_tabs refuses another conversation page', async () => {
  const { session, activity, run } = makeHarness()
  await assert.rejects(
    () => run('browser_tabs', { action: 'close', targetId: 'page-a1' }, SESSION_B),
    ownershipError(SESSION_B, 'page-a1'),
  )
  assert.deepEqual(session.records.get(SESSION_A).tabs.map((tab) => tab.targetId), ['page-a1'])
  assert.equal(session.activeSessionId, SESSION_A)
  assert.equal(activity[0].entry.sessionId, SESSION_B)
  assert.equal(activity[0].result.status, 'error')
})

await check('browser_tabs new opens in the caller conversation', async () => {
  const { session, run } = makeHarness()
  const mark = session.calls.length
  const result = await run('browser_tabs', { action: 'new' }, SESSION_B)
  const ownerTags = result.text.match(new RegExp(`\\[session=${tagOf(SESSION_B)}\\]`, 'gu')) ?? []
  assert.equal(ownerTags.length, 2, 'both B pages are listed for B')
  assert.equal(session.records.get(SESSION_B).tabs.length, 2)
  assert.equal(session.records.get(SESSION_A).tabs.length, 1, 'A must not gain the new tab')
  const calls = session.calls.slice(mark)
  assert.deepEqual(calls.filter((call) => call.method === 'newTab').map((call) => call.active), [SESSION_B])
  assert.deepEqual(calls.filter((call) => call.method === 'enterSession').map((call) => call.args[0]), [SESSION_B])
})

await check('an unidentifiable caller cannot read the active conversation pages', async () => {
  const { session, run } = makeHarness()
  await assert.rejects(
    () => run('browser_tabs', { action: 'list' }, null),
    /needs an active conversation to list/u,
  )
  assert.equal(session.activeSessionId, SESSION_A)
})

await check('browser_route add records the route on the caller conversation', async () => {
  const { session, activity, run } = makeHarness()
  const mark = session.calls.length
  const result = await run('browser_route', {
    action: 'add',
    urlPattern: 'https://example.test/api/*',
    status: 201,
    body: 'from-b',
  }, SESSION_B)
  assert.match(result.text, /Added route-1: ANY https:\/\/example\.test\/api\/\* -> 201/u)
  assert.deepEqual(session.records.get(SESSION_B).routes.map((route) => route.urlPattern), ['https://example.test/api/*'])
  assert.deepEqual(session.records.get(SESSION_A).routes, [], 'a B route must never land on A')
  const calls = session.calls.slice(mark)
  assert.deepEqual(calls.filter((call) => call.method === 'enterSession').map((call) => call.args[0]), [SESSION_B])
  assert.deepEqual(calls.filter((call) => call.method === 'addRoute').map((call) => call.active), [SESSION_B], 'addRoute runs with the caller record active')
  assert.equal(session.activeSessionId, SESSION_B)
  assert.equal(activity[0].entry.sessionId, SESSION_B)
})

await check('browser_route list returns only the caller routes', async () => {
  const { session, run } = makeHarness()
  await run('browser_route', { action: 'add', urlPattern: 'https://a.test/a', status: 200 }, SESSION_A)
  await run('browser_route', { action: 'add', urlPattern: 'https://b.test/b', status: 202 }, SESSION_B)
  const seenB = await run('browser_route', { action: 'list' }, SESSION_B)
  const seenA = await run('browser_route', { action: 'list' }, SESSION_A)
  assert.match(seenB.text, /https:\/\/b\.test\/b/u)
  assert.doesNotMatch(seenB.text, /https:\/\/a\.test\/a/u, 'A\'s route must not leak into B\'s list')
  assert.match(seenA.text, /https:\/\/a\.test\/a/u)
  assert.doesNotMatch(seenA.text, /https:\/\/b\.test\/b/u, 'B\'s route must not leak into A\'s list')
})

await check('browser_route remove and clear only touch the caller routes', async () => {
  const { session, run } = makeHarness()
  await run('browser_route', { action: 'add', urlPattern: 'https://a.test/a' }, SESSION_A)
  await run('browser_route', { action: 'add', urlPattern: 'https://b.test/b' }, SESSION_B)
  const cleared = await run('browser_route', { action: 'clear' }, SESSION_B)
  assert.match(cleared.text, /Removed 1 route\(s\)/u)
  assert.deepEqual(session.records.get(SESSION_A).routes.map((route) => route.urlPattern), ['https://a.test/a'], 'clearing B keeps A\'s route')
  assert.deepEqual(session.records.get(SESSION_B).routes, [])
  const crossRemoved = await run('browser_route', { action: 'remove', id: 'route-1' }, SESSION_B)
  assert.match(crossRemoved.text, /No route route-1\./u)
  assert.deepEqual(session.records.get(SESSION_A).routes.map((route) => route.id), ['route-1'], 'a cross-conversation remove must not delete A\'s route')
  const removed = await run('browser_route', { action: 'remove', id: 'route-1' }, SESSION_A)
  assert.match(removed.text, /Removed 1 route\./u)
  assert.deepEqual(session.records.get(SESSION_A).routes, [])
})

await check('browser_close closes the caller conversation, not the active one', async () => {
  const { session, run } = makeHarness()
  const mark = session.calls.length
  const result = await run('browser_close', {}, SESSION_B)
  assert.match(result.text, /This conversation browser page is closed/u)
  assert.equal(session.records.has(SESSION_B), false, 'B\'s record is closed')
  assert.equal(session.records.has(SESSION_A), true, 'A\'s record must survive a B close')
  assert.equal(session.activeSessionId, SESSION_A, 'closing B leaves A active')
  assert.equal(session.wholeClosed, false)
  const calls = session.calls.slice(mark)
  assert.deepEqual(calls.filter((call) => call.method === 'closeSession').map((call) => call.args[0]), [SESSION_B])
  assert.deepEqual(calls.filter((call) => call.method === 'close'), [], 'a conversation close must not close the whole browser')
  assert.deepEqual(calls.filter((call) => call.method === 'enterSession'), [])
  assert.deepEqual(calls.filter((call) => call.method === 'claimCurrentTab'), [])
})

await check('two concurrent conversations keep their own route records', async () => {
  const { session, run } = makeHarness()
  const [resultA, resultB] = await Promise.all([
    run('browser_route', { action: 'add', urlPattern: 'https://a.test/a', status: 201 }, SESSION_A),
    run('browser_route', { action: 'add', urlPattern: 'https://b.test/b', status: 202 }, SESSION_B),
  ])
  assert.match(resultA.text, /https:\/\/a\.test\/a/u)
  assert.match(resultB.text, /https:\/\/b\.test\/b/u)
  assert.deepEqual(session.records.get(SESSION_A).routes.map((route) => route.urlPattern), ['https://a.test/a'])
  assert.deepEqual(session.records.get(SESSION_B).routes.map((route) => route.urlPattern), ['https://b.test/b'])
  const calls = session.calls.filter((call) => call.method === 'enterSession' || call.method === 'addRoute' || call.method === 'claimCurrentTab')
  const enters = calls.filter((call) => call.method === 'enterSession').map((call) => call.args[0])
  const adds = calls.filter((call) => call.method === 'addRoute').map((call) => call.active)
  assert.deepEqual(enters.toSorted(), [SESSION_A, SESSION_B].toSorted(), 'each call switches to its own conversation')
  assert.deepEqual(adds.toSorted(), [SESSION_A, SESSION_B].toSorted(), 'each addRoute runs under its caller, never an interleaved one')
  assert.deepEqual(calls.filter((call) => call.method === 'claimCurrentTab').map((call) => call.args[0]).toSorted(), [SESSION_A, SESSION_B].toSorted())
})

if (failed > 0) {
  console.log(`${failed} failure(s)`)
  process.exitCode = 1
} else {
  console.log('wrapper session routing: all checks passed')
}
