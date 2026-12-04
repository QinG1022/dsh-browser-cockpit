/**
 * Routes, cookies, storage, downloads, redaction and logs.
 * Mirrored onto BrowserSession.prototype by lib/browser.js.
 * @module dsh-browser-cockpit/lib/session/data
 */

import * as S from './symbols.js'
import { clamp, delay, ensureDirectory, hostMatchesDomain, normalizeRouteHeaders, pruneScreenshots, publicNetworkEntry, redactHeaders, screenshotPath } from './helpers.js'
import { existsSync, realpathSync } from 'node:fs'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CdpError } from '../cdp.js'
import { assertInsideRoots } from '../paths.js'

export class DataMethods {
  /**
   * Add a network route served from the plugin instead of the network.
   * @param {{ urlPattern?: string, method?: string, status?: number, headers?: object, body?: string|object, contentType?: string, delayMs?: number, errorReason?: string }} [options] - the response.
   * @returns {Promise<object>} the stored route summary.
   */
  async addRoute(options = {}) {
    await this.ensureStarted()
    this[S.kAssertNoDialog]()
    const pattern = typeof options.urlPattern === 'string' && options.urlPattern !== '' ? options.urlPattern : '*'
    const method = typeof options.method === 'string' && options.method !== '' ? options.method.toUpperCase() : null
    const headers = normalizeRouteHeaders(options.headers, options.contentType, options.body)
    const body = typeof options.body === 'string'
      ? options.body
      : options.body === undefined || options.body === null
        ? ''
        : JSON.stringify(options.body)
    const route = {
      id: `route-${++this[S.kRouteSeq]}`,
      sessionId: this[S.kActiveSessionId],
      pattern,
      method,
      status: clamp(options.status ?? 200, 100, 599),
      headers,
      body,
      delayMs: clamp(options.delayMs ?? 0, 0, 30000),
      errorReason: typeof options.errorReason === 'string' && options.errorReason !== '' ? options.errorReason : null,
      createdAt: Date.now(),
    }
    this[S.kRoutes].set(route.id, route)
    await this[S.kEnsureFetch](this[S.kConn], this[S.kSessionId])
    return this[S.kDescribeRoute](route)
  }

  /** List the active conversation's network routes, oldest first. */
  listRoutes() {
    return this[S.kSessionRoutes](this[S.kActiveSessionId]).map((route) => this[S.kDescribeRoute](route))
  }

  /**
   * Remove one route or all routes.
   * @param {string} [id] - route id; omit or pass `all` to clear every route.
   * @returns {Promise<{ removed: number }>}
   */
  async removeRoute(id) {
    await this.ensureStarted()
    const owner = this[S.kActiveSessionId]
    let removed = 0
    if (id === undefined || id === 'all') {
      const routes = this[S.kSessionRoutes](owner)
      for (const route of routes) this[S.kRoutes].delete(route.id)
      removed = routes.length
    } else {
      const route = this[S.kRoutes].get(id)
      if (route !== undefined && (route.sessionId ?? null) === (owner ?? null)) {
        this[S.kRoutes].delete(id)
        removed = 1
      }
    }
    // Keep Fetch enabled: it is also the pre-request navigation guard. Disabling
    // it here would silently reopen the OI-17 escape until the next page attach.
    return { removed }
  }

  /**
   * Read cookies for the current page or a list of URLs.
   * @param {{ urls?: string[] }} [options] - URLs to query; defaults to the current page.
   * @returns {Promise<Array<object>>} cookies.
   */
  async listCookies(options = {}) {
    await this.ensureStarted()
    const cookies = await this[S.kRawCookies](options)
    return cookies.map((cookie) => ({
      name: cookie.name,
      value: this[S.kRedactText](cookie.value),
      domain: cookie.domain,
      path: cookie.path,
      expires: cookie.expires,
      httpOnly: cookie.httpOnly === true,
      secure: cookie.secure === true,
      sameSite: cookie.sameSite ?? '',
      session: cookie.session === true,
    }))
  }

  /**
   * Read cookies without redaction, for a local storage-state file.
   * @param {{ urls?: string[] }} [options] - URLs to query; defaults to the current page.
   * @returns {Promise<Array<object>>}
   */
  async [S.kRawCookies](options = {}) {
    const urls = Array.isArray(options.urls) && options.urls.length > 0
      ? options.urls.filter((url) => typeof url === 'string' && /^https?:/u.test(url))
      : (/^https?:/u.test(this[S.kState].url) ? [this[S.kState].url] : [])
    // Never fall back to Network.getAllCookies here: it returns cookies from
    // every browser context, which would defeat per-conversation isolation.
    // A non-http page (about:blank, file://, data:) has no cookie scope to read.
    if (urls.length === 0) return []
    const { cookies = [] } = await this[S.kConn].send('Network.getCookies', { urls }, this[S.kSessionId])
    return cookies
  }

