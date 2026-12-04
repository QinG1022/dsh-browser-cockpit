/**
 * Viewport, styles, emulation, performance and highlights.
 * Mirrored onto BrowserSession.prototype by lib/browser.js.
 * @module dsh-browser-cockpit/lib/session/display
 */

import * as S from './symbols.js'
import { MAX_TOOL_DIMENSION, NETWORK_PRESETS, PERF_OBSERVER_SOURCE, clamp, cleanText, delay, parseGeolocation, parseStyleProperties } from './helpers.js'
import { CdpError } from '../cdp.js'
import { describeTarget, parseTarget } from '../locators.js'

export class DisplayMethods {
  /**
   * Set the emulated viewport.
   * @param {{ width: number, height: number }} size - target viewport.
   * @returns {Promise<object>} the new state.
   */
  async resize(size) {
    await this.ensureStarted()
    this[S.kAssertNoDialog]()
    const width = clamp(size.width ?? this[S.kState].width, 320, 3840)
    const height = clamp(size.height ?? this[S.kState].height, 240, 2160)
    await this[S.kConn].send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: width < 640,
    }, this[S.kSessionId])
    this[S.kState].width = width
    this[S.kState].height = height
    const record = this[S.kContextRecord](this[S.kActiveSessionId])
    if (record !== null) {
      record.width = width
      record.height = height
      record.lastActivityAt = Date.now()
    }
    await delay(250)
    return this.getState()
  }

  /**
   * Read computed styles and matched CSS rules for one element.
   * @param {{ target?: string, ref?: string, selector?: string }} target - the element.
   * @param {{ properties?: string | string[], rules?: boolean }} [options] - property filter and rule toggle.
   * @returns {Promise<{ label: string, computed: Array<{ name: string, value: string }>, matched: Array<object> }>}
   */
  async styles(target = {}, options = {}) {
    await this.ensureStarted()
    this[S.kAssertNoDialog]()
    const objectId = await this[S.kResolveObject](target, { includeHidden: true })
    const label = describeTarget(parseTarget(target))
    const wanted = parseStyleProperties(options.properties)
    await this[S.kConn].send('DOM.enable', {}, this[S.kSessionId])
    await this[S.kConn].send('DOM.getDocument', { depth: 0 }, this[S.kSessionId])
    await this[S.kConn].send('CSS.enable', {}, this[S.kSessionId])
    const { nodeId } = await this[S.kConn].send('DOM.requestNode', { objectId }, this[S.kSessionId])
    const { computedStyle = [] } = await this[S.kConn].send('CSS.getComputedStyleForNode', { nodeId }, this[S.kSessionId])
    const computed = computedStyle
      .filter((property) => wanted === null || wanted.has(String(property.name).toLowerCase()))
      .slice(0, 80)
      .map((property) => ({ name: String(property.name), value: String(property.value) }))
    let matched = []
    if (options.rules !== false) {
      try {
        const rulesResult = await this[S.kConn].send('CSS.getMatchedStylesForNode', { nodeId }, this[S.kSessionId])
        matched = (rulesResult.matchedCSSRules ?? []).slice(0, 12).map((match) => {
          const rule = match.rule ?? {}
          const properties = (rule.style?.cssProperties ?? [])
            .filter((property) => wanted === null || wanted.has(String(property.name).toLowerCase()))
            .slice(0, 20)
            .map((property) => `${property.name}: ${property.value}${property.important === true ? ' !important' : ''}`)
          return {
            selector: rule.selectorList?.text ?? '',
            origin: rule.origin ?? '',
            properties,
          }
        }).filter((rule) => rule.selector !== '')
      } catch {
        // Some nodes (pseudo-elements, detached nodes) have no matched styles.
      }
    }
    return { label, computed, matched }
  }

  /**
   * Capture one element, scrolled into view, with optional padding.
   * @param {{ target?: string, ref?: string, selector?: string }} target - the element.
   * @param {{ padding?: number, maxDimension?: number }} [options] - padding and output size.
   * @returns {Promise<{ buffer: Buffer, label: string, width: number, height: number }>}
   */
  async captureElement(target = {}, options = {}) {
    await this.ensureStarted()
    this[S.kAssertNoDialog]()
    const objectId = await this[S.kResolveObject](target, { includeHidden: false })
    const { result, exceptionDetails } = await this[S.kConn].send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: String.raw`function () {
        this.scrollIntoView({ block: 'center', inline: 'center' });
        const rect = this.getBoundingClientRect();
        return {
          x: rect.left + window.scrollX,
          y: rect.top + window.scrollY,
          width: rect.width,
          height: rect.height,
          label: (this.getAttribute('aria-label') || this.innerText || this.value || this.tagName || '').toString().slice(0, 80),
        };
      }`,
      returnByValue: true,
    }, this[S.kSessionId])
    if (exceptionDetails !== undefined) throw new CdpError('the element could not be measured for a screenshot')
    const rect = result?.value
    if (rect === undefined || rect.width <= 0 || rect.height <= 0) throw new CdpError('the element has no visible box to capture')
    const padding = clamp(options.padding ?? 0, 0, 100)
    const width = Math.max(1, Math.ceil(rect.width) + padding * 2)
    const height = Math.max(1, Math.ceil(rect.height) + padding * 2)
    const maxDimension = options.maxDimension ?? MAX_TOOL_DIMENSION
    const scale = Math.min(1, maxDimension / Math.max(width, height))
    const { data } = await this[S.kConn].send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
      clip: {
        x: Math.max(0, Math.floor(rect.x) - padding),
        y: Math.max(0, Math.floor(rect.y) - padding),
        width,
        height,
        scale,
      },
    }, this[S.kSessionId])
    return {
      buffer: Buffer.from(data, 'base64'),
      label: cleanText(String(rect.label ?? '')),
      width: Math.max(1, Math.round(width * scale)),
      height: Math.max(1, Math.round(height * scale)),
    }
  }

  /**
   * Apply or clear device emulation beyond the viewport size.
   * @param {{ colorScheme?: string, reducedMotion?: string, mobile?: boolean, touch?: boolean, cpuThrottlingRate?: number, network?: string, timezone?: string, geolocation?: string, clear?: boolean }} [options] - emulation settings.
   * @returns {Promise<{ applied: string[] }>}
   */
  async emulate(options = {}) {
    await this.ensureStarted()
    this[S.kAssertNoDialog]()
    const applied = []
    if (options.clear === true) {
      await this[S.kConn].send('Emulation.setEmulatedMedia', { features: [] }, this[S.kSessionId])
      await this[S.kConn].send('Emulation.setTouchEmulationEnabled', { enabled: false }, this[S.kSessionId])
      await this[S.kConn].send('Emulation.setDeviceMetricsOverride', {
        width: this[S.kState].width,
        height: this[S.kState].height,
        deviceScaleFactor: 1,
        mobile: false,
      }, this[S.kSessionId])
      await this[S.kConn].send('Emulation.setCPUThrottlingRate', { rate: 1 }, this[S.kSessionId])
      await this[S.kConn].send('Network.emulateNetworkConditions', {
        offline: false,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      }, this[S.kSessionId])
      await this[S.kConn].send('Emulation.setTimezoneOverride', { timezoneId: '' }, this[S.kSessionId])
      await this[S.kConn].send('Emulation.clearGeolocationOverride', {}, this[S.kSessionId])
      return { applied: ['cleared'] }
    }
    if (options.colorScheme !== undefined || options.reducedMotion !== undefined) {
      const features = []
      const media = []
      if (options.colorScheme === 'light' || options.colorScheme === 'dark') {
        features.push({ name: 'prefers-color-scheme', value: options.colorScheme })
        media.push(`color-scheme:${options.colorScheme}`)
      } else if (options.colorScheme === 'system') {
        media.push('color-scheme:system')
      }
      if (options.reducedMotion === 'reduce' || options.reducedMotion === 'no-preference') {
        features.push({ name: 'prefers-reduced-motion', value: options.reducedMotion })
        media.push(`reduced-motion:${options.reducedMotion}`)
      } else if (options.reducedMotion === 'system') {
        media.push('reduced-motion:system')
      }
      await this[S.kConn].send('Emulation.setEmulatedMedia', { features }, this[S.kSessionId])
      applied.push(...media)
    }
    if (options.mobile !== undefined || options.touch !== undefined) {
      const mobile = options.mobile === true
      const touch = options.touch === true || mobile
      await this[S.kConn].send('Emulation.setTouchEmulationEnabled', { enabled: touch }, this[S.kSessionId])
      await this[S.kConn].send('Emulation.setDeviceMetricsOverride', {
        width: this[S.kState].width,
        height: this[S.kState].height,
        deviceScaleFactor: 1,
        mobile,
      }, this[S.kSessionId])
      applied.push(`mobile:${mobile},touch:${touch}`)
    }
    if (options.cpuThrottlingRate !== undefined) {
      const rate = clamp(options.cpuThrottlingRate, 1, 20)
      await this[S.kConn].send('Emulation.setCPUThrottlingRate', { rate }, this[S.kSessionId])
      applied.push(`cpu:${rate}x`)
    }
    if (options.network !== undefined) {
      const preset = NETWORK_PRESETS[String(options.network)]
      if (preset === undefined) throw new CdpError(`unknown network profile "${options.network}"; use offline, slow3g, fast3g, or none`)
      await this[S.kConn].send('Network.emulateNetworkConditions', preset, this[S.kSessionId])
      applied.push(`network:${options.network}`)
    }
    if (options.timezone !== undefined) {
      const timezone = String(options.timezone).trim()
      await this[S.kConn].send('Emulation.setTimezoneOverride', { timezoneId: timezone }, this[S.kSessionId])
      applied.push(`timezone:${timezone === '' ? 'system' : timezone}`)
    }
    if (options.geolocation !== undefined) {
      const point = parseGeolocation(options.geolocation)
      await this[S.kConn].send('Emulation.setGeolocationOverride', { ...point, accuracy: 1 }, this[S.kSessionId])
      applied.push(`geolocation:${point.latitude},${point.longitude}`)
    }
    return { applied }
  }

  /**
   * Read lightweight page performance and Chrome runtime metrics.
   * @returns {Promise<object>}
   */
  async performance() {
    await this.ensureStarted()
    this[S.kAssertNoDialog]()
    await this[S.kInstallPerformanceObserver](this[S.kSessionId])
    const { result } = await this[S.kConn].send('Runtime.evaluate', {
      expression: String.raw`(() => {
        const state = window.__dshPerfState || null;
        const navigation = performance.getEntriesByType('navigation')[0] || null;
        const paint = performance.getEntriesByType('paint') || [];
        const supported = {
          lcp: !!(state && state.lcpSupported),
          cls: !!(state && state.clsSupported),
          inp: !!(state && state.eventSupported),
          longTask: !!(state && state.longTaskSupported),
        };
        return {
          url: location.href,
          title: document.title,
          lcp: supported.lcp ? (state.lcp ?? null) : null,
          cls: supported.cls ? (state.cls ?? 0) : null,
          inp: supported.inp ? (state.inp ?? null) : null,
          longTaskCount: supported.longTask ? state.longTaskCount : null,
          longTaskMs: supported.longTask ? state.longTaskMs : null,
          supported,
          paint: Object.fromEntries(paint.map((entry) => [entry.name, entry.startTime])),
          resources: performance.getEntriesByType('resource').length,
          navigation: navigation === null ? null : {
            ttfb: navigation.responseStart,
            domContentLoaded: navigation.domContentLoadedEventEnd,
            load: navigation.loadEventEnd,
            duration: navigation.duration,
          },
        };
      })()`,
      returnByValue: true,
    }, this[S.kSessionId])
    const page = result?.value ?? {}
    let runtime = {}
    try {
      await this[S.kConn].send('Performance.enable', {}, this[S.kSessionId])
      const { metrics = [] } = await this[S.kConn].send('Performance.getMetrics', {}, this[S.kSessionId])
      const wanted = new Set(['JSHeapUsedSize', 'JSHeapTotalSize', 'Nodes', 'Documents', 'Frames', 'LayoutCount', 'RecalcStyleCount', 'TaskDuration', 'ScriptDuration'])
      runtime = Object.fromEntries(metrics.filter((metric) => wanted.has(metric.name)).map((metric) => [metric.name, metric.value]))
    } catch {
      // Metrics are best-effort; the page timings still answer.
    }
    const supported = page.supported ?? { lcp: false, cls: false, inp: false, longTask: false }
    return {
      url: page.url ?? this[S.kState].url,
      title: page.title ?? this[S.kState].title,
      lcp: supported.lcp ? (page.lcp ?? null) : null,
      cls: supported.cls ? (page.cls ?? 0) : null,
      inp: supported.inp ? (page.inp ?? null) : null,
      longTaskCount: supported.longTask ? (page.longTaskCount ?? 0) : null,
      longTaskMs: supported.longTask ? (page.longTaskMs ?? 0) : null,
      supported,
      paint: page.paint ?? {},
      resources: page.resources ?? 0,
      navigation: page.navigation ?? null,
      runtime,
    }
  }

  /**
   * Install the PerformanceObserver collector in the current page and future
   * documents. Called once per CDP page session.
   * @param {string} sessionId - page session.
   * @returns {Promise<void>}
   */
  async [S.kInstallPerformanceObserver](sessionId) {
    if (this[S.kConn] === undefined || sessionId === undefined) return
    const key = `${this[S.kConn].url}\u0000${sessionId}`
    if (this[S.kPerfInjectedSessions].has(key)) return
    this[S.kPerfInjectedSessions].add(key)
    await this[S.kConn].send('Page.addScriptToEvaluateOnNewDocument', { source: PERF_OBSERVER_SOURCE }, sessionId).catch(() => {})
    await this[S.kConn].send('Runtime.evaluate', {
      expression: PERF_OBSERVER_SOURCE,
      returnByValue: true,
    }, sessionId).catch(() => {})
  }

  /**
   * Draw a temporary box around one element so a human can see the target.
   * @param {{ target?: string, ref?: string, selector?: string }} target - the element.
   * @param {{ durationMs?: number, color?: string, label?: string }} [options] - how long it stays, its color and caption.
   * @returns {Promise<{ label: string, box: { x: number, y: number, width: number, height: number }, persisted: boolean }>}
   */
  async highlight(target = {}, options = {}) {
    await this.ensureStarted()
    this[S.kAssertNoDialog]()
    const objectId = await this[S.kResolveObject](target, { includeHidden: true })
    const color = typeof options.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(options.color)
      ? options.color
      : '#ff9f1a'
    const durationMs = clamp(options.durationMs ?? 2500, 0, 60000)
    const label = cleanText(typeof options.label === 'string' && options.label !== ''
      ? options.label
      : describeTarget(parseTarget(target))).slice(0, 80)
    const { result, exceptionDetails } = await this[S.kConn].send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: String.raw`function (color, label, durationMs) {
        const previous = document.getElementById('__dsh_bc_highlight__');
        if (previous) previous.remove();
        const rect = this.getBoundingClientRect();
        const box = document.createElement('div');
        box.id = '__dsh_bc_highlight__';
        box.style.cssText = [
          'position:fixed',
          'left:' + Math.max(0, rect.left) + 'px',
          'top:' + Math.max(0, rect.top) + 'px',
          'width:' + Math.max(1, rect.width) + 'px',
          'height:' + Math.max(1, rect.height) + 'px',
          'border:2px solid ' + color,
          'border-radius:3px',
          'box-shadow:0 0 0 2px rgba(0,0,0,.35), inset 0 0 0 1px rgba(255,255,255,.55)',
          'pointer-events:none',
          'z-index:2147483647',
          'box-sizing:border-box',
          'transition:opacity 120ms linear',
        ].join(';');
        const caption = document.createElement('div');
        caption.textContent = label;
        caption.style.cssText = [
          'position:fixed',
          'left:' + Math.max(0, rect.left) + 'px',
          'top:' + Math.max(0, rect.top - 24) + 'px',
          'max-width:420px',
          'padding:2px 6px',
          'border-radius:3px',
          'background:' + color,
          'color:#111',
          'font:11px/1.4 system-ui,sans-serif',
          'white-space:nowrap',
          'overflow:hidden',
          'text-overflow:ellipsis',
          'pointer-events:none',
          'z-index:2147483647',
        ].join(';');
        document.documentElement.appendChild(box);
        document.documentElement.appendChild(caption);
        if (durationMs > 0) {
          setTimeout(() => { box.remove(); caption.remove(); }, durationMs);
        }
        return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
      }`,
      arguments: [{ value: color }, { value: label }, { value: durationMs }],
      returnByValue: true,
    }, this[S.kSessionId])
    if (exceptionDetails !== undefined) throw new CdpError('the element could not be highlighted')
    const box = result?.value ?? { x: 0, y: 0, width: 0, height: 0 }
    return { label, box, persisted: durationMs === 0 }
  }

  /** Remove a highlight box left by `highlight` with durationMs 0. */
  async clearHighlight() {
    await this.ensureStarted()
    await this[S.kConn].send('Runtime.evaluate', {
      expression: "document.querySelectorAll('#__dsh_bc_highlight__').forEach((node) => node.remove())",
    }, this[S.kSessionId])
  }
}
