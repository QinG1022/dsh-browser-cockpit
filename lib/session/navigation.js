/**
 * Navigation, navigation guards and screencast frames.
 * Mirrored onto BrowserSession.prototype by lib/browser.js.
 * @module dsh-browser-cockpit/lib/session/navigation
 */

import * as S from './symbols.js'
import { MAX_TOOL_DIMENSION, clamp, clampNavTimeout, delay, normalizeUrl, parseWaitUntil } from './helpers.js'
import { CdpError } from '../cdp.js'
import { isLoopbackHostname, redactTokenAddress } from '../security.js'

export class NavigationMethods {
  /** @returns {Promise<Array<{ targetId: string, url: string, title: string }>>} page targets. */
  async [S.kPageTargets]() {
    const { targetInfos = [] } = await this[S.kConn].send('Target.getTargets')
    return targetInfos.filter((target) => target.type === 'page').map((target) => ({
      targetId: target.targetId,
      url: typeof target.url === 'string' ? target.url : '',
      title: typeof target.title === 'string' ? target.title : '',
    }))
  }

  /** @returns {{ width: number, height: number }} the emulated viewport. */
  get viewport() {
    return { width: this[S.kState].width, height: this[S.kState].height }
  }

  /**
   * Non-throwing form of the navigation policy, for protocol events and page
   * creation where the URL is not supplied by this plugin.
   * @param {string} url - candidate document URL.
   * @returns {boolean}
   */
  [S.kNavigationAllowed](url) {
    try {
      this[S.kAssertNavigationAllowed](url)
      return true
    } catch {
      return false
    }
  }

  /**
   * Stop a main-frame navigation that escaped the entry checks. The page is
   * replaced with about:blank so a redirect, script, or meta refresh cannot
   * leave disallowed content in the controlled context.
   * @param {object} record - conversation record.
   * @param {string} url - blocked URL.
   * @returns {void}
   */
  [S.kBlockNavigation](record, url) {
    const message = `navigation blocked: ${url} is not allowed by the navigation policy`
    if (record !== null) {
      record.url = 'about:blank'
      record.phase = 'running'
      record.error = message
      record.lastActivityAt = Date.now()
      record.frame = null
      record.frameAt = 0
    }
    if (record === null || record.sessionId === this[S.kActiveSessionId]) {
      this[S.kState].url = 'about:blank'
      this[S.kState].error = message
      this[S.kRefs].clear()
    }
    const pageSession = record?.cdpSessionId ?? this[S.kSessionId]
    if (pageSession !== undefined && this[S.kConn] !== undefined && !this[S.kConn].closed) {
      this[S.kConn].send('Page.navigate', { url: 'about:blank' }, pageSession).catch(() => {
        // The renderer may already be gone; the state still records the block.
      })
    }
  }

  [S.kAssertNavigationAllowed](url) {
    let parsed
    try {
      parsed = new URL(url)
    } catch (cause) {
      throw new CdpError(`"${url}" is not a valid URL`, { cause })
    }
    if (parsed.protocol === 'file:') {
      if (this[S.kAllowFileUrls]) return
      throw new CdpError(`opening ${url} is blocked: file:// pages are disabled; set allowFileUrls: true to permit them`)
    }
    if (parsed.protocol === 'about:') {
      if (parsed.href === 'about:blank') return
      throw new CdpError(`opening ${url} is blocked: only about:blank is allowed`)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new CdpError(`opening ${url} is blocked: only http://, https://, about:blank, and explicitly allowed file:// pages are supported`)
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/gu, '')
    if (isLoopbackHostname(host)) return
    const allowed = this[S.kAllowedHosts].some((entry) => {
      if (entry === '*') return true
      if (entry.startsWith('*.')) {
        const suffix = entry.slice(1)
        return host === entry.slice(2) || host.endsWith(suffix)
      }
      if (entry.startsWith('.')) return host === entry.slice(1) || host.endsWith(entry)
      return host === entry
    })
    if (allowed) return
    throw new CdpError(`opening ${url} is blocked: ${host} is not in allowedHosts; `
      + 'localhost, 127.0.0.1, and ::1 are always allowed, and set allowFileUrls: true for local files')
  }

  /** Re-read the page URL and title into the panel state. */
  async refreshIdentity() {
    await this[S.kRefreshIdentity]()
  }