  /**
   * Set one cookie through the network domain.
   * @param {{ name: string, value: string, url?: string, domain?: string, path?: string, httpOnly?: boolean, secure?: boolean, sameSite?: string, expires?: number }} cookie - the cookie.
   * @returns {Promise<{ ok: boolean }>}
   */
  async setCookie(cookie = {}) {
    await this.ensureStarted()
    if (typeof cookie.name !== 'string' || cookie.name === '') throw new CdpError('setCookie needs a cookie name')
    if (typeof cookie.value !== 'string') throw new CdpError('setCookie needs a cookie value string')
    const { success } = await this[S.kConn].send('Network.setCookie', {
      name: cookie.name,
      value: cookie.value,
      ...(typeof cookie.url === 'string' && cookie.url !== '' ? { url: cookie.url } : { url: this[S.kState].url }),
      ...(typeof cookie.domain === 'string' ? { domain: cookie.domain } : {}),
      ...(typeof cookie.path === 'string' ? { path: cookie.path } : {}),
      ...(cookie.httpOnly !== undefined ? { httpOnly: cookie.httpOnly === true } : {}),
      ...(cookie.secure !== undefined ? { secure: cookie.secure === true } : {}),
      ...(typeof cookie.sameSite === 'string' ? { sameSite: cookie.sameSite } : {}),
      ...(Number.isFinite(cookie.expires) ? { expires: cookie.expires } : {}),
    }, this[S.kSessionId])
    return { ok: success === true }
  }

  /**
   * Delete one cookie or clear all cookies.
   * @param {{ name?: string, url?: string, domain?: string, path?: string, all?: boolean }} [options] - which cookies.
   * @returns {Promise<{ cleared: boolean }>}
   */
  async deleteCookie(options = {}) {
    await this.ensureStarted()
    if (options.all === true) {
      await this[S.kConn].send('Network.clearBrowserCookies', {}, this[S.kSessionId])
      return { cleared: true }
    }
    if (typeof options.name !== 'string' || options.name === '') throw new CdpError('deleteCookie needs a name or all: true')
    const hasDomain = typeof options.domain === 'string' && options.domain !== ''
    await this[S.kConn].send('Network.deleteCookies', {
      name: options.name,
      ...(typeof options.url === 'string' && options.url !== ''
        ? { url: options.url }
        : (hasDomain ? {} : { url: this[S.kState].url })),
      ...(hasDomain ? { domain: options.domain } : {}),
      ...(typeof options.path === 'string' ? { path: options.path } : {}),
    }, this[S.kSessionId])
    return { cleared: true }
  }

  /**
   * Read or change localStorage/sessionStorage.
   * @param {'list'|'get'|'set'|'remove'|'clear'} [action] - the operation.
   * @param {{ type?: 'local'|'session', key?: string, value?: string }} [options] - storage details.
   * @returns {Promise<object>}
   */
  async storage(action = 'list', options = {}) {
    await this.ensureStarted()
    this[S.kAssertNoDialog]()
    const type = options.type === 'session' ? 'sessionStorage' : 'localStorage'
    if (action === 'clear') {
      await this[S.kConn].send('Runtime.evaluate', { expression: `${type}.clear()` }, this[S.kSessionId])
      return { type, cleared: true }
    }
    if (action === 'set') {
      if (typeof options.key !== 'string' || options.key === '') throw new CdpError('storage set needs a key')
      const value = String(options.value ?? '')
      await this[S.kConn].send('Runtime.evaluate', {
        expression: `${type}.setItem(${JSON.stringify(options.key)}, ${JSON.stringify(value)})`,
      }, this[S.kSessionId])
      return { type, key: options.key, value: this[S.kRedactText](value) }
    }
    if (action === 'remove') {
      if (typeof options.key !== 'string' || options.key === '') throw new CdpError('storage remove needs a key')
      await this[S.kConn].send('Runtime.evaluate', {
        expression: `${type}.removeItem(${JSON.stringify(options.key)})`,
      }, this[S.kSessionId])
      return { type, key: options.key, removed: true }
    }
    if (action === 'get') {
      if (typeof options.key !== 'string' || options.key === '') throw new CdpError('storage get needs a key')
      const { result } = await this[S.kConn].send('Runtime.evaluate', {
        expression: `${type}.getItem(${JSON.stringify(options.key)})`,
        returnByValue: true,
      }, this[S.kSessionId])
      return { type, key: options.key, value: this[S.kRedactText](String(result?.value ?? '')) }
    }
    const { result } = await this[S.kConn].send('Runtime.evaluate', {
      expression: `(() => { const store = ${type}; const out = []; for (let i = 0; i < store.length && out.length < 200; i += 1) { const key = store.key(i); out.push({ key, value: store.getItem(key) }); } return out; })()`,
      returnByValue: true,
    }, this[S.kSessionId])
    const entries = Array.isArray(result?.value) ? result.value : []
    return {
      type,
      entries: entries.map((entry) => ({ key: String(entry.key), value: this[S.kRedactText](String(entry.value ?? '')) })),
    }
  }

