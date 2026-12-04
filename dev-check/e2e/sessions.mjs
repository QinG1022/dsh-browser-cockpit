import assert from 'node:assert/strict'
import path from 'node:path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { BrowserSession } from '../../lib/browser.js'
import { apply as applyPlugin } from '../../index.js'
import { check, cleanupTempDir, makeTempDir, startServer } from './helpers.mjs'

async function waitForValue(probe, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      const value = await probe()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw lastError ?? new Error(`timed out after ${timeoutMs}ms`)
}

/**
 * Record every BrowserSession.dispose() promise so a fake-Host harness can wait
 * for Chrome to shut down before the temp profile is removed.
 */
function trackBrowserSessionDisposals() {
  const original = BrowserSession.prototype.dispose
  const promises = []
  BrowserSession.prototype.dispose = function (...args) {
    const promise = original.apply(this, args)
    promises.push(promise)
    return promise
  }
  return {
    promises,
    restore() {
      BrowserSession.prototype.dispose = original
    },
  }
}

/**
 * The rejection message names the rejected target before the allowed roots;
 * assertions about which directories are allowed must only look at the roots.
 */
function allowedRootsOf(message) {
  const index = message.indexOf('(allowed roots:')
  return index === -1 ? '' : message.slice(index)
}

/**
 * Minimal fake Host context for the plugin's index.js entry point. The B1 tests
 * exercise the real tool wrappers and upload-root resolver, so only the Host
 * services the plugin reads are modeled: tools, effect, inject, `workingDirectory`
 * and `sessions`.
 */
function makeFakeHostContext({ profileDir, downloadDir, workspaceDir, fallbackDir, live = true, uploadRoots, resolverThrows = false }) {
  const tools = new Map()
  const disposers = []
  let resolverCalls = 0
  let liveSession = live ? { id: 'host-fake-session', header: { origin: 'user' } } : undefined
  let workingDirectory = {
    defaultDirectory: fallbackDir,
    get(session) {
      resolverCalls += 1
      if (resolverThrows) throw new Error('the resolver must not run when uploadRoots is explicit')
      return session === liveSession ? workspaceDir : fallbackDir
    },
  }
  let sessions = {
    get(id) {
      return id === 'host-fake-session' ? liveSession : undefined
    },
  }
  const ctx = {
    tools: { register(definition) { tools.set(definition.name, definition) } },
    effect(callback) {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    inject() {},
    get(name) {
      if (name === 'workingDirectory') return workingDirectory
      if (name === 'sessions') return sessions
      return undefined
    },
  }
  applyPlugin(ctx, {
    headless: true,
    profileDir,
    downloadDir,
    ...(uploadRoots === undefined ? {} : { uploadRoots }),
  })
  const tool = (name) => {
    const definition = tools.get(name)
    assert.ok(definition, `the fake Host registered ${name}`)
    return definition
  }
  return {
    resolverCalls() {
      return resolverCalls
    },
    setSessions(next) {
      sessions = next
    },
    setWorkingDirectory(next) {
      workingDirectory = next
    },
    run(name, args, exec) {
      return tool(name).execute(args, exec)
    },
    async reject(name, args, exec) {
      try {
        await tool(name).execute(args, exec)
      } catch (error) {
        return String(error?.message ?? error)
      }
      assert.fail(`${name} was expected to reject`)
    },
    async dispose() {
      for (const dispose of disposers.splice(0)) {
        try {
          dispose()
        } catch {
          // Best effort: teardown must not mask the assertions above.
        }
      }
    },
  }
}

const root = await makeTempDir('dsh-bc-e2e-sessions-')
const profileDir = path.join(root, 'profile')
const downloadDir = path.join(root, 'downloads')
const uploadRoot = path.join(root, 'uploads')
const stateRoot = path.join(root, 'state')
await mkdir(downloadDir, { recursive: true })
await mkdir(uploadRoot, { recursive: true })
await mkdir(stateRoot, { recursive: true })
const insideFile = path.join(uploadRoot, 'inside.txt')
const outsideFile = path.join(root, 'outside.txt')
await writeFile(insideFile, 'inside')
await writeFile(outsideFile, 'outside')

const server = await startServer({
  '/a': (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<!doctype html><title>Page A</title><h1>A</h1>')
  },
  '/b': (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<!doctype html><title>Page B</title><h1>B</h1>')
  },
  '/upload': (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<!doctype html><title>Upload</title><input type="file">')
  },
  '/download-page': (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<!doctype html><a id="dl" href="/download">download</a>')
  },
  '/download': (req, res) => {
    res.writeHead(200, {
      'content-type': 'text/plain',
      'content-disposition': 'attachment; filename="../../escape.txt"',
    })
    res.end('download boundary')
  },
  '/mock': (req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('real-mock')
  },
  '/popup-open': (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<!doctype html><title>Popup opener</title>'
      + '<a id="popup-link" href="/popup-alert" target="_blank">popup</a>'
      + '<button id="popup-self-button" onclick="window.open(\'/popup-self-close\')">self</button>')
  },
  '/popup-alert': (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<!doctype html><title>popup-page</title><script>alert(\'popup-dialog\')</script>')
  },
  '/popup-self-close': (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<!doctype html><title>popup-close</title><script>window.close()</script>')
  },
  '/popup-follow': (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<!doctype html><title>Follow opener</title><h1>opener</h1>'
      + '<a id="follow-link" href="/popup-followed" target="_blank">follow</a>')
  },
  '/popup-followed': (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<!doctype html><title>Followed page</title><h1>followed</h1>')
  },
})

