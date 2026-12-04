/**
 * Launch, page attachment, reconnect, dispose and teardown.
 * Mirrored onto BrowserSession.prototype by lib/browser.js.
 * @module dsh-browser-cockpit/lib/session/lifecycle
 */

import * as S from './symbols.js'
import { delay, ensureDirectory, resolveBrowserPath, waitForActivePort } from './helpers.js'
import { spawn } from 'node:child_process'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CdpConnection, CdpError } from '../cdp.js'

export class LifecycleMethods {
  /** Close the browser and reject later commands. */
  async dispose() {
    if (this[S.kDisposed]) return
    this[S.kDisposed] = true
    await this[S.kTeardown]()
  }

  async [S.kLaunch]() {
    this[S.kState].phase = 'starting'
    this[S.kCrashed] = false
    this[S.kState].error = null
    this[S.kSessionTabs].clear()
    this[S.kTabOwners].clear()
    this[S.kMainFrameIds].clear()
    this[S.kPageOwners].clear()
    for (const entry of this[S.kPrimedPages].values()) entry.dispose()
    this[S.kPrimedPages].clear()
    this[S.kPendingDialogs].clear()
    this[S.kSessionCache].clear()
    this[S.kRoutes].clear()
    for (const record of this[S.kContexts].values()) {
      this[S.kSettleDialogWaiters](record)
      record.dialog = null
    }
    this[S.kLegacyDialog] = null
    this[S.kLegacyDialogWaiters].clear()
    this[S.kContexts].clear()
    this[S.kActiveSessionId] = null
    this[S.kConsole] = []
    this[S.kRequests].clear()
    this[S.kNetwork].clear()
    this[S.kRefs].clear()
    this[S.kFetchEnabled] = false
    try {
      const browserPath = resolveBrowserPath(this[S.kOptions].browserPath)
      if (browserPath === undefined) {
        throw new CdpError('no Chrome or Edge executable was found; install one or set browserPath in the plugin configuration')
      }
      const configuredProfile = typeof this[S.kOptions].profileDir === 'string' ? this[S.kOptions].profileDir.trim() : ''
      const environmentProfile = typeof process.env.DSH_BROWSER_PROFILE === 'string' ? process.env.DSH_BROWSER_PROFILE.trim() : ''
      const profileDir = ensureDirectory(
        configuredProfile !== ''
          ? configuredProfile
          : environmentProfile !== ''
            ? environmentProfile
            : path.join(os.homedir(), '.dsh', 'browser-control', 'profile'),
      )
      const activePortFile = path.join(profileDir, 'DevToolsActivePort')
      this[S.kActivePortFile] = activePortFile
      // A previous Host process may have exited without closing its browser. If
      // that browser still answers on the port it recorded, adopt it instead of
      // spawning a second Chrome against the same locked profile.
      if (await this[S.kTryAdopt](activePortFile)) return
      await fsp.rm(activePortFile, { force: true })
      const args = [
        '--remote-debugging-port=0',
        `--user-data-dir=${profileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-sync',
        '--mute-audio',
        '--disable-background-networking',
        '--disable-backgrounding-occluded-windows',
        '--disable-features=Translate,MediaRouter,OptimizationHints,CalculateNativeWinOcclusion',
        `--window-size=${this[S.kOptions].width},${this[S.kOptions].height}`,
        ...this[S.kOptions].headless ? ['--headless=new'] : [],
        'about:blank',
      ]
      const child = spawn(browserPath, args, { stdio: 'ignore', windowsHide: true })
      this[S.kChild] = child
      this[S.kClosing] = false
      // A bad `browserPath`, or a binary the OS refuses to run, reports through
      // the child's 'error' event; race it against the port file so launch fails fast.
      let rejectSpawn
      const spawnFailure = new Promise((_, reject) => { rejectSpawn = reject })
      const onSpawnError = (error) => {
        rejectSpawn(new CdpError(`cannot launch the browser: ${error.message}`, { cause: error }))
      }
      child.once('error', onSpawnError)
      child.once('exit', () => {
        if (this[S.kClosing]) return
        this[S.kConn]?.close()
        this[S.kConn] = undefined
        this[S.kSessionId] = undefined
        this[S.kState].phase = 'stopped'
      })
      let portInfo
      try {
        portInfo = await Promise.race([waitForActivePort(activePortFile, child), spawnFailure])
      } finally {
        child.off('error', onSpawnError)
      }
      const { port, wsPath } = portInfo
      const connection = await CdpConnection.open(`ws://127.0.0.1:${port}${wsPath}`, {
        timeoutMs: this[S.kOptions].timeoutMs,
      })
      this[S.kConn] = connection
      await this[S.kAttachPage](connection)
      await this[S.kEnableTargetDiscovery](connection)
      this[S.kState].phase = 'running'
      this[S.kState].startedAt = Date.now()
      this[S.kState].url = 'about:blank'
      this[S.kState].title = 'about:blank'
      this[S.kTouch]()
    } catch (error) {
      this[S.kState].phase = 'failed'
      this[S.kState].error = error instanceof Error ? error.message : String(error)
      this[S.kClosing] = true
      try { this[S.kChild]?.kill() } catch { /* already gone */ }
      this[S.kChild] = undefined
      this[S.kConn]?.close()
      this[S.kConn] = undefined
      if (this[S.kActivePortFile] !== undefined) {
        try { await fsp.rm(this[S.kActivePortFile], { force: true }) } catch { /* best effort */ }
      }
      if (error instanceof CdpError) throw error
      throw new CdpError(error instanceof Error ? error.message : String(error), { cause: error })
    }
  }

  /** Reconnect to the browser that still owns the profile and reattach its page. */
  async [S.kReconnectPage]() {
    if (this[S.kActivePortFile] === undefined) return false
    let port
    let wsPath
    try {
      const text = await fsp.readFile(this[S.kActivePortFile], 'utf8')
      const [portLine, pathLine] = text.trim().split(/\r?\n/u)
      port = Number(portLine)
      wsPath = typeof pathLine === 'string' ? pathLine.trim() : ''
    } catch {
      return false
    }
    if (!Number.isInteger(port) || port <= 0 || !wsPath.startsWith('/')) return false
    let connection
    try {
      connection = await CdpConnection.open(`ws://127.0.0.1:${port}${wsPath}`, {
        timeoutMs: this[S.kOptions].timeoutMs,
        connectTimeoutMs: 2500,
      })
      let targetId = this[S.kTargetId]
      let sessionId
      if (targetId !== undefined) {
        try {
          const attached = await connection.send('Target.attachToTarget', { targetId, flatten: true })
          sessionId = attached.sessionId
        } catch {
          targetId = undefined
        }
      }
      if (sessionId === undefined) {
        const { targetInfos = [] } = await connection.send('Target.getTargets')
        const pages = targetInfos.filter((target) => target.type === 'page')
        const page = pages.find((target) => target.targetId === this[S.kTargetId])
          ?? pages.find((target) => target.url !== 'about:blank')
          ?? pages[0]
        targetId = page?.targetId
        if (targetId === undefined) {
          const created = await connection.send('Target.createTarget', { url: 'about:blank' })
          targetId = created.targetId
        }
        const attached = await connection.send('Target.attachToTarget', { targetId, flatten: true })
        sessionId = attached.sessionId
      }
      const activeRecord = this[S.kContextRecord](this[S.kActiveSessionId])
      const previousActivePage = activeRecord?.cdpSessionId
      const previousPage = this[S.kSessionId]
      if (previousPage !== undefined) this[S.kForgetPage](previousPage)
      if (typeof previousActivePage === 'string' && previousActivePage !== previousPage) {
        this[S.kForgetPage](previousActivePage)
      }
      this[S.kConn] = connection
      this[S.kTargetId] = targetId
      this[S.kSessionId] = sessionId
      this[S.kFetchEnabled] = false
      // Page sessions from the previous socket are dead: drop primed popups and
      // dialogs that waited on them instead of leaking their listeners.
      for (const entry of this[S.kPrimedPages].values()) {
        if (entry.connection !== connection) entry.dispose()
      }
      this[S.kPrimedPages].clear()
      this[S.kPendingDialogs].clear()
      // A dropped CDP socket only kills the page session, not the page. When
      // reattaching to the same conversation page, rebind the new session to
      // the record and preserve its dialog ownership so a manual dialog is
      // still answerable. A different target keeps the old fallback behavior.
      if (activeRecord !== null && targetId === activeRecord.targetId) {
        activeRecord.cdpSessionId = sessionId
        activeRecord.targetId = targetId
        activeRecord.phase = 'running'
        activeRecord.error = null
        activeRecord.lastActivityAt = Date.now()
        this[S.kSetPageOwner](sessionId, activeRecord.sessionId)
        this[S.kConsole] = Array.isArray(activeRecord.console) ? activeRecord.console : []
        const pendingDialog = activeRecord.dialog
        // Rebind the dialog only when it belongs to the page just reattached.
        // A dialog opened by another tab of the same conversation must keep
        // pointing at that tab's own session; retargeting it here would send
        // the answer to a page that never opened a dialog.
        if (pendingDialog !== null && typeof pendingDialog === 'object'
          && (pendingDialog.pageSessionId === previousActivePage
            || pendingDialog.pageSessionId === previousPage)) {
          pendingDialog.pageSessionId = sessionId
        }
      }
      // A reconnect replaces the browser-level socket, so it invalidates every
      // page session that socket owned, not only the active one. Keep the
      // surviving targets, but clear the dead session on inactive records so
      // enterSession() reattaches their page before the next browser action.
      // Without this, switching to a background conversation after a reconnect
      // sends Page.navigate on the old session and fails with
      // "Session with given id not found".
      for (const record of this[S.kContexts].values()) {
        if (record.cdpSessionId === sessionId) continue
        if (typeof record.cdpSessionId === 'string') {
          this[S.kForgetPage](record.cdpSessionId)
          // Keep the stale id long enough for a frozen dialog to be recognized,
          // then let enterSession rebuild the page session.
          record.staleCdpSessionId = record.cdpSessionId
          record.cdpSessionId = undefined
        }
      }
      await this[S.kInitializePage](connection, sessionId)
      await this[S.kEnableTargetDiscovery](connection)
      this[S.kState].phase = 'running'
      this[S.kState].error = null
      await this[S.kRefreshIdentity]()
      this[S.kTouch]()
      return true
    } catch {
      connection?.close()
      if (this[S.kConn] === connection) this[S.kConn] = undefined
      return false
    }
  }

  async [S.kRecoverPage]() {
    this[S.kState].phase = 'starting'
    this[S.kState].error = null
    const connection = this[S.kConn]
    if (connection === undefined || connection.closed) {
      this[S.kConn] = undefined
      this[S.kSessionId] = undefined
      this[S.kTargetId] = undefined
      this[S.kState].phase = 'stopped'
      await this[S.kLaunch]()
      return
    }
    const previousTarget = this[S.kTargetId]
    const previousSession = this[S.kSessionId]
    const activeRecord = this[S.kContextRecord](this[S.kActiveSessionId])
    try {
      const createParams = { url: 'about:blank' }
      if (activeRecord !== null) createParams.browserContextId = activeRecord.contextId
      const { targetId } = await connection.send('Target.createTarget', createParams)
      const { sessionId } = await connection.send('Target.attachToTarget', { targetId, flatten: true })
      this[S.kTargetId] = targetId
      this[S.kSessionId] = sessionId
      if (this[S.kActiveSessionId] !== null) this[S.kClaimTab](this[S.kActiveSessionId], targetId)
      if (activeRecord !== null) {
        activeRecord.targetId = targetId
        activeRecord.cdpSessionId = sessionId
        this[S.kSetPageOwner](sessionId, activeRecord.sessionId)
        activeRecord.phase = 'running'
        activeRecord.url = 'about:blank'
        activeRecord.title = ''
        activeRecord.lastActivityAt = Date.now()
        if (!Array.isArray(activeRecord.console)) activeRecord.console = []
      }
      this[S.kRefs].clear()
      this[S.kConsole] = activeRecord !== null ? activeRecord.console : []
      this[S.kConsoleKeys].clear()
      this[S.kRequests].clear()
      this[S.kNetwork].clear()
      this[S.kNetworkActivityAt] = 0
      this[S.kFetchEnabled] = false
      // The crashed page's dialog and pending input waiters are gone with it.
      if (activeRecord !== null) {
        this[S.kSettleDialogWaiters](activeRecord)
        activeRecord.dialog = null
      }
      this[S.kLegacyDialog] = null
      this[S.kLegacyDialogWaiters].clear()
      if (previousSession !== undefined && previousSession !== sessionId) {
        this[S.kForgetPage](previousSession)
        connection.send('Target.detachFromTarget', { sessionId: previousSession }).catch(() => { /* the crashed session is gone */ })
      }
      if (previousTarget !== undefined && previousTarget !== targetId) {
        connection.send('Target.closeTarget', { targetId: previousTarget }).catch(() => { /* the crashed target may already be gone */ })
      }
      await this[S.kInitializePage](connection, sessionId)
      this[S.kState].phase = 'running'
      this[S.kState].url = 'about:blank'
      this[S.kState].title = 'about:blank'
      await this[S.kRefreshIdentity]()
      this[S.kTouch]()
    } catch {
      this[S.kClosing] = true
      try { await this[S.kTeardown]() } catch { /* best effort */ }
      this[S.kClosing] = false
      this[S.kState].phase = 'stopped'
      await this[S.kLaunch]()
    }
  }

  async [S.kAttachPage](connection) {
    const { targetId } = await connection.send('Target.createTarget', { url: 'about:blank' })
    const { sessionId } = await connection.send('Target.attachToTarget', { targetId, flatten: true })
    this[S.kTargetId] = targetId
    this[S.kSessionId] = sessionId
    await this[S.kInitializePage](connection, sessionId)
  }

  /**
   * Adopt a browser left behind by a previous Host process.
   *
   * A Host restart can orphan the controlled Chrome: the process survives, the
   * profile stays locked, and a fresh launch dies with "profile in use". When
   * the profile still records a live debugging port, attach to that browser and
   * its current page instead of failing.
   * @param {string} activePortFile - the profile's `DevToolsActivePort` file.
   * @returns {Promise<boolean>} whether an existing browser was adopted.
   */
  async [S.kTryAdopt](activePortFile) {
    let port
    let wsPath
    try {
      const text = await fsp.readFile(activePortFile, 'utf8')
      const [portLine, pathLine] = text.trim().split(/\r?\n/u)
      port = Number(portLine)
      wsPath = typeof pathLine === 'string' ? pathLine.trim() : ''
    } catch {
      return false
    }
    if (!Number.isInteger(port) || port <= 0 || !wsPath.startsWith('/')) return false
    let connection
    try {
      connection = await CdpConnection.open(`ws://127.0.0.1:${port}${wsPath}`, {
        timeoutMs: this[S.kOptions].timeoutMs,
        connectTimeoutMs: 2500,
      })
      const { targetInfos = [] } = await connection.send('Target.getTargets')
      const pages = targetInfos.filter((target) => target.type === 'page')
      // Chrome's startup about:blank is usually still open beside the page the
      // previous Host controlled; prefer the real page over that blank one.
      const page = pages.find((target) => typeof target.url === 'string' && target.url !== 'about:blank') ?? pages[0]
      let targetId = page?.targetId
      if (targetId === undefined) {
        const created = await connection.send('Target.createTarget', { url: 'about:blank' })
        targetId = created.targetId
      }
      const { sessionId } = await connection.send('Target.attachToTarget', { targetId, flatten: true })
      this[S.kConn] = connection
      this[S.kTargetId] = targetId
      this[S.kSessionId] = sessionId
      await this[S.kInitializePage](connection, sessionId)
      await this[S.kEnableTargetDiscovery](connection)
      this[S.kState].phase = 'running'
      this[S.kState].error = null
      this[S.kState].startedAt = Date.now()
      await this[S.kRefreshIdentity]()
      this[S.kTouch]()
      return true
    } catch {
      connection?.close()
      if (this[S.kConn] === connection) {
        this[S.kConn] = undefined
        this[S.kSessionId] = undefined
        this[S.kTargetId] = undefined
      }
      return false
    }
  }

  /**
   * Wire page events and enable the protocol domains for one attached page.
   * @param {CdpConnection} connection - the browser connection.
   * @param {string} sessionId - the page session.
   * @param {boolean} [pageAlreadyEnabled] - a primed popup already sent Page.enable.
   */
  async [S.kInitializePage](connection, sessionId, pageAlreadyEnabled = false) {
    const events = [
      'Runtime.consoleAPICalled', 'Runtime.exceptionThrown', 'Log.entryAdded',
      'Network.requestWillBeSent', 'Network.responseReceived', 'Network.loadingFinished', 'Network.loadingFailed',
      'Page.frameNavigated', 'Page.loadEventFired', 'Page.javascriptDialogOpening', 'Page.javascriptDialogClosed',
      'Page.screencastFrame',
      'Inspector.targetCrashed', 'Fetch.requestPaused',
      'Browser.downloadWillBegin', 'Browser.downloadProgress',
    ]
    const existing = this[S.kInitializedPages].get(sessionId)
    if (existing === undefined || existing.connection !== connection) {
      if (existing !== undefined) for (const off of existing.offs) off()
      const offs = events.map((method) => connection.on(method, (params, sid) => this[S.kHandleEvent](method, params, sid)))
      this[S.kInitializedPages].set(sessionId, { connection, offs })
      this[S.kConsoleKeys].clear()
      this[S.kNetworkActivityAt] = Date.now()
    }
    // A failed domain command leaves listeners installed. Retry domain setup
    // on the next initialization without registering those listeners again.
    const pageKey = `${connection.url}\u0000${sessionId}`
    if (!this[S.kEnabledPages].has(pageKey)) {
      if (!pageAlreadyEnabled) await connection.send('Page.enable', {}, sessionId)
      await connection.send('Runtime.enable', {}, sessionId)
      await connection.send('Log.enable', {}, sessionId)
      await connection.send('Network.enable', {}, sessionId)
      await connection.send('DOM.enable', {}, sessionId)
      this[S.kEnabledPages].add(pageKey)
    }
    if (!this[S.kMainFrameIds].has(sessionId)) {
      try {
        const { frameTree } = await connection.send('Page.getFrameTree', {}, sessionId)
        if (typeof frameTree?.frame?.id === 'string') this[S.kMainFrameIds].set(sessionId, frameTree.frame.id)
      } catch {
        // Navigation policy still falls back to frameNavigated if the tree is unavailable.
      }
    }
    await this[S.kInstallPerformanceObserver](sessionId)
    await this[S.kConfigureDownloads](connection, this[S.kRecordForCdpSession](sessionId)?.contextId)
    await this[S.kEnsureFetch](connection, sessionId)
    await connection.send('Emulation.setDeviceMetricsOverride', {
      width: this[S.kOptions].width,
      height: this[S.kOptions].height,
      deviceScaleFactor: 1,
      mobile: this[S.kOptions].width < 640,
    }, sessionId)
    if (this[S.kScreencastActive] && this[S.kScreencastRefs] > 0 && connection === this[S.kConn]) {
      await this[S.kBeginScreencast]().catch(() => {})
    }
  }

  /**
   * Remove the protocol listeners for a page session. Page sessions are unique
   * per attach, so this prevents listeners accumulating when tabs are churned.
   * @param {string} sessionId - page session.
   * @returns {void}
   */
  [S.kForgetPage](sessionId) {
    this[S.kPageOwners].delete(sessionId)
    this[S.kMainFrameIds].delete(sessionId)
    this[S.kPendingDialogs].delete(sessionId)
    for (const [targetId, entry] of this[S.kPrimedPages]) {
      if (entry.sessionId === sessionId) this[S.kForgetPrimedPage](targetId)
    }
    const entry = this[S.kInitializedPages].get(sessionId)
    if (entry !== undefined) {
      for (const off of entry.offs) off()
      this[S.kInitializedPages].delete(sessionId)
    }
    for (const key of this[S.kPerfInjectedSessions]) {
      if (key.endsWith(`\u0000${sessionId}`)) this[S.kPerfInjectedSessions].delete(key)
    }
    const ackTimer = this[S.kScreencastAckTimers].get(sessionId)
    if (ackTimer !== undefined) {
      clearTimeout(ackTimer)
      this[S.kScreencastAckTimers].delete(sessionId)
    }
  }

  /**
   * Attach to a just-opened popup before the delayed follow runs, so a dialog
   * it raises immediately is observed. The listeners only cover dialogs: the
   * full page initialization still belongs to selectTab, which reuses this
   * page session.
   * @param {string} targetId - popup page target.
   * @returns {Promise<void>}
   */
  async [S.kPrimePage](targetId) {
    if (this[S.kPrimedPages].has(targetId)) return
    const connection = this[S.kConn]
    if (connection === undefined) return
    let sessionId = ''
    try {
      ({ sessionId } = await connection.send('Target.attachToTarget', { targetId, flatten: true }))
    } catch {
      return // the popup may already be gone
    }
    if (this[S.kPrimedPages].has(targetId)) {
      connection.send('Target.detachFromTarget', { sessionId }).catch(() => { /* duplicate attach */ })
      return // a concurrent targetCreated already primed it
    }
    const entry = {
      targetId,
      sessionId,
      connection,
      offs: [],
      dispose: () => {
        for (const off of entry.offs.splice(0)) off()
      },
    }
    entry.offs.push(
      connection.on('Page.javascriptDialogOpening', (params, sid) => this[S.kHandleEvent]('Page.javascriptDialogOpening', params, sid)),
      connection.on('Page.javascriptDialogClosed', (params, sid) => this[S.kHandleEvent]('Page.javascriptDialogClosed', params, sid)),
    )
    this[S.kPrimedPages].set(targetId, entry)
    // Best effort: if the dialog wins the race the call rejects after the
    // protocol timeout, and the listeners above still captured the dialog.
    connection.send('Page.enable', {}, sessionId).catch(() => { /* dialog won the race */ })
  }

  /**
   * Drop a primed popup whose target is gone before the follow ran, together
   * with any dialog that was waiting on it. Never answered, never leaked.
   * @param {string} targetId - popup page target.
   * @returns {void}
   */
  [S.kForgetPrimedPage](targetId) {
    const entry = this[S.kPrimedPages].get(targetId)
    if (entry === undefined) return
    this[S.kPrimedPages].delete(targetId)
    const info = this[S.kPendingDialogs].get(entry.sessionId)
    this[S.kPendingDialogs].delete(entry.sessionId)
    if (info !== undefined) {
      this[S.kPushConsole](
        'warn',
        `dialog ${info.type} closed with its page before any conversation owned it: ${info.message}`,
        info.url,
        {},
        null,
        '',
      )
    }
    entry.dispose()
  }

  /**
   * Watch for pages opened by the current page and follow them when configured.
   * @param {CdpConnection} connection - the browser connection.
   * @returns {Promise<void>}
   */
  async [S.kEnableTargetDiscovery](connection) {
    if (this[S.kDiscoveryConnection] === connection) return
    this[S.kDiscoveryConnection] = connection
    connection.on('Target.targetDestroyed', (params) => {
      const targetId = params?.targetId
      if (typeof targetId === 'string') this[S.kForgetPrimedPage](targetId)
    })
    connection.on('Target.targetCreated', (params) => {
      const info = params?.targetInfo
      if (info === undefined || info.type !== 'page') return
      if (!this[S.kOptions].followNewTabs) return
      if (info.targetId === this[S.kTargetId] || info.openerId !== this[S.kTargetId]) return
      const targetId = info.targetId
      void this[S.kPrimePage](targetId)
      this[S.kSwitchChain] = this[S.kSwitchChain]
        .then(() => delay(250))
        .then(() => this.selectTab(targetId))
        .catch(() => { /* the tab may already be gone */ })
    })
    try {
      await connection.send('Target.setDiscoverTargets', { discover: true })
    } catch {
      // Listing still works through Target.getTargets; following a new tab is best-effort.
    }
  }
}