  /**
   * Export cookies and current-origin localStorage to a local JSON file.
   * The file is private to the user and never returned through the tool.
   * @param {{ path?: string, urls?: string[] }} [options] - output path and cookie URLs.
   * @returns {Promise<{ path: string, cookies: number, origins: number }>}
   */
  async exportStorageState(options = {}) {
    await this.ensureStarted()
    // Scope to this conversation's current page (or the caller's URLs). Using
    // getAllCookies here would export cookies from every isolated context.
    const cookies = await this[S.kRawCookies]({ urls: options.urls })
    const origin = this[S.kCurrentOrigin]()
    const local = origin === null ? [] : await this[S.kReadLocalStorage]()
    const state = {
      version: 1,
      exportedAt: new Date().toISOString(),
      url: this[S.kState].url,
      cookies,
      origins: origin === null || local.length === 0 ? [] : [{ origin, localStorage: local }],
    }
    const target = typeof options.path === 'string' && options.path !== ''
      ? path.resolve(options.path)
      : path.join(this[S.kStorageStateDir], `state-${Date.now()}.json`)
    assertInsideRoots(target, this[S.kStorageStateRoots], 'storage state path')
    await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
    await fsp.writeFile(target, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 })
    return { path: target, cookies: cookies.length, origins: state.origins.length }
  }

  /**
   * Import cookies and current-origin localStorage from a local JSON file.
   * @param {{ path: string, clear?: boolean }} options - input path and whether to replace existing state.
   * @returns {Promise<{ path: string, cookies: number, localKeys: number, origin: string | null }>}
   */
  async importStorageState(options = {}) {
    if (typeof options.path !== 'string' || options.path === '') {
      throw new CdpError('importStorageState needs a path to a storage-state JSON file')
    }
    await this.ensureStarted()
    const target = path.resolve(options.path)
    if (!existsSync(target)) throw new CdpError(`storage state file does not exist: ${target}`)
    assertInsideRoots(realpathSync.native(target), this[S.kStorageStateRoots], 'storage state path')
    let parsed
    try {
      parsed = JSON.parse(await fsp.readFile(target, 'utf8'))
    } catch (error) {
      throw new CdpError(`could not read storage state ${target}: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.cookies)) {
      throw new CdpError(`storage state ${target} is not a valid { cookies, origins } file`)
    }
    if (options.clear === true) await this[S.kConn].send('Network.clearBrowserCookies', {}, this[S.kSessionId])
    let imported = 0
    for (const cookie of parsed.cookies) {
      if (cookie === null || typeof cookie !== 'object' || typeof cookie.name !== 'string') continue
      const result = await this[S.kConn].send('Network.setCookie', {
        name: cookie.name,
        value: String(cookie.value ?? ''),
        ...(typeof cookie.domain === 'string' && cookie.domain !== ''
          ? { domain: cookie.domain, path: typeof cookie.path === 'string' ? cookie.path : '/' }
          : { url: this[S.kState].url }),
        ...(cookie.httpOnly === true ? { httpOnly: true } : {}),
        ...(cookie.secure === true ? { secure: true } : {}),
        ...(typeof cookie.sameSite === 'string' && cookie.sameSite !== '' ? { sameSite: cookie.sameSite } : {}),
        ...(Number.isFinite(cookie.expires) && cookie.expires > 0 ? { expires: cookie.expires } : {}),
      }, this[S.kSessionId])
      if (result.success === true) imported += 1
    }
    const origin = this[S.kCurrentOrigin]()
    const entry = origin === null || !Array.isArray(parsed.origins)
      ? null
      : parsed.origins.find((item) => item?.origin === origin && Array.isArray(item.localStorage)) ?? null
    let localKeys = 0
    if (entry !== null) {
      if (options.clear === true) {
        await this[S.kConn].send('Runtime.evaluate', { expression: 'localStorage.clear()' }, this[S.kSessionId])
      }
      for (const item of entry.localStorage) {
        if (item === null || typeof item !== 'object' || typeof item.key !== 'string') continue
        await this[S.kConn].send('Runtime.evaluate', {
          expression: `localStorage.setItem(${JSON.stringify(item.key)}, ${JSON.stringify(String(item.value ?? ''))})`,
        }, this[S.kSessionId])
        localKeys += 1
      }
    }
    return { path: target, cookies: imported, localKeys, origin }
  }

  [S.kCurrentOrigin]() {
    try {
      const url = new URL(this[S.kState].url)
      return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null
    } catch {
      return null
    }
  }

  async [S.kReadLocalStorage]() {
    const { result } = await this[S.kConn].send('Runtime.evaluate', {
      expression: '(() => { const out = []; for (let i = 0; i < localStorage.length && out.length < 500; i += 1) { const key = localStorage.key(i); out.push({ key, value: localStorage.getItem(key) }); } return out; })()',
      returnByValue: true,
    }, this[S.kSessionId])
    return Array.isArray(result?.value) ? result.value : []
  }

  /** List downloads observed since the browser started. */
  listDownloads() {
    return [...this[S.kDownloads].values()]
      .sort((a, b) => b.startedAt - a.startedAt)
      .map((entry) => ({ ...entry }))
  }

  /**
   * Wait for one download to finish, or for the next finished download.
   * @param {{ guid?: string, timeoutMs?: number }} [options] - which download and how long.
   * @returns {Promise<object>} the download record.
   */
  async waitForDownload(options = {}) {
    await this.ensureStarted()
    const timeoutMs = clamp(options.timeoutMs ?? 30000, 1000, 120000)
    const guid = typeof options.guid === 'string' && options.guid !== '' ? options.guid : null
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const entry = guid === null
        ? [...this[S.kDownloads].values()].reverse().find((item) => ['completed', 'canceled', 'failed'].includes(item.state))
        : this[S.kDownloads].get(guid)
      if (entry !== undefined && ['completed', 'canceled', 'failed'].includes(entry.state)) return { ...entry }
      if (Date.now() >= deadline) {
        throw new CdpError(`timed out after ${timeoutMs}ms waiting for a download`);
      }
      await delay(150)
    }
  }

  /**
   * Replace configured secrets in free text; used by console/network output.
   * @param {string} text - the text to scrub.
   * @returns {string} scrubbed text.
   */
  redact(text) {
    return this[S.kRedactText](text)
  }

  /**
   * Register a value that must never appear in tool output (for example the
   * Harness sign-in token). Short values are ignored to avoid redacting
   * ordinary identifiers.
   * @param {unknown} value - value to scrub from tool results and activity.
   * @returns {void}
   */
  addRedaction(value) {
    const text = typeof value === 'string' ? value.trim() : ''
    if (text.length >= 8) this[S.kRedactions].add(text)
  }

  /**
   * Resolve a configured secret for typing, enforcing its domain allowlist.
   * @param {string} name - configured secret name.
   * @returns {string} the raw value.
   */
  secretValue(name) {
    const label = typeof name === 'string' ? name.trim() : ''
    const secret = this[S.kSecrets].find((item) => item.name === label)
    if (secret === undefined) throw new CdpError(`unknown secret "${label}"; configure it in the browser-cockpit secrets option`)
    if (secret.domains.length > 0) {
      let host = ''
      try {
        host = new URL(this[S.kState].url).hostname.toLowerCase()
      } catch {
        host = ''
      }
      if (host === '' || !secret.domains.some((domain) => hostMatchesDomain(host, domain))) {
        throw new CdpError(`secret "${label}" is not allowed on ${host === '' ? 'the current page' : host}`)
      }
    }
    return secret.value
  }

  [S.kDescribeRoute](route) {
    return {
      id: route.id,
      sessionId: route.sessionId ?? null,
      urlPattern: route.pattern,
      method: route.method,
      status: route.status,
      headers: { ...route.headers },
      bodyBytes: Buffer.byteLength(route.body),
      delayMs: route.delayMs,
      errorReason: route.errorReason,
    }
  }

  [S.kRedactText](value) {
    let text = String(value ?? '')
    const values = [
      ...this[S.kRedactions],
      ...this[S.kSecrets].map((secret) => secret.value),
    ].filter((item) => item !== '').sort((left, right) => right.length - left.length)
    for (const item of values) {
      if (!text.includes(item)) continue
      text = text.split(item).join('[redacted]')
    }
    return text
  }

  /**
   * Read recent console messages, page errors, and failed requests.
   * @param {{ limit?: number }} [options] - bounded tail size.
   * @returns {{ entries: Array<{ level: string, text: string, url: string, seq: number }>, total: number, errorCount: number }}
   */
  readConsole(options = {}) {
    const limit = clamp(options.limit ?? 40, 1, 200)
    return {
      entries: this[S.kConsole].slice(-limit).map((entry) => ({ ...entry })),
      total: this[S.kConsole].length,
      errorCount: this[S.kConsole].filter((entry) => entry.level === 'error').length,
    }
  }

  /**
   * List requests observed on the current page, newest first.
   * @param {{ limit?: number, url?: string, method?: string, status?: number, type?: string, failedOnly?: boolean }} [options] - filters.
   * @returns {{ total: number, matched: number, entries: Array<object> }}
   */
  readNetwork(options = {}) {
    const limit = clamp(options.limit ?? 50, 1, 200)
    const url = typeof options.url === 'string' && options.url !== '' ? options.url.toLowerCase() : undefined
    const method = typeof options.method === 'string' && options.method !== '' ? options.method.toUpperCase() : undefined
    const type = typeof options.type === 'string' && options.type !== '' ? options.type.toLowerCase() : undefined
    const status = Number.isFinite(options.status) ? Number(options.status) : undefined
    const matched = [...this[S.kNetwork].values()].reverse().filter((entry) => {
      if (url !== undefined && !entry.url.toLowerCase().includes(url)) return false
      if (method !== undefined && entry.method.toUpperCase() !== method) return false
      if (type !== undefined && entry.resourceType.toLowerCase() !== type) return false
      if (status !== undefined && entry.status !== status) return false
      if (options.failedOnly === true && entry.failed !== true) return false
      return true
    })
    return {
      total: this[S.kNetwork].size,
      matched: matched.length,
      entries: matched.slice(0, limit).map((entry) => ({
        ...publicNetworkEntry(entry),
        url: this[S.kRedactText](entry.url),
      })),
    }
  }

  /**
   * Read one request with redacted headers and, optionally, its response body.
   * @param {string} requestId - full id or a unique suffix from `readNetwork`.
   * @param {{ includeBody?: boolean, bodyLimit?: number }} [options] - body controls.
   * @returns {Promise<object>}
   */
  async networkDetail(requestId, options = {}) {
    await this.ensureStarted()
    const entry = this[S.kFindNetworkRequest](requestId)
    const bodyLimit = clamp(options.bodyLimit ?? 4096, 256, 32000)
    const detail = {
      ...publicNetworkEntry(entry),
      requestHeaders: redactHeaders(entry.requestHeaders),
      responseHeaders: redactHeaders(entry.responseHeaders),
    }
    if (options.includeBody === true) {
      detail.body = await this[S.kReadResponseBody](entry.requestId, bodyLimit)
    }
    return detail
  }

  /** Find one request by full id or unique suffix. */
  [S.kFindNetworkRequest](requestId) {
    const key = String(requestId ?? '').trim()
    if (key === '') throw new CdpError('browser_network detail needs a requestId from action list')
    const direct = this[S.kNetwork].get(key)
    if (direct !== undefined) return direct
    const matches = [...this[S.kNetwork].values()].filter((entry) => entry.requestId.endsWith(key))
    if (matches.length === 1) return matches[0]
    if (matches.length === 0) throw new CdpError(`no request matches "${key}"; call browser_network action list`)
    throw new CdpError(`"${key}" matches ${matches.length} requests; use a longer requestId`)
  }

  async [S.kReadResponseBody](requestId, limit) {
    try {
      const { body, base64Encoded } = await this[S.kConn].send('Network.getResponseBody', { requestId }, this[S.kSessionId])
      const buffer = Buffer.from(body, base64Encoded === true ? 'base64' : 'utf8')
      const text = buffer.toString('utf8')
      return {
        text: this[S.kRedactText](text.slice(0, limit)),
        bytes: buffer.length,
        truncated: text.length > limit,
        base64Encoded: base64Encoded === true,
      }
    } catch (error) {
      return { unavailable: true, error: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * Keep one screenshot as a file the human or `present` can open.
   * @param {Buffer} buffer - PNG bytes.
   * @returns {Promise<string | null>} absolute path, or null when writing failed.
   */
  async saveScreenshot(buffer) {
    try {
      const directory = ensureDirectory(path.join(os.tmpdir(), 'dsh-browser-control'))
      const file = screenshotPath(directory)
      await fsp.writeFile(file, buffer)
      await pruneScreenshots(directory)
      return file
    } catch {
      return null
    }
  }

  /** Close the browser, keeping the session reusable for a later launch. */
  async close() {
    if (this[S.kDisposed]) return
    await this[S.kTeardown]()
  }
}
