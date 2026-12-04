/**
 * Downloads, fetch interception and network inspection.
 * Mirrored onto BrowserSession.prototype by lib/browser.js.
 * @module dsh-browser-cockpit/lib/session/network
 */

import * as S from './symbols.js'
import { delay, ensureDirectory, routePatternMatches } from './helpers.js'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CdpConnection } from '../cdp.js'
import { safeDownloadName, uniqueDownloadPath } from '../paths.js'

export class NetworkMethods {
  [S.kTouch]() {
    if (this[S.kIdleTimeoutMs] <= 0) return
    if (this[S.kIdleTimer] !== undefined) clearTimeout(this[S.kIdleTimer])
    this[S.kIdleTimer] = setTimeout(() => {
      this[S.kIdleTimer] = undefined
      if (this[S.kDisposed] || this[S.kDialog] !== null) return
      if (this[S.kState].phase !== 'running') return
      void this.close().catch(() => { /* the browser may already be gone */ })
    }, this[S.kIdleTimeoutMs])
    this[S.kIdleTimer].unref?.()
  }

  async [S.kConfigureDownloads](connection, contextId) {
    const configured = typeof this[S.kOptions].downloadDir === 'string' ? this[S.kOptions].downloadDir.trim() : ''
    const directory = ensureDirectory(
      configured !== ''
        ? configured
        : path.join(os.homedir(), '.dsh', 'browser-control', 'downloads'),
    )
    this[S.kDownloadPath] = directory
    try {
      await connection.send('Browser.setDownloadBehavior', {
        // allowAndName writes to the guid path, so we can rename the file to its
        // sanitized/unique final name after Chrome reports completion. Plain
        // "allow" writes suggestedFilename itself and a second same-name
        // download either overwrites it or leaves our recorded (1) path missing.
        behavior: 'allowAndName',
        downloadPath: directory,
        eventsEnabled: true,
        ...(typeof contextId === 'string' ? { browserContextId: contextId } : {}),
      })
    } catch {
      // Older Chrome builds may not support the Browser domain; downloads remain disabled.
    }
  }

  /** Move one allowAndName temp file to its sanitized, collision-free name. */
  async [S.kFinalizeDownload](entry) {
    if (this[S.kDownloadPath] === null || entry === undefined) return
    const guid = String(entry.guid ?? '')
    if (guid === '') {
      entry.state = 'failed'
      entry.error = 'download has no guid'
      return
    }
    const source = path.join(this[S.kDownloadPath], guid)
    const filename = safeDownloadName(entry.suggestedFilename, `download-${guid}`)
    const used = new Set([...this[S.kDownloads].values()]
      .filter((item) => item !== entry && typeof item.path === 'string')
      .map((item) => item.path))
    const destination = uniqueDownloadPath(this[S.kDownloadPath], filename, used)
    let moved = false
    let lastError = null
    for (let attempt = 0; attempt < 25 && !moved; attempt += 1) {
      try {
        await fsp.rename(source, destination)
        moved = true
      } catch (error) {
        lastError = error
        if (error?.code === 'EXDEV') {
          try {
            await fsp.copyFile(source, destination)
            await fsp.unlink(source).catch(() => {})
            moved = true
          } catch (copyError) {
            lastError = copyError
            break
          }
        } else if (!['EPERM', 'EBUSY', 'ENOENT', 'EACCES'].includes(error?.code)) {
          break
        } else {
          // Chrome reports downloadProgress "completed" slightly before the
          // guid file is visible/closed on some platforms. Retry for ~2s.
          await delay(80)
        }
      }
    }
    if (!moved) {
      entry.state = 'failed'
      entry.error = `download file could not be moved: ${lastError?.message ?? 'unknown error'}`
      return
    }
    entry.path = destination
    entry.state = 'completed'
    entry.endedAt = Date.now()
  }

  async [S.kEnsureFetch](connection, sessionId) {
    try {
      // Always request-stage: mocking and navigation policy both need the
      // request before Chrome commits it. Re-enabling on a page session is
      // harmless; each page session has its own Fetch state.
      await connection.send('Fetch.enable', {
        patterns: [{ urlPattern: '*', requestStage: 'Request' }],
      }, sessionId)
      if (sessionId === this[S.kSessionId]) this[S.kFetchEnabled] = true
    } catch {
      // Mocking is best-effort; a navigation still works without it.
    }
  }

  async [S.kDisableFetch]() {
    if (!this[S.kFetchEnabled]) return
    this[S.kFetchEnabled] = false
    try {
      await this[S.kConn].send('Fetch.disable', {}, this[S.kSessionId])
    } catch {
      // The page may already be gone.
    }
  }

