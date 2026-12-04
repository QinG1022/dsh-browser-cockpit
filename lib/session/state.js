/**
 * Session state, conversation records and tab ownership.
 * Mirrored onto BrowserSession.prototype by lib/browser.js.
 * @module dsh-browser-cockpit/lib/session/state
 */

import * as S from './symbols.js'
import { clamp } from './helpers.js'
import { CdpError } from '../cdp.js'

export class StateMethods {
  /** The manual dialog of the active conversation page, if any. */
  get [S.kDialog]() {
    const record = this[S.kContextRecord](this[S.kActiveSessionId])
    return record === null ? this[S.kLegacyDialog] : record.dialog
  }

  /** @param {object} record - release tools waiting on a frozen page. */
  [S.kSettleDialogWaiters](record) {
    if (record === null || record === undefined) return
    const waiters = record.dialogWaiters
    if (!(waiters instanceof Set)) return
    for (const resolve of waiters) resolve()
    waiters.clear()
  }

  /** @returns {string[]} configured secret names ignored because their value is empty, non-string, missing, or shorter than four characters. */
  get droppedSecretNames() {
    return [...this[S.kDroppedSecretNames]]
  }

  /** @returns {object} the panel-facing state. */
  getState() {
    return {
      running: this[S.kState].phase === 'running' && this[S.kConn] !== undefined && !this[S.kConn].closed,
      phase: this[S.kState].phase,
      url: this[S.kState].url,
      title: this[S.kState].title,
      width: this[S.kState].width,
      height: this[S.kState].height,
      viewport: { width: this[S.kState].width, height: this[S.kState].height },
      error: this[S.kState].error,
      headless: this[S.kOptions].headless,
      startedAt: this[S.kState].startedAt,
      dialog: this[S.kDialog] === null ? null : { ...this[S.kDialog] },
      targetId: this[S.kTargetId] ?? null,
      crashed: this[S.kCrashed],
      consoleCount: this[S.kConsole].length,
      errorCount: this[S.kConsole].filter((entry) => entry.level === 'error').length,
      recentErrors: this[S.kConsole].filter((entry) => entry.level === 'error').slice(-3).map((entry) => entry.text),
      idleTimeoutMs: this[S.kIdleTimeoutMs],
      routes: this[S.kSessionRoutes](this[S.kActiveSessionId]).length,
      downloads: this[S.kDownloads].size,
      screencast: this[S.kScreencastActive],
      activeSessionId: this[S.kActiveSessionId],
      // OI-29a: the panel's shared /state poll has no sessionId, so the global
      // state must carry the flag BrowserTabBody reads. Without it a conversation
      // whose page is the Harness UI itself renders tab.empty ("browser not
      // started") while the badge still says running.
      selfPage: this[S.kIsSelfPage](this[S.kContextRecord](this[S.kActiveSessionId])?.url ?? this[S.kState].url),
      sessionCount: this[S.kContexts].size,
      sessions: this[S.kPublicSessions](),
    }
  }

  /**
   * Give the overview human-readable conversation titles without taking a hard
   * dependency on the sessions/title services; the Host wires this callback.
   * @param {((sessionId: string) => string | null) | null} resolver - title lookup.
   */
  setSessionTitleResolver(resolver) {
    this[S.kSessionTitleResolver] = typeof resolver === 'function' ? resolver : null
  }

  /**
   * List live conversations so the wide panel can offer a real target when it
   * is opened outside a conversation (where no sessionId is injected).
   * @param {(() => Array<{ sessionId: string, title?: string | null, createdAt?: number }>) | null} resolver - live conversation lookup.
   */
  setConversationResolver(resolver) {
    this[S.kConversationResolver] = typeof resolver === 'function' ? resolver : null
  }

