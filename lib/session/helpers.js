/**
 * Pure helpers, constants and process utilities used by BrowserSession.
 *
 * They were split out of lib/browser.js so the behaviour modules can share
 * parsing, formatting and screenshot bookkeeping without a cycle.
 * @module dsh-browser-cockpit/lib/session/helpers
 */

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CdpError } from '../cdp.js'

const DEFAULT_WIDTH = 1440
const DEFAULT_HEIGHT = 900
const MAX_SHOT_FILES = 40
const AX_LINE_LIMIT = 700
const MAX_TOOL_DIMENSION = 1600
const WAIT_POLL_MS = 120
const NETWORK_IDLE_MS = 500

const clamp = (value, min, max) => Math.min(max, Math.max(min, Math.round(value)))

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function cleanText(value) {
  return String(value ?? '').replace(/\s+/gu, ' ').trim()
}

function truncate(value, max) {
  const text = String(value)
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

function serializeRemote(remote) {
  if (remote === undefined || remote === null) return ''
  if (remote.type === 'string') return String(remote.value ?? '')
  if (remote.value !== undefined) return typeof remote.value === 'string' ? remote.value : JSON.stringify(remote.value)
  if (remote.unserializableValue !== undefined) return String(remote.unserializableValue)
  if (remote.description !== undefined) return String(remote.description)
  return String(remote.type ?? '')
}

/**
 * Find a Chrome-family executable to drive.
 * @param {string} [explicit] - configured executable.
 * @returns {string | undefined}
 */
function resolveBrowserPath(explicit) {
  const candidates = []
  if (typeof explicit === 'string' && explicit.trim() !== '') candidates.push(explicit.trim())
  if (process.env.DSH_BROWSER_PATH !== undefined) candidates.push(process.env.DSH_BROWSER_PATH)
  const localAppData = process.env.LOCALAPPDATA
  const programFiles = process.env.ProgramFiles
  const programFilesX86 = process.env['ProgramFiles(x86)']
  if (process.platform === 'win32') {
    candidates.push(
      programFiles === undefined ? undefined : path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      programFilesX86 === undefined ? undefined : path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      localAppData === undefined ? undefined : path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      programFiles === undefined ? undefined : path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      programFilesX86 === undefined ? undefined : path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      programFiles === undefined ? undefined : path.join(programFiles, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    )
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    )
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge')
  }
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0 && existsSync(candidate)) return candidate
  }
  return undefined
}

/**
 * Normalize a user-supplied address into an absolute URL.
 * @param {string} input - typed address.
 * @returns {string}
 */