  /**
   * Resolve the main-frame id of a page session. Page.getFrameTree normally
   * fills the cache during #initializePage, but that answer can be missing when
   * a document request arrives; probe once in that case. Only call this after
   * the paused request has been answered, otherwise probing a main-frame
   * navigation can deadlock the renderer.
   * @param {import('./cdp.js').CdpConnection} connection - live browser connection.
   * @param {string} page - CDP page session id.
   * @returns {Promise<string | null>}
   */
  async [S.kResolveMainFrameId](connection, page) {
    const known = this[S.kMainFrameIds].get(page)
    if (typeof known === 'string') return known
    try {
      const { frameTree } = await connection.send('Page.getFrameTree', {}, page)
      const id = frameTree?.frame?.id
      if (typeof id === 'string') {
        this[S.kMainFrameIds].set(page, id)
        return id
      }
    } catch {
      // The page may be closing; Page.frameNavigated remains the fallback.
    }
    return null
  }

  async [S.kHandleFetch](params, pageSession = this[S.kSessionId]) {
    const requestId = params?.requestId
    if (typeof requestId !== 'string') return
    const page = typeof pageSession === 'string' ? pageSession : this[S.kSessionId]
    const request = params.request ?? {}
    const url = typeof request.url === 'string' ? request.url : ''
    const method = typeof request.method === 'string' ? request.method.toUpperCase() : 'GET'
    // Block disallowed documents before their request goes out. Only the main
    // frame may trigger a whole-page block: an ordinary page with a third-party
    // iframe must stay usable, so its child document is only failed locally.
    // Page.frameNavigated still enforces the final URL as a second line of defense.
    if (params.resourceType === 'Document' && !this[S.kNavigationAllowed](url)) {
      const connection = this[S.kConn]
      if (connection === undefined) return
      const failLocally = () => connection.send('Fetch.failRequest', {
        requestId,
        errorReason: 'BlockedByClient',
      }, page).catch(() => { /* the page may be gone */ })
      const knownFrameId = this[S.kMainFrameIds].get(page)
      if (typeof knownFrameId === 'string') {
        const isMainDocument = params.frameId === knownFrameId
        await failLocally()
        if (isMainDocument) this[S.kBlockNavigation](this[S.kRecordForCdpSession](page), url)
        return
      }
      // The frame tree is unknown (for example Page.getFrameTree failed when the
      // page attached). Answering the paused document first is required: probing
      // Page.getFrameTree while a main-frame navigation is paused deadlocks the
      // renderer. Once the request is failed, learn the main-frame id and finish
      // the whole-page block if this request was the page itself.
      await failLocally()
      const mainFrameId = await this[S.kResolveMainFrameId](connection, page)
      if (mainFrameId !== null && params.frameId === mainFrameId) {
        this[S.kBlockNavigation](this[S.kRecordForCdpSession](page), url)
      }
      return
    }
    const record = this[S.kRecordForCdpSession](page)
    // A page that no record owns (the legacy default page) may only use the
    // active conversation's routes. Any other unknown session must be answered
    // immediately, or its navigation stays paused forever.
    const legacyActive = record === null && page === this[S.kSessionId]
    if (record === null && !legacyActive) {
      await this[S.kConn].send('Fetch.continueRequest', { requestId }, page).catch(() => { /* gone */ })
      return
    }
    const owner = record !== null ? record.sessionId : this[S.kActiveSessionId]
    const route = this[S.kSessionRoutes](owner).find((candidate) => (
      (candidate.method === null || candidate.method === method)
      && routePatternMatches(candidate.pattern, url)
    ))
    try {
      if (route === undefined) {
        await this[S.kConn].send('Fetch.continueRequest', { requestId }, page)
        return
      }
      if (route.delayMs > 0) await delay(route.delayMs)
      if (route.errorReason !== null) {
        await this[S.kConn].send('Fetch.failRequest', {
          requestId,
          errorReason: route.errorReason,
        }, page)
        return
      }
      const responseHeaders = Object.entries(route.headers).map(([name, value]) => ({ name, value: String(value) }))
      await this[S.kConn].send('Fetch.fulfillRequest', {
        requestId,
        responseCode: route.status,
        responseHeaders,
        body: Buffer.from(route.body, 'utf8').toString('base64'),
      }, page)
    } catch {
      // A route can be removed while its request is paused; never leave the page hanging.
      await this[S.kConn].send('Fetch.continueRequest', { requestId }, page).catch(() => { /* gone */ })
    }
  }
}
