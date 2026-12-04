/**
 * CDP event routing and console caches.
 * Mirrored onto BrowserSession.prototype by lib/browser.js.
 * @module dsh-browser-cockpit/lib/session/events
 */

import * as S from './symbols.js'
import { cleanText, formatStack, serializeRemote } from './helpers.js'
import path from 'node:path'
import { CdpConnection } from '../cdp.js'

export class EventMethods {
  /**
   * Acknowledge at most one screencast frame per 80ms per page. Chrome sends
   * a new frame only after an ack, so this caps the stream at roughly 12 fps
   * instead of letting a static page flood us at ~700 fps.
   * @param {CdpConnection} connection - browser connection.
   * @param {string} sessionId - page session.
   * @param {string} frameSessionId - id of the frame to acknowledge.
   * @returns {void}
   */
  [S.kScheduleScreencastAck](connection, sessionId, frameSessionId) {
    if (this[S.kScreencastAckTimers].has(sessionId)) return
    const timer = setTimeout(() => {
      this[S.kScreencastAckTimers].delete(sessionId)
      connection.send('Page.screencastFrameAck', { sessionId: frameSessionId }, sessionId).catch(() => {})
    }, 80)
    timer.unref?.()
    this[S.kScreencastAckTimers].set(sessionId, timer)
  }