  /**
   * @returns {{ sessions: Array<{ sessionId: string, title: string, hasBrowser: boolean, createdAt: number | null }>, activeSessionId: string | null, updatedAt: number }} selectable conversation rows.
   */
  listConversations() {
    const open = new Set([...this[S.kContexts].values()]
      .map((record) => record.sessionId))
    let rows = []
    if (this[S.kConversationResolver] !== null) {
      try { rows = this[S.kConversationResolver]() ?? [] } catch { rows = [] }
    }
    if (!Array.isArray(rows)) rows = []
    const seen = new Set()
    const sessions = []
    for (const row of rows) {
      const id = typeof row?.sessionId === 'string' ? row.sessionId : ''
      if (id === '' || seen.has(id)) continue
      seen.add(id)
      const rawTitle = typeof row?.title === 'string' ? row.title.trim() : ''
      sessions.push({
        sessionId: id,
        title: rawTitle === '' ? `Session ${id.slice(-6)}` : rawTitle,
        hasBrowser: open.has(id),
        createdAt: typeof row?.createdAt === 'number' ? row.createdAt : null,
      })
      if (sessions.length >= 30) break
    }
    sessions.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
    return { sessions, activeSessionId: this[S.kActiveSessionId], updatedAt: Date.now() }
  }

  /**
   * Mark origins whose live preview must not be captured. The Harness UI is
   * one such page: its overview contains the live preview itself, so capturing
   * it creates a recursive screenshot loop that can exhaust the Host heap.
   * @param {string | string[]} origins - absolute origins or URLs.
   */
  setSelfOrigins(origins) {
    const list = Array.isArray(origins) ? origins : [origins]
    this[S.kSelfOrigins] = new Set(list.flatMap((value) => {
      if (typeof value !== 'string' || value.trim() === '') return []
      try { return [new URL(value).origin] } catch { return [] }
    }))
  }

  /**
   * Add one origin as a self origin. The panel calls this with the browser
   * origin it is rendered from, so a reverse proxy or another local port
   * cannot make the overview recursively capture its own page.
   * @param {string} value - absolute origin or URL.
   * @returns {boolean} whether the value was a valid http(s) origin.
   */
  addSelfOrigin(value) {
    if (typeof value !== 'string' || value.trim() === '') return false
    try {
      const origin = new URL(value).origin
      const protocol = new URL(origin).protocol
      if (protocol !== 'http:' && protocol !== 'https:') return false
      if (!this[S.kSelfOrigins].has(origin) && this[S.kSelfOrigins].size >= 16) return false
      this[S.kSelfOrigins].add(origin)
      return true
    } catch {
      return false
    }
  }

  /**
   * @param {string} url - page URL to test.
   * @returns {boolean} true when this URL is the Harness UI itself.
   */
  isSelfUrl(url) {
    return this[S.kIsSelfPage](url)
  }

  /** @returns {Array<object>} safe per-session records for the overview grid. */
  [S.kPublicSessions]() {
    // A session whose current tab is the Harness UI is still a real session.
    // Keep it visible as a non-previewable card instead of making the whole
    // conversation disappear; captureSessionFrame and the client skip its
    // live preview to avoid recursive screenshots.
    return [...this[S.kContexts].values()]
      .map((record) => this[S.kPublicSession](record))
  }

  [S.kPublicSession](record) {
    let title = null
    if (this[S.kSessionTitleResolver] !== null) {
      try { title = this[S.kSessionTitleResolver](record.sessionId) } catch { title = null }
    }
    const consoleEntries = Array.isArray(record.console) ? record.console : []
    const recentErrors = consoleEntries.filter((entry) => entry.level === 'error').slice(-3)
    const selfPage = this[S.kIsSelfPage](record.url)
    return {
      sessionId: record.sessionId,
      title: typeof title === 'string' && title.trim() !== '' ? title.trim() : `Session ${record.sessionId.slice(-6)}`,
      url: record.url,
      pageTitle: record.title,
      running: this[S.kState].phase === 'running' && record.phase === 'running',
      phase: record.phase,
      active: record.sessionId === this[S.kActiveSessionId],
      selfPage,
      createdAt: record.createdAt,
      lastActivityAt: record.lastActivityAt,
      hasFrame: selfPage ? false : record.frame !== null,
      frameAt: selfPage ? 0 : record.frameAt,
      width: record.width,
      height: record.height,
      error: record.error,
      errorCount: recentErrors.length === 0 ? 0 : consoleEntries.filter((entry) => entry.level === 'error').length,
      recentErrors: recentErrors.map((entry) => ({ text: entry.text, at: entry.at, url: entry.url ?? '' })),
    }
  }

