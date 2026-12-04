/**
 * Render the v1.6 panel with realistic overview data using a tiny hook runtime.
 * This catches broken data branches that the empty-state smoke test cannot see.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const overview = {
  activeSessionId: 's2',
  sessions: [
    {
      sessionId: 's1', title: 'Session A', url: 'https://example.test/a', pageTitle: 'A',
      running: true, phase: 'running', active: false, errorCount: 0, recentErrors: [],
      createdAt: 1, lastActivityAt: 1, hasFrame: true, width: 1280, height: 800,
    },
    {
      sessionId: 's2', title: 'Session B', url: 'https://example.test/b', pageTitle: 'B',
      running: true, phase: 'running', active: true, errorCount: 2,
      recentErrors: [{ text: 'TypeError: demo', at: 2, url: 'https://example.test/b' }],
      createdAt: 2, lastActivityAt: 2, hasFrame: true, width: 1280, height: 800,
    },
    {
      sessionId: 's3', title: 'Session C', url: 'about:blank', pageTitle: '', running: false,
      phase: 'stopped', active: false, errorCount: 0, recentErrors: [],
      createdAt: 3, lastActivityAt: 3, hasFrame: false, width: 1280, height: 800,
    },
  ],
}
const state = {
  width: 1280,
  height: 800,
  running: true,
  phase: 'running',
  activeSessionId: 's2',
  sessionCount: 3,
  url: 'https://example.test/b',
  title: 'B',
  errorCount: 2,
  recentErrors: overview.sessions[1].recentErrors,
  sessions: overview.sessions,
}
const conversations = [
  { sessionId: 's1', title: 'Session A', hasBrowser: true, createdAt: 1 },
  { sessionId: 's2', title: 'Session B', hasBrowser: true, createdAt: 2 },
  { sessionId: 's3', title: 'Session C', hasBrowser: false, createdAt: 3 },
]
const activity = [
  { id: 'a1', kind: 'network', status: 'ok', sessionId: 's2', at: 1, durationMs: 2, source: 'agent', detail: {} },
  { id: 'a2', kind: 'network', status: 'ok', sessionId: 's2', at: 2, durationMs: 2, source: 'agent', detail: {} },
  { id: 'a3', kind: 'click', status: 'ok', sessionId: 's2', at: 3, durationMs: 2, source: 'agent', detail: {} },
  { id: 'a4', kind: 'open', status: 'ok', sessionId: 's2', at: 4, durationMs: 2, source: 'agent', detail: {} },
]

let loaded = null
let dirty = false
let hookIndex = 0
let hookSlots = []
let effects = []
let storage = new Map()

const fakeNode = {
  getBoundingClientRect() {
    return { width: 1200, height: 800, top: 0, left: 0, right: 1200, bottom: 800 }
  },
  contains() {
    return false
  },
}
const eventTarget = {
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent() {},
}
const windowStub = {
  __ModuleLoader__: { load(definition) { loaded = definition } },
  innerWidth: 1200,
  localStorage: {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  },
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent() {},
}
const documentStub = {
  querySelector: () => fakeNode,
  createElement: () => fakeNode,
  addEventListener() {},
  removeEventListener() {},
}
globalThis.window = windowStub
globalThis.document = documentStub
globalThis.localStorage = windowStub.localStorage
globalThis.EventSource = class {
  constructor(url) {
    this.url = url
  }
  addEventListener(type, callback) {
    if (type === 'frame' && this.url.split('?')[0].endsWith('/stream')) callback({ data: 'sample' })
  }
  close() {}
}
globalThis.Image = class {
  set src(value) {
    this._src = value
  }
  get src() {
    return this._src
  }
}
globalThis.ResizeObserver = class {
  constructor(callback) {
    this.callback = callback
  }
  observe() {
    this.callback([{ contentRect: { width: 1200 } }])
  }
  disconnect() {}
}
globalThis.CustomEvent = class {
  constructor(type, init = {}) {
    this.type = type
    this.detail = init.detail
  }
}
globalThis.setInterval = () => 1
globalThis.clearInterval = () => {}
globalThis.setTimeout = () => 1
globalThis.clearTimeout = () => {}
globalThis.URL.createObjectURL = () => 'blob:fake'
globalThis.URL.revokeObjectURL = () => {}
globalThis.fetch = async (url) => {
  const path = String(url)
  if (path.includes('/overview/stream')) throw new Error('no SSE in test')
  if (path.includes('/overview')) return { ok: true, json: async () => overview }
  if (path.includes('/sessions')) return { ok: true, json: async () => ({ sessions: conversations }) }
  if (path.includes('/activity')) return { ok: true, json: async () => ({ entries: activity, current: { source: 'agent', sessionId: 's2', at: 4, kind: 'open', detail: {} }, lastId: 'a4' }) }
  if (path.includes('/state')) return { ok: true, json: async () => state }
  return { ok: true, json: async () => ({}) }
}

const React = {
  Fragment: Symbol('Fragment'),
  createElement(type, props, ...children) {
    return { type, props: { ...(props ?? {}), children } }
  },
  useState(initial) {
    const index = hookIndex++
    if (hookSlots[index] === undefined) {
      hookSlots[index] = { value: typeof initial === 'function' ? initial() : initial }
    }
    const slot = hookSlots[index]
    return [slot.value, (next) => {
      slot.value = typeof next === 'function' ? next(slot.value) : next
      dirty = true
    }]
  },
  useEffect(fn, deps) {
    const index = hookIndex++
    const previous = hookSlots[index]
    const same = previous !== undefined && Array.isArray(deps) && Array.isArray(previous.deps)
      && deps.length === previous.deps.length && deps.every((value, i) => Object.is(value, previous.deps[i]))
    if (same || (previous !== undefined && deps === undefined)) return
    if (previous !== undefined && typeof previous.cleanup === 'function') previous.cleanup()
    const slot = { deps: Array.isArray(deps) ? deps.slice() : undefined, cleanup: undefined }
    hookSlots[index] = slot
    effects.push(() => {
      const cleanup = fn()
      if (typeof cleanup === 'function') slot.cleanup = cleanup
    })
  },
  useRef() {
    const index = hookIndex++
    if (hookSlots[index] === undefined) hookSlots[index] = { value: { current: fakeNode } }
    return hookSlots[index].value
  },
}

vm.runInThisContext(fs.readFileSync('client.js', 'utf8'), { filename: 'client.js' })
if (loaded === null) throw new Error('module loader was not called')
const components = new Map()
const ctx = {
  effect(fn) { fn() },
  locale: { register() {}, bind() { return (key) => key } },
  slots: {
    inject(name, callback) { callback({ register(definition, component) { components.set(definition.name, component) } }) },
    register(definition, component) { components.set(definition.name, component) },
  },
  inject(services, callback) {
    callback({
      ...this,
      sidebarRightTabs: { register() {} },
      sidebarRight: { registerCloseHandler() {} },
      layout: {},
    })
  },
}
loaded.factory((id) => {
  if (id === 'react') return React
  throw new Error(`unexpected require: ${id}`)
}).apply(ctx)
const Panel = components.get('main')
if (typeof Panel !== 'function') throw new Error('main panel was not registered')

function classes(tree, out = []) {
  if (Array.isArray(tree)) {
    for (const child of tree) classes(child, out)
    return out
  }
  if (tree === null || typeof tree !== 'object') return out
  if (typeof tree.props?.className === 'string') out.push(...tree.props.className.split(/\s+/u))
  if (Array.isArray(tree.props?.children)) classes(tree.props.children, out)
  return out
}

function findNode(tree, predicate) {
  if (Array.isArray(tree)) {
    for (const child of tree) {
      const hit = findNode(child, predicate)
      if (hit !== undefined) return hit
    }
    return undefined
  }
  if (tree === null || typeof tree !== 'object') return undefined
  if (predicate(tree)) return tree
  return findNode(tree.props?.children, predicate)
}

function findNodes(tree, predicate, out = []) {
  if (Array.isArray(tree)) {
    for (const child of tree) findNodes(child, predicate, out)
    return out
  }
  if (tree === null || typeof tree !== 'object') return out
  if (predicate(tree)) out.push(tree)
  findNodes(tree.props?.children, predicate, out)
  return out
}

function findText(tree) {
  if (Array.isArray(tree)) return tree.map(findText).join('')
  if (typeof tree === 'string' || typeof tree === 'number') return String(tree)
  if (tree === null || typeof tree !== 'object') return ''
  return findText(tree.props?.children)
}

async function render(Component = Panel, reset = true, props = {}) {
  if (reset) hookSlots = []
  hookIndex = 0
  effects = []
  dirty = false
  let tree = null
  for (let pass = 0; pass < 8; pass += 1) {
    hookIndex = 0
    effects = []
    dirty = false
    tree = Component({ t: (key) => key, sessionId: 's2', onActivate() {}, onGoChat: () => {}, ...props })
    for (const effect of effects) effect()
    await new Promise((resolve) => setImmediate(resolve))
    if (!dirty) return tree
  }
  return tree
}

storage.set('dsh.browser-cockpit.view', 'grid')
const grid = await render()
let list = classes(grid)
assert.equal(list.includes('dsh-bc16-overview'), true, 'overview layout is missing')
assert.equal(list.filter((name) => name === 'dsh-bc16-card').length, 3, 'expected three browser cards')
assert.equal(list.filter((name) => name === 'is-lead').length, 1, 'expected one lead card')
assert.equal(list.filter((name) => name === 'is-side').length, 2, 'expected two side cards')
assert.equal(list.includes('dsh-bc16-others'), true, 'others column is missing')
assert.equal(list.filter((name) => name === 'is-agent').length, 1, 'the active agent session must be marked')
assert.equal(list.includes('dsh-bc16-new'), false, 'manual new-browser entry must be gone')
assert.equal(list.includes('dsh-bc16-tile'), false, 'legacy grid tiles must be gone')
assert.equal(list.includes('dsh-bc16-rail'), false, 'the activity rail must not sit beside the preview any more')

const leadCard = findNode(grid, (node) => typeof node.props?.className === 'string' && node.props.className.includes('is-lead'))
assert.ok(leadCard, 'lead card node is missing')
leadCard.props.onClick()
const detail = await render(Panel, false)
list = classes(detail)
assert.equal(list.includes('dsh-bc16-detail'), true, 'detail view is missing')
assert.equal(list.includes('dsh-bc16-canvas'), true, 'detail canvas is missing')
assert.equal(list.includes('dsh-bc16-others'), false, 'detail view must not render the other-browser list')

const logsButton = findNode(detail, (node) => node.type === 'button' && findText(node).includes('·'))
assert.ok(logsButton, 'activity toggle is missing in the detail view')
assert.equal(logsButton.props['aria-expanded'], false, 'activity starts collapsed')
logsButton.props.onClick()
const withLogs = await render(Panel, false)
assert.equal(classes(withLogs).includes('dsh-bc16-logs'), true, 'activity log did not expand inside the panel')

const backButton = findNode(withLogs, (node) => node.type === 'button' && findText(node) === '‹')
assert.ok(backButton, 'back-to-overview control is missing')
backButton.props.onClick()
const back = await render(Panel, false)
assert.equal(classes(back).includes('dsh-bc16-overview'), true, 'back must return to the overview')

overview.sessions = []
overview.activeSessionId = null
let wentToChat = false
const empty = await render(Panel, true, { onGoChat: () => { wentToChat = true } })
list = classes(empty)
assert.equal(list.includes('dsh-bc16-empty'), true, 'empty state is missing')
const cta = findNode(empty, (node) => node.type === 'button' && typeof node.props?.className === 'string' && node.props.className.includes('is-live'))
assert.ok(cta, 'empty-state CTA is missing')
cta.props.onClick()
assert.equal(wentToChat, true, 'empty-state CTA must return to the conversation')

console.log('ok client data states: agent-first overview, agent marker, read-only detail, collapsed activity, empty CTA')


const Tab = components.get('sidebar.right.pane.tab')
assert.equal(typeof Tab, 'function', 'right browser tab was not registered')
const tab = await render(Tab)
const [tabStyle, statusBar, stage, , activityList] = tab.props.children
assert.equal(statusBar.props.className, 'dsh-bc-tab-stagebar')
assert.equal(stage.props.style.aspectRatio, '1280 / 800')
assert.match(tabStyle.props.children[0], /\.dsh-bc-tab-stage\.has-frame\{width:100%/)
const [rows] = activityList.props.children
const [row] = rows[0].props.children
assert.equal(row.type, 'button')
assert.equal(row.props['aria-expanded'], false)
row.props.onClick()
const expanded = await render(Tab, false)
assert.ok(classes(expanded).includes('dsh-bc-tab-detail'), 'an activity without a thumbnail must still expand')
console.log('ok right tab scales the active frame and expands activity details')