  /** Launch the browser if needed and resolve once it can navigate. */
  async ensureStarted() {
    if (this[S.kDisposed]) throw new CdpError('the browser plugin is shutting down')
    if (this[S.kCrashed]) {
      this[S.kCrashed] = false
      if (this[S.kLaunchPromise] !== undefined) return this[S.kLaunchPromise]
      this[S.kLaunchPromise] = this[S.kRecoverPage]().finally(() => { this[S.kLaunchPromise] = undefined })
      return this[S.kLaunchPromise]
    }
    if (this[S.kState].phase === 'running' && this[S.kConn] !== undefined && !this[S.kConn].closed) {
      this[S.kTouch]()
      return
    }
    if (this[S.kLaunchPromise] !== undefined) return this[S.kLaunchPromise]
    // A page can outlive its debugging socket: in that case reattach instead of
    // spawning another Chrome against the still-locked profile.
    if (this[S.kState].phase === 'running' && this[S.kConn]?.closed === true) {
      this[S.kLaunchPromise] = this[S.kReconnectPage]().finally(() => { this[S.kLaunchPromise] = undefined })
      const reconnected = await this[S.kLaunchPromise]
      if (reconnected) return
    }
    if (this[S.kLaunchPromise] !== undefined) return this[S.kLaunchPromise]
    this[S.kLaunchPromise] = this[S.kLaunch]().finally(() => { this[S.kLaunchPromise] = undefined })
    return this[S.kLaunchPromise]
  }

  /**
   * Navigate the page and wait for the load event (or network idle).
   * @param {string} url - address to open.
   * @param {{ waitUntil?: 'load' | 'networkIdle' | 'none', timeoutMs?: number }} [options] - navigation wait and timeout.
   * @returns {Promise<object>} the new state.
   */
  async open(url, { waitUntil = 'load', timeoutMs } = {}) {
    const target = normalizeUrl(url)
    this[S.kAssertNavigationAllowed](target)
    const wait = parseWaitUntil(waitUntil)
    const timeout = clampNavTimeout(timeoutMs)
    await this.ensureStarted()
    this[S.kAssertNoDialog]()
    this[S.kCrashed] = false
    this[S.kState].error = null
    const activeRecord = this[S.kContextRecord](this[S.kActiveSessionId])
    if (activeRecord !== null) activeRecord.error = null
    if (activeRecord !== null) {
      if (!Array.isArray(activeRecord.console)) activeRecord.console = []
      activeRecord.console.length = 0
      this[S.kConsole] = activeRecord.console
    } else {
      this[S.kConsole] = []
    }
    this[S.kNetwork].clear()
    this[S.kRefs].clear()
    const sessionId = this[S.kSessionId]
    const startedAt = Date.now()
    let loaded = false
    const off = this[S.kConn].on('Page.loadEventFired', (_params, sid) => {
      if (sid === sessionId) loaded = true
    })
    try {
      const result = await this[S.kConn].send('Page.navigate', { url: target }, sessionId)
      if (result.errorText !== undefined && result.errorText !== '') {
        throw new CdpError(redactTokenAddress(`cannot open ${target}: ${result.errorText}`))
      }
      if (wait === 'load' || wait === 'networkIdle') {
        const deadline = startedAt + timeout
        while (!loaded && Date.now() < deadline) {
          if (String(this[S.kState].error ?? '').startsWith('navigation blocked:')) break
          await delay(80)
        }
        if (!loaded && !String(this[S.kState].error ?? '').startsWith('navigation blocked:')) {
          throw new CdpError(redactTokenAddress(
            `timed out after ${Date.now() - startedAt}ms waiting for ${target} to load; `
            + 'use waitUntil "none" to navigate without waiting or raise timeoutMs',
          ))
        }
        await delay(300)
      } else {
        await delay(150)
      }
    } finally {
      off()
    }
    this[S.kState].url = target
    await this[S.kRefreshIdentity]()
    if (String(this[S.kState].error ?? '').startsWith('navigation blocked:')) {
      throw new CdpError(redactTokenAddress(this[S.kState].error))
    }
    if (this[S.kActiveSessionId] !== null) this[S.kRememberSession](this[S.kActiveSessionId])
    this[S.kSyncActiveRecord]()
    if (wait === 'networkIdle' && !String(this[S.kState].error ?? '').startsWith('navigation blocked:')) {
      await this.waitFor({ networkIdle: true, timeoutMs: Math.max(100, timeout - (Date.now() - startedAt)) })
    }
    return this.getState()
  }