  /** @returns {{ activeSessionId: string | null, sessions: Array<object>, updatedAt: number }} overview data. */
  getOverview() {
    return {
      activeSessionId: this[S.kActiveSessionId],
      sessions: this[S.kPublicSessions](),
      updatedAt: Date.now(),
    }
  }

  /**
   * State for one conversation. Each session now owns an isolated browser
   * context, so an inactive session still sees its own page instead of another
   * conversation's page.
   * @param {string | null} [sessionId] - agent session id; null = global panel.
   * @returns {object} panel-facing state.
   */
  getStateForSession(sessionId) {
    const base = this.getState()
    if (typeof sessionId !== 'string' || sessionId === '') return { ...base, sessionActive: true }
    const record = this[S.kContexts].get(sessionId)
    if (record === undefined) {
      return {
        ...base,
        running: false,
        phase: 'stopped',
        url: '',
        title: '',
        targetId: null,
        sessionActive: false,
        selfPage: false,
        screencast: false,
        dialog: null,
        routes: 0,
        sessions: this[S.kPublicSessions](),
      }
    }
    const sessionActive = record.sessionId === this[S.kActiveSessionId]
    const consoleEntries = Array.isArray(record.console) ? record.console : []
    return {
      ...base,
      running: base.running && record.phase === 'running' && sessionActive,
      phase: record.phase,
      url: record.url,
      title: record.title,
      targetId: record.targetId,
      sessionActive,
      selfPage: this[S.kIsSelfPage](record.url),
      error: record.error,
      consoleCount: consoleEntries.length,
      errorCount: consoleEntries.filter((entry) => entry.level === 'error').length,
      recentErrors: consoleEntries.filter((entry) => entry.level === 'error').slice(-3).map((entry) => entry.text),
      screencast: record.screencast.active,
      dialog: record.dialog === null ? null : { ...record.dialog },
      routes: this[S.kSessionRoutes](record.sessionId).length,
      sessions: this[S.kPublicSessions](),
    }
  }

  /** @param {string} sessionId - remember the current page for an inactive session. */
  [S.kRememberSession](sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    this[S.kSessionCache].set(sessionId, {
      url: this[S.kState].url,
      title: this[S.kState].title,
      targetId: this[S.kTargetId] ?? null,
      at: Date.now(),
    })
  }

  /** Keep the active context record in sync with the legacy active-page state. */
  [S.kSyncActiveRecord]() {
    const record = this[S.kContextRecord](this[S.kActiveSessionId])
    if (record === null) return
    record.url = this[S.kState].url || record.url
    record.title = this[S.kState].title || record.title
    record.phase = this[S.kState].phase === 'stopped' ? 'stopped' : record.phase
    record.lastActivityAt = Date.now()
  }

  /** @param {string} targetId - owner session of a page target. */
  [S.kOwnerOf](targetId) {
    if (typeof targetId !== 'string') return null
    return this[S.kTabOwners].get(targetId) ?? null
  }