  [S.kHandleEvent](method, params, sessionId) {
    const record = this[S.kRecordForCdpSession](sessionId)
    if (method === 'Page.screencastFrame') {
      const connection = this[S.kConn]
      if (connection !== undefined && sessionId !== undefined && params.sessionId !== undefined) {
        this[S.kScheduleScreencastAck](connection, sessionId, params.sessionId)
      }
      if (typeof params.data === 'string') {
        const buffer = Buffer.from(params.data, 'base64')
        const metadata = params.metadata ?? {}
        if (record !== null) {
          record.frame = buffer
          record.frameAt = Date.now()
          record.lastActivityAt = record.frameAt
          for (const listener of record.screencast.listeners) {
            Promise.resolve().then(() => listener(buffer, metadata)).catch(() => {})
          }
        }
        if (sessionId === this[S.kSessionId] && this[S.kScreencastRefs] > 0) {
          this[S.kScreencastFrame] = buffer
          this[S.kScreencastAt] = Date.now()
          this[S.kScreencastMetadata] = metadata
          for (const listener of this[S.kScreencastListeners]) {
            Promise.resolve().then(() => listener(buffer, this[S.kScreencastMetadata])).catch(() => {})
          }
        }
      }
      return
    }
    if (method === 'Page.frameNavigated') {
      const frame = params?.frame
      if (frame !== undefined) {
        const isMainFrame = typeof frame.parentId !== 'string'
        const frameUrl = typeof frame.url === 'string' ? frame.url : record?.url
        if (isMainFrame && sessionId !== undefined) this[S.kMainFrameIds].set(sessionId, frame.id)
        // Legacy pages used by direct BrowserSession callers have no context
        // record yet; enforce the same policy for the active page session.
        if (isMainFrame && record === null && sessionId !== undefined && sessionId === this[S.kSessionId]) {
          if (!this[S.kNavigationAllowed](frameUrl)) {
            this[S.kBlockNavigation](null, frameUrl)
            return
          }
        }
        if (record !== null && isMainFrame) {
          if (!this[S.kNavigationAllowed](frameUrl)) {
            this[S.kBlockNavigation](record, frameUrl)
            return
          }
          record.url = frameUrl
          record.lastActivityAt = Date.now()
          // A new main document starts a new error budget. Child-frame
          // navigation must not overwrite the tab URL or clear page errors.
          if (!String(record.error ?? '').startsWith('navigation blocked:')) record.error = null
          record.console.length = 0
          if (record.sessionId === this[S.kActiveSessionId]) this[S.kConsole] = record.console
        }
      }
    }
    if (record !== null && method === 'Page.loadEventFired') {
      record.phase = 'running'
      record.lastActivityAt = Date.now()
    }
    if (record !== null && method === 'Inspector.targetCrashed') {
      record.phase = 'crashed'
      record.error = 'the page crashed'
      record.lastActivityAt = Date.now()
    }
    // Console history is per conversation. Capture it for background pages
    // too; the old guard returned before this and made inactive cards show 0.
    if (record !== null && (method === 'Runtime.consoleAPICalled' || method === 'Runtime.exceptionThrown' || method === 'Log.entryAdded')) {
      this[S.kPushRecordConsole](record, method, params)
      return
    }
    // Dialog and Fetch events must reach their owning conversation even while
    // another conversation is active: a background page with a waiting dialog
    // would stay frozen, and a paused Fetch request would hang the page.
    if (method === 'Page.javascriptDialogOpening') {
      this[S.kHandleDialogOpening](record, params, sessionId)
      return
    }
    if (method === 'Page.javascriptDialogClosed') {
      this[S.kHandleDialogClosed](record, sessionId)
      return
    }
    if (method === 'Fetch.requestPaused') {
      void this[S.kHandleFetch](params, sessionId)
      return
    }
    if (sessionId !== undefined && sessionId !== this[S.kSessionId]) return
    switch (method) {
      case 'Runtime.consoleAPICalled': {
        const text = (params.args ?? []).map(serializeRemote).join(' ').slice(0, 2000)
        const level = params.type === 'error' ? 'error' : params.type === 'warning' ? 'warn' : 'log'
        const frame = params.stackTrace?.callFrames?.[0]
        this[S.kPushConsole](level, text, frame?.url, {
          line: frame === undefined ? null : (frame.lineNumber ?? 0) + 1,
          column: frame === undefined ? null : (frame.columnNumber ?? 0) + 1,
          stack: formatStack(params.stackTrace),
        })
        break
      }
      case 'Runtime.exceptionThrown': {
        const details = params.exceptionDetails ?? {}
        const description = details.exception?.description ?? details.text ?? 'uncaught exception'
        this[S.kPushConsole]('error', String(description).slice(0, 2000), details.url, {
          line: Number.isInteger(details.lineNumber) ? details.lineNumber + 1 : null,
          column: Number.isInteger(details.columnNumber) ? details.columnNumber + 1 : null,
          stack: formatStack(details.stackTrace),
        })
        break
      }
      case 'Log.entryAdded': {
        const entry = params.entry ?? {}
        const level = entry.level === 'error' ? 'error' : entry.level === 'warning' ? 'warn' : 'log'
        this[S.kPushConsole](level, String(entry.text ?? '').slice(0, 2000), entry.url, {
          line: Number.isInteger(entry.lineNumber) ? entry.lineNumber + 1 : null,
          column: null,
          stack: formatStack(entry.stackTrace),
        })
        break
      }
      case 'Network.requestWillBeSent': {
        const requestId = params.requestId
        const request = params.request ?? {}
        const redirect = params.redirectResponse
        const previous = this[S.kNetwork].get(requestId)
        if (previous === undefined) {
          this[S.kNetwork].set(requestId, {
            requestId,
            url: typeof request.url === 'string' ? request.url : '',
            method: typeof request.method === 'string' ? request.method : 'GET',
            resourceType: typeof params.type === 'string' ? params.type : '',
            startedAt: Date.now(),
            endedAt: null,
            status: redirect?.status ?? null,
            statusText: redirect?.statusText ?? '',
            mimeType: redirect?.mimeType ?? '',
            encodedDataLength: redirect?.encodedDataLength ?? null,
            requestHeaders: request.headers ?? {},
            responseHeaders: redirect?.headers ?? {},
            failed: false,
            errorText: '',
            fromCache: redirect?.fromDiskCache === true || redirect?.fromMemoryCache === true,
          })
          if (this[S.kNetwork].size > 300) {
            const oldest = this[S.kNetwork].keys().next().value
            if (oldest !== undefined) this[S.kNetwork].delete(oldest)
          }
        } else {
          previous.url = typeof request.url === 'string' ? request.url : previous.url
          previous.method = typeof request.method === 'string' ? request.method : previous.method
          previous.resourceType = typeof params.type === 'string' ? params.type : previous.resourceType
          if (redirect !== undefined) {
            previous.status = redirect.status ?? previous.status
            previous.statusText = redirect.statusText ?? previous.statusText
            previous.mimeType = redirect.mimeType ?? previous.mimeType
            previous.encodedDataLength = redirect.encodedDataLength ?? previous.encodedDataLength
            previous.responseHeaders = redirect.headers ?? previous.responseHeaders
          }
        }
        if (params.type !== 'WebSocket' && params.type !== 'EventSource') {
          this[S.kRequests].set(requestId, request.url ?? '')
          this[S.kNetworkActivityAt] = Date.now()
        }
        break
      }
      case 'Network.responseReceived': {
        this[S.kNetworkActivityAt] = Date.now()
        const response = params.response ?? {}
        const entry = this[S.kNetwork].get(params.requestId)
        if (entry !== undefined) {
          entry.status = response.status ?? entry.status
          entry.statusText = response.statusText ?? entry.statusText
          entry.mimeType = response.mimeType ?? entry.mimeType
          entry.responseHeaders = response.headers ?? entry.responseHeaders
          entry.resourceType = typeof params.type === 'string' ? params.type : entry.resourceType
          entry.fromCache = response.fromDiskCache === true || response.fromMemoryCache === true
        }
        const status = response.status ?? 0
        if (status >= 400) this[S.kPushConsole]('warn', `HTTP ${status} ${response.url ?? ''}`, response.url)
        break
      }
      case 'Network.loadingFinished': {
        this[S.kRequests].delete(params.requestId)
        const entry = this[S.kNetwork].get(params.requestId)
        if (entry !== undefined) {
          entry.endedAt = Date.now()
          entry.encodedDataLength = params.encodedDataLength ?? entry.encodedDataLength
        }
        this[S.kNetworkActivityAt] = Date.now()
        break
      }
      case 'Network.loadingFailed': {
        const url = this[S.kRequests].get(params.requestId) ?? ''
        const entry = this[S.kNetwork].get(params.requestId)
        if (entry !== undefined) {
          entry.failed = true
          entry.errorText = params.errorText ?? 'unknown error'
          entry.endedAt = Date.now()
        }
        if (params.canceled !== true && params.errorText !== 'net::ERR_ABORTED') {
          this[S.kPushConsole]('error', `request failed: ${params.errorText ?? 'unknown error'} ${url}`, url)
        }
        this[S.kRequests].delete(params.requestId)
        this[S.kNetworkActivityAt] = Date.now()
        break
      }
      case 'Page.frameNavigated': {
        if (params.frame?.parentId === undefined) {
          this[S.kState].url = params.frame?.url ?? this[S.kState].url
          this[S.kNetworkActivityAt] = Date.now()
          this[S.kRefs].clear()
        }
        break
      }
      case 'Inspector.targetCrashed':
        this[S.kCrashed] = true
        this[S.kPushConsole]('error', 'the page crashed; the next browser call will open a fresh page', undefined)
        break
      case 'Browser.downloadWillBegin': {
        const guid = String(params.guid ?? '')
        if (guid === '') break
        this[S.kDownloads].set(guid, {
          guid,
          url: String(params.url ?? ''),
          suggestedFilename: String(params.suggestedFilename ?? ''),
          startedAt: Date.now(),
          endedAt: null,
          receivedBytes: 0,
          totalBytes: null,
          state: 'inProgress',
          path: null,
        })
        if (this[S.kDownloads].size > 50) {
          const oldest = this[S.kDownloads].keys().next().value
          if (oldest !== undefined) this[S.kDownloads].delete(oldest)
        }
        break
      }
      case 'Browser.downloadProgress': {
        const entry = this[S.kDownloads].get(String(params.guid ?? ''))
        if (entry !== undefined) {
          entry.receivedBytes = Number(params.receivedBytes ?? entry.receivedBytes)
          entry.totalBytes = Number.isFinite(params.totalBytes) ? Number(params.totalBytes) : entry.totalBytes
          const nextState = String(params.state ?? entry.state)
          if (nextState === 'completed') {
            // Chrome finished writing the guid-named file; move it to the name
            // reported by browser_download. waitForDownload waits for this step.
            entry.state = 'finalizing'
            void this[S.kFinalizeDownload](entry)
          } else {
            entry.state = nextState
            if (nextState !== 'inProgress') entry.endedAt = Date.now()
          }
        }
        break
      }
      default:
        break
    }
  }

