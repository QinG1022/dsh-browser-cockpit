import assert from 'node:assert/strict'
import path from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'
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
  await check('download completed inside directory', () => {
    assert.equal(first?.state, 'completed')
    assert.equal(path.dirname(path.resolve(first.path)), path.resolve(downloadDir))
    const name = path.basename(first.path)
    assert.equal(name.includes('/'), false)
    assert.equal(name.includes('\\'), false)
    assert.equal(path.relative(downloadDir, path.resolve(first.path)).split(path.sep).includes('..'), false)
  })
  await session.open(`${server.origin}/download-page`)
  await session.click({ selector: '#dl' })
  const second = await session.waitForDownload({ timeoutMs: 12000 })
  await check('second download is unique', () => {
    assert.equal(second?.state, 'completed')
    assert.equal(path.dirname(path.resolve(second.path)), path.resolve(downloadDir))
    assert.notEqual(second.path, first.path)
  })
} finally {
  await session.dispose()
  await server.close()
  await cleanupTempDir(root)
  console.log('sessions e2e: done')
}