  /**
   * Record that a page session belongs to a conversation. A manual dialog that
   * arrived before this ownership was known (popup followed mid-dialog) moves
   * onto the conversation's record here, never onto whichever record is active.
   * @param {string} cdpSessionId - page session.
   * @param {string} ownerSessionId - conversation id.
   * @returns {void}
   */
  [S.kSetPageOwner](cdpSessionId, ownerSessionId) {
    this[S.kPageOwners].set(cdpSessionId, ownerSessionId)
    const info = this[S.kPendingDialogs].get(cdpSessionId)
    if (info === undefined) return
    const record = this[S.kContexts].get(ownerSessionId)
    if (record === undefined || record.dialog !== null) return
    this[S.kPendingDialogs].delete(cdpSessionId)
    record.dialog = info
    record.lastActivityAt = Date.now()
    this[S.kPushConsole]('warn', `dialog waiting (${info.type}): ${info.message}; call browser_handle_dialog`, info.url, {}, record.console, record.sessionId)
  }

  /**
   * Record that a conversation owns one page target. Never steals a page from
   * another conversation; internal callers must release the old target first.
   * @param {string | null} sessionId - conversation id.
   * @param {string | null | undefined} targetId - page target.
   * @returns {boolean} whether the claim was accepted.
   */
  [S.kClaimTab](sessionId, targetId) {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    if (typeof targetId !== 'string' || targetId === '') return false
    const owner = this[S.kTabOwners].get(targetId)
    if (owner !== undefined && owner !== sessionId) return false
    this[S.kTabOwners].set(targetId, sessionId)
    this[S.kSessionTabs].set(sessionId, targetId)
    return true
  }

  /** Release one target from its conversation without touching siblings. */
  [S.kReleaseTab](targetId) {
    if (typeof targetId !== 'string') return null
    const owner = this[S.kTabOwners].get(targetId) ?? null
    if (owner === null) return null
    this[S.kTabOwners].delete(targetId)
    if (this[S.kSessionTabs].get(owner) === targetId) this[S.kSessionTabs].delete(owner)
    return owner
  }

  /** Release every page owned by a conversation. */
  [S.kReleaseSessionTabs](sessionId) {
    if (typeof sessionId !== 'string') return
    for (const [targetId, owner] of this[S.kTabOwners]) {
      if (owner === sessionId) this[S.kTabOwners].delete(targetId)
    }
    this[S.kSessionTabs].delete(sessionId)
  }

  /**
   * Serialize multi-session tool calls. The browser has one active CDP page, so
   * two conversations must not interleave a switch with another action.
   * @param {() => Promise<any>} task - action to run exclusively.
   * @returns {Promise<any>}
   */
  runExclusive(task) {
    const run = this[S.kActionChain].then(task, task)
    this[S.kActionChain] = run.then(() => {}, () => {})
    return run
  }

