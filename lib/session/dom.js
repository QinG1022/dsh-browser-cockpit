/**
 * DOM resolution, hit testing, measurement and input dispatch.
 * Mirrored onto BrowserSession.prototype by lib/browser.js.
 * @module dsh-browser-cockpit/lib/session/dom
 */

import * as S from './symbols.js'
import { buttonBit, cleanText, delay } from './helpers.js'
import { promises as fsp } from 'node:fs'
import { CdpError } from '../cdp.js'
import { deepQueryExpression, describeTarget, locatorExpression, parseTarget } from '../locators.js'

export class DomMethods {
  async [S.kRefreshIdentity]() {
    if (this[S.kConn] === undefined || this[S.kSessionId] === undefined) return
    try {
      const { result } = await this[S.kConn].send('Runtime.evaluate', {
        expression: '({ url: location.href, title: document.title })',
        returnByValue: true,
      }, this[S.kSessionId])
      if (result?.value !== undefined) {
        this[S.kState].url = String(result.value.url ?? this[S.kState].url)
        this[S.kState].title = String(result.value.title ?? '')
      }
    } catch {
      // A page that is mid-navigation may not answer yet; the next call retries.
    }
  }

  async [S.kResolveObject](target = {}, options = {}) {
    const found = await this[S.kResolveElements](target, options)
    if (found.objectIds.length === 0) throw new CdpError(`no element matches ${describeTarget(found.spec)}`)
    if (found.objectIds.length > 1 && found.spec.kind !== 'css') {
      const candidates = await this[S.kDescribeElements](found.arrayObjectId)
      throw new CdpError(`${found.objectIds.length} elements match ${describeTarget(found.spec)}; narrow it with a more specific target`
        + `${candidates === '' ? '' : ` (${candidates})`}`)
    }
    return found.objectIds[0]
  }

  /**
   * Resolve a ref, CSS selector, or locator string to the matching elements.
   * @param {{ target?: string, ref?: string, selector?: string }} target - tool target fields.
   * @param {{ includeHidden?: boolean }} [options] - include elements that are not visible.
   * @returns {Promise<{ spec: object, objectIds: string[], arrayObjectId?: string }>}
   */
  async [S.kResolveElements](target = {}, options = {}) {
    const sessionId = this[S.kSessionId]
    const spec = parseTarget(target)
    if (spec.kind === 'ref') {
      const backendNodeId = this[S.kRefs].get(spec.ref)
      if (backendNodeId === undefined) {
        throw new CdpError(`unknown element ref "${spec.ref}"; call the snapshot tool again to read current refs`)
      }
      const { object } = await this[S.kConn].send('DOM.resolveNode', { backendNodeId }, sessionId)
      if (object?.objectId === undefined) throw new CdpError(`element ref "${spec.ref}" is no longer on the page`)
      return { spec, objectIds: [object.objectId] }
    }
    const expression = spec.kind === 'css'
      ? deepQueryExpression(spec.selector)
      : locatorExpression(spec, options.includeHidden === true)
    const { result, exceptionDetails } = await this[S.kConn].send('Runtime.evaluate', {
      expression,
      returnByValue: false,
    }, sessionId)
    if (exceptionDetails !== undefined) {
      if (spec.kind === 'css') throw new CdpError(`"${spec.selector}" is not a valid CSS selector`)
      throw new CdpError(`cannot evaluate ${describeTarget(spec)}: ${exceptionDetails.text ?? 'page error'}`)
    }
    if (result?.objectId === undefined) return { spec, objectIds: [] }
    const { result: properties = [] } = await this[S.kConn].send('Runtime.getProperties', {
      objectId: result.objectId,
      ownProperties: true,
    }, sessionId)
    const objectIds = properties
      .filter((property) => /^\d+$/u.test(property.name) && property.value?.objectId !== undefined)
      .map((property) => property.value.objectId)
    return { spec, objectIds, arrayObjectId: result.objectId }
  }