  [S.kPushRecordConsole](record, method, params) {
    if (method === 'Runtime.consoleAPICalled') {
      const text = (params.args ?? []).map(serializeRemote).join(' ').slice(0, 2000)
      const level = params.type === 'error' ? 'error' : params.type === 'warning' ? 'warn' : 'log'
      const frame = params.stackTrace?.callFrames?.[0]
      this[S.kPushConsole](level, text, frame?.url, {
        line: frame === undefined ? null : (frame.lineNumber ?? 0) + 1,
        column: frame === undefined ? null : (frame.columnNumber ?? 0) + 1,
        stack: formatStack(params.stackTrace),
      }, record.console, record.sessionId)
      return
    }
    if (method === 'Runtime.exceptionThrown') {
      const details = params.exceptionDetails ?? {}
      const description = details.exception?.description ?? details.text ?? 'uncaught exception'
      this[S.kPushConsole]('error', String(description).slice(0, 2000), details.url, {
        line: Number.isInteger(details.lineNumber) ? details.lineNumber + 1 : null,
        column: Number.isInteger(details.columnNumber) ? details.columnNumber + 1 : null,
        stack: formatStack(details.stackTrace),
      }, record.console, record.sessionId)
      return
    }
    const entry = params.entry ?? {}
    const level = entry.level === 'error' ? 'error' : entry.level === 'warning' ? 'warn' : 'log'
    this[S.kPushConsole](level, String(entry.text ?? '').slice(0, 2000), entry.url, {
      line: Number.isInteger(entry.lineNumber) ? entry.lineNumber + 1 : null,
      column: null,
      stack: formatStack(entry.stackTrace),
    }, record.console, record.sessionId)
  }