  /**
   * Make the isolated browser context owned by a session current, creating one
   * on first use. Contexts keep cookies, storage, and cache separate.
   * @param {string | null} sessionId - agent session id.
   * @returns {Promise<object>} state after switching.
   */
  async enterSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') {
      await this.ensureStarted()
      return this.getState()
    }
    await this.ensureStarted()
    let record = this[S.kContexts].get(sessionId)
    if (record !== undefined) {
      const pages = await this[S.kPageTargets]()
      const alive = pages.some((page) => page.targetId === record.targetId)
      if (!alive) {
        await this[S.kDisposeContext](record).catch(() => {})
        this[S.kContexts].delete(sessionId)
        this[S.kReleaseSessionTabs](sessionId)
        this[S.kSessionCache].delete(sessionId)
        record = undefined
      }
    }
    if (record === undefined) {
      record = await this[S.kCreateSessionContext](sessionId)
    } else if (this[S.kActiveSessionId] !== sessionId) {
      // A dropped CDP socket invalidates every page session, while the page
      // targets themselves survive. Repair the conversation's session before
      // activating it; otherwise the next browser_open() would send
      // Page.navigate on a session from the replaced socket.
      if (typeof record.cdpSessionId !== 'string') await this[S.kRebindRecordPage](record)
      this[S.kActivateRecord](record)
      // A page still frozen by a manual dialog cannot answer Runtime.evaluate;
      // #rebindRecordPage initializes it right after the dialog is answered.
      await this[S.kResumeRecordPage](record)
      if (record.pendingInitialize?.sessionId !== record.cdpSessionId) await this[S.kRefreshIdentity]()
      record.url = this[S.kState].url
      record.title = this[S.kState].title
      record.lastActivityAt = Date.now()
    } else {
      await this[S.kResumeRecordPage](record)
      this[S.kTouch]()
    }
    this[S.kClaimTab](sessionId, record.targetId)
    this[S.kRememberSession](sessionId)
    return this.getState()
  }

  /**
   * Create one isolated browser context and its first page for a conversation.
   * @param {string} sessionId - agent session id.
   * @returns {Promise<object>} the context record.
   */
  async [S.kCreateSessionContext](sessionId) {
    const connection = this[S.kConn]
    if (connection === undefined || connection.closed) throw new CdpError('the browser is not connected')
    if (this[S.kContexts].size >= 6) throw new CdpError('at most six conversations can keep a browser open')
    let contextId
    let targetId
    let cdpSessionId
    try {
      const created = await connection.send('Target.createBrowserContext')
      contextId = created.browserContextId
      const target = await connection.send('Target.createTarget', {
        url: 'about:blank',
        browserContextId: contextId,
      })
      targetId = target.targetId
      const attached = await connection.send('Target.attachToTarget', { targetId, flatten: true })
      cdpSessionId = attached.sessionId
      this[S.kPageOwners].set(cdpSessionId, sessionId)
      const record = {
        sessionId,
        contextId,
        targetId,
        cdpSessionId,
        phase: 'running',
        url: 'about:blank',
        title: '',
        width: this[S.kOptions].width,
        height: this[S.kOptions].height,
        error: null,
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        frame: null,
        frameAt: 0,
        capturing: false,
        console: [],
        dialog: null,
        dialogWaiters: new Set(),
        screencast: { active: false, refs: 0, listeners: new Set() },
      }
      this[S.kContexts].set(sessionId, record)
      this[S.kClaimTab](sessionId, targetId)
      this[S.kActivateRecord](record)
      await this[S.kConfigureDownloads](connection, contextId)
      await this[S.kInitializePage](connection, cdpSessionId)
      this[S.kState].phase = 'running'
      this[S.kState].error = null
      await this[S.kRefreshIdentity]()
      record.url = this[S.kState].url
      record.title = this[S.kState].title
      this[S.kTouch]()
      return record
    } catch (error) {
      if (cdpSessionId !== undefined) {
        connection.send('Target.detachFromTarget', { sessionId: cdpSessionId }).catch(() => {})
      }
      if (targetId !== undefined) connection.send('Target.closeTarget', { targetId }).catch(() => {})
      if (contextId !== undefined) connection.send('Target.disposeBrowserContext', { browserContextId: contextId }).catch(() => {})
      if (error instanceof CdpError) throw error
      throw new CdpError(`cannot create an isolated browser context: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    }
  }

  /** @param {object} record - make this record's page the active CDP page. */
  [S.kActivateRecord](record) {
    const previousSessionId = this[S.kSessionId]
    const switched = this[S.kActiveSessionId] !== record.sessionId
    this[S.kTargetId] = record.targetId
    this[S.kSessionId] = record.cdpSessionId
    this[S.kActiveSessionId] = record.sessionId
    this[S.kState].phase = record.phase === 'stopped' ? 'running' : record.phase
    this[S.kState].error = record.error
    this[S.kState].url = record.url
    this[S.kState].title = record.title
    this[S.kState].width = record.width
    this[S.kState].height = record.height
    if (switched) {
      this[S.kRefs].clear()
      // Console history belongs to the conversation, not to the active page.
      // Rebind the shared view instead of clearing it on every switch.
      if (!Array.isArray(record.console)) record.console = []
      this[S.kConsole] = record.console
      this[S.kRequests].clear()
      this[S.kNetwork].clear()
      this[S.kNetworkActivityAt] = 0
      this[S.kFetchEnabled] = false
      // The previous page may be frozen by a dialog or by a pending input
      // event; release its tool waiters. The dialog stays on its record so it
      // remains answerable after switching back.
      const previousRecord = this[S.kRecordForCdpSession](previousSessionId)
      if (previousRecord !== null && previousRecord !== record) this[S.kSettleDialogWaiters](previousRecord)
      void this[S.kRebindScreencast](previousSessionId)
    }
    this[S.kTouch]()
  }

  /** @param {object} record - dispose one context and its page. */
  async [S.kDisposeContext](record) {
    const connection = this[S.kConn]
    if (connection === undefined || connection.closed) return
    await this[S.kStopRecordScreencast](record).catch(() => {})
    if (record.cdpSessionId !== undefined) {
      this[S.kForgetPage](record.cdpSessionId)
      connection.send('Target.detachFromTarget', { sessionId: record.cdpSessionId }).catch(() => {})
    }
    connection.send('Target.closeTarget', { targetId: record.targetId }).catch(() => {})
    connection.send('Target.disposeBrowserContext', { browserContextId: record.contextId }).catch(() => {})
  }

  /**
   * Close one conversation's browser context from the overview.
   * @param {string} sessionId - agent session id.
   * @returns {Promise<object>} overview after closing.
   */
  async closeSession(sessionId) {
    const record = this[S.kContexts].get(sessionId)
    if (record === undefined) return this.getOverview()
    this[S.kSettleDialogWaiters](record)
    record.dialog = null
    for (const route of this[S.kSessionRoutes](sessionId)) this[S.kRoutes].delete(route.id)
    if (typeof record.cdpSessionId === 'string') this[S.kPageOwners].delete(record.cdpSessionId)
    this[S.kContexts].delete(sessionId)
    this[S.kReleaseSessionTabs](sessionId)
    this[S.kSessionCache].delete(sessionId)
    await this[S.kDisposeContext](record).catch(() => {})
    if (this[S.kActiveSessionId] === sessionId) {
      const next = this[S.kContexts].values().next().value
      if (next !== undefined) {
        this[S.kActivateRecord](next)
        await this[S.kRefreshIdentity]().catch(() => {})
      } else {
        this[S.kActiveSessionId] = null
        this[S.kTargetId] = undefined
        this[S.kSessionId] = undefined
        this[S.kConsole] = []
        this[S.kScreencastActive] = false
        this[S.kState].url = ''
        this[S.kState].title = ''
        this[S.kState].phase = this[S.kConn] === undefined || this[S.kConn].closed ? 'stopped' : 'running'
      }
    }
    return this.getOverview()
  }

  /** @param {string} sessionId - focus one session from the overview. */
  async focusSession(sessionId) {
    const record = this[S.kContexts].get(sessionId)
    if (record === undefined) {
      await this.enterSession(sessionId)
    } else {
      this[S.kActivateRecord](record)
      await this[S.kRefreshIdentity]().catch(() => {})
    }
    return this.getOverview()
  }

  /** @param {string} sessionId - newest cached live frame for one session. */
  getSessionFrame(sessionId) {
    const record = this[S.kContexts].get(sessionId)
    if (record?.frame == null) return null
    return { buffer: record.frame, at: record.frameAt }
  }

  /**
   * Capture one session page without making it the active conversation page.
   * @param {string} sessionId - agent session id.
   * @param {{ quality?: number }} [options] - JPEG quality.
   * @returns {Promise<Buffer>} a JPEG frame.
   */
  async captureSessionFrame(sessionId, options = {}) {
    await this.ensureStarted()
    const record = this[S.kContexts].get(sessionId)
    if (record === undefined) throw new CdpError('this conversation has no open browser')
    if (this[S.kIsSelfPage](record.url)) throw new CdpError('live preview of the Harness UI is disabled to avoid recursive capture')
    // Capture the full viewport and let the client scale it down with CSS.
    // Passing clip.scale here makes Chrome reuse the scaled screenshot surface
    // for the next Page.captureScreenshot call on this target; a later agent
    // screenshot then shows a 1280x800 page in a 1440x900 canvas until the
    // viewport is reset. A full-size JPEG is a few tens of KB on a local page,
    // and the SSE/frame polling is already throttled to ~2 fps.
    const { data } = await this[S.kConn].send('Page.captureScreenshot', {
      format: 'jpeg',
      quality: clamp(options.quality ?? 45, 1, 100),
      captureBeyondViewport: false,
    }, record.cdpSessionId)
    return Buffer.from(data, 'base64')
  }

  [S.kIsSelfPage](url) {
    if (this[S.kSelfOrigins].size === 0 || typeof url !== 'string' || url === '') return false
    try { return this[S.kSelfOrigins].has(new URL(url).origin) } catch { return false }
  }

  [S.kContextRecord](sessionId) {
    return typeof sessionId === 'string' ? this[S.kContexts].get(sessionId) ?? null : null
  }

  [S.kRecordForCdpSession](cdpSessionId) {
    if (typeof cdpSessionId !== 'string') return null
    for (const record of this[S.kContexts].values()) {
      if (record.cdpSessionId === cdpSessionId) return record
    }
    // A background page that is no longer its record's current page (for
    // example after a tab switch) still belongs to the conversation that owns
    // it. Resolve its events to that record instead of dropping them.
    const owner = this[S.kPageOwners].get(cdpSessionId)
    return owner === undefined ? null : this[S.kContexts].get(owner) ?? null
  }

  /** @param {string | null} [sessionId] - routes owned by one conversation. */
  [S.kSessionRoutes](sessionId) {
    const owner = typeof sessionId === 'string' ? sessionId : null
    return [...this[S.kRoutes].values()].filter((route) => (route.sessionId ?? null) === owner)
  }

  async [S.kBeginRecordScreencast](record) {
    const connection = this[S.kConn]
    if (connection === undefined || connection.closed || record.screencast.active) return
    await connection.send('Page.startScreencast', {
      format: 'jpeg',
      quality: 45,
      maxWidth: 640,
      maxHeight: 400,
      everyNthFrame: 15,
    }, record.cdpSessionId)
    record.screencast.active = true
  }

  async [S.kStopRecordScreencast](record) {
    if (!record.screencast.active) return
    record.screencast.active = false
    const connection = this[S.kConn]
    if (connection === undefined || connection.closed) return
    await connection.send('Page.stopScreencast', {}, record.cdpSessionId).catch(() => {})
  }

  /**
   * Subscribe to one session's live frames; the first subscriber starts that
   * page's screencast and the last one stops it.
   * @param {string} sessionId - agent session id.
   * @param {(frame: Buffer, metadata: object) => void} listener - frame callback.
   * @param {{ quality?: number, maxWidth?: number, maxHeight?: number }} [options]
   * @returns {Promise<() => Promise<void>>} unsubscribe.
   */
  async subscribeSessionScreencast(sessionId, listener, options = {}) {
    await this.ensureStarted()
    const record = this[S.kContexts].get(sessionId)
    if (record === undefined) throw new CdpError('this conversation has no open browser')
    record.screencast.listeners.add(listener)
    record.screencast.refs += 1
    if (!record.screencast.active) await this[S.kBeginRecordScreencast](record)
    let closed = false
    return async () => {
      if (closed) return
      closed = true
      record.screencast.listeners.delete(listener)
      record.screencast.refs = Math.max(0, record.screencast.refs - 1)
      if (record.screencast.refs === 0) await this[S.kStopRecordScreencast](record)
    }
  }

  /** @param {string | null} sessionId - claim the current tab for a session. */
  claimCurrentTab(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '' || typeof this[S.kTargetId] !== 'string') return
    const record = this[S.kContexts].get(sessionId)
    if (record === undefined || record.targetId !== this[S.kTargetId]) return
    record.lastActivityAt = Date.now()
    record.url = this[S.kState].url
    record.title = this[S.kState].title
    this[S.kRememberSession](sessionId)
  }
}
