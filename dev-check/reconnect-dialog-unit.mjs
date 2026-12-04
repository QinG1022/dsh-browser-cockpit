import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { BrowserSession } from '../lib/browser.js'
import { CdpConnection } from '../lib/cdp.js'

// The two sockets see the same targets, but attaching yields a fresh page
// session each time. Only the transport is simulated; switching, dialog event
// routing, initialization and reading the title go through BrowserSession.
const targets = new Map()
const directory = await mkdtemp(path.join(os.tmpdir(), 'cockpit-dialog-'))
let socket
let sequence = 0
function newSocket() {
  const events = new EventEmitter()
  const pages = new Map()
  const commands = []
  return {
    url: 'ws://fixture',
    closed: false,
    commands,
    pages,
    on(method, fn) {
      events.on(method, fn)
      return () => events.off(method, fn)
    },
    emit(method, params, sessionId) {
      events.emit(method, params, sessionId)
    },
    close() {
      this.closed = true
      events.removeAllListeners()
    },
    async send(method, params = {}, sessionId) {
      commands.push({ method, sessionId })
      switch (method) {
        case 'Target.getTargets': return { targetInfos: [...targets.values()] }
        case 'Target.createBrowserContext': return { browserContextId: 'ctx-' + ++sequence }
        case 'Target.createTarget': {
          const targetId = 'target-' + ++sequence
          targets.set(targetId, { targetId, type: 'page', title: 'before', url: 'about:blank' })
          return { targetId }
        }
        case 'Target.attachToTarget': {
          const id = 'page-' + ++sequence
          pages.set(id, targets.get(params.targetId))
          return { sessionId: id }
        }
        case 'Runtime.enable':
          if (this.failRuntimeOnce) {
            this.failRuntimeOnce = false
            throw new Error('temporary fixture failure')
          }
          return {}
        case 'Runtime.evaluate':
          if (params.expression.includes('title: document.title')) return { result: { value: pages.get(sessionId) } }
          return {}
        case 'Page.handleJavaScriptDialog':
          this.emit('Page.javascriptDialogClosed', {}, sessionId)
          return {}
        default: return {}
      }
    },
  }
}

const originalOpen = CdpConnection.open
CdpConnection.open = async () => (socket = newSocket())
const session = new BrowserSession({
  browserPath: process.execPath, profileDir: directory, downloadDir: directory,
  dialogBehavior: 'manual', idleTimeoutMs: 0,
})
try {
  await writeFile(path.join(directory, 'DevToolsActivePort'), '1\n/fixture\n')
  const selfOrigin = 'http://localhost:43210'
  session.setSelfOrigins([selfOrigin])
  await session.enterSession('A')
  for (const closer of ['external', 'retry', 'tool']) {
    await session.enterSession('B')
    const pages = await session.listTabsForSession('B')
    const targetId = pages.tabs[0].targetId
    const target = targets.get(targetId)
    const pageSession = () => [...socket.pages].find(([, page]) => page === target)[0]
    socket.emit('Page.javascriptDialogOpening', { type: 'confirm', message: closer }, pageSession())
    await session.enterSession('A')
    session.dropConnectionForTesting()
    const rebound = await session.enterSession('B')
    assert.equal(rebound.dialog.message, closer)
    const reboundId = pageSession()
    const count = method => socket.commands.filter(c => c.method === method && c.sessionId === reboundId).length
    assert.equal(count('Page.enable'), 1, 'the new attachment subscribes to page events')
    assert.equal(count('Runtime.enable'), 0, 'domain setup waits for the dialog')
    if (closer !== 'tool') {
      await session.enterSession('A')
      socket.failRuntimeOnce = closer === 'retry'
      socket.emit('Page.javascriptDialogClosed', {}, reboundId)
      await nextTurn()
    } else {
      assert.equal((await session.handleDialog({ accept: true })).accepted, true)
      await session.enterSession('A')
    }
    // The tab title changes in Chrome, without a navigation or a cockpit tool
    // call. Reading only the cached identity would return its previous title.
    target.title = 'after-' + closer
    target.url = closer === 'retry' ? 'about:blank' : selfOrigin + '/panel'
    const state = await session.enterSession('B')
    assert.equal(state.dialog, null)
    assert.equal(state.title, target.title)
    assert.equal(state.url, target.url)
    assert.equal(state.selfPage, closer !== 'retry')
    assert.equal(count('Runtime.enable'), closer === 'retry' ? 2 : 1)
    assert.equal(count('DOM.enable'), 1)
    console.log('ok reconnected page resumes after ' + closer + ' dialog close')
    await session.enterSession('A')
  }
} finally {
  CdpConnection.open = originalOpen
  await session.dispose()
  await rm(directory, { recursive: true, force: true })
}