function normalizeUrl(input) {
  const raw = String(input ?? '').trim()
  if (raw === '') throw new CdpError('the URL is empty')
  // `localhost:3000` is a host and port, not a URL scheme. Require the
  // `://` separator, or a small set of schemes that legitimately omit it, so
  // bare host:port addresses still become http:// URLs.
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(raw) || /^(?:about|data|file|blob|mailto):/iu.test(raw)) {
    try {
      return new URL(raw).toString()
    } catch (cause) {
      throw new CdpError(`"${raw}" is not a valid URL`, { cause })
    }
  }
  if (/^[\w.-]+(:\d+)?([/?#]|$)/u.test(raw)) {
    try {
      return new URL(`http://${raw}`).toString()
    } catch (cause) {
      throw new CdpError(`"${raw}" is not a valid URL`, { cause })
    }
  }
  throw new CdpError(`"${raw}" is not a URL; pass an absolute address such as http://localhost:3000/`)
}

function ensureDirectory(directory) {
  mkdirSync(directory, { recursive: true })
  return directory
}

// Performance entry types such as largest-contentful-paint and longtask are
// not exposed by getEntriesByType(). Install observers as early as possible;
// the same source is used for current pages and future navigations.
const PERF_OBSERVER_SOURCE = String.raw`(() => {
  if (window.__dshPerfState) return;
  const state = {
    supported: typeof PerformanceObserver === 'function',
    lcp: null,
    cls: null,
    inp: null,
    longTaskCount: 0,
    longTaskMs: 0,
    lcpSupported: false,
    clsSupported: false,
    eventSupported: false,
    longTaskSupported: false,
    startedAt: performance.now(),
  };
  window.__dshPerfState = state;
  if (!state.supported) return;
  const observe = (type, callback, flag) => {
    try {
      const observer = new PerformanceObserver((list) => callback(list.getEntries()));
      observer.observe({ type, buffered: true });
      state[flag] = true;
    } catch {
      state[flag] = false;
    }
  };
  observe('largest-contentful-paint', (entries) => {
    const entry = entries[entries.length - 1];
    if (entry !== undefined) state.lcp = entry.startTime;
  }, 'lcpSupported');
  observe('layout-shift', (entries) => {
    for (const entry of entries) {
      if (!entry.hadRecentInput) state.cls = (state.cls || 0) + (entry.value || 0);
    }
  }, 'clsSupported');
  observe('longtask', (entries) => {
    for (const entry of entries) {
      state.longTaskCount += 1;
      state.longTaskMs += entry.duration || 0;
    }
  }, 'longTaskSupported');
  observe('event', (entries) => {
    for (const entry of entries) {
      if (typeof entry.duration === 'number') state.inp = Math.max(state.inp || 0, entry.duration);
    }
  }, 'eventSupported');
})()`

/**
 * Poll the DevToolsActivePort file Chrome writes when it is ready.
 * @param {string} file - absolute path to the port file.
 * @param {import('node:child_process').ChildProcess} child - the spawned browser.
 * @returns {Promise<{ port: number, wsPath: string }>}
 */
async function waitForActivePort(file, child) {
  const deadline = Date.now() + 25000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new CdpError(`the browser exited immediately (code ${child.exitCode}); another Chrome instance may already use this profile`)
    }
    try {
      const text = await fsp.readFile(file, 'utf8')
      const [portLine, pathLine] = text.trim().split(/\r?\n/u)
      const port = Number(portLine)
      if (Number.isInteger(port) && port > 0 && typeof pathLine === 'string' && pathLine.startsWith('/')) {
        return { port, wsPath: pathLine.trim() }
      }
    } catch {
      // The file appears once the browser is ready.
    }
    await delay(120)
  }
  throw new CdpError('timed out waiting for the browser debugging port; try closing leftover Chrome windows that use this profile')
}

/**
 * Parse a key or chord into CDP keyboard fields.
 * @param {string} expression - such as Enter, Tab, Control+A, or a single character.
 * @returns {{ insert?: string, key?: string, code?: string, virtualKeyCode?: number, modifiers?: number, text?: string }}
 */
