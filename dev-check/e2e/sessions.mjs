import assert from 'node:assert/strict'
import path from 'node:path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { BrowserSession } from '../../lib/browser.js'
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
} finally {
  await session.dispose()
  await server.close()
  await cleanupTempDir(root)
  console.log('sessions e2e: done')
}
