/**
 * Typing, waiting, assertions and dialog handling.
 * Mirrored onto BrowserSession.prototype by lib/browser.js.
 * @module dsh-browser-cockpit/lib/session/input
 */

import * as S from './symbols.js'
import { NETWORK_IDLE_MS, WAIT_POLL_MS, buildWaitProbe, clamp, clampAssertTimeout, clampWaitTimeout, delay, describeWaitConditions, isNavigationError, matchesUrl, parseKey, textSnippet, truncate } from './helpers.js'
import { existsSync, realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CdpError } from '../cdp.js'
import { describeTarget, parseTarget } from '../locators.js'
import { assertInsideRoots } from '../paths.js'

export class InputMethods {
  /**
   * Focus one field, replace or append its content, and optionally submit.
   * @param {{ ref?: string, selector?: string, text: string, submit?: boolean, clear?: boolean, append?: boolean }} input - the edit.
   * @returns {Promise<{ label: string }>} the field's label, for the activity log.
   */
  async type(input) {
    await this.ensureStarted()
    this[S.kAssertNoDialog]()
    const sessionId = this[S.kSessionId]
    const objectId = await this[S.kResolveObject](input)
    const label = await this[S.kDescribe](objectId)
    await this[S.kConn].send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: `function (append) {
        if (typeof this.focus === 'function') this.focus();
        const ownerDocument = this.ownerDocument;
        const selectionRoot = ownerDocument && ownerDocument.defaultView ? ownerDocument.defaultView : window;
        if (append === true) {
          if (this.isContentEditable) {
            const range = ownerDocument.createRange();
            range.selectNodeContents(this);
            range.collapse(false);
            const selection = selectionRoot.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
          } else if (typeof this.setSelectionRange === 'function' && typeof this.value === 'string') {
            try { this.setSelectionRange(this.value.length, this.value.length); } catch (error) { /* inputs without selection support */ }
          }
          return true;
        }
        if (this.isContentEditable) {
          const range = ownerDocument.createRange();
          range.selectNodeContents(this);
          const selection = selectionRoot.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
        } else if (typeof this.select === 'function') {
          try { this.select(); } catch (error) { /* inputs without selection support */ }
        }
        return true;
      }`,
      arguments: [{ value: input.append === true }],
      returnByValue: true,
    }, sessionId)
    const text = typeof input.text === 'string' ? input.text : ''
    if (text !== '') {
      await this[S.kInput]('Input.insertText', { text }, sessionId)
      if (this[S.kDialog] !== null) return { label }
    } else if (input.clear === true) await this.press('Backspace')
    if (input.submit === true && this[S.kDialog] === null) await this.press('Enter')
    await delay(200)
    return { label }
  }

  /**
   * Choose an option in a native `<select>` by value, visible label, or index.
   * @param {{ ref?: string, selector?: string }} target - the select element.
   * @param {{ value?: string, label?: string, index?: number }} choice - what to choose.
   * @returns {Promise<{ value: string, label: string, index: number }>}
   */
  async selectOption(target, choice = {}) {
    await this.ensureStarted()
    this[S.kAssertNoDialog]()
    const value = typeof choice.value === 'string' ? choice.value : null
    const label = typeof choice.label === 'string' ? choice.label : null
    const index = Number.isInteger(choice.index) ? choice.index : null
    if (value === null && label === null && index === null) throw new CdpError('selectOption needs value, label, or index')
    const objectId = await this[S.kResolveObject](target)
    const { result, exceptionDetails } = await this[S.kConn].send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: `function (value, label, index) {
        if (!(this instanceof (this.ownerDocument?.defaultView?.HTMLSelectElement ?? HTMLSelectElement))) return { ok: false, error: 'the element is not a <select>' };
        const options = Array.from(this.options);
        let chosen = null;
        if (typeof index === 'number' && index >= 0) chosen = options[index] ?? null;
        else if (typeof value === 'string') chosen = options.find((option) => option.value === value) ?? null;
        else if (typeof label === 'string') {
          chosen = options.find((option) => option.text.trim() === label)
            ?? options.find((option) => option.text.includes(label))
            ?? null;
        }
        if (chosen === null) {
          return {
            ok: false,
            error: 'no matching option',
            options: options.slice(0, 25).map((option) => ({ value: option.value, label: option.text.trim(), selected: option.selected })),
          };
        }
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
        setter.call(this, chosen.value);
        this.dispatchEvent(new Event('input', { bubbles: true }));
        this.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, value: this.value, label: chosen.text.trim(), index: chosen.index };
      }`,
      arguments: [{ value }, { value: label }, { value: index }],
      returnByValue: true,
    }, this[S.kSessionId])
    if (exceptionDetails !== undefined) throw new CdpError('the select could not be changed')
    const info = result?.value
    if (info?.ok !== true) {
      const choices = Array.isArray(info?.options)
        ? ` Available: ${info.options.map((option) => `${option.value}=${option.label}${option.selected ? ' (selected)' : ''}`).join(', ')}`
        : ''
      throw new CdpError(`${info?.error ?? 'cannot select the option'}${choices}`)
    }
    await delay(120)
    return { value: info.value, label: info.label, index: info.index }
  }

  /** @returns {Promise<string[]>} roots a file upload may come from. */
  async [S.kResolvedUploadRoots]() {
    if (this[S.kUploadRoots].length > 0) return this[S.kUploadRoots]
    const roots = []
    if (this[S.kUploadRootsResolver] !== null) {
      try {
        const resolved = await this[S.kUploadRootsResolver](this[S.kActiveSessionId])
        if (Array.isArray(resolved)) {
          for (const entry of resolved) {
            if (typeof entry === 'string' && entry.trim() !== '') roots.push(path.resolve(entry))
          }
        }
      } catch {
        // Fall through to the legacy defaults; an upload must never crash the Host.
      }
    }
    if (roots.length === 0) roots.push(process.cwd())
    const configuredDownload = typeof this[S.kOptions].downloadDir === 'string' ? this[S.kOptions].downloadDir.trim() : ''
    roots.push(configuredDownload !== ''
      ? path.resolve(configuredDownload)
      : path.join(os.homedir(), '.dsh', 'browser-control', 'downloads'))
    return [...new Set(roots.map((entry) => path.resolve(entry)))]
  }

  /**
   * Set files on a file input through the DevTools DOM domain.
   * @param {{ ref?: string, selector?: string }} target - the file input.
   * @param {string[]} files - absolute or relative file paths.
   * @returns {Promise<{ count: number, names: string[] }>}
   */
  async uploadFiles(target, files) {
    await this.ensureStarted()
    this[S.kAssertNoDialog]()
    if (!Array.isArray(files) || files.length === 0) throw new CdpError('uploadFiles needs at least one file path')
    const roots = await this[S.kResolvedUploadRoots]()
    const paths = files.map((file) => {
      const resolved = path.resolve(String(file))
      if (!existsSync(resolved)) throw new CdpError(`file does not exist: ${resolved}`)
      const real = realpathSync.native(resolved)
      assertInsideRoots(real, roots, 'upload file')
      return real
    })
    const objectId = await this[S.kResolveObject](target)
    const { node } = await this[S.kConn].send('DOM.describeNode', { objectId }, this[S.kSessionId])
    if (node?.backendNodeId === undefined) throw new CdpError('the file input could not be resolved')
    try {
      await this[S.kConn].send('DOM.setFileInputFiles', { files: paths, backendNodeId: node.backendNodeId }, this[S.kSessionId])
    } catch (error) {
      throw new CdpError(`cannot set files: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    }
    await delay(150)
    return { count: paths.length, names: paths.map((file) => path.basename(file)) }
  }

  /**
   * Fill several text fields in order with real input events.
   * @param {Array<{ ref?: string, selector?: string, text?: string, value?: string, append?: boolean, clear?: boolean }>} fields - the fields.
   * @returns {Promise<Array<{ label: string, target: string }>>}
   */
  async fillForm(fields) {
    await this.ensureStarted()
    this[S.kAssertNoDialog]()
    if (!Array.isArray(fields) || fields.length === 0) throw new CdpError('fillForm needs at least one field')
    const results = []
    for (const field of fields) {
      if (field === null || typeof field !== 'object') throw new CdpError('each field must be an object')
      const target = typeof field.target === 'string' ? field.target : undefined
      const ref = typeof field.ref === 'string' ? field.ref : undefined
      const selector = typeof field.selector === 'string' ? field.selector : undefined
      if (target === undefined && ref === undefined && selector === undefined) throw new CdpError('each field needs target, ref, or selector')
      if (field.append === true && field.clear === true) throw new CdpError('a field cannot append and clear at the same time')
      const text = typeof field.text === 'string' ? field.text : typeof field.value === 'string' ? field.value : ''
      const filled = await this.type({
        target,
        ref,
        selector,
        text,
        append: field.append === true,
        clear: field.clear === true,
      })
      results.push({ label: filled.label, target: target ?? ref ?? selector ?? '' })
      if (this[S.kDialog] !== null) break
    }
    return results
  }

  /**
   * Read a short human label for one resolved element.
   * @param {string} objectId - remote object of the element.
   * @returns {Promise<string>}
   */
  async [S.kDescribe](objectId) {
    try {
      const { result } = await this[S.kConn].send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function () {
          const attribute = this.getAttribute
            ? (this.getAttribute('aria-label') || this.getAttribute('placeholder') || this.getAttribute('name') || '')
            : '';
          const value = typeof this.value === 'string' ? this.value : '';
          return String(attribute || value || this.tagName || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
        }`,
        returnByValue: true,
      }, this[S.kSessionId])
      return typeof result?.value === 'string' ? result.value : ''
    } catch {
      return ''
    }
  }

  /**
   * Send one key or chord to the page.
   * @param {string} expression - such as Enter, Tab, Escape, Control+A.
   * @returns {Promise<void>}
   */
  async press(expression) {
    await this.ensureStarted()
    this[S.kAssertNoDialog]()
    const sessionId = this[S.kSessionId]
    const parsed = parseKey(expression)
    if (parsed.insert !== undefined) {
      await this[S.kInput]('Input.insertText', { text: parsed.insert }, sessionId)
      await delay(80)
      return
    }
    const { key, code, virtualKeyCode, modifiers, text } = parsed
    const base = { key, code, windowsVirtualKeyCode: virtualKeyCode, nativeVirtualKeyCode: virtualKeyCode, modifiers }
    await this[S.kInput]('Input.dispatchKeyEvent', { ...base, type: 'keyDown', ...(text === undefined ? {} : { text, unmodifiedText: text }) }, sessionId)
    if (this[S.kDialog] !== null) return
    if (text !== undefined && key !== 'Enter') {
      await this[S.kInput]('Input.dispatchKeyEvent', { ...base, type: 'char', text, unmodifiedText: text }, sessionId)
      if (this[S.kDialog] !== null) return
    }
    await this[S.kInput]('Input.dispatchKeyEvent', { ...base, type: 'keyUp' }, sessionId)
    await delay(90)
  }

  /**
   * Scroll the page, or bring one element into view.
   * @param {{ direction?: 'up' | 'down' | 'left' | 'right', amount?: number, ref?: string, selector?: string }} input - the scroll.
   * @returns {Promise<void>}
   */
  async scroll(input = {}) {
    await this.ensureStarted()
    this[S.kAssertNoDialog]()
    const sessionId = this[S.kSessionId]
    if (input.target !== undefined || input.ref !== undefined || input.selector !== undefined) {
      const objectId = await this[S.kResolveObject](input)
      await this[S.kConn].send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: 'function () { this.scrollIntoView({ block: "center", inline: "center" }); return true; }',
        returnByValue: true,
      }, sessionId)
      await delay(150)
      return
    }
    const direction = input.direction ?? 'down'
    const amount = Number.isFinite(input.amount) ? Number(input.amount) : 1
    const step = clamp(amount, 0.25, 10) * 600
    const deltaX = direction === 'left' ? -step : direction === 'right' ? step : 0
    const deltaY = direction === 'up' ? -step : direction === 'down' ? step : 0
    await this[S.kInput]('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: Math.round(this[S.kState].width / 2),
      y: Math.round(this[S.kState].height / 2),
      deltaX,
      deltaY,
      button: 'none',
    }, sessionId)
    await delay(250)
  }

  /**
   * Evaluate one expression in the page.
   * @param {string} expression - JavaScript expression.
   * @returns {Promise<any>}
   */
  async evaluate(expression) {
    await this.ensureStarted()
    this[S.kAssertNoDialog]()
    const { result, exceptionDetails } = await this[S.kConn].send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
      includeCommandLineAPI: true,
      timeout: 15000,
    }, this[S.kSessionId])
    if (exceptionDetails !== undefined) {
      const description = exceptionDetails.exception?.description ?? exceptionDetails.text ?? 'unknown page error'
      throw new CdpError(`the page threw while evaluating: ${truncate(description, 600)}`)
    }
    if (result?.unserializableValue !== undefined && result.value === undefined) return result.unserializableValue
    return result?.value ?? null
  }

  /**
   * Wait until every supplied page condition holds.
   *
   * Conditions are ANDed: `text` (visible body text, case-insensitive by
   * default), `selector` (present and visible), `url` (exact or with `*`
   * wildcards), and `networkIdle` (no tracked requests in flight for 500 ms).
   * Only one condition is required.
   * @param {{ text?: string, selector?: string, url?: string, networkIdle?: boolean, caseSensitive?: boolean, timeoutMs?: number }} conditions - what to wait for.
   * @returns {Promise<{ elapsedMs: number, url: string, title: string }>}
   */
  async waitFor({ text, selector, url, networkIdle = false, caseSensitive = false, timeoutMs } = {}) {
    await this.ensureStarted()
    this[S.kAssertNoDialog]()
    if (text === undefined && selector === undefined && url === undefined && networkIdle !== true) {
      throw new CdpError('waitFor needs at least one condition: text, selector, url, or networkIdle')
    }
    const timeout = clampWaitTimeout(timeoutMs)
    const startedAt = Date.now()
    const deadline = startedAt + timeout
    const expression = text === undefined && selector === undefined && url === undefined
      ? null
      : buildWaitProbe({ text, selector, caseSensitive })
    let last = { url: this[S.kState].url, title: this[S.kState].title }

    for (;;) {
      if (this[S.kDialog] !== null) this[S.kAssertNoDialog]()
      let probe = null
      if (expression !== null) {
        try {
          probe = await this.evaluate(expression)
        } catch (error) {
          if (this[S.kConn] === undefined || this[S.kConn].closed) {
            throw new CdpError('the browser connection closed while waiting', { cause: error })
          }
          // Navigation destroys the execution context; poll again until the deadline.
          if (!isNavigationError(error)) throw error
        }
      }
      if (probe !== null && typeof probe === 'object') {
        if (typeof probe.selectorError === 'string' && probe.selectorError !== '') {
          throw new CdpError(`invalid selector "${selector}": ${probe.selectorError}`)
        }
        last = {
          url: typeof probe.href === 'string' ? probe.href : last.url,
          title: typeof probe.title === 'string' ? probe.title : last.title,
        }
      } else {
        last = { url: this[S.kState].url, title: this[S.kState].title }
      }

      const textOk = text === undefined || probe?.textOk === true
      const selectorOk = selector === undefined || probe?.selectorOk === true
      const urlOk = url === undefined || matchesUrl(last.url, url)
      const idleOk = networkIdle !== true || this[S.kIsNetworkIdle]()
      if (textOk && selectorOk && urlOk && idleOk) {
        return { elapsedMs: Date.now() - startedAt, url: last.url, title: last.title }
      }
      if (Date.now() >= deadline) {
        const waited = Date.now() - startedAt
        const wanted = describeWaitConditions({ text, selector, url, networkIdle })
        throw new CdpError(`timed out after ${waited}ms waiting for ${wanted}; current URL: ${last.url || '(empty)'}`
          + `${last.title === '' ? '' : `, title: "${last.title}"`}. The page may still be loading; raise timeoutMs or call browser_snapshot to inspect.`)
      }
      await delay(WAIT_POLL_MS)
    }
  }

  /**
   * Poll one deterministic assertion until it passes or times out.
   *
   * A false assertion is a normal result (`ok: false`), not a protocol error:
   * the agent needs the actual value to decide what to do next.
   * @param {{ condition: string, target?: string, ref?: string, selector?: string, text?: string, value?: string, checked?: boolean, url?: string, title?: string, count?: number, caseSensitive?: boolean, timeoutMs?: number }} input - the assertion.
   * @returns {Promise<{ ok: boolean, label: string, expected: string, actual: string, elapsedMs: number }>}
   */
  async assert(input = {}) {
    await this.ensureStarted()
    this[S.kAssertNoDialog]()
    const timeout = clampAssertTimeout(input.timeoutMs)
    const startedAt = Date.now()
    let last = null
    for (;;) {
      try {
        last = await this[S.kProbeAssertion](input)
      } catch (error) {
        if (this[S.kConn] === undefined || this[S.kConn].closed) throw error
        last = {
          ok: false,
          label: String(input.condition ?? 'assertion'),
          expected: 'a readable page',
          actual: error instanceof Error ? error.message : String(error),
        }
      }
      if (last.ok) return { ...last, elapsedMs: Date.now() - startedAt }
      if (Date.now() - startedAt >= timeout) return { ...last, elapsedMs: Date.now() - startedAt }
      await delay(WAIT_POLL_MS)
    }
  }

  /**
   * Evaluate one assertion once.
   * @param {object} input - assertion fields.
   * @returns {Promise<{ ok: boolean, label: string, expected: string, actual: string }>}
   */
  async [S.kProbeAssertion](input) {
    const condition = String(input.condition ?? '')
    const caseSensitive = input.caseSensitive === true
    if (condition === 'textVisible' || condition === 'textHidden') {
      const text = String(input.text ?? '')
      const { result } = await this[S.kConn].send('Runtime.evaluate', {
        expression: "(document.body ? document.body.innerText : '').slice(0, 8000)",
        returnByValue: true,
      }, this[S.kSessionId])
      const body = typeof result?.value === 'string' ? result.value : ''
      const haystack = caseSensitive ? body : body.toLowerCase()
      const needle = caseSensitive ? text : text.toLowerCase()
      const found = haystack.includes(needle)
      const ok = condition === 'textVisible' ? found : !found
      return {
        ok,
        label: `${condition === 'textVisible' ? 'text visible' : 'text hidden'} ${JSON.stringify(text)}`,
        expected: condition === 'textVisible' ? 'present in visible text' : 'absent from visible text',
        actual: found ? `present${textSnippet(body, text, caseSensitive)}` : 'not present',
      }
    }
    if (condition === 'elementVisible' || condition === 'elementHidden') {
      const found = await this[S.kResolveElements](input, { includeHidden: true })
      const label = describeTarget(found.spec)
      if (found.objectIds.length === 0) {
        return {
          ok: condition === 'elementHidden',
          label,
          expected: condition === 'elementVisible' ? 'visible' : 'hidden',
          actual: 'not found',
        }
      }
      if (found.objectIds.length > 1) {
        const candidates = await this[S.kDescribeElements](found.arrayObjectId)
        return {
          ok: false,
          label,
          expected: 'one element',
          actual: `${found.objectIds.length} matches${candidates === '' ? '' : `: ${candidates}`}`,
        }
      }
      const info = await this[S.kElementVisibility](found.objectIds[0])
      const ok = condition === 'elementVisible' ? info.visible : !info.visible
      return {
        ok,
        label,
        expected: condition === 'elementVisible' ? 'visible' : 'hidden',
        actual: `${info.visible ? 'visible' : 'hidden'} (${info.reason})`,
      }
    }
    if (condition === 'value') {
      const objectId = await this[S.kResolveObject](input, { includeHidden: true })
      const { result } = await this[S.kConn].send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: 'function () { return this.value === undefined || this.value === null ? null : String(this.value); }',
        returnByValue: true,
      }, this[S.kSessionId])
      const actual = result?.value ?? null
      const expected = String(input.value ?? '')
      return {
        ok: actual === expected,
        label: `value of ${describeTarget(parseTarget(input))}`,
        expected: JSON.stringify(expected),
        actual: JSON.stringify(actual),
      }
    }
    if (condition === 'checked') {
      const objectId = await this[S.kResolveObject](input, { includeHidden: true })
      const { result } = await this[S.kConn].send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: 'function () { return this.checked === true; }',
        returnByValue: true,
      }, this[S.kSessionId])
      const actual = result?.value === true
      const expected = input.checked !== false
      return {
        ok: actual === expected,
        label: `checked state of ${describeTarget(parseTarget(input))}`,
        expected: String(expected),
        actual: String(actual),
      }
    }
    if (condition === 'url') {
      await this[S.kRefreshIdentity]()
      const expected = String(input.url ?? '')
      return {
        ok: matchesUrl(this[S.kState].url, expected),
        label: 'page URL',
        expected,
        actual: this[S.kState].url === '' ? '(empty)' : this[S.kState].url,
      }
    }
    if (condition === 'title') {
      await this[S.kRefreshIdentity]()
      const expected = String(input.title ?? '')
      return {
        ok: this[S.kState].title === expected,
        label: 'page title',
        expected: JSON.stringify(expected),
        actual: JSON.stringify(this[S.kState].title),
      }
    }
    if (condition === 'count') {
      const found = await this[S.kResolveElements](input, { includeHidden: true })
      const expected = Number(input.count)
      return {
        ok: found.objectIds.length === expected,
        label: `count of ${describeTarget(found.spec)}`,
        expected: String(expected),
        actual: String(found.objectIds.length),
      }
    }
    throw new CdpError(`unknown assertion condition "${condition}"`)
  }

  /**
   * Answer a JavaScript dialog that is waiting under `dialogBehavior: "manual"`.
   * @param {{ accept?: boolean, promptText?: string }} [answer] - true accepts, false dismisses.
   * @returns {Promise<{ type: string, message: string, accepted: boolean }>} the answered dialog.
   */
  async handleDialog({ accept = false, promptText } = {}) {
    await this.ensureStarted()
    const record = this[S.kContextRecord](this[S.kActiveSessionId])
    const info = record === null ? this[S.kLegacyDialog] : record.dialog
    if (info === null) {
      throw new CdpError(`no JavaScript dialog is waiting; the current dialogBehavior is "${this[S.kOptions].dialogBehavior}"`)
    }
    const shouldAccept = accept === true
    // Answer on the page that opened the dialog: the tool wrapper has already
    // activated the caller's conversation, so that page is normally the active
    // one, but background dialogs are tracked with their own page session.
    const pageSession = typeof info.pageSessionId === 'string' ? info.pageSessionId : this[S.kSessionId]
    await this[S.kConn].send('Page.handleJavaScriptDialog', {
      accept: shouldAccept,
      ...(shouldAccept && info.type === 'prompt' ? { promptText: typeof promptText === 'string' ? promptText : info.defaultPrompt } : {}),
    }, pageSession)
    if (record === null) {
      this[S.kLegacyDialog] = null
    } else {
      record.dialog = null
      record.lastActivityAt = Date.now()
    }
    this[S.kPushConsole]('warn', `dialog ${info.type} ${shouldAccept ? 'accepted' : 'dismissed'}: ${info.message}`, info.url,
      {}, record === null ? null : record.console, record === null ? '' : record.sessionId)
    if (record !== null) await this[S.kResumeRecordPage](record)
    return { ...info, accepted: shouldAccept }
  }

  /**
   * Record one dialog on its owning record and release tools waiting on it.
   * @param {object | null} record - owning conversation record; null for legacy pages.
   * @param {object} params - Page.javascriptDialogOpening payload.
   * @param {string | undefined} sessionId - page session that opened the dialog.
   * @returns {void}
   */
  [S.kHandleDialogOpening](record, params, sessionId) {
    const info = {
      type: String(params.type ?? 'alert'),
      message: String(params.message ?? '').slice(0, 2000),
      defaultPrompt: typeof params.defaultPrompt === 'string' ? params.defaultPrompt : '',
      url: typeof params.url === 'string' ? params.url : (record?.url ?? this[S.kState].url),
      openedAt: Date.now(),
      pageSessionId: typeof sessionId === 'string' ? sessionId : this[S.kSessionId],
    }
    // A generated input event can pause the renderer until the dialog is
    // answered; release the tools waiting on this conversation's page so the
    // agent can answer the dialog instead of timing out on Input.dispatch*.
    if (record !== null) {
      this[S.kSettleDialogWaiters](record)
    } else {
      for (const resolve of this[S.kLegacyDialogWaiters]) resolve()
      this[S.kLegacyDialogWaiters].clear()
    }
    const target = record === null ? null : record.console
    const owner = record === null ? '' : record.sessionId
    if (this[S.kOptions].dialogBehavior === 'manual' && info.type !== 'beforeunload') {
      if (record !== null) {
        // The same page may be observed by a priming listener and the page
        // listener during the handoff; keep the original dialog object.
        if (record.dialog !== null && record.dialog.pageSessionId === info.pageSessionId) return
        record.dialog = info
        record.lastActivityAt = Date.now()
      } else if (sessionId === undefined || sessionId === this[S.kSessionId]) {
        this[S.kLegacyDialog] = info
      } else if (typeof sessionId === 'string') {
        // A followed popup can raise a manual dialog before its owner is
        // established. Keep it on the page session and adopt it when ownership
        // is recorded; never answer it on the wrong conversation's behalf.
        if (this[S.kPendingDialogs].has(sessionId)) return
        this[S.kPendingDialogs].set(sessionId, info)
      } else {
        return
      }
      this[S.kPushConsole]('warn', `dialog waiting (${info.type}): ${info.message}; call browser_handle_dialog`, info.url, {}, target, owner)
      return
    }
    // beforeunload must be accepted or navigation/close would hang.
    const accept = info.type === 'beforeunload' || this[S.kOptions].dialogBehavior === 'accept'
    const pageSession = typeof sessionId === 'string' ? sessionId : this[S.kSessionId]
    if (this[S.kConn] !== undefined) {
      this[S.kConn].send('Page.handleJavaScriptDialog', {
        accept,
        ...(accept && info.type === 'prompt' ? { promptText: info.defaultPrompt } : {}),
      }, pageSession).catch(() => { /* the dialog may already be gone */ })
    }
    this[S.kPushConsole]('warn', `dialog ${info.type} ${accept ? 'accepted' : 'dismissed'}: ${info.message}`, info.url, {}, target, owner)
  }

  /** @param {object | null} record - record whose dialog closed. @param {string} [sessionId] - page session that closed it. */
  [S.kHandleDialogClosed](record, sessionId) {
    if (typeof sessionId === 'string') this[S.kPendingDialogs].delete(sessionId)
    if (record === null) {
      if (this[S.kLegacyDialog] !== null && (sessionId === undefined || this[S.kLegacyDialog].pageSessionId === sessionId)) this[S.kLegacyDialog] = null
      return
    }
    if (record.dialog !== null && (sessionId === undefined || record.dialog.pageSessionId === sessionId)) {
      record.dialog = null
      record.lastActivityAt = Date.now()
      // A failed background attempt will be retried on the next tool entry.
      void this[S.kResumeRecordPage](record).catch(() => {})
    }
  }

  /** Whether no tracked request is in flight and the network has been quiet for 500 ms. */
  [S.kIsNetworkIdle]() {
    if (this[S.kRequests].size > 0) return false
    return this[S.kNetworkActivityAt] === 0 || Date.now() - this[S.kNetworkActivityAt] >= NETWORK_IDLE_MS
  }

  /** Reject page operations while a manual dialog is waiting. */
  [S.kAssertNoDialog]() {
    const info = this[S.kDialog]
    if (info === null) return
    throw new CdpError(`a JavaScript ${info.type} dialog is open ("${truncate(info.message, 200)}"); `
      + 'call browser_handle_dialog with accept true or false first')
  }
}