function parseKey(expression) {
  const raw = String(expression ?? '').trim()
  if (raw === '') throw new CdpError('the key is empty')
  const named = {
    enter: { key: 'Enter', code: 'Enter', virtualKeyCode: 13, text: '\r' },
    tab: { key: 'Tab', code: 'Tab', virtualKeyCode: 9 },
    escape: { key: 'Escape', code: 'Escape', virtualKeyCode: 27 },
    esc: { key: 'Escape', code: 'Escape', virtualKeyCode: 27 },
    backspace: { key: 'Backspace', code: 'Backspace', virtualKeyCode: 8 },
    delete: { key: 'Delete', code: 'Delete', virtualKeyCode: 46 },
    arrowup: { key: 'ArrowUp', code: 'ArrowUp', virtualKeyCode: 38 },
    arrowdown: { key: 'ArrowDown', code: 'ArrowDown', virtualKeyCode: 40 },
    arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', virtualKeyCode: 37 },
    arrowright: { key: 'ArrowRight', code: 'ArrowRight', virtualKeyCode: 39 },
    home: { key: 'Home', code: 'Home', virtualKeyCode: 36 },
    end: { key: 'End', code: 'End', virtualKeyCode: 35 },
    pageup: { key: 'PageUp', code: 'PageUp', virtualKeyCode: 33 },
    pagedown: { key: 'PageDown', code: 'PageDown', virtualKeyCode: 34 },
    space: { key: ' ', code: 'Space', virtualKeyCode: 32, text: ' ' },
  }
  const parts = raw.split('+').map((part) => part.trim()).filter((part) => part !== '')
  let modifiers = 0
  let keyName = parts.pop() ?? ''
  for (const modifier of parts) {
    switch (modifier.toLowerCase()) {
      case 'alt':
      case 'option':
        modifiers |= 1
        break
      case 'ctrl':
      case 'control':
        modifiers |= 2
        break
      case 'meta':
      case 'cmd':
      case 'command':
        modifiers |= 4
        break
      case 'shift':
        modifiers |= 8
        break
      default:
        throw new CdpError(`unknown modifier "${modifier}" in "${raw}"`)
    }
  }
  const lowered = keyName.toLowerCase()
  if (named[lowered] !== undefined) {
    const entry = named[lowered]
    return { ...entry, modifiers }
  }
  if (keyName.length === 1) {
    if (modifiers === 0) return { insert: keyName }
    const upper = keyName.toUpperCase()
    const isDigit = /[0-9]/u.test(upper)
    const isLetter = /[A-Z]/u.test(upper)
    if (!isDigit && !isLetter) throw new CdpError(`"${raw}" is not supported; use a letter, a digit, or a named key such as Enter`)
    const shifted = (modifiers & 8) !== 0 && isLetter
    return {
      key: shifted ? upper : upper.toLowerCase(),
      code: isDigit ? `Digit${upper}` : `Key${upper}`,
      virtualKeyCode: upper.charCodeAt(0),
      modifiers,
      ...modifiers === 0 || isDigit ? { text: shifted ? upper : keyName } : {},
    }
  }
  throw new CdpError(`"${raw}" is not a known key; use Enter, Tab, Escape, Backspace, Delete, arrows, Home, End, PageUp, PageDown, Space, or a single character`)
}

/**
 * Build the page probe used by waitFor.
 * @param {{ text?: string, selector?: string, caseSensitive?: boolean }} conditions - text/selector checks.
 * @returns {string} an expression returning `{ href, title, textOk, selectorOk, selectorError }`.
 */
function buildWaitProbe({ text, selector, caseSensitive }) {
  const checks = []
  if (text !== undefined) {
    const needle = caseSensitive ? text : text.toLowerCase()
    checks.push(`
      try {
        const bodyText = document.body ? document.body.innerText : '';
        result.textOk = ${caseSensitive ? 'bodyText' : 'bodyText.toLowerCase()'}.includes(${JSON.stringify(needle)});
      } catch (error) {
        result.probeError = String((error && error.message) || error);
      }
    `)
  }
  if (selector !== undefined) {
    checks.push(`
      try {
        const element = document.querySelector(${JSON.stringify(selector)});
        if (element === null) {
          result.selectorOk = false;
        } else {
          const style = getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          result.selectorOk = style.display !== 'none' && style.visibility !== 'hidden'
            && Number(style.opacity) > 0 && rect.width > 0 && rect.height > 0;
        }
      } catch (error) {
        result.selectorError = String((error && error.message) || error);
      }
    `)
  }
  return `(() => {
    const result = { href: location.href, title: document.title, textOk: null, selectorOk: null, selectorError: null, probeError: null };
    ${checks.join('\n')}
    return result;
  })()`
}

/**
 * Clamp a wait timeout to a usable range.
 * @param {number | undefined} value - requested milliseconds.
 * @returns {number}
 */
const VALUE_AX_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'listbox', 'spinbutton', 'slider'])