  /**
   * Format a few elements for a uniqueness error.
   * @param {string | undefined} arrayObjectId - the array returned by the locator.
   * @returns {Promise<string>}
   */
  async [S.kDescribeElements](arrayObjectId) {
    if (arrayObjectId === undefined) return ''
    try {
      const { result } = await this[S.kConn].send('Runtime.callFunctionOn', {
        objectId: arrayObjectId,
        functionDeclaration: String.raw`function () {
          return this.slice(0, 6).map((element) => {
            const tag = element.tagName ? element.tagName.toLowerCase() : 'element';
            const id = element.id ? '#' + element.id : '';
            const text = String(element.innerText || element.textContent || element.value || '').replace(/\s+/g, ' ').trim().slice(0, 50);
            return tag + id + (text === '' ? '' : ' "' + text + '"');
          });
        }`,
        returnByValue: true,
      }, this[S.kSessionId])
      return Array.isArray(result?.value) ? result.value.join('; ') : ''
    } catch {
      return ''
    }
  }

  /**
   * Read viewport boxes for snapshot refs, without scrolling or changing the page.
   * @param {Array<{ ref: string, backendNodeId: number }>} entries - refs to measure.
   * @returns {Promise<Map<string, { x: number, y: number, width: number, height: number }>>}
   */
  async [S.kReadBoxes](entries) {
    const boxes = new Map()
    const queue = entries.slice(0, 200)
    const workers = Array.from({ length: Math.min(6, queue.length) }, async () => {
      for (;;) {
        const entry = queue.shift()
        if (entry === undefined) return
        try {
          const { object } = await this[S.kConn].send('DOM.resolveNode', { backendNodeId: entry.backendNodeId }, this[S.kSessionId])
          if (object?.objectId === undefined) continue
          const { result } = await this[S.kConn].send('Runtime.callFunctionOn', {
            objectId: object.objectId,
            functionDeclaration: String.raw`function () {
              const rect = this.getBoundingClientRect();
              let x = rect.left;
              let y = rect.top;
              let win = this.ownerDocument && this.ownerDocument.defaultView;
              while (win && win.frameElement) {
                const frameRect = win.frameElement.getBoundingClientRect();
                x += frameRect.left;
                y += frameRect.top;
                win = win.frameElement.ownerDocument && win.frameElement.ownerDocument.defaultView;
              }
              return { x: x, y: y, width: rect.width, height: rect.height };
            }`,
            returnByValue: true,
          }, this[S.kSessionId])
          const rect = result?.value
          if (rect === undefined || rect.width <= 0 || rect.height <= 0) continue
          if (rect.y + rect.height < 0 || rect.x + rect.width < 0
            || rect.x >= this[S.kState].width || rect.y >= this[S.kState].height) continue
          boxes.set(entry.ref, {
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          })
        } catch {
          // A detached or hidden node has no usable box.
        }
      }
    })
    await Promise.all(workers)
    return boxes
  }