  /** Reload the current page, bypassing the cache. */
  async reload() {
    await this.ensureStarted()
    this[S.kAssertNoDialog]()
    const activeRecord = this[S.kContextRecord](this[S.kActiveSessionId])
    if (activeRecord !== null) {
      if (!Array.isArray(activeRecord.console)) activeRecord.console = []
      activeRecord.console.length = 0
      this[S.kConsole] = activeRecord.console
    } else {
      this[S.kConsole] = []
    }
    this[S.kNetwork].clear()
    this[S.kRefs].clear()
    const sessionId = this[S.kSessionId]
    let loaded = false
    const off = this[S.kConn].on('Page.loadEventFired', (_params, sid) => {
      if (sid === sessionId) loaded = true
    })
    try {
      await this[S.kConn].send('Page.reload', { ignoreCache: true }, sessionId)
      const deadline = Date.now() + 15000
      while (!loaded && Date.now() < deadline) await delay(80)
      await delay(300)
    } finally {
      off()
    }
    await this[S.kRefreshIdentity]()
    if (this[S.kActiveSessionId] !== null) this[S.kRememberSession](this[S.kActiveSessionId])
    this[S.kSyncActiveRecord]()
    return this.getState()
  }

  /**
   * Start one shared CDP screencast for the panel and every sidebar tab.
   * Frames are acknowledged immediately and the newest frame is cached; callers
   * can read it with `screencastFrame` instead of capturing a screenshot.
   * @param {{ quality?: number, maxWidth?: number, maxHeight?: number, everyNthFrame?: number }} [options]
   * @returns {Promise<void>}
   */
  async startScreencast(options = {}) {
    this[S.kScreencastRefs] += 1
    if (this[S.kScreencastRefs] > 1) return
    await this.ensureStarted()
    await this[S.kBeginScreencast](options).catch((error) => {
      this[S.kScreencastRefs] = Math.max(0, this[S.kScreencastRefs] - 1)
      throw error
    })
  }

  /** @returns {Promise<void>} stop the screencast and release its CDP stream. */
  async stopScreencast() {
    this[S.kScreencastRefs] = Math.max(0, this[S.kScreencastRefs] - 1)
    if (this[S.kScreencastRefs] > 0) return
    const connection = this[S.kConn]
    const sessionId = this[S.kSessionId]
    this[S.kScreencastActive] = false
    if (connection === undefined || connection.closed || sessionId === undefined) return
    await connection.send('Page.stopScreencast', {}, sessionId).catch(() => {})
  }

  /**
   * Subscribe to the latest JPEG frame; the first subscriber starts the stream.
   * @param {(frame: Buffer, metadata: object) => void} listener - receives each frame.
   * @param {{ quality?: number, maxWidth?: number, maxHeight?: number }} [options]
   * @returns {Promise<() => Promise<void>>} unsubscribe.
   */
  async subscribeScreencast(listener, options = {}) {
    this[S.kScreencastListeners].add(listener)
    try {
      await this.startScreencast(options)
    } catch (error) {
      this[S.kScreencastListeners].delete(listener)
      throw error
    }
    let closed = false
    return async () => {
      if (closed) return
      closed = true
      this[S.kScreencastListeners].delete(listener)
      await this.stopScreencast()
    }
  }

  /**
   * Move the shared live stream to the new active page. Without this, a panel
   * that switches conversations keeps acknowledging frames from the old page
   * while the big preview appears frozen.
   * @param {string | undefined} previousSessionId - CDP session that was active.
   */
  async [S.kRebindScreencast](previousSessionId) {
    if (this[S.kScreencastRefs] === 0) return
    const connection = this[S.kConn]
    if (connection === undefined || connection.closed) return
    if (typeof previousSessionId === 'string' && previousSessionId !== this[S.kSessionId]) {
      await connection.send('Page.stopScreencast', {}, previousSessionId).catch(() => {})
    }
    this[S.kScreencastActive] = false
    this[S.kScreencastFrame] = null
    this[S.kScreencastAt] = 0
    await this[S.kBeginScreencast]({ quality: this[S.kScreencastQuality] }).catch(() => {})
  }

  /** @returns {{ buffer: Buffer, at: number, metadata: object } | null} newest frame. */
  get screencastFrame() {
    if (this[S.kScreencastFrame] === null) return null
    return { buffer: this[S.kScreencastFrame], at: this[S.kScreencastAt], metadata: this[S.kScreencastMetadata] ?? {} }
  }

  async [S.kBeginScreencast](options = {}) {
    const connection = this[S.kConn]
    const sessionId = this[S.kSessionId]
    if (connection === undefined || connection.closed || sessionId === undefined) {
      throw new CdpError('cannot start a screencast without a page')
    }
    const width = Math.round(clamp(options.maxWidth ?? this[S.kState].width, 1, 3840))
    const height = Math.round(clamp(options.maxHeight ?? this[S.kState].height, 1, 2160))
    await connection.send('Page.startScreencast', {
      format: 'jpeg',
      quality: clamp(options.quality ?? 60, 1, 100),
      maxWidth: width,
      maxHeight: height,
      everyNthFrame: clamp(options.everyNthFrame ?? 1, 1, 60),
    }, sessionId)
    this[S.kScreencastActive] = true
  }