/**
 * Read one accessibility property.
 * @param {object} node - AX node.
 * @param {string} name - property name.
 * @returns {unknown}
 */
function axProperty(node, name) {
  const property = (node.properties ?? []).find((entry) => entry.name === name)
  return property?.value?.value
}

/**
 * Find the first descendant AX node matching a predicate.
 * @param {object} node - AX node.
 * @param {Map<string, object>} byId - AX nodes by nodeId.
 * @param {(node: object) => boolean} predicate - match.
 * @param {number} [depth] - recursion depth.
 * @returns {object | undefined}
 */
function findAxDescendant(node, byId, predicate, depth = 0) {
  if (depth > 3) return undefined
  for (const id of node.childIds ?? []) {
    const child = byId.get(id)
    if (child === undefined) continue
    if (predicate(child)) return child
    const found = findAxDescendant(child, byId, predicate, depth + 1)
    if (found !== undefined) return found
  }
  return undefined
}

/**
 * Describe the actionable state of one AX node.
 * @param {object} node - AX node.
 * @param {string} role - AX role.
 * @param {Map<string, object>} byId - AX nodes by nodeId, for child text and selected options.
 * @returns {string} suffix such as ` [checked] value="hello"`.
 */
function axStateSuffix(node, role, byId) {
  const truthy = (value) => value === true || value === 'true'
  const falsy = (value) => value === false || value === 'false'
  const parts = []
  const checked = axProperty(node, 'checked')
  if (truthy(checked)) parts.push(' [checked]')
  else if (checked === 'mixed') parts.push(' [mixed]')
  else if (falsy(checked) && (role === 'checkbox' || role === 'radio' || role === 'switch')) parts.push(' [unchecked]')
  if (truthy(axProperty(node, 'disabled'))) parts.push(' [disabled]')
  const expanded = axProperty(node, 'expanded')
  if (truthy(expanded)) parts.push(' [expanded]')
  else if (falsy(expanded)) parts.push(' [collapsed]')
  if (truthy(axProperty(node, 'selected'))) parts.push(' [selected]')
  const pressed = axProperty(node, 'pressed')
  if (truthy(pressed)) parts.push(' [pressed]')
  else if (falsy(pressed)) parts.push(' [not pressed]')
  else if (pressed === 'mixed') parts.push(' [mixed pressed]')
  if (truthy(axProperty(node, 'readonly'))) parts.push(' [readonly]')
  if (truthy(axProperty(node, 'required'))) parts.push(' [required]')
  const invalid = axProperty(node, 'invalid')
  if (invalid !== undefined && !falsy(invalid)) parts.push(' [invalid]')
  if (VALUE_AX_ROLES.has(role) && !truthy(axProperty(node, 'protected'))) {
    let value = axProperty(node, 'value') ?? axProperty(node, 'valuetext')
    if (value === undefined || value === null || String(value) === '') {
      if (role === 'combobox' || role === 'listbox') {
        const selected = findAxDescendant(node, byId, (child) => child.role?.value === 'option' && truthy(axProperty(child, 'selected')))
        if (selected !== undefined) value = selected.name?.value
      } else {
        const text = findAxDescendant(node, byId, (child) => child.role?.value === 'StaticText' && cleanText(child.name?.value) !== '')
        if (text !== undefined) value = text.name?.value
      }
    }
    if (value !== undefined && value !== null && String(value) !== '' && !/^[•●*]+$/u.test(String(value).trim())) {
      parts.push(` value=${JSON.stringify(truncate(String(value), 60))}`)
    }
  }
  return parts.join('')
}

/**
 * Normalize configured hosts into lowercase matching entries.
 * @param {unknown} input - comma/space-separated string or array.
 * @returns {string[]}
 */