const session = new BrowserSession({
  headless: true,
  dialogBehavior: 'manual',
  profileDir,
  width: 900,
  height: 700,
  downloadDir,
  uploadRoots: [uploadRoot],
  storageStateRoots: [stateRoot],
})
try {
  await session.enterSession('session-a')
  await session.open(`${server.origin}/a`)
  await session.enterSession('session-b')
  await session.open(`${server.origin}/b`)

  const listA = await session.listTabsForSession('session-a')
  const listB = await session.listTabsForSession('session-b')
  await check('tabs are session-scoped', () => {
    assert.equal(listA.tabs.length, 1)
    assert.equal(listB.tabs.length, 1)
    assert.notEqual(listA.tabs[0].targetId, listB.tabs[0].targetId)
    assert.equal(listA.tabs[0].sessionId, 'session-a')
  })
  await check('cannot select another session page', async () => {
    await assert.rejects(
      () => session.selectTabForSession('session-a', listB.tabs[0].targetId),
      /belongs to another conversation/u,
    )
  })
  await check('cannot close another session page', async () => {
    await assert.rejects(
      () => session.closeTabForSession('session-a', listB.tabs[0].targetId),
      /belongs to another conversation/u,
    )
  })

  await session.enterSession('session-a')
  await session.open(`${server.origin}/upload`)
  await check('upload inside root succeeds', async () => {
    await session.uploadFiles({ selector: 'input[type=file]' }, [insideFile])
    const selected = await session.evaluate('document.querySelector("input[type=file]").files[0]?.name ?? null')
    assert.equal(selected, 'inside.txt')
  })
  await check('upload outside root rejected', async () => {
    await assert.rejects(
      () => session.uploadFiles({ selector: 'input[type=file]' }, [outsideFile]),
      /upload file must stay inside an allowed local directory/u,
    )
  })

  await session.open(`${server.origin}/download-page`)
  await session.click({ selector: '#dl' })
  const first = await session.waitForDownload({ timeoutMs: 12000 })
  await check('download completed inside directory', async () => {
    assert.equal(first?.state, 'completed', `download failed: ${first?.error ?? 'no error'}`)
    assert.equal(path.dirname(path.resolve(first.path)), path.resolve(downloadDir))
    const name = path.basename(first.path)
    assert.equal(name.includes('/'), false)
    assert.equal(name.includes('\\'), false)
    assert.equal(path.relative(downloadDir, path.resolve(first.path)).split(path.sep).includes('..'), false)
    assert.equal(await readFile(first.path, 'utf8'), 'download boundary')
  })
  await session.open(`${server.origin}/download-page`)
  await session.click({ selector: '#dl' })
  const second = await session.waitForDownload({ timeoutMs: 12000 })
  await check('second download is unique', async () => {
    assert.equal(second?.state, 'completed')
    assert.equal(path.dirname(path.resolve(second.path)), path.resolve(downloadDir))
    assert.notEqual(second.path, first.path)
    assert.equal(await readFile(second.path, 'utf8'), 'download boundary')
  })

  await session.enterSession('session-a')
  await session.open(`${server.origin}/a`)
  await session.setCookie({ name: 'scope', value: 'a', url: server.origin })
  await session.enterSession('session-b')
  await session.open(`${server.origin}/b`)
  await session.setCookie({ name: 'scope', value: 'b', url: server.origin })
  await session.enterSession('session-a')
  await session.open(`${server.origin}/a`)
  const statePath = path.join(stateRoot, 'state.json')
  const state = await session.exportStorageState({ path: statePath })
  await check('storage export is conversation-scoped', async () => {
    assert.ok(state.cookies >= 1)
    const raw = JSON.parse(await readFile(statePath, 'utf8'))
    assert.equal(raw.cookies.some((cookie) => cookie.name === 'scope' && cookie.value === 'a'), true)
    assert.equal(raw.cookies.some((cookie) => cookie.name === 'scope' && cookie.value === 'b'), false)
  })

  await session.open(`${server.origin}/a`)
  await session.newTab(`${server.origin}/b`)
  const sameTabs = await session.listTabsForSession('session-a')
  await check('same session can own two tabs', () => {
    assert.equal(sameTabs.tabs.length, 2)
    assert.equal(sameTabs.tabs.every((tab) => tab.sessionId === 'session-a'), true)
  })
  await session.closeTab(sameTabs.current)
  const afterClose = await session.listTabsForSession('session-a')
  await check('closing current tab keeps sibling owner', () => {
    assert.equal(afterClose.tabs.length, 1)
    assert.equal(afterClose.tabs[0].sessionId, 'session-a')
  })
  await session.evaluate('console.error("after-tab-close")')
  await check('console survives tab close', async () => {
    const out = await session.readConsole()
    assert.equal(out.entries.some((entry) => entry.text.includes('after-tab-close')), true)
  })

  // v1.7.7 OI-29b: browser_tabs select/close must return the caller
  // conversation's pages only. They used to return the full target list, so a
  // close followed by select showed another conversation's page and the
  // browser's unowned about:blank pages (t1 repro: Pages (4) for two tabs).
  await session.enterSession('session-a')
  await session.open(`${server.origin}/a`)
  await session.newTab(`${server.origin}/b`)
  const oi29bBefore = await session.listTabsForSession('session-a')
  const oi29bSelected = await session.selectTabForSession('session-a', oi29bBefore.tabs[0].targetId)
  await check('OI-29b: selecting a tab returns only the caller conversation pages', () => {
    assert.equal(oi29bBefore.tabs.length, 2)
    assert.equal(oi29bSelected.tabs.length, 2)
    assert.equal(oi29bSelected.tabs.every((tab) => tab.sessionId === 'session-a'), true)
    assert.equal(oi29bSelected.current, oi29bBefore.tabs[0].targetId)
  })
  const oi29bClosed = await session.closeTabForSession('session-a', oi29bSelected.current)
  await check('OI-29b: closing the current tab keeps the returned list session-scoped', () => {
    assert.equal(oi29bClosed.tabs.length, 1)
    assert.equal(oi29bClosed.tabs.every((tab) => tab.sessionId === 'session-a'), true)
    assert.equal(oi29bClosed.current, oi29bClosed.tabs[0].targetId)
  })
  // Closing the last tab creates and claims an about:blank replacement. Opening
  // a page again must list only that page, never the browser's stale blanks.
  const oi29bLastClose = await session.closeTabForSession('session-a', oi29bClosed.current)
  await check('OI-29b: closing the last tab keeps the replacement page session-scoped', () => {
    assert.equal(oi29bLastClose.tabs.length, 1)
    assert.equal(oi29bLastClose.tabs[0].sessionId, 'session-a')
    assert.equal(oi29bLastClose.current, oi29bLastClose.tabs[0].targetId)
  })
  await session.open(`${server.origin}/a`)
  const oi29bReopenedList = await session.listTabsForSession('session-a')
  const oi29bReopened = await session.selectTabForSession('session-a', oi29bReopenedList.current)
  await check('OI-29b: closing every tab then reopening lists no stale blank pages', () => {
    assert.equal(oi29bReopened.tabs.length, 1)
    assert.equal(oi29bReopened.tabs[0].sessionId, 'session-a')
    assert.equal(oi29bReopened.tabs[0].url, `${server.origin}/a`)
  })

  // v1.7.6 OI-22①: mocked routes belong to the session that added them. The
  // real server answers `/mock` with `real-mock`, so any mocked answer is a leak.
  await session.enterSession('session-a')
  await session.open(`${server.origin}/a`)
  const mockRoute = await session.addRoute({ urlPattern: `${server.origin}/mock`, body: 'mock-from-a', contentType: 'text/plain' })
  await check('session A fetch hits its own mock', async () => {
    assert.equal(await session.evaluate('fetch("/mock").then((response) => response.text())'), 'mock-from-a')
  })
  await session.enterSession('session-b')
  await session.open(`${server.origin}/b`)
  await check('session B does not hit the session A mock', async () => {
    assert.equal(await session.evaluate('fetch("/mock").then((response) => response.text())'), 'real-mock')
  })
  await check('session B route list is scoped to B', async () => {
    const routesB = await session.listRoutes()
    assert.equal(routesB.some((route) => route.id === mockRoute.id), false)
  })
  await check('clearing routes in B keeps the A route', async () => {
    await session.removeRoute('all')
    await session.enterSession('session-a')
    const routesA = await session.listRoutes()
    assert.equal(routesA.some((route) => route.id === mockRoute.id), true)
    assert.equal(await session.evaluate('fetch("/mock").then((response) => response.text())'), 'mock-from-a')
  })
  await check('clearing routes in A restores the real response', async () => {
    await session.removeRoute('all')
    assert.equal(await session.evaluate('fetch("/mock").then((response) => response.text())'), 'real-mock')
  })

  // v1.7.6 OI-22①: a manual dialog stays with session A, is not visible to B,
  // and can still be answered after switching away and back (A must not freeze).
  await session.enterSession('session-a')
  await session.open(`${server.origin}/a`)
  await session.evaluate("void setTimeout(() => confirm('dialog-a'), 50); 'armed'")
  const dialogA = await waitForValue(async () => (await session.getStateForSession('session-a')).dialog)
  await check('manual dialog is attached to its own session', () => {
    assert.equal(dialogA.type, 'confirm')
    assert.equal(dialogA.message, 'dialog-a')
  })
  await session.enterSession('session-b')
  await session.open(`${server.origin}/b`)
  await check('session B state does not expose the session A dialog', async () => {
    const stateB = await session.getStateForSession('session-b')
    assert.equal(stateB.dialog, null)
  })
  await check('handling a dialog on the wrong session fails cleanly', async () => {
    await assert.rejects(() => session.handleDialog({ accept: true }), /no JavaScript dialog is waiting/u)
  })
  await session.enterSession('session-a')
  const switchedBack = await session.getStateForSession('session-a')
  await check('dialog survives switching away and back', () => {
    assert.notEqual(switchedBack.dialog, null)
    assert.equal(switchedBack.dialog.message, 'dialog-a')
  })
  await check('session A answers its dialog after switching back', async () => {
    const result = await session.handleDialog({ accept: true })
    assert.equal(result.accepted, true)
    assert.equal(await session.evaluate('1 + 1'), 2)
    assert.equal((await session.getStateForSession('session-a')).dialog, null)
  })

  // v1.7.6 OI-22①: closing a session that still has a pending dialog must
  // release its dialogWaiters so other sessions are not held up.
  await session.enterSession('session-a')
  await session.open(`${server.origin}/a`)
  await session.evaluate("void setTimeout(() => confirm('dialog-close'), 50); 'armed'")
  await waitForValue(async () => (await session.getStateForSession('session-a')).dialog)
  await session.closeSession('session-a')
  await session.enterSession('session-b')
  await check('closing a session with a pending dialog does not hang other sessions', async () => {
    assert.equal(await session.evaluate('1 + 1'), 2)
    assert.equal((await session.getStateForSession('session-b')).dialog, null)
  })
  await session.enterSession('session-a')
  await check('session can be recreated after closing while a dialog was open', async () => {
    await session.open(`${server.origin}/a`)
    assert.equal(await session.evaluate('2 + 2'), 4)
  })

  // v1.7.7 OI-23: clicking a target=_blank link must follow the new tab for
  // the conversation that owns the opener. The follow runs outside the action
  // queue (#switchChain), so pin the resulting ownership: the followed tab
  // belongs to the opener conversation, another conversation neither sees nor
  // selects it, and switching away and back keeps the followed tab as the
  // active page of its own conversation.
  await session.enterSession('session-a')
  await session.open(`${server.origin}/popup-follow`)
  await session.click({ selector: '#follow-link' })
  const followedState = await waitForValue(async () => {
    const current = await session.getStateForSession('session-a')
    return current.url.endsWith('/popup-followed') ? current : null
  }, 8000)
  await check('OI-23: a target=_blank click is followed by the opener conversation', async () => {
    assert.equal(followedState.sessionActive, true)
    assert.equal(await session.evaluate('document.title'), 'Followed page')
    assert.equal(await session.evaluate('document.querySelector("h1").textContent'), 'followed')
  })

  const followedTabs = await session.listTabsForSession('session-a')
  const followedTab = followedTabs.tabs.find((tab) => tab.url.endsWith('/popup-followed'))
  await check('OI-23: the followed tab belongs to the opener conversation', () => {
    assert.ok(followedTab, 'the followed page is listed in the opener conversation')
    assert.equal(followedTab.sessionId, 'session-a')
    assert.equal(followedTabs.current, followedTab.targetId)
    assert.equal(followedTabs.tabs.length, 2, 'the opener tab and the followed tab are both owned')
    assert.equal(followedTabs.tabs.every((tab) => tab.sessionId === 'session-a'), true)
  })

  await session.enterSession('session-b')
  await session.open(`${server.origin}/b`)
  await check('OI-23: another conversation neither owns nor sees the followed tab', async () => {
    const tabsB = await session.listTabsForSession('session-b')
    assert.equal(tabsB.tabs.some((tab) => tab.targetId === followedTab.targetId), false)
    assert.equal(tabsB.tabs.every((tab) => tab.sessionId === 'session-b'), true)
    await assert.rejects(
      () => session.selectTabForSession('session-b', followedTab.targetId),
      /belongs to another conversation/u,
    )
    assert.equal((await session.getStateForSession('session-a')).sessionActive, false)
    assert.equal((await session.getStateForSession('session-a')).targetId, followedTab.targetId)
  })
  await check('OI-23: the other conversation keeps its own active page', async () => {
    assert.equal((await session.getStateForSession('session-b')).url, `${server.origin}/b`)
    assert.equal(await session.evaluate('document.querySelector("h1").textContent'), 'B')
  })

  await session.enterSession('session-a')
  await check('OI-23: switching back keeps the followed tab as the active page', async () => {
    const stateA = await session.getStateForSession('session-a')
    assert.equal(stateA.sessionActive, true)
    assert.equal(stateA.url.endsWith('/popup-followed'), true)
    assert.equal(stateA.targetId, followedTab.targetId)
    assert.equal(await session.evaluate('document.querySelector("h1").textContent'), 'followed')
    const tabsA = await session.listTabsForSession('session-a')
    assert.equal(tabsA.current, followedTab.targetId)
  })

  await session.closeTab(followedTab.targetId)
  await check('OI-23: closing the followed tab falls back to the opener tab in the same conversation', async () => {
    const tabsA = await session.listTabsForSession('session-a')
    assert.equal(tabsA.tabs.length, 1)
    assert.equal(tabsA.tabs[0].sessionId, 'session-a')
    assert.equal(tabsA.tabs[0].url.endsWith('/popup-follow'), true)
    assert.equal(tabsA.current, tabsA.tabs[0].targetId)
    assert.equal(await session.evaluate('document.querySelector("h1").textContent'), 'opener')
  })
  await session.open(`${server.origin}/a`)

  // A1/OI-30: a dropped debugging socket must not orphan the active record.
  // Reconnect to the same page, then a manual dialog raised on that page must
  // still be visible to the conversation and answerable.
  await session.dropConnectionForTesting()
  await new Promise((resolve) => setTimeout(resolve, 100))
  await session.ensureStarted()
  await check('reconnect keeps the conversation page', async () => {
    assert.equal(await session.evaluate('document.querySelector("h1").textContent'), 'A')
  })
  await session.evaluate("void setTimeout(() => confirm('dialog-after-reconnect'), 50); 'armed'")
  const reconnectedDialog = await waitForValue(async () => (await session.getStateForSession('session-a')).dialog)
  await check('manual dialog survives a CDP reconnect', () => {
    assert.equal(reconnectedDialog.type, 'confirm')
    assert.equal(reconnectedDialog.message, 'dialog-after-reconnect')
  })
  await check('manual dialog is answerable after a CDP reconnect', async () => {
    const result = await session.handleDialog({ accept: true })
    assert.equal(result.accepted, true)
    assert.equal(await session.evaluate('1 + 1'), 2)
    assert.equal((await session.getStateForSession('session-a')).dialog, null)
  })

  // v1.7.7 OI-37: a reconnect replaces the browser-level socket and therefore
  // invalidates every page session, not only the active one. A background
  // conversation keeps its page target but loses its session, so switching back
  // must reattach it before the next action; otherwise Page.navigate is sent on
  // the dead session and fails with "Session with given id not found".
  // Its routes and console entries must stay on that record, and dialogs raised
  // after the rebuild must use the new page session.
  await session.enterSession('session-b')
  const oi37Route = await session.addRoute({
    urlPattern: `${server.origin}/oi37-mock`,
    body: 'oi37-mock',
    contentType: 'text/plain',
  })
  await session.enterSession('session-a')
  await session.dropConnectionForTesting()
  await new Promise((resolve) => setTimeout(resolve, 100))
  await session.ensureStarted()
  await check('OI-37: a background conversation reattaches its page after a reconnect', async () => {
    const tabsBefore = await session.listTabsForSession('session-b')
    assert.equal(tabsBefore.tabs.length, 1)
    assert.equal(tabsBefore.tabs[0].sessionId, 'session-b')
    await session.enterSession('session-b')
    await session.open(`${server.origin}/b`)
    const stateB = await session.getStateForSession('session-b')
    assert.equal(stateB.sessionActive, true)
    assert.equal(stateB.url, `${server.origin}/b`)
    assert.equal(await session.evaluate('1 + 1'), 2)
    assert.equal(await session.evaluate('document.querySelector("h1").textContent'), 'B')
  })
  await check('OI-37: routes stay bound to their conversation after the rebuild', async () => {
    const routes = await session.listRoutes()
    assert.equal(routes.some((route) => route.id === oi37Route.id), true)
    assert.equal(await session.evaluate('fetch("/oi37-mock").then((response) => response.text())'), 'oi37-mock')
  })
  await session.evaluate("void setTimeout(() => confirm('oi37-dialog-after-rebuild'), 50); 'armed'")
  await check('OI-37: dialogs raised after the rebuild use the reattached page session', async () => {
    const pending = await waitForValue(async () => (await session.getStateForSession('session-b')).dialog)
    assert.equal(pending.message, 'oi37-dialog-after-rebuild')
    const answer = await session.handleDialog({ accept: true })
    assert.equal(answer.accepted, true)
    assert.equal(await session.evaluate('1 + 1'), 2)
    assert.equal((await session.getStateForSession('session-b')).dialog, null)
  })
  await session.evaluate('console.error("oi37-console")')
  await check('OI-37: console entries stay bound to their conversation after the rebuild', async () => {
    const out = await session.readConsole()
    assert.equal(out.entries.some((entry) => entry.text.includes('oi37-console')), true)
  })
  await session.removeRoute('all')
  await session.enterSession('session-a')
  await session.open(`${server.origin}/a`)

  // A2/OI-31: with no known main-frame id, a blocked child Document must only
  // fail that iframe, not navigate the whole page to about:blank.
  await session.forgetMainFrameForTesting()
  await session.evaluate("document.body.insertAdjacentHTML('beforeend', '<iframe src=\"http://blocked.invalid/child\"></iframe>'); 'ok'")
  await new Promise((resolve) => setTimeout(resolve, 600))
  await check('blocked child document does not replace the main page', async () => {
    const state = await session.getStateForSession('session-a')
    assert.equal(state.error, null, 'blocking a child must not record a page-level block')
    assert.equal(state.url.endsWith('/a'), true, 'main page URL is unchanged')
    assert.equal(await session.evaluate('1 + 1'), 2)
  })

  // A2/OI-31: the opposite case. A main-frame Document whose frame id is not
  // cached yet must still be blocked as a whole page, so probe Page.getFrameTree
  // instead of assuming an unknown frame belongs to a child.
  await session.forgetMainFrameForTesting()
  await session.evaluate("location.href = 'http://blocked.invalid/main'; 'navigating'")
  await check('blocked main document still replaces the page when frame tree was missing', async () => {
    const state = await waitForValue(async () => {
      const current = await session.getStateForSession('session-a')
      return current.error?.startsWith('navigation blocked:') ? current : null
    })
    assert.equal(state.url, 'about:blank', 'the page replaced itself with about:blank')
    assert.match(state.error, /navigation blocked: http:\/\/blocked\.invalid\/main is not allowed by the navigation policy/u)
    assert.equal(await session.evaluate('1 + 1'), 2)
  })

  // v1.7.7 A3/OI-32: a popup can raise a manual dialog before the delayed
  // follow establishes its owner. The dialog must be stashed for the opener
  // conversation, adopted when the owner is recorded, and answerable instead
  // of freezing the popup unanswered.
  await session.open(`${server.origin}/popup-open`)
  await session.click({ selector: '#popup-link' })
  const popupDialog = await waitForValue(async () => {
    const current = await session.getStateForSession('session-a')
    return current.dialog?.message === 'popup-dialog' ? current.dialog : null
  }, 8000)
  await check('A3: an immediate popup dialog is owned by the opener session', () => {
    assert.equal(popupDialog.type, 'alert')
    assert.equal(popupDialog.message, 'popup-dialog')
  })
  await check('A3: the popup dialog is answerable and the popup becomes the current page', async () => {
    const answer = await session.handleDialog({ accept: true })
    assert.equal(answer.accepted, true)
    await waitForValue(async () => {
      const current = await session.getStateForSession('session-a')
      return current.dialog === null && current.url.endsWith('/popup-alert') ? current : null
    }, 8000)
    const title = await waitForValue(async () => {
      const value = await session.evaluate('document.title')
      return value === 'popup-page' ? value : null
    }, 8000)
    assert.equal(title, 'popup-page')
    assert.deepEqual(session.pendingDialogStateForTesting(), { pending: 0, primed: 0 })
    const consoleOut = await session.readConsole()
    assert.equal(consoleOut.entries.some((entry) => entry.text.includes('dialog waiting')), true)
  })
  // Keep one tab under the conversation before the cleanup case below.
  const afterPopupTabs = await session.listTabsForSession('session-a')
  for (const tab of afterPopupTabs.tabs) {
    if (tab.targetId !== afterPopupTabs.current) await session.closeTabForSession('session-a', tab.targetId)
  }

  // v1.7.7 A3/OI-32: a popup that closes before the follow claims it must drop
  // its early attachment and any pending dialog without leaking either.
  await session.open(`${server.origin}/popup-open`)
  await session.click({ selector: '#popup-self-button' })
  await new Promise((resolve) => setTimeout(resolve, 800))
  await check('A3: a popup closed before ownership leaves no pending dialog', async () => {
    assert.deepEqual(session.pendingDialogStateForTesting(), { pending: 0, primed: 0 })
    const state = await session.getStateForSession('session-a')
    assert.equal(state.dialog, null)
    assert.equal(state.url.endsWith('/popup-open'), true)
    assert.equal(await session.evaluate('1 + 1'), 2)
    const tabs = await session.listTabsForSession('session-a')
    assert.equal(tabs.tabs.length, 1)
  })
  await session.open(`${server.origin}/a`)

  // B1/OI-33: default upload roots come from the Host working-directory service.
  // The fake Host drives the real tools entry point (apply -> BrowserSession).
  const hostRoot = path.join(root, 'host')
  const hostWorkspace = path.join(hostRoot, 'workspace')
  const hostFallback = path.join(hostRoot, 'fallback')
  const hostExplicit = path.join(hostRoot, 'explicit')
  const hostDownloads = path.join(hostRoot, 'downloads')
  await mkdir(hostWorkspace, { recursive: true })
  await mkdir(hostFallback, { recursive: true })
  await mkdir(hostExplicit, { recursive: true })
  await mkdir(hostDownloads, { recursive: true })
  await mkdir(path.join(hostRoot, 'profile-1'), { recursive: true })
  await mkdir(path.join(hostRoot, 'profile-2'), { recursive: true })
  await writeFile(path.join(hostWorkspace, 'inside.txt'), 'workspace')
  await writeFile(path.join(hostFallback, 'inside.txt'), 'fallback')
  await writeFile(path.join(hostExplicit, 'inside.txt'), 'explicit')
  await writeFile(path.join(hostRoot, 'outside.txt'), 'outside')

  const hostExec = { agent: { id: 'host-fake-session' } }
  const tracked = trackBrowserSessionDisposals()
  let host
  let explicitHost
  try {
    host = makeFakeHostContext({
      profileDir: path.join(hostRoot, 'profile-1'),
      downloadDir: hostDownloads,
      workspaceDir: hostWorkspace,
      fallbackDir: hostFallback,
    })
    const opened = await host.run('browser_open', { url: `${server.origin}/upload`, waitUntil: 'load' }, hostExec)
    assert.equal(typeof opened.text, 'string')

    await check('host uploadRoots: the session working directory is allowed', async () => {
      const result = await host.run('browser_upload_file', { target: 'input[type=file]', files: path.join(hostWorkspace, 'inside.txt') }, hostExec)
      assert.match(result.text, /Uploaded 1 file\(s\)/u)
      assert.equal(host.resolverCalls(), 1, 'the Host resolver ran once for the upload')
    })

    await check('host uploadRoots: a file outside the session root is refused with the roots listed', async () => {
      const message = await host.reject('browser_upload_file', { target: 'input[type=file]', files: path.join(hostRoot, 'outside.txt') }, hostExec)
      assert.match(message, /upload file must stay inside an allowed local directory/u)
      const roots = allowedRootsOf(message)
      assert.ok(roots.includes(hostWorkspace), 'the allowed roots list the Host working directory')
      assert.ok(roots.includes(hostDownloads), 'the allowed roots list the download directory')
    })

    host.setSessions({ get: () => undefined })
    await check('host uploadRoots: no live session falls back to the working directory default', async () => {
      const result = await host.run('browser_upload_file', { target: 'input[type=file]', files: path.join(hostFallback, 'inside.txt') }, hostExec)
      assert.match(result.text, /Uploaded 1 file\(s\)/u)
      assert.equal(host.resolverCalls(), 2, 'the resolver runs once per upload')
    })

    host.setSessions({ get: () => ({ id: 'host-fake-session' }) })
    host.setWorkingDirectory(undefined)
    await check('host uploadRoots: a missing service degrades to legacy roots, not the workspace', async () => {
      const message = await host.reject('browser_upload_file', { target: 'input[type=file]', files: path.join(hostWorkspace, 'inside.txt') }, hostExec)
      const roots = allowedRootsOf(message)
      assert.ok(roots.includes(path.resolve(process.cwd())), 'the legacy process directory is listed')
      assert.ok(roots.includes(hostDownloads), 'the download directory is listed')
      assert.ok(!roots.includes(hostWorkspace), 'the workspace is not allowed without the service')
    })

    host.setWorkingDirectory({ defaultDirectory: hostFallback, get() { throw new Error('working-directory lookup failed') } })
    await check('host uploadRoots: a throwing service degrades to legacy roots', async () => {
      const message = await host.reject('browser_upload_file', { target: 'input[type=file]', files: path.join(hostWorkspace, 'inside.txt') }, hostExec)
      const roots = allowedRootsOf(message)
      assert.ok(roots.includes(path.resolve(process.cwd())), 'the legacy process directory is listed')
      assert.ok(!roots.includes(hostFallback), 'the default directory is not silently trusted')
    })

    explicitHost = makeFakeHostContext({
      profileDir: path.join(hostRoot, 'profile-2'),
      downloadDir: hostDownloads,
      workspaceDir: hostWorkspace,
      fallbackDir: hostFallback,
      uploadRoots: [hostExplicit],
      resolverThrows: true,
    })
    await check('host uploadRoots: explicit uploadRoots win and bypass the resolver', async () => {
      const message = await explicitHost.reject('browser_upload_file', { target: 'input[type=file]', files: path.join(hostWorkspace, 'inside.txt') }, hostExec)
      const roots = allowedRootsOf(message)
      assert.ok(roots.includes(hostExplicit), 'the explicit root is the allowed root')
      assert.equal(explicitHost.resolverCalls(), 0, 'explicit uploadRoots bypass the Host resolver')
    })
  } finally {
    if (explicitHost !== undefined) await explicitHost.dispose()
    if (host !== undefined) await host.dispose()
    await Promise.all(tracked.promises.splice(0))
    tracked.restore()
  }
} finally {
  await session.dispose()
  await server.close()
  await cleanupTempDir(root)
  console.log('sessions e2e: done')
}