  /**
   * Capture the viewport or the whole page.
   * @param {{ format?: 'png' | 'jpeg', quality?: number, fullPage?: boolean, maxDimension?: number }} [options]
   * @returns {Promise<Buffer>}
   */
  async capture(options = {}) {
    await this.ensureStarted()
    this[S.kAssertNoDialog]()
    const sessionId = this[S.kSessionId]
    const format = options.format === 'jpeg' ? 'jpeg' : 'png'
    const maxDimension = options.maxDimension ?? MAX_TOOL_DIMENSION
    const metrics = await this[S.kConn].send('Page.getLayoutMetrics', {}, sessionId)
    const content = metrics.cssContentSize ?? metrics.contentSize
    // Layout viewport is the CSS size the page uses for positioning. The
    // visual viewport can be smaller when a page is pinch-zoomed; using it
    // would put a small page in the corner of a full-size screenshot.
    const viewport = metrics.cssLayoutViewport ?? metrics.layoutViewport
      ?? metrics.cssVisualViewport ?? metrics.visualViewport
    let viewportWidth = viewport?.clientWidth ?? this[S.kState].width
    let viewportHeight = viewport?.clientHeight ?? this[S.kState].height
    let scrollX = 0
    let scrollY = 0
    try {
      const { result } = await this[S.kConn].send('Runtime.evaluate', {
        expression: '({ width: window.innerWidth, height: window.innerHeight, x: window.scrollX, y: window.scrollY })',
        returnByValue: true,
      }, sessionId)
      const measured = result?.value
      if (measured !== undefined) {
        if (Number.isFinite(measured.width) && measured.width > 0) viewportWidth = measured.width
        if (Number.isFinite(measured.height) && measured.height > 0) viewportHeight = measured.height
        if (Number.isFinite(measured.x)) scrollX = measured.x
        if (Number.isFinite(measured.y)) scrollY = measured.y
      }
    } catch {
      // Layout metrics remain a usable fallback if the page is navigating.
    }
    const width = options.fullPage === true && content !== undefined ? content.width : viewportWidth
    const height = options.fullPage === true && content !== undefined ? content.height : viewportHeight
    const scale = Math.min(1, maxDimension / Math.max(width, height))
    const params = { format }
    if (format === 'jpeg') params.quality = clamp(options.quality ?? 62, 1, 100)
    if (options.fullPage === true) {
      params.captureBeyondViewport = true
      params.clip = { x: 0, y: 0, width, height, scale }
    } else if (scale < 1) {
      params.clip = { x: scrollX, y: scrollY, width: viewportWidth, height: viewportHeight, scale }
    }
    const { data } = await this[S.kConn].send('Page.captureScreenshot', params, sessionId)
    return Buffer.from(data, 'base64')
  }

  /**
   * Read the page as an accessibility outline with interaction refs and control state.
   * @param {{ interactiveOnly?: boolean, boxes?: boolean, depth?: number, maxNodes?: number }} [options] - compactness and optional coordinates.
   * @returns {Promise<{ url: string, title: string, viewport: { width: number, height: number }, outline: string, text: string, refs: number, truncated: boolean }>}
   */
  /**
   * List same-origin child frames so snapshots can include their controls.
   * Cross-origin and out-of-process frames stay out of the snapshot.
   * @returns {Promise<Array<{ id: string, url: string, name: string }>>}
   */
  async [S.kSameOriginFrames]() {
    try {
      const { frameTree } = await this[S.kConn].send('Page.getFrameTree', {}, this[S.kSessionId])
      const output = []
      const mainOrigin = (() => {
        try { return new URL(this[S.kState].url).origin } catch { return '' }
      })()
      const visit = (entry) => {
        for (const child of entry.childFrames ?? []) {
          const frame = child.frame
          let origin = ''
          try { origin = new URL(frame.url).origin } catch { origin = '' }
          const sameOrigin = frame.url === 'about:srcdoc' || (origin !== '' && origin === mainOrigin)
          if (sameOrigin) output.push({ id: frame.id, url: frame.url, name: frame.name ?? '' })
          visit(child)
        }
      }
      visit(frameTree)
      return output
    } catch {
      return []
    }
  }
}
