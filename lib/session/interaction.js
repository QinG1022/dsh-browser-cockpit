/**
 * Clicking, hovering, dragging and tab management.
 * Mirrored onto BrowserSession.prototype by lib/browser.js.
 * @module dsh-browser-cockpit/lib/session/interaction
 */

import * as S from './symbols.js'
import { clamp, delay, normalizeUrl, parseButton, parseClickCount } from './helpers.js'
import path from 'node:path'
import { CdpError } from '../cdp.js'

export class InteractionMethods {
  /**
   * Click one element by snapshot ref or CSS selector.
   * @param {{ ref?: string, selector?: string }} target - the element to click.
   * @param {{ button?: 'left' | 'right' | 'middle', clickCount?: number }} [options] - mouse button and clicks.
   * @returns {Promise<{ x: number, y: number, text: string, button: string, clickCount: number }>}
   */
  async click(target, options = {}) {
    await this.ensureStarted()
    this[S.kAssertNoDialog]()
    const objectId = await this[S.kResolveObject](target)
    const point = await this[S.kMeasure](objectId)
    await this[S.kHitTest](objectId, point)
    const button = parseButton(options.button)
    const clickCount = parseClickCount(options.clickCount)
    await this[S.kDispatchMouse](point, { button, clickCount })
    await delay(250)
    return { ...point, button, clickCount }
  }

  /**
   * Click a viewport coordinate, for canvases and other elements without a ref.
   * @param {{ x: number, y: number, button?: 'left' | 'right' | 'middle', clickCount?: number }} input - the point.
   * @returns {Promise<{ x: number, y: number, text: string, button: string, clickCount: number }>}
   */
  async clickAt({ x, y, button, clickCount } = {}) {
    await this.ensureStarted()
    this[S.kAssertNoDialog]()
    const point = this[S.kViewportPoint](x, y)
    const parsedButton = parseButton(button)
    const parsedCount = parseClickCount(clickCount)
    await this[S.kDispatchMouse](point, { button: parsedButton, clickCount: parsedCount })
    await delay(250)
    return { ...point, text: '', button: parsedButton, clickCount: parsedCount }
  }