function parseAllowedHosts(input) {
  const values = Array.isArray(input)
    ? input
    : typeof input === 'string'
      ? input.split(/[,\s]+/u)
      : []
  const hosts = new Set()
  for (const value of values) {
    const host = String(value ?? '').trim().toLowerCase().replace(/^\[|\]$/gu, '')
    if (host !== '') hosts.add(host)
  }
  return [...hosts]
}

/**
 * Check whether a host matches a configured secret domain.
 * Supports exact hosts, `.example.com`, and `*.example.com`.
 * @param {string} host - current page hostname.
 * @param {string} domain - configured domain.
 * @returns {boolean}
 */
function hostMatchesDomain(host, domain) {
  const normalized = String(domain ?? '').trim().toLowerCase().replace(/^\*\./u, '.').replace(/^\./u, '')
  if (normalized === '' || normalized === '*') return true
  return host === normalized || host.endsWith(`.${normalized}`)
}

/**
 * Normalize configured secrets into `{ name, value, domains }` records.
 * Entries whose value is empty, non-string, missing, or shorter than four
 * characters are dropped; only their names are reported, so the Host can warn
 * without ever logging a secret value.
 * @param {unknown} input - plugin configuration.
 * @returns {{ secrets: Array<{ name: string, value: string, domains: string[] }>, dropped: string[] }}
 */
function parseSecrets(input) {
  const records = []
  const dropped = new Set()
  const add = (name, raw) => {
    const label = String(name ?? '').trim()
    if (label === '') return
    if (typeof raw === 'string') {
      if (raw.length < 4) dropped.add(label)
      else records.push({ name: label, value: raw, domains: [] })
      return
    }
    if (raw === null || typeof raw !== 'object') {
      dropped.add(label)
      return
    }
    const value = typeof raw.value === 'string' ? raw.value : ''
    if (value.length < 4) {
      dropped.add(label)
      return
    }
    const domains = Array.isArray(raw.domains)
      ? raw.domains.map((domain) => String(domain).trim().toLowerCase()).filter((domain) => domain !== '')
      : typeof raw.domain === 'string'
        ? [raw.domain.trim().toLowerCase()]
        : []
    records.push({ name: label, value, domains })
  }
  if (Array.isArray(input)) {
    for (const item of input) {
      if (item === null || typeof item !== 'object') continue
      add(item.name, item)
    }
  } else if (input !== null && typeof input === 'object') {
    for (const [name, raw] of Object.entries(input)) add(name, raw)
  }
  return { secrets: records, dropped: [...dropped] }
}

/**
 * Match a route pattern containing `*` wildcards against a URL.
 * @param {string} pattern - exact URL or wildcard pattern.
 * @param {string} url - request URL.
 * @returns {boolean}
 */
function routePatternMatches(pattern, url) {
  if (pattern === '*' || pattern === '') return true
  const source = String(pattern)
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'))
    .join('.*')
  return new RegExp(`^${source}$`, 'u').test(url)
}

/**
 * Normalize route response headers and infer a content type.
 * @param {unknown} input - header object from the tool.
 * @param {string | undefined} contentType - explicit content type.
 * @param {unknown} body - response body.
 * @returns {Record<string, string>}
 */
function normalizeRouteHeaders(input, contentType, body) {
  const headers = {}
  if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
    for (const [name, value] of Object.entries(input)) {
      if (String(name).trim() === '' || value === undefined || value === null) continue
      headers[String(name)] = String(value)
    }
  }
  const hasContentType = Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')
  if (!hasContentType && typeof contentType === 'string' && contentType !== '') {
    headers['content-type'] = contentType
  } else if (!hasContentType && body !== null && typeof body === 'object') {
    headers['content-type'] = 'application/json; charset=utf-8'
  }
  return headers
}

/**
 * Network throttling presets for `emulate`.
 * @type {Record<string, { offline: boolean, latency: number, downloadThroughput: number, uploadThroughput: number }>}
 */