  /**
   * Measure one element's visibility without scrolling it into view.
   * @param {string} objectId - the element.
   * @returns {Promise<{ visible: boolean, reason: string }>}
   */
  async [S.kElementVisibility](objectId) {
    const { result, exceptionDetails } = await this[S.kConn].send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: String.raw`function () {
        const style = window.getComputedStyle(this);
        const rect = this.getBoundingClientRect();
        const visible = style.display !== 'none'
          && style.visibility !== 'hidden' && style.visibility !== 'collapse'
          && Number(style.opacity) !== 0 && rect.width > 0 && rect.height > 0;
        return {
          visible: visible,
          reason: visible
            ? 'in layout'
            : 'display=' + style.display + ', visibility=' + style.visibility
              + ', opacity=' + style.opacity + ', size=' + Math.round(rect.width) + 'x' + Math.round(rect.height),
        };
      }`,
      returnByValue: true,
    }, this[S.kSessionId])
    if (exceptionDetails !== undefined) throw new CdpError('the element could not be inspected')
    return result?.value ?? { visible: false, reason: 'not measurable' }
  }

  /**
   * Reject a point outside the emulated viewport.
   * @param {number} x - viewport x.
   * @param {number} y - viewport y.
   * @returns {{ x: number, y: number, text: string }}
   */
  [S.kViewportPoint](x, y) {
    const px = Number(x)
    const py = Number(y)
    if (!Number.isFinite(px) || !Number.isFinite(py)) throw new CdpError('clickAt needs numeric x and y coordinates')
    if (px < 0 || py < 0 || px >= this[S.kState].width || py >= this[S.kState].height) {
      throw new CdpError(`the point ${Math.round(px)},${Math.round(py)} is outside the ${this[S.kState].width}×${this[S.kState].height} viewport`)
    }
    return { x: px, y: py, text: '' }
  }

  /**
   * Verify that the center of the target is not covered by another element.
   * @param {string} objectId - the target element.
   * @param {{ x: number, y: number }} point - measured center.
   * @returns {Promise<void>}
   */
  async [S.kHitTest](objectId, point) {
    const { result, exceptionDetails } = await this[S.kConn].send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: `function () {
        const x = ${Number(point.x)};
        const y = ${Number(point.y)};
        let localX = x;
        let localY = y;
        let win = this.ownerDocument && this.ownerDocument.defaultView;
        while (win && win.frameElement) {
          const frameRect = win.frameElement.getBoundingClientRect();
          localX -= frameRect.left;
          localY -= frameRect.top;
          win = win.frameElement.ownerDocument && win.frameElement.ownerDocument.defaultView;
        }
        const root = this.getRootNode && this.getRootNode();
        const hit = (root && typeof root.elementFromPoint === 'function' ? root : document).elementFromPoint(localX, localY);
        const describe = (element) => {
          if (element === null) return 'nothing';
          const tag = element.tagName ? element.tagName.toLowerCase() : 'element';
          const id = element.id ? '#' + element.id : '';
          let cls = '';
          if (typeof element.className === 'string' && element.className.trim() !== '') {
            cls = '.' + element.className.trim().split(/\\s+/).slice(0, 2).join('.');
          }
          const text = String(element.innerText || element.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
          return tag + id + cls + (text ? ' "' + text + '"' : '');
        };
        return {
          ok: hit !== null && (hit === this || this.contains(hit)),
          hit: describe(hit),
        };
      }`,
      returnByValue: true,
    }, this[S.kSessionId])
    if (exceptionDetails !== undefined) throw new CdpError('the element could not be hit-tested')
    const info = result?.value
    if (info?.ok === true) return
    throw new CdpError(`the element is covered at ${Math.round(point.x)},${Math.round(point.y)} by ${info?.hit ?? 'another element'}; `
      + 'close the overlay, scroll it into view, or click the covering element')
  }

  async [S.kMeasure](objectId) {
    const { result } = await this[S.kConn].send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: `function () {
        this.scrollIntoView({ block: 'center', inline: 'center' });
        let win = this.ownerDocument && this.ownerDocument.defaultView;
        while (win && win.frameElement) {
          win.frameElement.scrollIntoView({ block: 'center', inline: 'center' });
          win = win.frameElement.ownerDocument && win.frameElement.ownerDocument.defaultView;
        }
        const rect = this.getBoundingClientRect();
        let x = rect.left + rect.width / 2;
        let y = rect.top + rect.height / 2;
        win = this.ownerDocument && this.ownerDocument.defaultView;
        while (win && win.frameElement) {
          const frameRect = win.frameElement.getBoundingClientRect();
          x += frameRect.left;
          y += frameRect.top;
          win = win.frameElement.ownerDocument && win.frameElement.ownerDocument.defaultView;
        }
        const view = (this.ownerDocument && this.ownerDocument.defaultView) || window;
        const style = view.getComputedStyle(this);
        return {
          x: x,
          y: y,
          width: rect.width,
          height: rect.height,
          display: style.display,
          visibility: style.visibility,
          label: (this.getAttribute('aria-label') || this.innerText || this.value || this.tagName || '').toString().slice(0, 80),
        };
      }`,
      returnByValue: true,
    }, this[S.kSessionId])
    const point = result?.value
    if (point === undefined) throw new CdpError('the element could not be measured')
    if (point.width === 0 || point.height === 0) throw new CdpError('the element has no visible box to click')
    if (point.display === 'none' || point.visibility === 'hidden' || point.visibility === 'collapse') {
      throw new CdpError('the element is hidden; open its container first')
    }
    return { x: point.x, y: point.y, text: cleanText(point.label) }
  }

  async [S.kDispatchMouse](point, { button = 'left', clickCount = 1 } = {}) {
    const sessionId = this[S.kSessionId]
    const x = Math.round(point.x)
    const y = Math.round(point.y)
    await this[S.kInput]('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' }, sessionId)
    if (this[S.kDialog] !== null) return
    for (let index = 1; index <= clickCount; index += 1) {
      await this[S.kInput]('Input.dispatchMouseEvent', {
        type: 'mousePressed', x, y, button, buttons: buttonBit(button), clickCount: index,
      }, sessionId)
      if (this[S.kDialog] !== null) return
      await this[S.kInput]('Input.dispatchMouseEvent', {
        type: 'mouseReleased', x, y, button, buttons: 0, clickCount: index,
      }, sessionId)
      if (this[S.kDialog] !== null) return
      if (index < clickCount) await delay(60)
    }
  }

  /**
   * Dispatch one input event, but stop waiting if a JavaScript dialog freezes
   * the page. The pending protocol command is left to settle on its own; the
   * agent can then answer the dialog with browser_handle_dialog.
   * @param {string} method - CDP method.
   * @param {object} params - method parameters.
   * @param {string} sessionId - page session.
   * @returns {Promise<void>}
   */
  async [S.kInput](method, params, sessionId) {
    const record = this[S.kRecordForCdpSession](sessionId)
    const waiters = record !== null ? record.dialogWaiters : this[S.kLegacyDialogWaiters]
    let signal
    const dialog = new Promise((resolve) => {
      signal = resolve
      waiters.add(resolve)
    })
    try {
      const send = this[S.kConn].send(method, params, sessionId)
      send.catch(() => { /* the renderer may stay paused until the dialog is answered */ })
      await Promise.race([send, dialog])
    } finally {
      waiters.delete(signal)
    }
  }

  async [S.kTeardown]() {
    this[S.kClosing] = true
    this[S.kScreencastActive] = false
    this[S.kScreencastRefs] = 0
    this[S.kScreencastFrame] = null
    this[S.kScreencastAt] = 0
    this[S.kScreencastListeners].clear()
    for (const timer of this[S.kScreencastAckTimers].values()) clearTimeout(timer)
    this[S.kScreencastAckTimers].clear()
    this[S.kInitializedPages].clear()
    this[S.kEnabledPages].clear()
    this[S.kPerfInjectedSessions].clear()
    this[S.kMainFrameIds].clear()
    this[S.kPageOwners].clear()
    for (const entry of this[S.kPrimedPages].values()) entry.dispose()
    this[S.kPrimedPages].clear()
    this[S.kPendingDialogs].clear()
    this[S.kSessionTabs].clear()
    this[S.kTabOwners].clear()
    this[S.kSessionCache].clear()
    this[S.kRoutes].clear()
    for (const record of this[S.kContexts].values()) {
      this[S.kSettleDialogWaiters](record)
      record.dialog = null
      record.screencast.listeners.clear()
    }
    this[S.kLegacyDialog] = null
    this[S.kLegacyDialogWaiters].clear()
    this[S.kContexts].clear()
    this[S.kActiveSessionId] = null
    if (this[S.kIdleTimer] !== undefined) {
      clearTimeout(this[S.kIdleTimer])
      this[S.kIdleTimer] = undefined
    }
    const connection = this[S.kConn]
    this[S.kConn] = undefined
    this[S.kSessionId] = undefined
    if (connection !== undefined && !connection.closed) {
      try { await connection.send('Browser.close', {}, undefined) } catch { /* the browser may already be gone */ }
      connection.close()
    }
    const child = this[S.kChild]
    this[S.kChild] = undefined
    if (child !== undefined && child.exitCode === null) {
      await delay(600)
      try { child.kill() } catch { /* already exited */ }
    }
    if (this[S.kActivePortFile] !== undefined) {
      try { await fsp.rm(this[S.kActivePortFile], { force: true }) } catch { /* best effort */ }
      this[S.kActivePortFile] = undefined
    }
    this[S.kState].phase = 'stopped'
    this[S.kState].error = null
  }
}