  /**
   * Move the mouse over one element.
   * @param {{ ref?: string, selector?: string }} target - the element to hover.
   * @returns {Promise<{ x: number, y: number, text: string }>}
   */
  async hover(target) {
    await this.ensureStarted()
    this[S.kAssertNoDialog]()
    const objectId = await this[S.kResolveObject](target)
    const point = await this[S.kMeasure](objectId)
    await this[S.kHitTest](objectId, point)
    await this[S.kInput]('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: Math.round(point.x),
      y: Math.round(point.y),
      button: 'none',
    }, this[S.kSessionId])
    await delay(120)
    return point
  }

  /**
   * Drag from one element to another with a mouse-button drag.
   * @param {{ from?: object, to?: object, steps?: number }} input - endpoints and interpolation steps.
   * @returns {Promise<{ from: { x: number, y: number, text: string }, to: { x: number, y: number, text: string } }>}
   */
  async drag({ from, to, steps } = {}) {
    await this.ensureStarted()
    this[S.kAssertNoDialog]()
    if (from === undefined || to === undefined) throw new CdpError('drag needs both from and to targets')
    const fromId = await this[S.kResolveObject](from)
    const toId = await this[S.kResolveObject](to)
    const fromPoint = await this[S.kMeasure](fromId)
    const toPoint = await this[S.kMeasure](toId)
    await this[S.kHitTest](fromId, fromPoint)
    await this[S.kHitTest](toId, toPoint)
    const count = clamp(Number.isFinite(steps) ? Number(steps) : 10, 2, 40)
    const sessionId = this[S.kSessionId]
    const startX = Math.round(fromPoint.x)
    const startY = Math.round(fromPoint.y)
    const endX = Math.round(toPoint.x)
    const endY = Math.round(toPoint.y)
    await this[S.kInput]('Input.dispatchMouseEvent', { type: 'mouseMoved', x: startX, y: startY, button: 'none' }, sessionId)
    await this[S.kInput]('Input.dispatchMouseEvent', { type: 'mousePressed', x: startX, y: startY, button: 'left', buttons: 1, clickCount: 1 }, sessionId)
    if (this[S.kDialog] !== null) return { from: fromPoint, to: toPoint }
    for (let index = 1; index <= count; index += 1) {
      const x = Math.round(startX + ((endX - startX) * index) / count)
      const y = Math.round(startY + ((endY - startY) * index) / count)
      await this[S.kInput]('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 }, sessionId)
      if (this[S.kDialog] !== null) return { from: fromPoint, to: toPoint }
      await delay(16)
    }
    await this[S.kInput]('Input.dispatchMouseEvent', { type: 'mouseReleased', x: endX, y: endY, button: 'left', buttons: 0, clickCount: 1 }, sessionId)
    await delay(150)
    return { from: fromPoint, to: toPoint }
  }

  /**
   * List the controlled browser's page targets.
   * @returns {Promise<{ current: string | null, tabs: Array<{ targetId: string, url: string, title: string }> }>}
   */
  async listTabs() {
    await this.ensureStarted()
    const { targetInfos = [] } = await this[S.kConn].send('Target.getTargets')
    const tabs = targetInfos
      .filter((target) => target.type === 'page')
      .map((target) => ({
        targetId: target.targetId,
        url: typeof target.url === 'string' ? target.url : '',
        title: typeof target.title === 'string' ? target.title : '',
        sessionId: this[S.kOwnerOf](target.targetId),
      }))
    return { current: this[S.kTargetId] ?? null, tabs }
  }

  /**
   * List only pages owned by one conversation.
   * @param {string | null} sessionId - conversation id; null means all pages.
   * @returns {Promise<{ current: string | null, tabs: Array<object> }>}
   */
  async listTabsForSession(sessionId) {
    return this[S.kTabsForSession](sessionId, await this.listTabs())
  }

  /**
   * Narrow a full tab list to one conversation's pages. Every tool-facing tab
   * list goes through here, including the lists returned by select and close:
   * those used to return `listTabs()` and leaked other conversations' pages and
   * the browser's unowned about:blank startup targets (OI-29b).
   * @param {string | null} sessionId - conversation id.
   * @param {{ current: string | null, tabs: Array<object> }} all - full list.
   * @returns {{ current: string | null, tabs: Array<object> }}
   */
  [S.kTabsForSession](sessionId, all) {
    if (typeof sessionId !== 'string' || sessionId === '') {
      // Fail closed once conversations own pages: an unscoped list would expose
      // every conversation's tabs to whichever session made the call.
      if (this[S.kContexts].size > 0) throw new CdpError('browser_tabs needs an active conversation to list that conversation\'s pages')
      return all
    }
    const tabs = all.tabs.filter((tab) => tab.sessionId === sessionId)
    return { current: tabs.some((tab) => tab.targetId === all.current) ? all.current : null, tabs }
  }

  [S.kAssertTabOwner](sessionId, targetId) {
    if (typeof sessionId !== 'string' || sessionId === '') {
      if (this[S.kContexts].size > 0) throw new CdpError('browser_tabs needs an active conversation to control one of its pages')
      return
    }
    const owner = this[S.kOwnerOf](targetId)
    if (owner !== sessionId) {
      throw new CdpError(`page ${targetId} belongs to another conversation; browser_tabs only controls the current conversation`)
    }
  }

  /**
   * Select a page only when the current conversation owns it.
   * @param {string | null} sessionId - conversation id.
   * @param {string} targetId - page target.
   * @returns {Promise<object>} the caller conversation's tab list.
   */
  async selectTabForSession(sessionId, targetId) {
    await this.ensureStarted()
    this[S.kAssertTabOwner](sessionId, targetId)
    return this[S.kTabsForSession](sessionId, await this.selectTab(targetId))
  }

  /**
   * Close a page only when the current conversation owns it.
   * @param {string | null} sessionId - conversation id.
   * @param {string} [targetId] - page target; defaults to current.
   * @returns {Promise<object>} the caller conversation's tab list.
   */
  async closeTabForSession(sessionId, targetId) {
    await this.ensureStarted()
    const closing = typeof targetId === 'string' && targetId !== '' ? targetId : this[S.kTargetId]
    if (closing === undefined || closing === null) throw new CdpError('there is no page to close')
    this[S.kAssertTabOwner](sessionId, closing)
    return this[S.kTabsForSession](sessionId, await this.closeTab(closing))
  }

  /**
   * Create and select a new page.
   * @param {string} [url] - address; defaults to about:blank.
   * @returns {Promise<object>} the tab list after switching.
   */
  async newTab(url = 'about:blank') {
    const target = typeof url === 'string' && url.trim() !== '' ? normalizeUrl(url) : 'about:blank'
    this[S.kAssertNavigationAllowed](target)
    await this.ensureStarted()
    const record = this[S.kContextRecord](this[S.kActiveSessionId])
    const params = { url: target }
    if (record !== null) params.browserContextId = record.contextId
    const { targetId } = await this[S.kConn].send('Target.createTarget', params)
    return this.selectTab(targetId)
  }

  /**
   * Attach to one page target without opening a new one.
   * @param {string} targetId - the target id from listTabs.
   * @returns {Promise<object>} the tab list with the new current page.
   */
  async selectTab(targetId) {
    await this.ensureStarted()
    if (typeof targetId !== 'string' || targetId === '') throw new CdpError('selectTab needs a targetId')
    if (targetId === this[S.kTargetId]) return this.listTabs()
    const { targetInfos = [] } = await this[S.kConn].send('Target.getTargets')
    const target = targetInfos.find((entry) => entry.targetId === targetId && entry.type === 'page')
    if (target === undefined) throw new CdpError(`no page target ${targetId}`)
    if (!this[S.kNavigationAllowed](target.url)) {
      // A page can be opened by target=_blank or window.open without passing
      // through this plugin's newTab(). Close it before attaching rather than
      // showing disallowed content in another conversation.
      await this[S.kConn].send('Target.closeTarget', { targetId }).catch(() => {})
      throw new CdpError(`target ${targetId} is blocked: ${target.url} is not allowed by the navigation policy`)
    }
    const known = [...this[S.kContexts].values()].find((record) => record.targetId === targetId)
    const inContext = known ?? [...this[S.kContexts].values()].find((record) => record.contextId === target.browserContextId)
    const previous = this[S.kSessionId]
    // A followed popup is already attached by #primePage. Reuse that page
    // session instead of attaching again; a second session would lose the
    // dialog listeners installed before alert() ran.
    let primed = this[S.kPrimedPages].get(targetId) ?? null
    if (primed !== null) this[S.kPrimedPages].delete(targetId)
    if (primed !== null && primed.connection !== this[S.kConn]) {
      primed.dispose()
      primed = null
    }
    const { sessionId } = primed !== null
      ? { sessionId: primed.sessionId }
      : await this[S.kConn].send('Target.attachToTarget', { targetId, flatten: true })
    this[S.kSessionId] = sessionId
    // Register the new page before initializePage so events replayed while the
    // protocol domains are enabled resolve to the owning conversation.
    const pageOwner = inContext?.sessionId ?? this[S.kOwnerOf](targetId)
    if (typeof pageOwner === 'string') this[S.kSetPageOwner](sessionId, pageOwner)
    this[S.kTargetId] = targetId
    this[S.kRefs].clear()
    this[S.kConsole] = []
    this[S.kRequests].clear()
    this[S.kNetwork].clear()
    this[S.kNetworkActivityAt] = 0
    this[S.kFetchEnabled] = false
    if (previous !== undefined && previous !== sessionId) {
      this[S.kForgetPage](previous)
      this[S.kConn].send('Target.detachFromTarget', { sessionId: previous }).catch(() => { /* the old page stays open */ })
    }
    // Console entries belong to the conversation record. Point the shared view
    // at that ring before enabling the replacement page so logs after a tab
    // close are not written into a detached array.
    if (inContext !== undefined) {
      if (!Array.isArray(inContext.console)) inContext.console = []
      this[S.kConsole] = inContext.console
    }
    try {
      await this[S.kInitializePage](this[S.kConn], sessionId, primed !== null)
    } finally {
      if (primed !== null) primed.dispose()
    }
    this[S.kState].phase = 'running'
    this[S.kState].error = null
    this[S.kState].url = typeof target.url === 'string' ? target.url : 'about:blank'
    this[S.kState].title = typeof target.title === 'string' ? target.title : ''
    if (inContext !== undefined) {
      const same = inContext.sessionId === this[S.kActiveSessionId]
      if (!same) this[S.kActivateRecord](inContext)
      inContext.targetId = targetId
      inContext.cdpSessionId = sessionId
      inContext.url = this[S.kState].url
      inContext.title = this[S.kState].title
      inContext.phase = 'running'
      inContext.lastActivityAt = Date.now()
      this[S.kActiveSessionId] = inContext.sessionId
      this[S.kClaimTab](inContext.sessionId, targetId)
    } else {
      const owner = this[S.kOwnerOf](targetId)
      if (owner !== null) this[S.kActiveSessionId] = owner
      else if (this[S.kActiveSessionId] !== null) this[S.kClaimTab](this[S.kActiveSessionId], targetId)
    }
    await this[S.kRefreshIdentity]()
    if (this[S.kActiveSessionId] !== null) this[S.kRememberSession](this[S.kActiveSessionId])
    if (this[S.kScreencastRefs] > 0) await this[S.kBeginScreencast]().catch(() => {})
    return this.listTabs()
  }

  /**
   * Close one page target; closing the current page selects the next one.
   * @param {string} [targetId] - target to close; defaults to the current page.
   * @returns {Promise<object>} the tab list after closing.
   */
  async closeTab(targetId) {
    await this.ensureStarted()
    const before = await this.listTabs()
    const closing = typeof targetId === 'string' && targetId !== '' ? targetId : this[S.kTargetId]
    if (closing === undefined || closing === null) throw new CdpError('there is no page to close')
    if (!before.tabs.some((tab) => tab.targetId === closing)) throw new CdpError(`no page target ${closing}`)
    const { targetInfos = [] } = await this[S.kConn].send('Target.getTargets')
    const target = targetInfos.find((entry) => entry.targetId === closing && entry.type === 'page')
    if (target === undefined) throw new CdpError(`no page target ${closing}`)
    const record = target.browserContextId === undefined
      ? undefined
      : [...this[S.kContexts].values()].find((entry) => entry.contextId === target.browserContextId)
    if (record !== undefined) {
      // A conversation's context can contain several pages. Closing one page
      // must never dispose the context: keep the siblings, and if this was the
      // last page create a fresh about:blank in the same context.
      if (record.targetId !== closing) {
        this[S.kReleaseTab](closing)
        await this[S.kConn].send('Target.closeTarget', { targetId: closing })
        await delay(120)
        return this.listTabs()
      }
      const siblings = targetInfos.filter((entry) => entry.type === 'page'
        && entry.browserContextId === record.contextId && entry.targetId !== closing)
      if (record.cdpSessionId !== undefined) {
        this[S.kForgetPage](record.cdpSessionId)
        await this[S.kConn].send('Target.detachFromTarget', { sessionId: record.cdpSessionId }).catch(() => {})
      }
      this[S.kReleaseTab](closing)
      await this[S.kConn].send('Target.closeTarget', { targetId: closing })
      await delay(150)
      let next = siblings.find((entry) => entry.targetId === this[S.kTargetId]) ?? siblings[0]
      if (next === undefined) {
        const created = await this[S.kConn].send('Target.createTarget', { url: 'about:blank', browserContextId: record.contextId })
        next = { targetId: created.targetId, url: 'about:blank', title: '' }
      }
      await this[S.kBindRecordPage](record, next.targetId, next.url, next.title)
      this[S.kClaimTab](record.sessionId, next.targetId)
      return this.listTabs()
    }
    const owner = this[S.kOwnerOf](closing)
    if (owner !== null) {
      this[S.kReleaseTab](closing)
      if (!this[S.kSessionTabs].has(owner)) this[S.kSessionCache].delete(owner)
      if (this[S.kActiveSessionId] === owner) this[S.kActiveSessionId] = null
    }
    await this[S.kConn].send('Target.closeTarget', { targetId: closing })
    await delay(200)
    if (closing === this[S.kTargetId]) {
      const remaining = (await this.listTabs()).tabs.filter((tab) => tab.targetId !== closing)
      if (remaining.length > 0) {
        await this.selectTab(remaining[0].targetId)
      } else {
        await this[S.kAttachDefaultPage]()
      }
    }
    return this.listTabs()
  }

  /**
   * Attach a replacement page inside an existing conversation context.
   * @param {object} record - conversation record.
   * @param {string} targetId - page to attach.
   * @param {string} [url] - known URL.
   * @param {string} [title] - known title.
   * @returns {Promise<void>}
   */
  async [S.kBindRecordPage](record, targetId, url = 'about:blank', title = '', { initialize = true } = {}) {
    const connection = this[S.kConn]
    if (connection === undefined || connection.closed) throw new CdpError('the browser connection is closed')
    const active = record.sessionId === this[S.kActiveSessionId]
    const { sessionId } = await connection.send('Target.attachToTarget', { targetId, flatten: true })
    record.targetId = targetId
    record.cdpSessionId = sessionId
    this[S.kSetPageOwner](sessionId, record.sessionId)
    record.url = url
    record.title = title
    record.phase = 'running'
    record.error = null
    record.lastActivityAt = Date.now()
    record.frame = null
    record.frameAt = 0
    record.screencast.active = false
    if (!Array.isArray(record.console)) record.console = []
    if (active) {
      this[S.kTargetId] = targetId
      this[S.kSessionId] = sessionId
      this[S.kState].phase = 'running'
      this[S.kState].url = url
      this[S.kState].title = title
      this[S.kState].error = null
      this[S.kRefs].clear()
      // Keep the record's log ring. Replacing it with [] detached every later
      // console entry from the conversation card and from readConsole().
      this[S.kConsole] = record.console
      this[S.kRequests].clear()
      this[S.kNetwork].clear()
      this[S.kNetworkActivityAt] = 0
      this[S.kFetchEnabled] = false
      // The old page is gone (closed or replaced): release its pending input
      // waiters and forget its dialog.
      this[S.kSettleDialogWaiters](record)
      record.dialog = null
    }
    if (initialize) await this[S.kInitializePage](connection, sessionId)
    if (active) {
      await this[S.kRefreshIdentity]()
      this[S.kRememberSession](record.sessionId)
      this[S.kTouch]()
    }
  }

  /**
   * Reattach a conversation's page after its CDP page session was lost with
   * the previous socket. The reconnect path keeps page targets, but only the
   * active record got a new session; inactive records point at the dead socket
   * until their conversation becomes current again. Repair lazily on that
   * switch so reconnect does not attach every background page.
   * @param {object} record - conversation record; its targetId must still exist.
   * @returns {Promise<void>}
   */
  async [S.kRebindRecordPage](record) {
    const connection = this[S.kConn]
    if (connection === undefined || connection.closed) throw new CdpError('the browser is not connected')
    const pages = await this[S.kPageTargets]()
    let page = pages.find((entry) => entry.targetId === record.targetId)
    if (page === undefined) {
      // The page disappeared while the socket was down (or the fallback page
      // did not belong to this record). Keep the conversation usable with a
      // replacement page in its own browser context.
      const created = await connection.send('Target.createTarget', {
        url: 'about:blank',
        browserContextId: record.contextId,
      })
      page = { targetId: created.targetId, url: 'about:blank', title: '' }
    }
    const previousSession = typeof record.cdpSessionId === 'string'
      ? record.cdpSessionId
      : record.staleCdpSessionId
    // A page frozen by a manual dialog cannot answer Page.enable because its
    // renderer is paused until the dialog is answered. Attach and rebind the
    // record first, then initialize the protocol domains after the answer.
    const dialog = record.dialog
    const frozen = dialog !== null && typeof dialog === 'object'
      && typeof previousSession === 'string' && dialog.pageSessionId === previousSession
    await this[S.kBindRecordPage](record, page.targetId, page.url, page.title, { initialize: !frozen })
    delete record.staleCdpSessionId
    if (frozen) {
      // browser_handle_dialog answers on the page session that opened the
      // dialog; move it to the session reattached above.
      dialog.pageSessionId = record.cdpSessionId
      const sessionId = record.cdpSessionId
      // Subscribe to Page events on the new attachment without blocking the
      // tool that can answer the dialog. Chrome may defer the Page.enable reply.
      record.pendingInitialize = {
        sessionId,
        pageEnabled: connection.send('Page.enable', {}, sessionId).then(() => true, () => false),
      }
    }
  }

  // A native dismissal and the tool reply can arrive in either order. Both
  // must wait on the same initialization for this particular attachment.
  async [S.kResumeRecordPage](record) {
    const pending = record.pendingInitialize
    const connection = this[S.kConn]
    if (!pending || pending.sessionId !== record.cdpSessionId || connection === undefined
      || connection.closed || record.dialog?.pageSessionId === pending.sessionId) return
    if (!pending.ready) {
      pending.ready = (async () => {
        const enabled = await pending.pageEnabled
        if (connection !== this[S.kConn] || connection.closed || record.cdpSessionId !== pending.sessionId
          || this[S.kRecordForCdpSession](pending.sessionId) !== record) return
        await this[S.kInitializePage](connection, pending.sessionId, enabled)
        if (record.pendingInitialize === pending) delete record.pendingInitialize
      })().finally(() => { delete pending.ready })
    }
    await pending.ready
  }

  /** Create a default-context page when no session page remains. */
  async [S.kAttachDefaultPage]() {
    const connection = this[S.kConn]
    if (connection === undefined || connection.closed) return
    const { targetId } = await connection.send('Target.createTarget', { url: 'about:blank' })
    const { sessionId } = await connection.send('Target.attachToTarget', { targetId, flatten: true })
    this[S.kTargetId] = targetId
    this[S.kSessionId] = sessionId
    this[S.kActiveSessionId] = null
    this[S.kState].phase = 'running'
    this[S.kState].url = 'about:blank'
    this[S.kState].title = 'about:blank'
    await this[S.kInitializePage](connection, sessionId)
    await this[S.kRefreshIdentity]().catch(() => {})
  }

  /**
   * Crash the current renderer. Recovery is exercised by dev-check scripts;
   * browser tools are not expected to call this.
   * @returns {Promise<void>}
   */
  async crashForTesting() {
    await this.ensureStarted()
    const sessionId = this[S.kSessionId]
    try {
      await Promise.race([
        this[S.kConn].send('Page.crash', {}, sessionId).catch(() => { /* the target crashes */ }),
        delay(1000),
      ])
    } catch {
      // The renderer may be gone before the command answers.
    }
    await delay(600)
  }

  /**
   * Drop the debugging socket without closing Chrome. The next browser
   * operation must reconnect and keep the current page; used by dev checks.
   * @returns {void}
   */
  dropConnectionForTesting() {
    this[S.kConn]?.close()
  }

  /**
   * Forget the current page's main-frame id. Test-only: simulates a failed
   * Page.getFrameTree so child-document requests arrive without a known main
   * frame. Browser tools are not expected to call this.
   * @returns {void}
   */
  forgetMainFrameForTesting() {
    if (this[S.kSessionId] !== undefined) this[S.kMainFrameIds].delete(this[S.kSessionId])
  }

  /**
   * Count stashed popup dialogs and primed popups. Test-only: lets the E2E
   * assert that unowned dialogs and early attachments are released.
   * @returns {{ pending: number, primed: number }} map sizes.
   */
  pendingDialogStateForTesting() {
    return { pending: this[S.kPendingDialogs].size, primed: this[S.kPrimedPages].size }
  }
}