const NETWORK_PRESETS = {
  offline: { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 },
  slow3g: { offline: false, latency: 400, downloadThroughput: 50 * 1024, uploadThroughput: 50 * 1024 },
  fast3g: { offline: false, latency: 150, downloadThroughput: 200 * 1024, uploadThroughput: 100 * 1024 },
  none: { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
}

const DEFAULT_STYLE_PROPERTIES = [
  'display', 'position', 'width', 'height', 'min-width', 'min-height', 'margin', 'padding',
  'color', 'background-color', 'background-image', 'font-family', 'font-size', 'font-weight',
  'line-height', 'letter-spacing', 'border', 'border-radius', 'box-shadow', 'opacity',
  'overflow', 'z-index', 'flex', 'flex-direction', 'gap', 'grid-template-columns',
  'align-items', 'justify-content',
]

/**
 * Parse a comma/whitespace separated property filter; null means the curated list.
 * @param {unknown} raw - tool argument.
 * @returns {Set<string> | null}
 */
function parseStyleProperties(raw) {
  if (raw === undefined || raw === null || raw === '') return new Set(DEFAULT_STYLE_PROPERTIES)
  const values = Array.isArray(raw) ? raw : String(raw).split(/[\s,]+/u)
  const names = values.map((value) => String(value).trim().toLowerCase()).filter((value) => value !== '')
  if (names.includes('*')) return null
  return names.length === 0 ? new Set(DEFAULT_STYLE_PROPERTIES) : new Set(names)
}

/**
 * Parse a `latitude,longitude` emulation point.
 * @param {unknown} raw - tool argument.
 * @returns {{ latitude: number, longitude: number }}
 */
function parseGeolocation(raw) {
  const parts = String(raw ?? '').split(',').map((part) => Number(part.trim()))
  if (parts.length !== 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) {
    throw new CdpError('geolocation must be "latitude,longitude", such as 31.2304,121.4737')
  }
  const [latitude, longitude] = parts
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
    throw new CdpError('geolocation latitude must be -90..90 and longitude -180..180')
  }
  return { latitude, longitude }
}

/**
 * Parse one mouse button name.
 * @param {string | undefined} value - left, right, or middle.
 * @returns {'left' | 'right' | 'middle'}
 */
function parseButton(value) {
  if (value === undefined || value === 'left') return 'left'
  if (value === 'right' || value === 'middle') return value
  throw new CdpError(`unknown mouse button "${value}"; use left, right, or middle`)
}

/**
 * Clamp a click count to one, two, or three clicks.
 * @param {number | undefined} value - requested count.
 * @returns {number}
 */
function parseClickCount(value) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return 1
  return Math.min(3, Math.max(1, Math.round(numeric)))
}

/**
 * CDP buttons bitmask for one mouse button.
 * @param {string} button - left, right, or middle.
 * @returns {number}
 */
function buttonBit(button) {
  return button === 'right' ? 2 : button === 'middle' ? 4 : 1
}

/**
 * Parse the waitUntil mode for navigation.
 * @param {unknown} value - load, networkIdle, or none.
 * @returns {'load' | 'networkIdle' | 'none'}
 */
function parseWaitUntil(value) {
  if (value === undefined || value === 'load') return 'load'
  if (value === 'networkIdle' || value === 'none') return value
  throw new CdpError(`unknown waitUntil "${value}"; use load, networkIdle, or none`)
}

/**
 * Clamp a navigation timeout.
 * @param {number | undefined} value - requested milliseconds.
 * @returns {number}
 */
function clampNavTimeout(value) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return 15000
  return Math.min(60000, Math.max(1000, Math.round(numeric)))
}

function clampWaitTimeout(value) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return 10000
  return Math.min(60000, Math.max(100, Math.round(numeric)))
}

/**
 * Clamp an assertion polling window.
 * @param {number | undefined} value - requested milliseconds.
 * @returns {number}
 */
function clampAssertTimeout(value) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return 3000
  return Math.min(15000, Math.max(100, Math.round(numeric)))
}

