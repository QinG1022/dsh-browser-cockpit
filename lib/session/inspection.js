/**
 * Page inspection: snapshots and accessibility outlines.
 * Mirrored onto BrowserSession.prototype by lib/browser.js.
 * @module dsh-browser-cockpit/lib/session/inspection
 */

import * as S from './symbols.js'
import { AX_LINE_LIMIT, axStateSuffix, clamp, cleanText, truncate } from './helpers.js'

export class InspectionMethods {
  async snapshot({ interactiveOnly = false, boxes = false, depth, maxNodes } = {}) {
    await this.ensureStarted()
    this[S.kAssertNoDialog]()
    await this[S.kRefreshIdentity]()
    const maxDepth = clamp(depth ?? 50, 1, 50)
    const nodeLimit = clamp(maxNodes ?? AX_LINE_LIMIT, 20, 2000)
    const sessionId = this[S.kSessionId]
    await this[S.kConn].send('Accessibility.enable', {}, sessionId)
    const { nodes = [] } = await this[S.kConn].send('Accessibility.getFullAXTree', {}, sessionId)
    this[S.kRefs].clear()
    const byId = new Map(nodes.map((node) => [node.nodeId, node]))
    const roots = nodes.filter((node) => node.parentId === undefined || !byId.has(node.parentId))
    const lines = []
    const lineRefs = []
    const refEntries = []
    let truncated = false
    const interactiveRoles = new Set([
      'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'option', 'checkbox', 'radio',
      'switch', 'slider', 'spinbutton', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'treeitem', 'gridcell',
      'DisclosureTriangle',
    ])
    const skippedRoles = new Set(['none', 'generic', 'presentation', 'InlineTextBox', 'LineBreak', 'RootWebArea', 'WebArea'])
    const walk = (node, depth, parentName, level = 0, lookup = byId) => {
      if (level > maxDepth) return
      if (lines.length >= nodeLimit) {
        truncated = true
        return
      }
      if (node === undefined) return
      const role = node.role?.value ?? ''
      const name = cleanText(node.name?.value)
      const ignored = node.ignored === true
      let nextDepth = depth
      if (!ignored) {
        let line = ''
        let ref = ''
        if (interactiveRoles.has(role) && node.backendDOMNodeId !== undefined) {
          ref = `e${this[S.kRefs].size + 1}`
          this[S.kRefs].set(ref, node.backendDOMNodeId)
          refEntries.push({ ref, backendNodeId: node.backendDOMNodeId })
          line = `${interactiveOnly ? '' : '  '.repeat(depth)}- ${role}${name === '' ? '' : ` "${truncate(name, 110)}"`} [ref=${ref}]${axStateSuffix(node, role, byId)}`
          nextDepth = depth + 1
        } else if (!interactiveOnly && role === 'heading' && name !== '') {
          line = `${'  '.repeat(depth)}- heading "${truncate(name, 110)}"`
          nextDepth = depth + 1
        } else if (!interactiveOnly && role === 'StaticText' && name !== '' && name !== parentName) {
          line = `${'  '.repeat(depth)}- ${truncate(name, 110)}`
        } else if (!interactiveOnly && !skippedRoles.has(role) && name !== '') {
          line = `${'  '.repeat(depth)}- ${role} "${truncate(name, 110)}"`
          nextDepth = depth + 1
        }
        if (line !== '') {
          lines.push(line)
          lineRefs.push(ref)
        }
      }
      for (const childId of node.childIds ?? []) walk(lookup.get(childId), nextDepth, name === '' ? parentName : name, level + 1, lookup)
    }
    for (const root of roots) walk(root, 0, '')
    const frames = await this[S.kSameOriginFrames]()
    for (const frame of frames) {
      if (frame.url === this[S.kState].url) continue
      try {
        const { nodes: frameNodes = [] } = await this[S.kConn].send('Accessibility.getFullAXTree', { frameId: frame.id }, sessionId)
        if (frameNodes.length === 0) continue
        const frameById = new Map(frameNodes.map((node) => [node.nodeId, node]))
        const frameRoots = frameNodes.filter((node) => node.parentId === undefined || !frameById.has(node.parentId))
        const frameTitle = frame.name === '' ? frame.url : frame.name
        lines.push(`${interactiveOnly ? '' : '  '}- iframe "${truncate(frameTitle, 80)}"`)
        lineRefs.push('')
        for (const root of frameRoots) walk(root, interactiveOnly ? 0 : 1, '', 0, frameById)
      } catch {
        // A detached or cross-process frame cannot be read this way.
      }
    }
    if (boxes && refEntries.length > 0) {
      const boxesByRef = await this[S.kReadBoxes](refEntries)
      for (let index = 0; index < lines.length; index += 1) {
        const box = boxesByRef.get(lineRefs[index])
        if (box !== undefined) lines[index] += ` [box=${box.x},${box.y},${box.width},${box.height}]`
      }
    }
    let text = ''
    if (!interactiveOnly) {
      const { result } = await this[S.kConn].send('Runtime.evaluate', {
        expression: "(document.body ? document.body.innerText : '').slice(0, 4000)",
        returnByValue: true,
      }, sessionId)
      text = typeof result?.value === 'string' ? result.value : ''
    }
    return {
      url: this[S.kState].url,
      title: this[S.kState].title,
      viewport: { width: this[S.kState].width, height: this[S.kState].height },
      outline: lines.join('\n'),
      text,
      refs: this[S.kRefs].size,
      truncated,
    }
  }
}
