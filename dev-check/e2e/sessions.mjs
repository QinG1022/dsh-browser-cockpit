import assert from 'node:assert/strict'
import path from 'node:path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { BrowserSession } from '../../lib/browser.js'
import { check, cleanupTempDir, makeTempDir, startServer } from './helpers.mjs'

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
})

const session = new BrowserSession({
  headless: true,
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
} finally {
  await session.dispose()
  await server.close()
  await cleanupTempDir(root)
  console.log('sessions e2e: done')
}