/**
 * Short excerpt around a text match, or the start of the page text.
 * @param {string} body - page visible text.
 * @param {string} needle - searched text.
 * @param {boolean} caseSensitive - whether the search was case-sensitive.
 * @returns {string}
 */
function textSnippet(body, needle, caseSensitive) {
  const haystack = caseSensitive ? body : body.toLowerCase()
  const wanted = caseSensitive ? needle : needle.toLowerCase()
  const index = haystack.indexOf(wanted)
  const flat = body.replace(/\s+/gu, ' ').trim()
  if (index < 0) return flat === '' ? '' : ` (text starts: "${flat.slice(0, 120)}")`
  const start = Math.max(0, index - 50)
  const end = Math.min(body.length, index + needle.length + 50)
  return ` near "${body.slice(start, end).replace(/\s+/gu, ' ').trim()}"`
}

/**
 * Compact a CDP stack trace into at most four source lines.
 * @param {{ callFrames?: Array<{ functionName?: string, url?: string, lineNumber?: number, columnNumber?: number }> } | undefined} stackTrace - CDP stack trace.
 * @returns {string}
 */
function formatStack(stackTrace) {
  const frames = stackTrace?.callFrames ?? []
  return frames.slice(0, 4).map((frame) => {
    const name = frame.functionName === undefined || frame.functionName === '' ? '<anonymous>' : frame.functionName
    const url = frame.url === undefined || frame.url === '' ? '<page>' : frame.url
    const line = (frame.lineNumber ?? 0) + 1
    const column = (frame.columnNumber ?? 0) + 1
    return `${name} (${url}:${line}:${column})`
  }).join('\n')
}

/**
 * Public, bounded view of one tracked request.
 * @param {object} entry - internal network entry.
 * @returns {object}
 */
function publicNetworkEntry(entry) {
  const endedAt = entry.endedAt ?? null
  return {
    id: entry.requestId,
    url: entry.url,
    method: entry.method,
    resourceType: entry.resourceType,
    status: entry.status,
    statusText: entry.statusText ?? '',
    mimeType: entry.mimeType ?? '',
    durationMs: endedAt === null ? null : Math.max(0, endedAt - entry.startedAt),
    size: entry.encodedDataLength,
    failed: entry.failed,
    errorText: entry.errorText,
    fromCache: entry.fromCache,
  }
}

/**
 * Hide credentials in a CDP header map.
 * @param {unknown} headers - request or response headers.
 * @returns {Record<string, string>}
 */
function redactHeaders(headers) {
  if (headers === null || typeof headers !== 'object') return {}
  const sensitive = /^(authorization|cookie|set-cookie|proxy-authorization|x-api-key|x-auth-token)$/iu
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [
    name.toLowerCase(),
    sensitive.test(name) ? '<redacted>' : String(value),
  ]))
}

/**
 * Match a URL exactly, or with `*` wildcards.
 * @param {string} current - page URL.
 * @param {string} target - expected URL or wildcard pattern.
 * @returns {boolean}
 */
function matchesUrl(current, target) {
  if (!target.includes('*')) return current === target
  const source = `^${target.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('.*')}$`
  return new RegExp(source, 'u').test(current)
}

/**
 * Human-readable list of wait conditions for errors and activity labels.
 * @param {{ text?: string, selector?: string, url?: string, networkIdle?: boolean }} conditions - the conditions.
 * @returns {string}
 */
function describeWaitConditions({ text, selector, url, networkIdle }) {
  const parts = []
  if (text !== undefined) parts.push(`text "${text}"`)
  if (selector !== undefined) parts.push(`selector ${selector}`)
  if (url !== undefined) parts.push(`URL ${url}`)
  if (networkIdle === true) parts.push('network idle')
  return parts.join(' + ')
}

/**
 * Whether an evaluation error came from a navigation destroying the context.
 * @param {unknown} error - the thrown value.
 * @returns {boolean}
 */