  [S.kPushConsole](level, text, url, source = {}, target = null, owner = '') {
    const value = this[S.kRedactText](cleanText(text))
    if (value === '') return
    const entries = Array.isArray(target) ? target : this[S.kConsole]
    const now = Date.now()
    const line = Number.isInteger(source.line) ? source.line : null
    const column = Number.isInteger(source.column) ? source.column : null
    const key = `${owner}\u0000${level}\u0000${url ?? ''}\u0000${line}\u0000${column}\u0000${value}`
    const seenAt = this[S.kConsoleKeys].get(key)
    if (seenAt !== undefined && now - seenAt < 2000) {
      this[S.kConsoleKeys].set(key, now)
      return
    }
    this[S.kConsoleKeys].set(key, now)
    for (const [entryKey, at] of this[S.kConsoleKeys]) {
      if (now - at > 5000) this[S.kConsoleKeys].delete(entryKey)
    }
    entries.push({
      seq: ++this[S.kSeq],
      level,
      text: value,
      url: url ?? '',
      at: Date.now(),
      line: Number.isInteger(source.line) ? source.line : null,
      column: Number.isInteger(source.column) ? source.column : null,
      stack: typeof source.stack === 'string' && source.stack !== '' ? source.stack : '',
    })
    if (entries.length > 400) entries.splice(0, entries.length - 400)
  }
}
