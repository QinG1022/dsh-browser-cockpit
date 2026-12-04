import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BrowserSession } from '../../lib/browser.js'
import { check, results, startServer, makeTempDir, cleanupTempDir } from './helpers.mjs'

const page = `<!doctype html><style>html,body{margin:0;width:100%;height:100%}
body{background:#d33}</style><h1>preview</h1>`

function jpegSize(buffer) {
  let offset = 2
  while (offset + 8 < buffer.length) {
    if (buffer[offset] !== 0xff) { offset += 1; continue }
    const marker = buffer[offset + 1]
    const length = buffer.readUInt16BE(offset + 2)
    if (marker >= 0xc0 && marker <= 0xc3) {
      return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) }
    }
    offset += 2 + length
  }
  return null
}

function pngSize(buffer) {
  if (buffer.length < 24) return null
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

const server = await startServer({
  '/page': (req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(page)
  },
})
const temp = await makeTempDir('dsh-bc-self-preview-')
const selfProfile = path.join(temp, 'self')
const plainProfile = path.join(temp, 'plain')
let selfSession
let plainSession
try {
  selfSession = new BrowserSession({ headless: true, width: 1440, height: 900, profileDir: selfProfile })
  selfSession.setSelfOrigins([server.origin])
  await selfSession.enterSession('self')
  await selfSession.open(`${server.origin}/page`)

  const selfState = selfSession.getStateForSession('self')
  const selfOverview = selfSession.getOverview()
  // OI-29a: the right sidebar polls /state without a sessionId, so the shared
  // state itself must carry selfPage; otherwise BrowserTabBody renders the
  // "browser not started" copy even though the active page is the Harness UI.
  const sharedState = selfSession.getState()
  const unscopedState = selfSession.getStateForSession(null)
  await check('OI-29a: shared panel state marks the active self page', () => {
    if (sharedState.selfPage !== true) throw new Error('getState().selfPage is not true')
    if (unscopedState.selfPage !== true) throw new Error('getStateForSession(null).selfPage is not true')
  })
  await check('self page is marked in state', () => {
    if (selfState.selfPage !== true) throw new Error('state.selfPage is not true')
  })
  await check('self session stays in overview without a frame', () => {
    if (selfOverview.sessions.length !== 1) throw new Error(`expected 1 session, got ${selfOverview.sessions.length}`)
    if (selfOverview.sessions[0].selfPage !== true) throw new Error('overview session is not marked selfPage')
    if (selfOverview.sessions[0].hasFrame !== false) throw new Error('self session reports a frame')
  })
  await check('self preview is refused', async () => {
    try {
      await selfSession.captureSessionFrame('self')
      throw new Error('self preview was captured')
    } catch (error) {
      if (!String(error.message).includes('disabled')) throw error
    }
  })

  plainSession = new BrowserSession({ headless: true, width: 1440, height: 900, profileDir: plainProfile })
  await plainSession.enterSession('plain')
  await plainSession.open(`${server.origin}/page`)
  const preview = await plainSession.captureSessionFrame('plain', { quality: 45 })
  await check('preview keeps the full screenshot surface', () => {
    const size = jpegSize(preview)
    if (size === null) throw new Error('preview is not JPEG')
    if (size.width !== 1440 || size.height !== 900) throw new Error(`preview is ${size.width}x${size.height}`)
  })
  const shot = await plainSession.capture({ format: 'png' })
  await check('screenshot after preview is full size', () => {
    const size = pngSize(shot)
    if (size === null) throw new Error('screenshot is not PNG')
    if (size.width !== 1440 || size.height !== 900) throw new Error(`screenshot is ${size.width}x${size.height}`)
  })
} finally {
  await selfSession?.close().catch(() => {})
  await plainSession?.close().catch(() => {})
  await server.close()
  fs.rmSync(temp, { recursive: true, force: true })
}

if (results.some((line) => line.startsWith('FAIL'))) {
  console.error(`\n${results.length} check(s) completed with failures`)
  process.exitCode = 1
} else {
  console.log(`\nall ${results.length} self-preview checks passed`)
}