function isNavigationError(error) {
  const message = error instanceof Error ? error.message : String(error)
  return /Execution context was destroyed|Cannot find context|Inspected target navigated|navigating/iu.test(message)
}

const SHOT_FILE_PATTERN = /^shot-.*\.png$/u
const SHOT_NAME_TTL_MS = 120000
const issuedScreenshotNames = new Map()

/**
 * Build a unique screenshot file name. The suffix is four random hex
 * characters; a short-lived registry prevents two same-millisecond screenshots
 * from colliding.
 * @param {string} [stamp] - timestamp with `:` and `.` replaced by `-`.
 * @returns {string} the file name.
 */
function screenshotFileName(stamp = new Date().toISOString().replace(/[:.]/gu, '-')) {
  const now = Date.now()
  for (const [name, at] of issuedScreenshotNames) {
    if (now - at > SHOT_NAME_TTL_MS) issuedScreenshotNames.delete(name)
  }
  if (issuedScreenshotNames.size > 5000) issuedScreenshotNames.clear()
  let name
  do {
    name = `shot-${stamp}-${randomBytes(2).toString('hex')}.png`
  } while (issuedScreenshotNames.has(name))
  issuedScreenshotNames.set(name, now)
  return name
}

/**
 * @param {string} directory - screenshot directory.
 * @param {string} [stamp] - optional timestamp.
 * @returns {string} absolute screenshot path.
 */
function screenshotPath(directory, stamp) {
  return path.join(directory, screenshotFileName(stamp))
}

/**
 * Keep the screenshot directory bounded: only regular `shot-*.png` files are
 * counted, and everything else (other files, subdirectories) is left alone.
 * @param {string} directory - screenshot directory.
 */
async function pruneScreenshots(directory) {
  try {
    const entries = await fsp.readdir(directory, { withFileTypes: true })
    const screenshots = entries
      .filter((entry) => entry.isFile() && SHOT_FILE_PATTERN.test(entry.name))
      .map((entry) => entry.name)
      .sort()
    if (screenshots.length <= MAX_SHOT_FILES) return
    const stale = screenshots.slice(0, screenshots.length - MAX_SHOT_FILES)
    await Promise.all(stale.map((name) => fsp.rm(path.join(directory, name), { force: true })))
  } catch {
    // Pruning is best-effort housekeeping.
  }
}

export {
  AX_LINE_LIMIT,
  DEFAULT_HEIGHT,
  DEFAULT_STYLE_PROPERTIES,
  DEFAULT_WIDTH,
  MAX_SHOT_FILES,
  MAX_TOOL_DIMENSION,
  NETWORK_IDLE_MS,
  NETWORK_PRESETS,
  PERF_OBSERVER_SOURCE,
  SHOT_FILE_PATTERN,
  SHOT_NAME_TTL_MS,
  VALUE_AX_ROLES,
  WAIT_POLL_MS,
  axProperty,
  axStateSuffix,
  buildWaitProbe,
  buttonBit,
  clamp,
  clampAssertTimeout,
  clampNavTimeout,
  clampWaitTimeout,
  cleanText,
  delay,
  describeWaitConditions,
  ensureDirectory,
  findAxDescendant,
  formatStack,
  hostMatchesDomain,
  isNavigationError,
  issuedScreenshotNames,
  matchesUrl,
  normalizeRouteHeaders,
  normalizeUrl,
  parseAllowedHosts,
  parseButton,
  parseClickCount,
  parseGeolocation,
  parseKey,
  parseSecrets,
  parseStyleProperties,
  parseWaitUntil,
  pruneScreenshots,
  publicNetworkEntry,
  redactHeaders,
  resolveBrowserPath,
  routePatternMatches,
  screenshotFileName,
  screenshotPath,
  serializeRemote,
  textSnippet,
  truncate,
  waitForActivePort,
}
