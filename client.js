/**
 * Browser control panel: the left sidebar entry and its live page view.
 *
 * The panel is a plain React component registered into `sidebar.panellist`
 * (the icon) and `main` (the page). It talks to its own Host half over the
 * local panel routes, so it needs no generated Remote namespace and keeps
 * working across Harness restarts.
 */
window.__ModuleLoader__.load({
  id: 'dsh-browser-cockpit',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useState } = React

    const NS = 'browserControl'
    const PANEL_ID = 'browser-control'
    const BROWSER_TAB_ID = 'dsh-browser-cockpit/tab'
    const BROWSER_TAB_KIND = 'browserControl'
    const BASE = '/plugin/browser-control/'
    const SELF_ORIGIN = typeof location === 'undefined' ? '' : location.origin
    const withSelfOrigin = (url) => `${url}${url.includes('?') ? '&' : '?'}origin=${encodeURIComponent(SELF_ORIGIN)}`
    const PRESETS = [
      { key: 'desktop', width: 1440, height: 900 },
      { key: 'laptop', width: 1280, height: 800 },
      { key: 'tablet', width: 820, height: 1180 },
      { key: 'phone', width: 390, height: 844 },
    ]
    const FRESH_MS = 4000

    /**
     * One shared state/activity feed for every surface (left panel, right tab,
     * composer strip). Mounting a second surface must not double the polling;
     * the last unmount stops the loops and a remount resumes them.
     */
    const FEED = {
      state: null,
      activity: [],
      current: null,
      offline: false,
      loaded: false,
      lastId: 0,
      refs: 0,
      active: false,
      generation: 0,
      listeners: new Set(),
    }

    function notifyFeed() {
      for (const listener of FEED.listeners) {
        try {
          listener()
        } catch {
          // A broken subscriber must not stop the others.
        }
      }
    }

    function laterFeed(generation, task, delay) {
      if (!FEED.active || generation !== FEED.generation) return
      setTimeout(task, delay)
    }

    function pollFeedState(generation) {
      if (!FEED.active || generation !== FEED.generation) return
      fetch(`${BASE}state`, { cache: 'no-store' })
        .then(async (response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          return response.json()
        })
        .then((next) => {
          if (!FEED.active || generation !== FEED.generation) return
          FEED.state = next
          FEED.offline = false
          notifyFeed()
        })
        .catch(() => {
          if (!FEED.active || generation !== FEED.generation) return
          FEED.offline = true
          if (FEED.state === null) FEED.state = { running: false, phase: 'stopped' }
          notifyFeed()
        })
        .finally(() => laterFeed(generation, () => pollFeedState(generation), 2500))
    }

    function pollFeedActivity(generation) {
      if (!FEED.active || generation !== FEED.generation) return
      fetch(`${BASE}activity?since=${FEED.lastId}`, { cache: 'no-store' })
        .then(async (response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          return response.json()
        })
        .then((payload) => {
          if (!FEED.active || generation !== FEED.generation) return
          FEED.current = payload.current ?? null
          if (typeof payload.lastId === 'number') {
            if (payload.lastId < FEED.lastId) {
              // A restarted Host restarts ids; rebaseline instead of treating its history as new actions.
              FEED.lastId = 0
              FEED.loaded = false
              FEED.activity = []
            } else {
              FEED.lastId = payload.lastId
            }
          }
          if (Array.isArray(payload.entries) && payload.entries.length > 0) {
            const merged = new Map(FEED.activity.map((entry) => [entry.id, entry]))
            for (const entry of payload.entries) merged.set(entry.id, entry)
            FEED.activity = [...merged.values()].sort((left, right) => right.id - left.id).slice(0, 60)
          }
          FEED.loaded = true
          notifyFeed()
        })
        .catch(() => {
          // Keep the previous feed; the next tick retries.
        })
        .finally(() => laterFeed(generation, () => pollFeedActivity(generation), 1200))
    }

    function beginFeed() {
      if (FEED.active) return
      FEED.active = true
      FEED.generation += 1
      const generation = FEED.generation
      pollFeedState(generation)
      pollFeedActivity(generation)
    }

    function endFeed() {
      FEED.refs = Math.max(0, FEED.refs - 1)
      if (FEED.refs > 0) return
      FEED.active = false
      FEED.generation += 1
    }

    function subscribeFeed(listener) {
      FEED.listeners.add(listener)
      FEED.refs += 1
      beginFeed()
      return () => {
        FEED.listeners.delete(listener)
        endFeed()
      }
    }

    /** Replace the shared state after a panel action so every surface updates at once. */
    function updateFeedState(next) {
      if (next === null || typeof next !== 'object') return
      FEED.state = next
      FEED.offline = false
      notifyFeed()
    }

    /**
     * Restart the shared polling loops now. Bumping the generation retires the
     * loops already in flight, so a manual retry never doubles them.
     */
    function refreshFeed() {
      if (!FEED.active) return
      FEED.offline = false
      FEED.generation += 1
      const generation = FEED.generation
      notifyFeed()
      pollFeedState(generation)
      pollFeedActivity(generation)
    }

    function useSharedFeed() {
      const [, setTick] = useState(0)
      useEffect(() => subscribeFeed(() => setTick((value) => value + 1)), [])
      return FEED
    }

    const EN = {
      panel: 'Browser',
      title: 'Browser cockpit',
      subtitle: 'Inspect a running local page in Chrome together with the agent. The live view below is exactly what the agent sees; type an address here or ask in the conversation.',
      'overview.title': 'Conversations with a browser',
      'overview.count': '{count} live',
      'overview.empty': 'No conversation has opened a browser yet. Open an address below, or ask the agent to open one.',
      'overview.noFrame': 'Waiting for a frame…',
      'overview.active': 'Active',
      'overview.inactive': 'Idle',
      'overview.focus': 'Show',
      'overview.close': 'Close',
      'overview.justNow': 'just now',
      'overview.seconds': '{count}s ago',
      'overview.minutes': '{count}m ago',
      'v16.summary': '{count} browsers · {running} running',
      'v16.back': 'Back to overview',
      'v16.preview': 'Preview',
      'v16.zoom': 'Zoom in',
      'v16.copyUrl': 'Copy address',
      'v16.copied': 'Address copied.',
      'v16.copyFailed': 'Could not copy the address.',
      'v16.closeSession': 'Close this conversation browser',
      'v16.confirmClose': 'Close this conversation browser? Its pages and login state will be closed.',
      'v16.confirmCloseShort': 'Confirm close',
      'v16.emptyTitle': 'No browsers yet',
      'v16.emptyBody': 'Ask the agent in the conversation to open a URL. Its browser will show up here.',
      'v16.emptyCta': 'Go to the conversation',
      'v16.log': 'Activity',
      'v16.logEmpty': 'No agent or panel actions in this conversation yet.',
      'v16.errors': 'Errors',
      'v16.errorEmpty': 'No page errors.',
      'v16.previewFailed': 'Live preview could not load.',
      'v16.selfCard': 'Harness page',
      'v16.selfBody': 'This tab is the Harness UI. Switch back to a project tab to preview it.',
      'v16.readonly': 'Read-only preview',
      'v16.agentBusy': 'Agent is working',
      'v16.current': 'Current browser',
      'v16.open': 'Open',
      'v16.done': 'Finished',
      'v16.failed': 'Disconnected',
      'v16.others': 'Other browsers ({count})',
      'v16.menu': 'More',
      'v16.noSession': 'No conversation is available for a new browser yet.',
      'v16.hasBrowser': 'Browser open',
      'v16.noConversations': 'No live conversation is available to open a browser.',
      'v16.networkGroup': 'Network × {count}',
      'v16.close': 'Close',
      'v16.cancel': 'Cancel',
      'status.running': 'Running',
      'status.starting': 'Starting',
      'status.failed': 'Failed',
      'status.stopped': 'Not running',
      'status.offline': 'Disconnected',
      'action.open': 'Open',
      'action.opening': 'Opening…',
      'action.reload': 'Reload',
      'action.close': 'Close browser',
      'field.address': 'Project address',
      'url.placeholder': 'http://localhost:3000',
      'meta.title': 'Title',
      'meta.viewport': 'Viewport',
      'meta.errors': 'errors',
      'meta.headless': 'background window',
      'meta.visible': 'visible window',
      'preset.desktop': 'Desktop',
      'preset.laptop': 'Laptop',
      'preset.tablet': 'Tablet',
      'preset.phone': 'Phone',
      'preset.current': 'Current',
      'empty.title': 'The browser is not running yet',
      'empty.body': 'Enter the project address above and press Open, or ask the agent to open it from the conversation. The first launch takes a few seconds; the page then appears here and in the conversation.',
      'empty.hint': 'The agent uses the same browser: it can read the page, click, type, and collect console errors itself.',
      'empty.cta': 'Open address',
      'frame.waiting': 'Waiting for the first frame…',
      'stage.live': 'Live',
      'stage.paused': 'Paused',
      'stage.readonly': 'Live view (read-only)',
      'stage.opening': 'Opening…',
      'stage.working': 'Working…',
      'stage.starting': 'Starting the browser…',
      'stage.failedTitle': 'The browser could not start',
      'stage.offlineTitle': 'Lost the connection to Harness',
      'stage.offlineBody': 'The panel keeps retrying. Check that this page is still served by the running Harness.',
      'stage.retry': 'Retry',
      'notice.dismiss': 'Dismiss',
      'notice.failed': 'Action failed',
      'notice.urlRequired': 'Enter a project address first.',
      'error.refused': 'Could not open {url}: the connection was refused. Start the project first (for example pnpm dev) or check the port.',
      'error.dns': 'Could not open {url}: the host name was not found.',
      'error.emptyResponse': 'Could not open {url}: the server closed the connection without a response.',
      'error.timeout': 'The browser did not answer in time; try again.',
      'error.invalidUrl': 'That is not a valid address; include http:// or https:// if the port is not obvious.',
      'errors.title': 'Recent page errors',
      'activity.title': 'Activity',
      'activity.empty': 'No actions yet. Each step by the agent or you appears here after it runs.',
      'activity.now': 'Now: {label}',
      'activity.justNow': 'Just now: {label}',
      'activity.agent': 'Agent',
      'activity.you': 'You',
      'activity.errors': '+{count} errors',
      'activity.emptyPage': '—',
      'act.open': 'Open {url}',
      'act.read-page': 'Read the page',
      'act.click': 'Click “{target}”',
      'act.clickRef': 'Click {target}',
      'act.type': 'Type “{text}”',
      'act.typeInto': 'Type “{text}” into “{target}”',
      'act.key': 'Press {key}',
      'act.wait': 'Wait for {target}',
      'act.waitNetwork': 'network idle',
      'act.assert': 'Assert {condition}',
      'act.network': 'Network: {action}',
      'act.styles': 'Inspect element styles',
      'act.emulate': 'Emulate {what}',
      'act.performance': 'Read page performance',
      'act.highlight': 'Highlight {target}',
      'act.route': 'Network route: {action} {pattern}',
      'act.cookies': 'Cookies: {action}',
      'act.storage': 'Storage: {action}',
      'act.download': 'Download: {action}',
      'act.dialogAccept': 'Accept dialog',
      'act.dialogDismiss': 'Dismiss dialog',
      'act.hover': 'Hover {target}',
      'act.drag': 'Drag {from} → {to}',
      'act.fill-form': 'Fill {count} fields',
      'act.select': 'Select {target}',
      'act.upload': 'Upload {count} files',
      'act.tabs': 'Tabs: {action}',
      'act.scroll': 'Scroll {direction}',
      'act.eval': 'Run a page script',
      'act.read-console': 'Read the console',
      'act.screenshot': 'Screenshot',
      'act.resize': 'Resize to {width}×{height}',
      'act.close': 'Close the browser',
      'act.other': 'Browser action',
      'panel.openRight': 'Open in the right sidebar',
      'guide.description': 'Live view and activity beside the conversation.',
      'header.open': 'Browser live view',
      'tab.empty': 'The browser is not running yet. Open the Browser panel, or ask the agent to open a page.',
      'tab.inactive': 'Another conversation is using the page',
      'tab.inactive.body': 'This conversation gets its own page when the agent next uses the browser. Open the Browser panel to watch the active conversation.',
      'tab.none': 'No page yet',
      'tab.none.body': 'Use a browser tool, or open the Browser panel to start a page for this conversation.',
      'tab.self': 'Showing the Harness UI',
      'tab.self.body': 'The active tab is the Harness UI, so its live preview is disabled. Switch back to a project tab to resume the preview.',
      'tab.openPanel': 'Open the Browser panel',
      'tab.waiting': 'Waiting for the first action…',
      'tab.foot': '{url} · {width}×{height}',
      'strip.now': 'Agent now: {label}',
      'strip.justNow': 'Just now: {label}',
      'strip.view': 'View',
    }

    const ZH = {
      panel: '浏览器',
      title: '浏览器驾驶舱',
      subtitle: '和智能体一起在本地 Chrome 里查看正在运行的页面。下面的实时画面就是智能体看到的画面；可以在上方输入地址，也可以直接在对话里让智能体打开。',
      'overview.title': '已打开浏览器的会话',
      'overview.count': '{count} 个',
      'overview.empty': '还没有会打开浏览器。可以在下方输入地址，或让智能体先打开一个页面。',
      'overview.noFrame': '正在等待画面…',
      'overview.active': '当前',
      'overview.inactive': '空闲',
      'overview.focus': '查看',
      'overview.close': '关闭',
      'overview.justNow': '刚刚',
      'overview.seconds': '{count} 秒前',
      'overview.minutes': '{count} 分钟前',
      'v16.summary': '{count} 个浏览器 · {running} 个运行中',
      'v16.back': '返回总览',
      'v16.preview': '预览',
      'v16.zoom': '放大',
      'v16.copyUrl': '复制地址',
      'v16.copied': '地址已复制。',
      'v16.copyFailed': '复制地址失败。',
      'v16.closeSession': '关闭此会话浏览器',
      'v16.confirmClose': '关闭这个会话的浏览器？该会话的页面和登录状态会一并关闭。',
      'v16.confirmCloseShort': '确认关闭',
      'v16.emptyTitle': '还没有浏览器',
      'v16.emptyBody': '在对话里让 Agent 打开一个网址后，它的浏览器会出现在这里。',
      'v16.emptyCta': '去对话让 Agent 打开网址',
      'v16.log': '操作记录',
      'v16.logEmpty': '这个会话还没有 Agent 或面板操作。',
      'v16.errors': '错误',
      'v16.errorEmpty': '页面没有报错。',
      'v16.previewFailed': '实时预览加载失败。',
      'v16.selfCard': 'Harness 页面',
      'v16.selfBody': '当前标签页是 Harness 自身，切回项目标签页后可预览。',
      'v16.readonly': '只读预览',
      'v16.agentBusy': 'Agent 正在操作',
      'v16.current': '当前浏览器',
      'v16.open': '已打开',
      'v16.done': '已完成',
      'v16.failed': '已断开',
      'v16.others': '其他浏览器（{count}）',
      'v16.menu': '更多',
      'v16.noSession': '现在没有可用于新建浏览器的会话。',
      'v16.hasBrowser': '已打开',
      'v16.noConversations': '当前没有可以打开浏览器的对话。',
      'v16.networkGroup': '网络 × {count}',
      'v16.close': '关闭',
      'v16.cancel': '取消',
      'status.running': '运行中',
      'status.starting': '启动中',
      'status.failed': '启动失败',
      'status.stopped': '未启动',
      'status.offline': '连接中断',
      'action.open': '打开',
      'action.opening': '打开中…',
      'action.reload': '刷新',
      'action.close': '关闭浏览器',
      'field.address': '项目地址',
      'url.placeholder': 'http://localhost:3000',
      'meta.title': '标题',
      'meta.viewport': '视口',
      'meta.errors': '个错误',
      'meta.headless': '后台窗口',
      'meta.visible': '可见窗口',
      'preset.desktop': '桌面',
      'preset.laptop': '笔记本',
      'preset.tablet': '平板',
      'preset.phone': '手机',
      'preset.current': '当前',
      'empty.title': '浏览器还没启动',
      'empty.body': '在上方填入项目地址后点「打开」，或者切换到会话让智能体打开。首次启动需要几秒，画面会出现在这里和对话中。',
      'empty.hint': '智能体用的是同一个浏览器：它能自己读页面、点击、输入并收集控制台报错。',
      'empty.cta': '打开地址',
      'frame.waiting': '正在等待第一帧画面…',
      'stage.live': '实时',
      'stage.paused': '画面已暂停',
      'stage.readonly': '实时画面（只读）',
      'stage.opening': '正在打开…',
      'stage.working': '处理中…',
      'stage.starting': '正在启动浏览器…',
      'stage.failedTitle': '浏览器启动失败',
      'stage.offlineTitle': '与 Harness 的连接中断了',
      'stage.offlineBody': '面板会继续重试。请确认这个页面仍由运行中的 Harness 提供。',
      'stage.retry': '重试',
      'notice.dismiss': '知道了',
      'notice.failed': '操作失败',
      'notice.urlRequired': '请先填写项目地址。',
      'error.refused': '无法打开 {url}：连接被拒绝。请确认项目已启动（例如 pnpm dev）或端口正确。',
      'error.dns': '无法打开 {url}：找不到这个主机名。',
      'error.emptyResponse': '无法打开 {url}：服务器没有返回内容就断开了连接。',
      'error.timeout': '浏览器响应超时，请重试。',
      'error.invalidUrl': '这不是有效的地址；如果没有明显端口，请补上 http:// 或 https://。',
      'errors.title': '最近页面错误',
      'activity.title': '操作记录',
      'activity.empty': '还没有操作记录。智能体或你执行每一步后，都会出现在这里。',
      'activity.now': '正在：{label}',
      'activity.justNow': '刚刚：{label}',
      'activity.agent': '智能体',
      'activity.you': '你',
      'activity.errors': '+{count} 个错误',
      'activity.emptyPage': '—',
      'act.open': '打开 {url}',
      'act.read-page': '读取页面',
      'act.click': '点击「{target}」',
      'act.clickRef': '点击 {target}',
      'act.type': '输入「{text}」',
      'act.typeInto': '在「{target}」输入「{text}」',
      'act.key': '按键 {key}',
      'act.wait': '等待 {target}',
      'act.waitNetwork': '网络空闲',
      'act.assert': '检查 {condition}',
      'act.network': '网络：{action}',
      'act.styles': '检查元素样式',
      'act.emulate': '模拟 {what}',
      'act.performance': '读取页面性能',
      'act.highlight': '高亮 {target}',
      'act.route': '网络路由：{action} {pattern}',
      'act.cookies': 'Cookie：{action}',
      'act.storage': '存储：{action}',
      'act.download': '下载：{action}',
      'act.dialogAccept': '接受对话框',
      'act.dialogDismiss': '取消对话框',
      'act.hover': '悬停 {target}',
      'act.drag': '拖动 {from} → {to}',
      'act.fill-form': '填写 {count} 个字段',
      'act.select': '选择 {target}',
      'act.upload': '上传 {count} 个文件',
      'act.tabs': '标签页：{action}',
      'act.scroll': '滚动 {direction}',
      'act.eval': '执行页面脚本',
      'act.read-console': '读取控制台',
      'act.screenshot': '截图',
      'act.resize': '切换到 {width}×{height}',
      'act.close': '关闭浏览器',
      'act.other': '浏览器操作',
      'panel.openRight': '在右侧栏打开',
      'guide.description': '和对话并排显示实时画面与操作记录。',
      'header.open': '浏览器实时画面',
      'tab.empty': '浏览器还没启动。打开「浏览器」面板，或让智能体打开一个页面。',
      'tab.inactive': '另一个会话正在使用页面',
      'tab.inactive.body': '智能体下次操作浏览器时，本会话会获得自己的页面。打开「浏览器」面板可查看当前会话。',
      'tab.none': '尚未打开浏览器',
      'tab.none.body': '使用浏览器工具，或打开「浏览器」面板，为本会话新建浏览器。',
      'tab.self': '当前标签页是 Harness',
      'tab.self.body': '当前标签页是 Harness 自身，实时预览已禁用。切回项目标签页后会自动恢复预览。',
      'tab.openPanel': '打开「浏览器」面板',
      'tab.waiting': '等待第一步操作…',
      'tab.foot': '{url} · {width}×{height}',
      'strip.now': '智能体正在：{label}',
      'strip.justNow': '刚刚：{label}',
      'strip.view': '查看画面',
    }

    const FALLBACK = typeof navigator !== 'undefined' && /^zh/iu.test(navigator.language ?? '') ? ZH : EN

    const CSS = `
.dsh-bc-page{height:100%;min-height:0;box-sizing:border-box;padding:24px 40px 28px;display:flex;flex-direction:column;gap:14px;overflow:hidden;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);}
@media (max-width:720px){.dsh-bc-page{padding:16px 16px 20px;gap:10px;}}
.dsh-bc-head{display:flex;flex-direction:column;gap:6px;flex:0 0 auto;min-width:0;}
.dsh-bc-title-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap;}
.dsh-bc-title{margin:0;font-size:20px;font-weight:600;line-height:1.3;}
.dsh-bc-sub{margin:0;font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-secondary);max-width:680px;}
.dsh-bc-overview{flex:0 0 auto;min-width:0;display:flex;flex-direction:column;gap:8px;}
.dsh-bc-overview-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px;min-width:0;}
.dsh-bc-overview-title{margin:0;font-size:13px;font-weight:600;line-height:1.3;}
.dsh-bc-overview-count{font-size:11.5px;color:var(--dsw-alias-label-secondary);white-space:nowrap;}
.dsh-bc-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:8px;max-height:264px;overflow:auto;padding-bottom:2px;}
.dsh-bc-card{display:flex;flex-direction:column;gap:5px;min-width:0;padding:7px 8px 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);cursor:pointer;text-align:left;font-family:inherit;color:inherit;}
.dsh-bc-card:hover{border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);}
.dsh-bc-card.is-active{border-color:var(--dsw-alias-brand-primary);box-shadow:0 0 0 1px var(--dsw-alias-brand-primary) inset;}
.dsh-bc-card:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px;}
.dsh-bc-card-head{display:flex;align-items:center;gap:6px;min-width:0;}
.dsh-bc-card-title{font-size:12px;font-weight:600;line-height:1.35;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1 1 auto;min-width:0;}
.dsh-bc-card-badge{font-size:10px;line-height:1;padding:3px 5px;border-radius:4px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);flex:0 0 auto;white-space:nowrap;}
.dsh-bc-card-badge.is-active{background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base);}
.dsh-bc-card-frame{width:100%;height:96px;object-fit:cover;object-position:top left;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);display:block;}
.dsh-bc-card-placeholder{height:96px;display:flex;align-items:center;justify-content:center;border-radius:6px;border:1px dashed var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);font-size:11px;background:var(--dsw-alias-bg-layer-2);}
.dsh-bc-card-url{font-size:10.5px;line-height:1.4;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.dsh-bc-card-foot{display:flex;align-items:center;gap:6px;min-width:0;}
.dsh-bc-card-age{font-size:10px;color:var(--dsw-alias-label-secondary);white-space:nowrap;flex:0 0 auto;}
.dsh-bc-card-actions{margin-left:auto;display:flex;gap:4px;flex:0 0 auto;}
.dsh-bc-card-btn{height:22px;padding:0 7px;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);font-size:10.5px;font-family:inherit;cursor:pointer;white-space:nowrap;}
.dsh-bc-card-btn:hover:not(:disabled){color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);}
.dsh-bc-card-btn:disabled{opacity:.5;cursor:default;}
.dsh-bc-overview-empty{padding:12px 14px;border:1px dashed var(--dsw-alias-border-l1);border-radius:10px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.6;}
.dsh-bc-status{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary);white-space:nowrap;flex:0 0 auto;}
.dsh-bc-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;flex:0 0 auto;}
.dsh-bc-input{flex:1 1 260px;min-width:180px;height:32px;padding:0 12px;font-size:13px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);outline:none;box-sizing:border-box;font-family:inherit;}
.dsh-bc-input:focus{border-color:var(--dsw-alias-brand-primary);}
.dsh-bc-btn{height:32px;padding:0 14px;font-size:13px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);cursor:pointer;font-family:inherit;white-space:nowrap;}
.dsh-bc-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2);}
.dsh-bc-btn:disabled{opacity:.5;cursor:default;}
.dsh-bc-btn.is-primary{background:var(--dsw-alias-brand-primary);border-color:transparent;color:var(--dsw-alias-bg-base);font-weight:500;}
.dsh-bc-btn.is-primary:hover:not(:disabled){opacity:.92;background:var(--dsw-alias-brand-primary);}
.dsh-bc-select{height:32px;padding:0 8px;font-size:12.5px;border-radius:10px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font-family:inherit;cursor:pointer;}
.dsh-bc-select:disabled{opacity:.5;cursor:default;}
.dsh-bc-stage{position:relative;flex:1 1 auto;min-height:200px;border-radius:12px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);overflow:hidden;display:flex;align-items:center;justify-content:center;}
.dsh-bc-frame{max-width:100%;max-height:100%;display:block;object-fit:contain;background:var(--dsw-alias-bg-layer-1);}
.dsh-bc-readonly{position:absolute;right:10px;bottom:10px;padding:3px 8px;border-radius:6px;background:var(--dsw-alias-bg-overlay);border:1px solid var(--dsw-alias-border-l1);font-size:11px;color:var(--dsw-alias-label-secondary);z-index:2;}
.dsh-bc-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-idle-primary);flex:0 0 auto;}
.dsh-bc-dot.is-running{background:var(--dsw-alias-state-success-primary);}
.dsh-bc-dot.is-starting{background:var(--dsw-alias-state-warn-primary);animation:dsh-bc-pulse 1s ease-in-out infinite;}
.dsh-bc-dot.is-failed{background:var(--dsw-alias-state-error-primary);}
@keyframes dsh-bc-pulse{50%{opacity:.35;}}
.dsh-bc-empty{display:flex;flex-direction:column;align-items:center;gap:10px;padding:32px 28px;text-align:center;max-width:520px;}
.dsh-bc-empty-title{font-size:14px;font-weight:600;}
.dsh-bc-empty-body{font-size:12.5px;line-height:1.65;color:var(--dsw-alias-label-secondary);}
.dsh-bc-empty-hint{font-size:11.5px;line-height:1.6;color:var(--dsw-alias-label-secondary);opacity:.85;border-top:1px solid var(--dsw-alias-border-l1);padding-top:10px;margin-top:2px;}
.dsh-bc-glyph{color:var(--dsw-alias-state-idle-primary);opacity:.7;}
.dsh-bc-center{display:flex;flex-direction:column;align-items:center;gap:10px;padding:28px;text-align:center;max-width:520px;}
.dsh-bc-center-title{font-size:14px;font-weight:600;}
.dsh-bc-center-body{font-size:12.5px;line-height:1.65;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;word-break:break-word;}
.dsh-bc-failure{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:12px 14px;max-width:520px;display:flex;flex-direction:column;gap:8px;align-items:flex-start;background:var(--dsw-alias-bg-layer-1);}
.dsh-bc-failure .dsh-bc-center-body{color:var(--dsw-alias-state-error-primary);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;}
.dsh-bc-veil{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;z-index:3;pointer-events:none;}
.dsh-bc-veil-pill{padding:6px 14px;border-radius:999px;background:var(--dsw-alias-bg-overlay);border:1px solid var(--dsw-alias-border-l1);font-size:12.5px;color:var(--dsw-alias-label-primary);}
.dsh-bc-body{display:flex;gap:14px;flex:1 1 auto;min-height:0;}
.dsh-bc-rail{flex:0 0 300px;min-width:0;display:flex;flex-direction:column;gap:8px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);padding:10px 12px;min-height:0;}
.dsh-bc-rail-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex:0 0 auto;min-width:0;}
.dsh-bc-rail-title{font-size:12.5px;font-weight:600;flex:0 0 auto;}
.dsh-bc-rail-live{font-size:11px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:62%;}
.dsh-bc-rail-list{flex:1 1 auto;min-height:0;overflow:auto;display:flex;flex-direction:column;}
.dsh-bc-rail-empty{font-size:11.5px;line-height:1.65;color:var(--dsw-alias-label-secondary);padding:6px 2px;}
.dsh-bc-act{padding:6px 2px;border-bottom:1px solid var(--dsw-alias-border-l1);display:flex;flex-direction:column;gap:3px;}
.dsh-bc-act:last-child{border-bottom:0;}
.dsh-bc-act-top{display:flex;align-items:center;gap:6px;min-width:0;}
.dsh-bc-act-time{font-size:10.5px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums;flex:0 0 auto;}
.dsh-bc-act-dot{width:5px;height:5px;border-radius:50%;background:var(--dsw-alias-state-success-primary);flex:0 0 auto;}
.dsh-bc-act-dot.is-error{background:var(--dsw-alias-state-error-primary);}
.dsh-bc-act-label{font-size:12px;line-height:1.4;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1 1 auto;min-width:0;}
.dsh-bc-act-dur{font-size:10.5px;color:var(--dsw-alias-label-secondary);flex:0 0 auto;font-variant-numeric:tabular-nums;}
.dsh-bc-act-sub{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:10.5px;color:var(--dsw-alias-label-secondary);min-width:0;}
.dsh-bc-act-source{padding:0 5px;border-radius:4px;background:var(--dsw-alias-bg-layer-2);font-size:10px;flex:0 0 auto;}
.dsh-bc-act-page{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:170px;}
.dsh-bc-act-errors{color:var(--dsw-alias-state-warn-primary);flex:0 0 auto;}
.dsh-bc-act-error{font-size:10.5px;line-height:1.45;color:var(--dsw-alias-state-error-primary);word-break:break-word;}
.dsh-bc-act-thumb{margin-top:2px;width:64px;height:38px;object-fit:cover;object-position:top left;border-radius:4px;border:1px solid var(--dsw-alias-border-l1);cursor:zoom-in;background:var(--dsw-alias-bg-layer-2);}
.dsh-bc-act-preview{margin-top:4px;width:100%;max-height:260px;object-fit:contain;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);cursor:zoom-out;}
@media (max-width:960px){.dsh-bc-body{flex-direction:column;}.dsh-bc-rail{flex:0 0 auto;max-height:34%;}}
.dsh-bc-waiting{font-size:12.5px;color:var(--dsw-alias-label-secondary);}
.dsh-bc-meta{display:flex;align-items:center;gap:14px;flex-wrap:wrap;font-size:12px;color:var(--dsw-alias-label-secondary);flex:0 0 auto;}
.dsh-bc-meta-item{display:inline-flex;align-items:center;gap:5px;min-width:0;max-width:100%;}
.dsh-bc-meta-item code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:340px;}
.dsh-bc-errors{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:8px 12px;background:var(--dsw-alias-bg-layer-1);display:flex;flex-direction:column;gap:4px;max-height:92px;overflow:auto;flex:0 0 auto;}
.dsh-bc-errors-title{font-size:11.5px;font-weight:600;color:var(--dsw-alias-label-secondary);}
.dsh-bc-error-line{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;line-height:1.5;color:var(--dsw-alias-state-error-primary);white-space:pre-wrap;word-break:break-word;}
.dsh-bc-notice{display:flex;align-items:flex-start;gap:10px;border-radius:10px;padding:9px 12px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary);font-size:12.5px;line-height:1.5;flex:0 0 auto;}
.dsh-bc-notice button{margin-left:auto;border:0;background:none;color:inherit;font-size:12px;cursor:pointer;text-decoration:underline;padding:0;font-family:inherit;flex:0 0 auto;}
.dsh-bc-linkbtn{border:0;background:transparent;color:var(--dsw-alias-label-secondary);font-size:11.5px;line-height:1;cursor:pointer;padding:3px 6px;border-radius:6px;font-family:inherit;white-space:nowrap;flex:0 0 auto;}
.dsh-bc-linkbtn:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);}
`

    const TAB_CSS = `
.dsh-bc-tab{display:flex;flex-direction:column;height:100%;min-height:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);}
.dsh-bc-tab-stage{flex:0 0 auto;display:flex;align-items:center;justify-content:center;min-width:0;background:var(--dsw-alias-bg-layer-2);border-bottom:1px solid var(--dsw-alias-border-l1);overflow:auto;}
.dsh-bc-tab-stage.has-frame{width:100%;aspect-ratio:16 / 10;max-height:72%;overflow:hidden;}
.dsh-bc-tab-frame{width:100%;height:100%;object-fit:contain;display:block;}
.dsh-bc-tab-empty{padding:18px 20px;text-align:center;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary);display:flex;flex-direction:column;gap:10px;align-items:center;}
.dsh-bc-tab-stagebar{flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:3px 10px;padding:6px 10px;background:var(--dsw-alias-bg-layer-2);font-size:10.5px;color:var(--dsw-alias-label-secondary);}
.dsh-bc-tab-badge{display:inline-flex;align-items:center;gap:5px;}
.dsh-bc-tab-badge .dsh-bc-dot{width:6px;height:6px;flex:0 0 auto;}
.dsh-bc-tab-live{flex:0 0 auto;display:flex;align-items:baseline;gap:8px;padding:8px 12px 7px;font-size:11.5px;border-bottom:1px solid var(--dsw-alias-border-l1);}
.dsh-bc-tab-live strong{flex:0 0 auto;font-weight:600;}
.dsh-bc-tab-live span{color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.dsh-bc-tab-list{flex:1 1 auto;min-height:0;overflow:auto;padding:2px 8px;}
.dsh-bc-tab-row{display:flex;align-items:center;gap:6px;width:100%;min-width:0;padding:6px 4px;border:0;border-bottom:1px solid var(--dsw-alias-border-l1);background:transparent;color:inherit;font:inherit;font-size:11.5px;text-align:left;cursor:pointer;}
.dsh-bc-tab-row:hover,.dsh-bc-tab-row[aria-expanded=true]{background:var(--dsw-alias-bg-layer-2);}
.dsh-bc-tab-row:focus-visible{outline:2px solid currentColor;outline-offset:-2px;}
.dsh-bc-tab-thumb{width:40px;height:24px;object-fit:cover;object-position:top left;border-radius:4px;border:1px solid var(--dsw-alias-border-l1);flex:0 0 auto;background:var(--dsw-alias-bg-layer-2);}
.dsh-bc-tab-detail{padding:6px 8px 8px;background:var(--dsw-alias-bg-layer-2);font-size:11px;overflow-wrap:anywhere;}
.dsh-bc-tab-detail p{margin:0 0 4px;color:var(--dsw-alias-label-secondary);}
.dsh-bc-tab-preview{display:block;width:100%;max-height:240px;object-fit:contain;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);}
.dsh-bc-tab-row-label{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.dsh-bc-tab-empty-list{padding:12px 4px;font-size:11.5px;line-height:1.6;color:var(--dsw-alias-label-secondary);}
.dsh-bc-tab-foot{flex:0 0 auto;padding:6px 12px;font-size:10.5px;color:var(--dsw-alias-label-secondary);border-top:1px solid var(--dsw-alias-border-l1);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.dsh-bc-head-btn{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;flex:0 0 auto;}
.dsh-bc-head-btn:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);}
`

    const STRIP_CSS = `
.dsh-bc-strip{display:flex;align-items:center;gap:7px;box-sizing:border-box;width:fit-content;max-width:min(100%,760px);margin:0 auto 6px;align-self:center;padding:3px 5px 3px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;background:var(--dsw-alias-bg-layer-1);font-size:12px;color:var(--dsw-alias-label-secondary);min-height:30px;}
.dsh-bc-strip-main{display:flex;align-items:center;gap:7px;border:0;background:transparent;color:inherit;font:inherit;cursor:pointer;padding:0;min-width:0;flex:0 1 auto;text-align:left;}
.dsh-bc-strip-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:520px;}
.dsh-bc-strip-thumb{width:44px;height:26px;object-fit:cover;object-position:top left;border-radius:4px;border:1px solid var(--dsw-alias-border-l1);cursor:pointer;flex:0 0 auto;background:var(--dsw-alias-bg-layer-2);}
.dsh-bc-strip-view{border:0;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:11.5px;cursor:pointer;padding:3px 9px 3px 6px;border-radius:999px;flex:0 0 auto;white-space:nowrap;}
.dsh-bc-strip-view:hover{background:var(--dsw-alias-bg-layer-2);}
`

    const V16_CSS = `
.dsh-bc16{height:100%;min-height:0;display:flex;flex-direction:column;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);overflow:hidden;}
.dsh-bc16-toolbar{flex:0 0 auto;min-height:40px;display:flex;align-items:center;gap:8px;padding:6px 12px;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);min-width:0;}
.dsh-bc16-toolbar-main{display:flex;align-items:center;gap:7px;min-width:0;flex:1 1 auto;}
.dsh-bc16-toolbar-side{display:flex;align-items:center;gap:6px;flex:0 0 auto;position:relative;}
.dsh-bc16-icon{width:26px;height:26px;display:inline-flex;align-items:center;justify-content:center;border:1px solid transparent;border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;font-family:inherit;font-size:16px;line-height:1;padding:0;flex:0 0 auto;}
.dsh-bc16-icon:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);}
.dsh-bc16-icon:focus-visible,.dsh-bc16-btn:focus-visible,.dsh-bc16-card:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px;}
.dsh-bc16-stat{display:flex;align-items:center;gap:6px;min-width:0;font-size:11.5px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.dsh-bc16-title{font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:0 1 auto;}
.dsh-bc16-sub{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10.5px;color:var(--dsw-alias-label-secondary);}
.dsh-bc16-btn{height:26px;padding:0 9px;border:1px solid var(--dsw-alias-border-l1);border-radius:7px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:11px;cursor:pointer;white-space:nowrap;}
.dsh-bc16-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2);border-color:var(--dsw-alias-border-l2);}
.dsh-bc16-btn:disabled{opacity:.45;cursor:default;}
.dsh-bc16-btn.is-live{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);}
.dsh-bc16-body{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;padding:10px 12px 12px;overflow:hidden;}
.dsh-bc16-overview{flex:1 1 auto;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:12px;padding-bottom:2px;}
.dsh-bc16-hero-row{display:flex;flex-wrap:wrap;align-items:flex-start;gap:12px;min-height:0;}
.dsh-bc16-card{position:relative;display:flex;flex-direction:column;min-width:0;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;overflow:hidden;background:var(--dsw-alias-bg-layer-1);cursor:pointer;isolation:isolate;transition:border-color .15s ease;}
.dsh-bc16-card:hover{border-color:var(--dsw-alias-border-l2);}
.dsh-bc16-card.is-active{border-color:var(--dsw-alias-brand-primary);}
.dsh-bc16-card.is-busy{border-color:var(--dsw-alias-brand-primary);}
.dsh-bc16-card.is-lead{flex:1 1 420px;max-width:100%;}
.dsh-bc16-card.is-side{flex:0 0 auto;width:100%;}
.dsh-bc16-card-media{position:relative;background:var(--dsw-alias-bg-layer-2);overflow:hidden;}
.dsh-bc16-card.is-lead .dsh-bc16-card-media{aspect-ratio:16 / 10;}
.dsh-bc16-card.is-side .dsh-bc16-card-media{aspect-ratio:16 / 9;}
.dsh-bc16-card-frame{position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:var(--dsw-alias-bg-layer-2);display:block;}
.dsh-bc16-card-empty{display:flex;align-items:center;justify-content:center;width:100%;height:100%;padding:10px;text-align:center;font-size:11px;color:var(--dsw-alias-label-secondary);}
.dsh-bc16-card-shade{position:absolute;inset:0;pointer-events:none;background:linear-gradient(180deg,rgba(10,14,22,.42) 0%,rgba(10,14,22,.02) 30%,rgba(10,14,22,.02) 55%,rgba(10,14,22,.86) 100%);}
.dsh-bc16-card-top{position:absolute;top:0;left:0;right:0;display:flex;align-items:center;justify-content:space-between;gap:6px;padding:7px 8px;z-index:2;min-width:0;}
.dsh-bc16-card-status{display:inline-flex;align-items:center;gap:5px;font-size:10px;line-height:1;padding:4px 7px;border-radius:5px;background:rgba(10,14,22,.6);backdrop-filter:blur(6px);color:#f3f5f9;white-space:nowrap;flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;}
.dsh-bc16-card-status.is-active{background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base);}
.dsh-bc16-card-status.is-agent{background:linear-gradient(90deg,var(--dsw-alias-brand-primary),#7b61ff);color:#fff;}
.dsh-bc16-card-errors{display:inline-flex;align-items:center;height:20px;padding:0 6px;border-radius:5px;background:rgba(120,28,34,.72);color:#ffd7d9;font-size:10px;flex:0 0 auto;}
.dsh-bc16-card-bottom{position:absolute;left:0;right:0;bottom:0;padding:9px 11px 11px;z-index:2;color:#f7f8fb;min-width:0;}
.dsh-bc16-card-title{font-size:12.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-shadow:0 1px 3px rgba(0,0,0,.5);}
.dsh-bc16-card-url{font-size:10px;line-height:1.4;opacity:.8;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-top:2px;}
.dsh-bc16-others{flex:0 0 28%;width:auto;min-width:220px;display:flex;flex-direction:column;gap:6px;min-height:0;max-height:100%;}
.dsh-bc16-others-head{flex:0 0 auto;font-size:10.5px;font-weight:600;color:var(--dsw-alias-label-secondary);padding:0 1px;}
.dsh-bc16-others-list{flex:1 1 auto;min-height:0;overflow-y:auto;display:flex;flex-direction:column;gap:8px;padding:1px 2px 2px 1px;}
.dsh-bc16-detail{flex:1 1 auto;min-height:0;display:flex;flex-direction:row;align-items:flex-start;gap:8px;overflow:hidden;}
.dsh-bc16-detail-stage{flex:1 1 auto;min-width:0;min-height:0;display:flex;flex-direction:column;gap:8px;}
.dsh-bc16-viewport{flex:0 0 auto;box-sizing:border-box;width:100%;display:flex;align-items:center;justify-content:center;overflow:hidden;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-2);}
.dsh-bc16-canvas{position:relative;flex:0 0 auto;max-width:100%;overflow:hidden;background:var(--dsw-alias-bg-layer-2);}
.dsh-bc16-canvas img{position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:var(--dsw-alias-bg-layer-2);display:block;}
.dsh-bc16-canvas-center{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;padding:18px;text-align:center;font-size:11.5px;line-height:1.6;color:var(--dsw-alias-label-secondary);}
.dsh-bc16-live-chip{position:absolute;top:9px;left:9px;display:inline-flex;align-items:center;gap:5px;padding:3px 8px;border-radius:5px;background:rgba(10,14,22,.62);backdrop-filter:blur(6px);border:1px solid rgba(255,255,255,.12);font-size:10px;color:#f3f5f9;z-index:2;}
.dsh-bc16-foot{flex:0 0 auto;display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:7px 10px;font-size:10.5px;line-height:1.5;color:var(--dsw-alias-label-secondary);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;min-width:0;background:var(--dsw-alias-bg-layer-1);}
.dsh-bc16-foot code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:10px;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:46%;}
.dsh-bc16-logs{min-height:0;display:flex;flex-direction:column;gap:2px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);overflow:hidden;}
.dsh-bc16-detail.has-logs .dsh-bc16-logs{flex:0 0 34%;min-width:240px;align-self:stretch;}
.dsh-bc16-logs-head{flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px 6px;border-bottom:1px solid var(--dsw-alias-border-l1);font-size:11px;font-weight:600;color:var(--dsw-alias-label-secondary);}
.dsh-bc16-logs-list{flex:1 1 auto;min-height:0;overflow-y:auto;padding:2px 8px 4px;}
.dsh-bc16-log-unit{display:flex;flex-direction:column;gap:2px;min-width:0;}
.dsh-bc16-log-age{padding:6px 0 2px;font-size:10px;font-weight:600;letter-spacing:.02em;color:var(--dsw-alias-label-secondary);}
.dsh-bc16-log{display:flex;gap:8px;padding:5px 2px;border-bottom:1px solid var(--dsw-alias-border-l1);min-width:0;}
.dsh-bc16-log:last-child{border-bottom:0;}
.dsh-bc16-log-thumb{width:56px;height:35px;flex:0 0 auto;border-radius:4px;overflow:hidden;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);}
.dsh-bc16-log-thumb img{width:100%;height:100%;display:block;object-fit:cover;object-position:top left;}
.dsh-bc16-log-body{min-width:0;display:flex;flex-direction:column;gap:1px;font-size:11px;line-height:1.35;}
.dsh-bc16-log-time{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary);font-size:9.5px;}
.dsh-bc16-log-label{color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.dsh-bc16-log-sub{color:var(--dsw-alias-label-secondary);font-size:10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.dsh-bc16-log-icon{width:22px;height:22px;flex:0 0 auto;margin-top:1px;display:flex;align-items:center;justify-content:center;border:1px solid var(--dsw-alias-border-l1);border-radius:5px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:11px;line-height:1;}
.dsh-bc16-log-error{color:var(--dsw-alias-state-error-primary);font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:9.5px;line-height:1.4;word-break:break-word;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;}
.dsh-bc16-empty{flex:1 1 auto;min-height:180px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;text-align:center;color:var(--dsw-alias-label-secondary);padding:24px;border:1px dashed var(--dsw-alias-border-l1);border-radius:10px;}
.dsh-bc16-empty-title{font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary);}
.dsh-bc16-empty-body{font-size:11.5px;line-height:1.65;max-width:330px;}
.dsh-bc16-empty .dsh-bc16-btn{margin-top:4px;}
.dsh-bc16-menu{position:absolute;top:30px;right:0;z-index:9;min-width:150px;padding:5px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);box-shadow:0 8px 24px rgba(0,0,0,.3);display:flex;flex-direction:column;gap:1px;}
.dsh-bc16-menu button{display:block;width:100%;padding:7px 9px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary);font-family:inherit;font-size:11px;text-align:left;cursor:pointer;white-space:nowrap;}
.dsh-bc16-menu button:hover{background:var(--dsw-alias-bg-layer-2);}
.dsh-bc16-menu button.is-danger{color:var(--dsw-alias-state-error-primary);}
.dsh-bc16-errors{position:absolute;top:30px;right:0;z-index:9;width:min(340px,calc(100vw - 40px));max-height:300px;overflow:auto;padding:8px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);box-shadow:0 10px 28px rgba(0,0,0,.32);}
.dsh-bc16-error-line{padding:5px 0;border-bottom:1px solid var(--dsw-alias-border-l1);font-size:11px;line-height:1.5;color:var(--dsw-alias-state-error-primary);word-break:break-word;white-space:pre-wrap;}
.dsh-bc16-error-line:last-child{border-bottom:0;}
.dsh-bc16-error-session{font-size:10px;color:var(--dsw-alias-label-secondary);margin-bottom:2px;}
.dsh-bc16-error-empty{font-size:11px;color:var(--dsw-alias-label-secondary);padding:4px 2px;}
.dsh-bc16-notice{flex:0 0 auto;margin:6px 12px 0;padding:6px 10px;border-radius:7px;border:1px solid var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary);font-size:11px;display:flex;align-items:center;gap:8px;}
.dsh-bc16-notice button{margin-left:auto;border:0;background:transparent;color:inherit;font:inherit;cursor:pointer;padding:2px 4px;}
.dsh-bc16-notice.is-ok{border-color:var(--dsw-alias-state-success-primary,#3fb950);color:var(--dsw-alias-state-success-primary,#3fb950);}
@media (max-width:720px){.dsh-bc16-toolbar{padding:5px 8px;gap:4px;}.dsh-bc16-title{max-width:150px;}.dsh-bc16-body{padding:8px;}.dsh-bc16-others{flex:1 1 100%;width:100%;min-width:0;max-height:240px;}.dsh-bc16-detail.has-logs .dsh-bc16-logs{flex-basis:42%;min-width:200px;}}
@media (prefers-reduced-motion:reduce){.dsh-bc16-card{transition:none;}}`
    /** Sidebar navigation glyph. */
    function BrowserPanelIcon(props) {
      const size = typeof props.size === 'number' ? props.size : 20
      const active = props.active === true
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 20 20',
        fill: 'none',
        'aria-hidden': true,
        style: { display: 'block', color: 'currentColor', opacity: active ? 1 : 0.88 },
      },
        h('rect', { x: 2.4, y: 3.4, width: 15.2, height: 13.2, rx: 2.6, stroke: 'currentColor', strokeWidth: 1.35 }),
        h('path', { d: 'M2.4 7.3h15.2', stroke: 'currentColor', strokeWidth: 1.35 }),
        h('circle', { cx: 4.9, cy: 5.4, r: 0.68, fill: 'currentColor' }),
        h('circle', { cx: 7.3, cy: 5.4, r: 0.68, fill: 'currentColor' }),
        h('path', { d: 'M8.2 9.5v6.4l1.6-1.6 1.1 2.4 1.5-.7-1.1-2.3 2.2-.3z', fill: 'currentColor', opacity: active ? 1 : 0.9 }),
      )
    }

    function EmptyGlyph() {
      return h('svg', { className: 'dsh-bc-glyph', width: 56, height: 56, viewBox: '0 0 56 56', fill: 'none', 'aria-hidden': true },
        h('rect', { x: 7, y: 11, width: 42, height: 34, rx: 7, stroke: 'currentColor', strokeWidth: 2 }),
        h('path', { d: 'M7 20.5h42', stroke: 'currentColor', strokeWidth: 2 }),
        h('circle', { cx: 13, cy: 16, r: 1.6, fill: 'currentColor' }),
        h('circle', { cx: 18.5, cy: 16, r: 1.6, fill: 'currentColor' }),
        h('path', { d: 'M22 27h14M22 33h9', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' }),
      )
    }

    /** Shorten one display string without breaking surrogate pairs. */
    function shorten(value, max) {
      const text = String(value ?? '').replace(/\s+/gu, ' ').trim()
      return text.length <= max ? text : `${text.slice(0, max - 1)}…`
    }

    /** Clock label for one activity entry. */
    function formatClock(at) {
      try {
        return new Date(at).toLocaleTimeString(undefined, { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
      } catch {
        return ''
      }
    }

    /** Compact duration label. */
    function formatDuration(ms) {
      const value = Number(ms)
      if (!Number.isFinite(value) || value < 0) return ''
      return value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(1)} s`
    }

    /** The localized one-line description of one activity entry. */
    function activityLabel(t, entry) {
      const kind = String(entry?.kind ?? 'other').replace(/^human-/u, '')
      const detail = entry?.detail ?? {}
      switch (kind) {
        case 'open':
          return t('act.open', { url: shorten(detail.url, 46) })
        case 'read-page':
          return t('act.read-page')
        case 'click':
          return typeof detail.targetLabel === 'string' && detail.targetLabel !== ''
            ? t('act.click', { target: shorten(detail.targetLabel, 26) })
            : t('act.clickRef', { target: shorten(detail.target, 22) || '—' })
        case 'type':
          return typeof detail.targetLabel === 'string' && detail.targetLabel !== ''
            ? t('act.typeInto', { text: shorten(detail.text, 18), target: shorten(detail.targetLabel, 18) })
            : t('act.type', { text: shorten(detail.text, 24) })
        case 'key':
          return t('act.key', { key: shorten(detail.key, 14) || '—' })
        case 'wait': {
          const parts = []
          if (typeof detail.text === 'string' && detail.text !== '') parts.push(`“${shorten(detail.text, 24)}”`)
          if (typeof detail.selector === 'string' && detail.selector !== '') parts.push(shorten(detail.selector, 24))
          if (typeof detail.target === 'string' && detail.target !== '') parts.push(shorten(detail.target, 24))
          if (typeof detail.url === 'string' && detail.url !== '') parts.push(shorten(detail.url, 24))
          if (detail.networkIdle === true) parts.push(t('act.waitNetwork'))
          return t('act.wait', { target: parts.join(' + ') || '—' })
        }
        case 'assert':
          return t('act.assert', { condition: shorten(detail.condition, 30) || '—' })
        case 'network':
          return t('act.network', { action: detail.action === 'detail' ? 'detail' : 'list' })
        case 'styles':
          return t('act.styles')
        case 'emulate': {
          const parts = []
          if (typeof detail.network === 'string' && detail.network !== '') parts.push(detail.network)
          if (typeof detail.colorScheme === 'string' && detail.colorScheme !== '') parts.push(detail.colorScheme)
          if (detail.mobile === true) parts.push('mobile')
          if (detail.clear === true) parts.push('clear')
          return t('act.emulate', { what: parts.join(' / ') || 'device' })
        }
        case 'performance':
          return t('act.performance')
        case 'highlight':
          return t('act.highlight', { target: shorten(detail.target, 24) || '—' })
        case 'route':
          return t('act.route', {
            action: detail.action ?? 'list',
            pattern: shorten(detail.urlPattern, 32) || '*',
          })
        case 'cookies':
          return t('act.cookies', { action: detail.action ?? 'list' })
        case 'storage':
          return t('act.storage', { action: `${detail.type ?? 'local'} ${detail.action ?? 'list'}` })
        case 'download':
          return t('act.download', { action: detail.action ?? 'list' })
        case 'hover':
          return t('act.hover', { target: shorten(detail.target, 24) || '—' })
        case 'drag':
          return t('act.drag', {
            from: shorten(detail.from, 16) || '—',
            to: shorten(detail.to, 16) || '—',
          })
        case 'fill-form':
          return t('act.fill-form', { count: detail.count ?? 0 })
        case 'select':
          return t('act.select', { target: shorten(detail.target, 20) || '—' })
        case 'upload':
          return t('act.upload', { count: detail.count ?? 0 })
        case 'tabs':
          return t('act.tabs', { action: detail.action ?? 'list' })
        case 'dialog':
          return detail.accept === true ? t('act.dialogAccept') : t('act.dialogDismiss')
        case 'scroll':
          return t('act.scroll', { direction: String(detail.direction ?? 'down') })
        case 'eval':
          return t('act.eval')
        case 'read-console':
          return t('act.read-console')
        case 'screenshot':
          return t('act.screenshot')
        case 'resize':
          return t('act.resize', { width: detail.width ?? '—', height: detail.height ?? '—' })
        case 'close':
          return t('act.close')
        default:
          return t('act.other')
      }
    }


    /** Translator shared by the newer surfaces. */
    function makeTranslator(props) {
      return (key, vars) => {
        let value = FALLBACK[key] ?? key
        if (typeof props.t === 'function') {
          const translated = props.t(key)
          if (typeof translated === 'string' && translated !== '' && translated !== key) value = translated
        }
        if (vars !== undefined) {
          for (const [name, replacement] of Object.entries(vars)) value = value.replace(`{${name}}`, String(replacement))
        }
        return value
      }
    }

    const TAB_DISMISS_PREFIX = 'dsh.browser-control.tab-dismissed.'
    const LAST_URL_KEY = 'dsh.browser-cockpit.last-url'

    /** The last page opened from the cockpit, so other ports do not need retyping. */
    function readLastUrl() {
      try {
        return localStorage.getItem(LAST_URL_KEY) ?? ''
      } catch {
        return ''
      }
    }

    function rememberLastUrl(url) {
      try {
        if (typeof url === 'string' && url !== '' && url !== 'about:blank') localStorage.setItem(LAST_URL_KEY, url)
      } catch {
        // Private-mode storage may refuse writes; the address simply is not remembered.
      }
    }

    /** How many live-tab bodies are currently on screen; one when the tab is visible. */
    let mountedBrowserTabs = 0

    /** Whether our live tab body is actually rendered beside the conversation. */
    function browserTabVisible() {
      if (mountedBrowserTabs === 0) return false
      try {
        const element = document.querySelector('.dsh-bc-tab')
        if (element === null) return false
        const rect = element.getBoundingClientRect()
        // A collapsed column can keep the body mounted but display:none or off-screen.
        return rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.left < window.innerWidth
      } catch {
        return mountedBrowserTabs > 0
      }
    }

    function tabDismissKey(sessionId) {
      return `${TAB_DISMISS_PREFIX}${String(sessionId)}`
    }

    /** Whether the user closed our tab for this Session and asked not to be re-opened. */
    function isTabDismissed(sessionId) {
      try {
        return sessionId !== undefined && localStorage.getItem(tabDismissKey(sessionId)) === '1'
      } catch {
        return false
      }
    }

    function dismissBrowserTab(sessionId) {
      try {
        if (sessionId !== undefined) localStorage.setItem(tabDismissKey(sessionId), '1')
      } catch {
        // Private-mode storage may refuse writes; dismissal then simply does not persist.
      }
    }

    function clearTabDismissed(sessionId) {
      try {
        if (sessionId !== undefined) localStorage.removeItem(tabDismissKey(sessionId))
      } catch {
        // See dismissBrowserTab.
      }
    }

    /** Open the live tab in the right sidebar, revealing the column. */
    function openBrowserTab(ctx, sessionId) {
      clearTabDismissed(sessionId)
      try {
        ctx.get('layout')?.openRightbar(true, false)
      } catch {
        // The layout service may be unavailable in a non-Web host.
      }
      try {
        ctx.get('sidebarRight')?.openTab(BROWSER_TAB_KIND)
      } catch {
        // Without an adopted Session the sidebar has nothing to open into.
      }
    }

    /**
     * Live JPEG frames: one SSE stream from the Host with a polling fallback.
     * Frames arrive as `event: frame`; `EventSource` reconnects on transient
     * errors, so a hard error closes it and switches to `/frame.jpg` polling.
     */
    function useLiveFrame(running) {
      const [frameUrl, setFrameUrl] = useState(null)
      const [frameAt, setFrameAt] = useState(0)
      useEffect(() => {
        if (!running) {
          setFrameUrl(null)
          setFrameAt(0)
          return undefined
        }
        let alive = true
        let source = null
        let timer
        let objectUrl = null
        const accept = (url) => {
          if (!alive) return
          setFrameUrl(url)
          setFrameAt(Date.now())
        }
        const poll = async () => {
          try {
            const response = await fetch(withSelfOrigin(`${BASE}frame.jpg`), { cache: 'no-store' })
            if (response.ok) {
              const blob = await response.blob()
              if (alive) {
                const next = URL.createObjectURL(blob)
                const previous = objectUrl
                objectUrl = next
                accept(next)
                if (previous !== null) setTimeout(() => URL.revokeObjectURL(previous), 1200)
              }
            }
          } catch {
            // Keep the last frame; the freshness badge reports the gap.
          }
          if (alive) timer = setTimeout(poll, 1100)
        }
        if (typeof EventSource === 'function') {
          try {
            source = new EventSource(withSelfOrigin(`${BASE}stream`))
            source.addEventListener('frame', (event) => {
              if (alive) accept(`data:image/jpeg;base64,${event.data}`)
            })
            source.addEventListener('error', () => {
              if (!alive) return
              source?.close()
              source = null
              void poll()
            })
          } catch {
            source = null
            void poll()
          }
        } else {
          void poll()
        }
        return () => {
          alive = false
          clearTimeout(timer)
          source?.close()
          if (objectUrl !== null) URL.revokeObjectURL(objectUrl)
        }
      }, [running])
      return { frameUrl, frameAt }
    }

    /** All conversations that currently own a browser context, with live frames. */
    function useOverviewFeed() {
      const [overview, setOverview] = useState({ sessions: [], activeSessionId: null })
      const [frames, setFrames] = useState({})
      const [connected, setConnected] = useState(false)
      useEffect(() => {
        let alive = true
        let source = null
        let retry
        const acceptSessions = (next) => {
          if (!alive || next === null || typeof next !== 'object' || !Array.isArray(next.sessions)) return
          setOverview({ sessions: next.sessions.slice(0, 6), activeSessionId: next.activeSessionId ?? null })
        }
        const acceptFrame = (payload) => {
          if (!alive || typeof payload?.sessionId !== 'string' || typeof payload?.jpeg !== 'string') return
          const url = `data:image/jpeg;base64,${payload.jpeg}`
          setFrames((previous) => ({ ...previous, [payload.sessionId]: url }))
        }
        const refresh = async () => {
          try {
            const response = await fetch(withSelfOrigin(`${BASE}overview`), { cache: 'no-store' })
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            const next = await response.json()
            acceptSessions(next)
            for (const entry of next.sessions ?? []) {
              if (typeof entry.sessionId !== 'string' || entry.selfPage === true) continue
              fetch(withSelfOrigin(`${BASE}overview/frame.jpg?sessionId=${encodeURIComponent(entry.sessionId)}`), { cache: 'no-store' })
                .then((frame) => frame.ok ? frame.blob() : null)
                .then((blob) => {
                  if (!alive || blob === null) return
                  const reader = new FileReader()
                  reader.onload = () => {
                    if (!alive || typeof reader.result !== 'string') return
                    setFrames((previous) => ({ ...previous, [entry.sessionId]: reader.result }))
                  }
                  reader.readAsDataURL(blob)
                })
                .catch(() => {})
            }
          } catch {
            if (alive) setConnected(false)
          }
        }
        const start = () => {
          if (!alive) return
          try {
            source = new EventSource(withSelfOrigin(`${BASE}overview/stream`))
            source.onopen = () => { if (alive) setConnected(true) }
            source.addEventListener('sessions', (event) => {
              try { acceptSessions(JSON.parse(event.data)) } catch { /* ignore a malformed frame */ }
            })
            source.addEventListener('frame', (event) => {
              try { acceptFrame(JSON.parse(event.data)) } catch { /* ignore a malformed frame */ }
            })
            source.addEventListener('error', () => {
              if (!alive) return
              setConnected(false)
              source?.close()
              source = null
              retry = setTimeout(() => { void refresh().finally(start) }, 3000)
            })
          } catch {
            source = null
            retry = setTimeout(() => { void refresh().finally(start) }, 3000)
          }
        }
        void refresh()
        start()
        const onOverview = (event) => {
          if (event instanceof CustomEvent) acceptSessions(event.detail)
        }
        window.addEventListener('dsh-bc-overview', onOverview)
        return () => {
          alive = false
          clearTimeout(retry)
          source?.close()
          window.removeEventListener('dsh-bc-overview', onOverview)
        }
      }, [])
      return { overview, frames, connected }
    }

    /** Read-only preview of one conversation's page, independent of the active tab. */
    function useSessionPreview(sessionId, enabled, width = 1280) {
      const [frameUrl, setFrameUrl] = useState(null)
      const [frameAt, setFrameAt] = useState(0)
      const [failed, setFailed] = useState(false)
      useEffect(() => {
        if (!enabled || typeof sessionId !== 'string' || sessionId === '') {
          setFrameUrl(null)
          setFrameAt(0)
          setFailed(false)
          return undefined
        }
        let alive = true
        let timer = null
        let current = null
        const tick = () => {
          if (!alive) return
          const url = withSelfOrigin(`${BASE}session/frame.jpg?sessionId=${encodeURIComponent(sessionId)}&w=${width}&t=${Date.now()}`)
          const image = new Image()
          current = image
          image.onload = () => {
            if (!alive || current !== image) return
            setFailed(false)
            setFrameUrl(url)
            setFrameAt(Date.now())
          }
          image.onerror = () => {
            if (!alive || current !== image) return
            setFailed(true)
          }
          image.src = url
        }
        tick()
        timer = setInterval(tick, 1500)
        return () => {
          alive = false
          if (timer !== null) clearInterval(timer)
          if (current !== null) {
            current.onload = null
            current.onerror = null
          }
        }
      }, [sessionId, enabled, width])
      return { frameUrl, frameAt, failed }
    }

    /** State, activity, and live frames for the compact right-sidebar tab. */
    function useBrowserTabFeed(sessionId) {
      const feed = useSharedFeed()
      const [now, setNow] = useState(Date.now())

      useEffect(() => {
        const id = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(id)
      }, [])

      const active = typeof sessionId === 'string' && feed.state?.activeSessionId === sessionId
      const selfPage = active && feed.state?.selfPage === true
      const running = active && selfPage !== true && feed.state?.running === true
      const live = useLiveFrame(running)
      return { state: feed.state, activity: feed.activity, current: feed.current, offline: feed.offline, active, selfPage, ...live, now, running }
    }

    /** Compact live view and timeline shown in the right sidebar beside the conversation. */
    function BrowserTabBody(props) {
      const t = makeTranslator(props)
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : null
      const feed = useBrowserTabFeed(sessionId)
      const [expanded, setExpanded] = useState(null)
      useEffect(() => {
        mountedBrowserTabs += 1
        return () => {
          mountedBrowserTabs = Math.max(0, mountedBrowserTabs - 1)
        }
      }, [])
      const phase = feed.offline ? 'offline' : typeof feed.state?.phase === 'string' ? feed.state.phase : 'stopped'
      const statusClass = phase === 'running' ? 'is-running' : phase === 'starting' ? 'is-starting' : phase === 'failed' || phase === 'offline' ? 'is-failed' : ''
      const statusLabel = t(phase === 'running' ? 'status.running' : phase === 'starting' ? 'status.starting' : phase === 'failed' ? 'status.failed' : phase === 'offline' ? 'status.offline' : 'status.stopped')
      const frameAge = feed.frameAt === 0 ? Number.POSITIVE_INFINITY : feed.now - feed.frameAt
      const hasOtherActive = typeof feed.state?.activeSessionId === 'string' && feed.state.activeSessionId !== sessionId
      const badgeText = !feed.active
        ? t(hasOtherActive ? 'tab.inactive' : 'tab.none')
        : feed.selfPage
          ? t('tab.self')
          : phase === 'running'
            ? `${statusLabel} · ${frameAge < FRESH_MS ? t('stage.live') : t('stage.paused')}`
            : statusLabel
      // Panel/CLI actions carry no session id; including them would leak one
      // conversation's activity into every tab and pill.
      const belongs = (entry) => typeof sessionId === 'string' && entry.sessionId === sessionId
      const relevant = feed.activity.filter(belongs)
      const currentHere = feed.current !== null && belongs(feed.current) ? feed.current : null
      const newest = relevant.length > 0 ? relevant[0] : null
      const liveLabel = currentHere !== null
        ? t('activity.now', { label: activityLabel(t, currentHere) })
        : newest !== null && feed.now - Number(newest.finishedAt ?? newest.at) < 6000
          ? t('activity.justNow', { label: activityLabel(t, newest) })
          : newest !== null
            ? activityLabel(t, newest)
            : t('tab.waiting')
      const url = feed.active && typeof feed.state?.url === 'string' && feed.state.url !== 'about:blank' ? feed.state.url : ''
      const { width, height } = feed.state ?? {}
      const hasViewport = Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0
      const frameUrl = feed.active && !feed.selfPage ? feed.frameUrl : null
      const footer = url === '' ? t('panel') : shorten(url, 46)

      return h('div', { className: 'dsh-bc-tab' },
        h('style', null, TAB_CSS),
        h('div', { className: 'dsh-bc-tab-stagebar' },
          h('div', { className: 'dsh-bc-tab-badge', role: 'status', 'aria-live': 'polite' },
            h('span', { className: `dsh-bc-dot ${statusClass}`.trim() }),
            h('span', null, badgeText),
          ),
          frameUrl === null ? null : h('span', null, t('stage.readonly')),
        ),
        h('div', {
          className: frameUrl === null ? 'dsh-bc-tab-stage' : 'dsh-bc-tab-stage has-frame',
          style: frameUrl !== null && hasViewport ? { aspectRatio: `${width} / ${height}` } : undefined,
        },
          feed.active
            ? feed.selfPage
              ? h('div', { className: 'dsh-bc-tab-empty' },
                  h('span', null, t('tab.self.body')),
                  h('button', { className: 'dsh-bc-btn', type: 'button', onClick: () => props.onOpenPanel?.() }, t('tab.openPanel')),
                )
              : frameUrl !== null
                ? h('img', { className: 'dsh-bc-tab-frame', src: frameUrl, alt: typeof feed.state?.title === 'string' ? feed.state.title : t('panel') })
                : h('div', { className: 'dsh-bc-tab-empty' },
                    h('span', null, t('tab.empty')),
                    h('button', { className: 'dsh-bc-btn', type: 'button', onClick: () => props.onOpenPanel?.() }, t('tab.openPanel')),
                  )
            : h('div', { className: 'dsh-bc-tab-empty' },
                h('span', null, t(hasOtherActive ? 'tab.inactive.body' : 'tab.none.body')),
                h('button', { className: 'dsh-bc-btn', type: 'button', onClick: () => props.onOpenPanel?.() }, t('tab.openPanel')),
              ),
        ),
        h('div', { className: 'dsh-bc-tab-live' },
          h('strong', null, t('activity.title')),
          h('span', { title: liveLabel }, liveLabel),
        ),
        h('div', { className: 'dsh-bc-tab-list' },
          relevant.length === 0
            ? h('div', { className: 'dsh-bc-tab-empty-list' }, t('activity.empty'))
            : relevant.slice(0, 30).map((entry) => {
                const label = activityLabel(t, entry)
                const isExpanded = expanded === entry.id
                return h(React.Fragment, { key: entry.id },
                  h('button', { className: 'dsh-bc-tab-row', type: 'button', 'aria-expanded': isExpanded, onClick: () => setExpanded(isExpanded ? null : entry.id) },
                    h('span', { className: 'dsh-bc-act-time' }, formatClock(entry.at)),
                    h('span', { className: `dsh-bc-act-dot${entry.status === 'error' ? ' is-error' : ''}` }),
                    entry.hasThumb === true
                      ? h('img', {
                          className: 'dsh-bc-tab-thumb',
                          src: `${BASE}thumb/${entry.id}`,
                          alt: '',
                          loading: 'lazy',
                        })
                      : null,
                    h('span', { className: 'dsh-bc-tab-row-label', title: label }, label),
                    h('span', { className: 'dsh-bc-act-dur' }, formatDuration(entry.durationMs)),
                  ),
                  isExpanded
                    ? h('div', { className: 'dsh-bc-tab-detail' },
                        h('p', null, label),
                        entry.status === 'error' && typeof entry.error === 'string' ? h('p', null, entry.error) : null,
                        entry.hasThumb === true
                          ? h('img', { className: 'dsh-bc-tab-preview', src: `${BASE}thumb/${entry.id}`, alt: label })
                          : null,
                      )
                    : null,
                )
              }),
        ),
        h('div', { className: 'dsh-bc-tab-foot', title: url }, url !== '' && hasViewport ? t('tab.foot', { url: footer, width, height }) : footer),
      )
    }

    /** Session-header icon that reveals the live tab beside the conversation. */
    function BrowserHeaderButton(props) {
      const t = makeTranslator(props)
      return h(React.Fragment, null,
        h('style', null, TAB_CSS),
        h('button', {
          className: 'dsh-bc-head-btn',
          type: 'button',
          title: t('header.open'),
          'aria-label': t('header.open'),
          onClick: () => props.onOpen?.(),
        }, h(BrowserPanelIcon, { size: 18 })),
      )
    }

    /**
     * Slim status strip above the composer: shows the agent's current or last
     * browser action for this Session, reveals the live tab, and auto-opens that
     * tab on the first agent action unless the user closed it.
     */
    function BrowserStrip(props) {
      const t = makeTranslator(props)
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : null
      const feed = useSharedFeed()
      const activity = feed.activity
      const current = feed.current
      const [now, setNow] = useState(Date.now())
      const seenRef = useRef(0)
      const readyRef = useRef(false)
      const autoOpenedRef = useRef(false)

      useEffect(() => {
        const id = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(id)
      }, [])

      useEffect(() => {
        if (!feed.loaded) {
          readyRef.current = false
          seenRef.current = 0
          return
        }
        if (readyRef.current) return
        // The first complete read is history; only later actions may auto-open the tab.
        readyRef.current = true
        seenRef.current = feed.lastId
      }, [feed.loaded, feed.lastId])

      // Panel/CLI actions carry no session id; including them would leak one
      // conversation's activity into every tab and pill.
      const belongs = (entry) => typeof sessionId === 'string' && entry.sessionId === sessionId
      const currentHere = current !== null && belongs(current) ? current : null
      const relevant = activity.filter(belongs)
      const newest = relevant.length > 0 ? relevant[0] : null

      useEffect(() => {
        if (typeof props.autoOpen === 'boolean' && !props.autoOpen) return
        if (autoOpenedRef.current) return
        if (props.isTabOpen?.() === true) {
          autoOpenedRef.current = true
          return
        }
        if (props.isDismissed?.() === true) {
          autoOpenedRef.current = true
          return
        }
        if (current !== null && belongs(current) && current.source === 'agent') {
          autoOpenedRef.current = true
          props.onOpen?.()
          return
        }
        if (!readyRef.current) return
        const newestId = activity.length > 0 ? activity[0].id : 0
        const fresh = activity.filter((entry) => entry.id > seenRef.current && belongs(entry))
        seenRef.current = Math.max(seenRef.current, newestId)
        if (fresh.some((entry) => entry.source === 'agent')) {
          autoOpenedRef.current = true
          props.onOpen?.()
        }
      }, [activity, current, sessionId])

      const tabOpen = props.isTabOpen?.() === true
      if (tabOpen) return null
      const recent = newest !== null && now - Number(newest.finishedAt ?? newest.at) < 12000
      if (currentHere === null && !recent) return null
      const label = currentHere !== null
        ? t('strip.now', { label: activityLabel(t, currentHere) })
        : t('strip.justNow', { label: activityLabel(t, newest) })
      const thumb = relevant.slice(0, 6).find((entry) => entry.hasThumb === true) ?? null

      return h('div', { className: 'dsh-bc-strip' },
        h('style', null, STRIP_CSS),
        h('button', { className: 'dsh-bc-strip-main', type: 'button', title: label, onClick: () => props.onOpen?.() },
          h('span', { className: `dsh-bc-dot${currentHere !== null ? ' is-starting' : ''}`.trim() }),
          h('span', { className: 'dsh-bc-strip-label' }, label),
        ),
        thumb === null ? null : h('img', {
          className: 'dsh-bc-strip-thumb',
          src: `${BASE}thumb/${thumb.id}`,
          alt: '',
          onClick: () => props.onOpen?.(),
        }),
        h('button', { className: 'dsh-bc-strip-view', type: 'button', onClick: () => props.onOpen?.() }, t('strip.view')),
      )
    }


    function readPanelPreference(key, fallback) {
      try {
        const value = window.localStorage.getItem(key)
        return value === null ? fallback : value
      } catch {
        return fallback
      }
    }

    function writePanelPreference(key, value) {
      try {
        window.localStorage.setItem(key, value)
      } catch {
        // A host without storage keeps the in-memory state.
      }
    }

    /** Agent-first cockpit: every open browser at a glance, plus one read-only detail. */
    function BrowserPanelV16(props) {
      const t = makeTranslator(props)
      const feed = useSharedFeed()
      const overviewFeed = useOverviewFeed()
      const { activity, current: currentAction, offline } = feed
      const [now, setNow] = useState(Date.now())
      const [selectedId, setSelectedId] = useState(null)
      const [showLogs, setShowLogs] = useState(false)
      const [menuOpen, setMenuOpen] = useState(false)
      const [closeArmedId, setCloseArmedId] = useState(null)
      const [errorOpen, setErrorOpen] = useState(false)
      const [notice, setNotice] = useState(null)
      const [noticeTone, setNoticeTone] = useState('error')
      const [heroHeight, setHeroHeight] = useState(0)
      const overviewRef = useRef(null)
      const heroRef = useRef(null)
      const othersRef = useRef(null)
      const detailRef = useRef(null)
      const footRef = useRef(null)
      const logsRef = useRef(null)
      const scrollTopRef = useRef(0)
      const othersScrollRef = useRef(0)
      const [viewportBox, setViewportBox] = useState(null)

      useEffect(() => {
        const id = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(id)
      }, [])

      useEffect(() => {
        try {
          if (typeof props.onActivate === 'function') props.onActivate()
        } catch {
          // The layout service is optional outside the Web GUI.
        }
      }, [])

      useEffect(() => {
        if (!menuOpen && !errorOpen) return undefined
        const onKey = (event) => {
          if (event.key !== 'Escape') return
          setMenuOpen(false)
          setErrorOpen(false)
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [menuOpen, errorOpen])

      useEffect(() => {
        if (!menuOpen) setCloseArmedId(null)
      }, [menuOpen])

      const sessions = overviewFeed.overview.sessions
        .slice(0, 12)
        .slice()
        .sort((left, right) => Number(right.lastActivityAt ?? 0) - Number(left.lastActivityAt ?? 0))
      const sessionsKey = sessions.map((entry) => entry.sessionId).join('|')
      const activeId = overviewFeed.overview.activeSessionId
      const leadId = sessions.some((entry) => entry.sessionId === activeId)
        ? activeId
        : (sessions.length === 0 ? null : sessions[0].sessionId)
      const lead = sessions.find((entry) => entry.sessionId === leadId) ?? null
      const others = sessions.filter((entry) => entry.sessionId !== leadId)
      const selected = selectedId === null
        ? null
        : (sessions.find((entry) => entry.sessionId === selectedId) ?? null)

      useEffect(() => {
        if (selectedId !== null && selected === null) setSelectedId(null)
      }, [sessionsKey, selectedId, selected])

      useEffect(() => {
        if (selectedId !== null) return
        const node = overviewRef.current
        if (node === null || node === undefined) return
        node.scrollTop = scrollTopRef.current
        const others = othersRef.current
        if (others !== null && others !== undefined) others.scrollTop = othersScrollRef.current
      }, [selectedId, heroHeight])

      useEffect(() => {
        if (selectedId !== null) return undefined
        const node = heroRef.current
        if (node === null || node === undefined) return undefined
        const measure = () => setHeroHeight(node.getBoundingClientRect().height)
        measure()
        if (typeof ResizeObserver !== 'function') return undefined
        const observer = new ResizeObserver(measure)
        observer.observe(node)
        return () => observer.disconnect()
      }, [sessionsKey, selectedId])

      const preview = useSessionPreview(
        selected?.sessionId ?? null,
        selected !== null && selected.selfPage !== true,
        1280,
      )

      useEffect(() => {
        if (selectedId === null || selected === null) {
          setViewportBox(null)
          return undefined
        }
        const node = detailRef.current
        if (node === null || node === undefined) return undefined
        const ratio = selected.width > 0 && selected.height > 0
          ? selected.width / selected.height
          : 16 / 10
        const measure = () => {
          const rect = node.getBoundingClientRect()
          const footHeight = footRef.current === null || footRef.current === undefined
            ? 38
            : footRef.current.getBoundingClientRect().height
          const logsWidth = showLogs && logsRef.current !== null && logsRef.current !== undefined
            ? logsRef.current.getBoundingClientRect().width + 8
            : 0
          const availableWidth = Math.max(1, Math.floor(rect.width - logsWidth - 2))
          const availableHeight = Math.max(1, Math.floor(rect.height - footHeight - 8 - 2))
          let width = availableWidth
          let height = Math.round(width / ratio)
          if (height > availableHeight) {
            height = availableHeight
            width = Math.round(height * ratio)
          }
          width = Math.max(1, width)
          height = Math.max(1, height)
          setViewportBox((previous) => previous !== null && previous.width === width && previous.height === height
            ? previous
            : { width, height })
        }
        measure()
        if (typeof ResizeObserver !== 'function') return undefined
        const observer = new ResizeObserver(measure)
        observer.observe(node)
        if (footRef.current !== null && footRef.current !== undefined) observer.observe(footRef.current)
        if (logsRef.current !== null && logsRef.current !== undefined) observer.observe(logsRef.current)
        return () => observer.disconnect()
      }, [selectedId, selected?.width, selected?.height, showLogs, sessionsKey])

      const ageLabel = (at) => {
        if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return ''
        const seconds = Math.max(0, Math.floor((now - at) / 1000))
        if (seconds < 5) return t('overview.justNow')
        if (seconds < 60) return t('overview.seconds', { count: seconds })
        return t('overview.minutes', { count: Math.floor(seconds / 60) })
      }

      const agentBusy = (entry) => entry !== null
        && currentAction !== null
        && currentAction.source === 'agent'
        && currentAction.sessionId === entry.sessionId

      const statusLabel = (entry) => {
        if (agentBusy(entry)) return t('v16.agentBusy')
        if (entry.active === true) return t('v16.current')
        if (entry.running === true) return t('v16.open')
        if (entry.phase === 'crashed' || entry.phase === 'failed') return t('v16.failed')
        return t('v16.done')
      }

      const selectedActivity = selected === null
        ? []
        : activity.filter((entry) => entry.sessionId === selected.sessionId).slice(0, 60)
      const selectedCurrent = currentAction !== null && selected !== null && currentAction.sessionId === selected.sessionId
        ? currentAction
        : null
      const selectedBusy = agentBusy(selected)
      const errorSessions = sessions.filter((entry) => Number(entry.errorCount ?? 0) > 0)
      const totalErrors = errorSessions.reduce((sum, entry) => sum + Number(entry.errorCount ?? 0), 0)
      const runningCount = sessions.filter((entry) => entry.running === true).length
      const label = selected === null
        ? ''
        : (selected.title !== '' && typeof selected.title === 'string' ? selected.title : (selected.url || t('v16.preview')))

      const overviewAct = async (action, sessionId) => {
        setNotice(null)
        try {
          const response = await fetch(`${BASE}overview/action`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action, sessionId }),
          })
          const payload = await response.json().catch(() => null)
          if (!response.ok || payload?.ok !== true) throw new Error(payload?.error ?? `HTTP ${response.status}`)
          if (payload.overview !== undefined) {
            window.dispatchEvent(new CustomEvent('dsh-bc-overview', { detail: payload.overview }))
          }
          return payload
        } catch (error) {
          setNoticeTone('error')
          setNotice(error instanceof Error ? error.message : String(error))
          return null
        }
      }

      const rememberScroll = () => {
        const node = overviewRef.current
        if (node !== null && node !== undefined) scrollTopRef.current = node.scrollTop
        const others = othersRef.current
        if (others !== null && others !== undefined) othersScrollRef.current = others.scrollTop
      }

      const openDetail = (sessionId) => {
        if (sessionId === null || sessionId === undefined) return
        rememberScroll()
        setSelectedId(sessionId)
        setShowLogs(false)
        setMenuOpen(false)
        setErrorOpen(false)
      }

      const backToOverview = () => {
        setSelectedId(null)
        setShowLogs(false)
        setMenuOpen(false)
        setErrorOpen(false)
      }

      const goChat = () => {
        try {
          if (typeof props.onGoChat === 'function') props.onGoChat()
        } catch {
          // A non-Web host may not expose the main panel registry.
        }
      }

      const copyAddress = async (entry = selected) => {
        setMenuOpen(false)
        if (entry === null || typeof entry.url !== 'string' || entry.url === '') return
        let copied = false
        try {
          await navigator.clipboard.writeText(entry.url)
          copied = true
        } catch {
          // Clipboard permission can be denied in embedded/headless browsers.
          // Fall back to the selection-based copy path before reporting failure.
          try {
            const area = document.createElement('textarea')
            area.value = entry.url
            area.setAttribute('readonly', 'readonly')
            area.style.position = 'fixed'
            area.style.left = '-9999px'
            document.body.appendChild(area)
            area.select()
            copied = document.execCommand('copy')
            area.remove()
          } catch {
            copied = false
          }
        }
        setNoticeTone(copied ? 'ok' : 'error')
        setNotice(copied ? t('v16.copied') : t('v16.copyFailed'))
      }

      const closeSession = async (entry = selected) => {
        if (entry === null) return
        if (closeArmedId !== entry.sessionId) {
          setCloseArmedId(entry.sessionId)
          return
        }
        setCloseArmedId(null)
        setMenuOpen(false)
        await overviewAct('close', entry.sessionId)
        if (selectedId === entry.sessionId) {
          setSelectedId(null)
          setShowLogs(false)
        }
      }

      const statusDot = (entry) => h('span', {
        className: `dsh-bc-dot${entry?.running === true ? ' is-running' : entry?.phase === 'crashed' || entry?.phase === 'failed' ? ' is-failed' : ''}`.trim(),
        'aria-hidden': true,
      })

      const errorPanel = h('div', { className: 'dsh-bc16-errors', role: 'dialog', 'aria-label': t('v16.errors') },
        errorSessions.length === 0
          ? h('div', { className: 'dsh-bc16-error-empty' }, t('v16.errorEmpty'))
          : errorSessions.flatMap((entry) => (entry.recentErrors ?? []).map((line, index) => h('div', { className: 'dsh-bc16-error-line', key: `${entry.sessionId}-${index}` },
            h('div', { className: 'dsh-bc16-error-session' }, entry.title || entry.sessionId.slice(-6)),
            typeof line === 'string' ? line : String(line?.text ?? line),
          ))),
      )

      const logIcon = (kind) => ({
        network: '⇄',
        console: '>',
        click: '▸',
        scroll: '↕',
        screenshot: '▣',
        assert: '✓',
        type: '⌨',
      }[kind] ?? '•')

      const groupedActivity = []
      for (const entry of selectedActivity) {
        const previous = groupedActivity[groupedActivity.length - 1]
        if (entry.kind === 'network') {
          if (previous?.kind === 'networkGroup'
            && previous.source === entry.source
            && previous.at - entry.at <= 15_000) {
            previous.count += 1
            previous.entries.push(entry)
            previous.at = Math.max(previous.at, entry.at)
          } else {
            groupedActivity.push({
              kind: 'networkGroup',
              count: 1,
              at: entry.at,
              source: entry.source,
              page: entry.page,
              entries: [entry],
              id: `network-${entry.id}`,
            })
          }
          continue
        }
        groupedActivity.push(entry)
      }
      let lastLogAge = null

      const renderLogEntry = (entry) => {
        const age = ageLabel(entry.at)
        const showAge = age !== '' && age !== lastLogAge
        if (showAge) lastLogAge = age
        const isGroup = entry.kind === 'networkGroup'
        const entryLabel = isGroup
          ? t('v16.networkGroup', { count: entry.count })
          : activityLabel(t, entry)
        const source = entry.source === 'human' ? t('activity.you') : t('activity.agent')
        const pageName = entry.page !== null && entry.page !== undefined && typeof entry.page === 'object'
          ? (entry.page.title !== '' ? entry.page.title : shorten(entry.page.url, 40))
          : ''
        const hasThumb = !isGroup && entry.hasThumb === true
        return h('div', { key: entry.id, className: 'dsh-bc16-log-unit' },
          showAge ? h('div', { className: 'dsh-bc16-log-age' }, age) : null,
          h('div', { className: 'dsh-bc16-log' },
            hasThumb
              ? h('div', { className: 'dsh-bc16-log-thumb' }, h('img', { src: `${BASE}thumb/${entry.id}`, alt: entryLabel, loading: 'lazy' }))
              : h('div', { className: 'dsh-bc16-log-icon', 'aria-hidden': true }, logIcon(isGroup ? 'network' : entry.kind)),
            h('div', { className: 'dsh-bc16-log-body' },
              h('div', { className: 'dsh-bc16-log-time' }, formatClock(entry.at)),
              h('div', { className: 'dsh-bc16-log-label', title: entryLabel }, entryLabel),
              h('div', { className: 'dsh-bc16-log-sub' }, pageName === '' ? source : `${source} · ${shorten(pageName, 26)}`),
              entry.status === 'error' && typeof entry.error === 'string' && entry.error !== ''
                ? h('div', { className: 'dsh-bc16-log-error' }, shorten(entry.error, 120))
                : null,
            ),
          ),
        )
      }

      const renderCard = (entry, isLead) => {
        const cardLabel = typeof entry.title === 'string' && entry.title !== '' ? entry.title : `Session ${entry.sessionId.slice(-6)}`
        const frame = overviewFeed.frames[entry.sessionId]
        const busy = agentBusy(entry)
        const errors = Number(entry.errorCount ?? 0)
        const status = statusLabel(entry)
        const statusClass = `dsh-bc16-card-status${busy ? ' is-agent' : entry.active ? ' is-active' : ''}`
        return h('div', {
          key: entry.sessionId,
          ref: isLead ? heroRef : undefined,
          className: `dsh-bc16-card${isLead ? ' is-lead' : ' is-side'}${entry.active ? ' is-active' : ''}${busy ? ' is-busy' : ''}`.trim(),
          role: 'button',
          tabIndex: 0,
          'aria-label': `${cardLabel} — ${status} — ${entry.url || ''}`,
          onClick: () => openDetail(entry.sessionId),
          onPointerDown: rememberScroll,
          onKeyDown: (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              openDetail(entry.sessionId)
            }
          },
        },
        h('div', { className: 'dsh-bc16-card-media' },
          frame !== undefined && entry.selfPage !== true
            ? h('img', { className: 'dsh-bc16-card-frame', src: frame, alt: '', draggable: false })
            : h('div', { className: 'dsh-bc16-card-empty' }, entry.selfPage === true ? t('v16.selfCard') : t('overview.noFrame')),
          h('div', { className: 'dsh-bc16-card-shade' }),
          h('div', { className: 'dsh-bc16-card-top' },
            h('span', { className: statusClass },
              h('span', { className: `dsh-bc-dot${busy ? ' is-busy' : entry.running === true ? ' is-running' : ''}`.trim(), 'aria-hidden': true }),
              status,
            ),
            errors > 0
              ? h('span', { className: 'dsh-bc16-card-errors', title: `${errors} ${t('v16.errors')}` }, `⚠ ${errors}`)
              : null,
          ),
          h('div', { className: 'dsh-bc16-card-bottom' },
            h('div', { className: 'dsh-bc16-card-title', title: cardLabel }, cardLabel),
            h('div', { className: 'dsh-bc16-card-url', title: entry.url || '' }, entry.url || 'about:blank'),
          ),
        ),
        )
      }

      const toolbar = h('div', { className: 'dsh-bc16-toolbar' },
        h('div', { className: 'dsh-bc16-toolbar-main' },
          selected !== null
            ? h('button', {
                className: 'dsh-bc16-icon',
                type: 'button',
                'aria-label': t('v16.back'),
                title: t('v16.back'),
                onClick: backToOverview,
              }, '‹')
            : h('span', { className: 'dsh-bc16-icon', 'aria-hidden': true }, '▦'),
          selected !== null ? statusDot(selected) : null,
          selected !== null
            ? h('span', { className: 'dsh-bc16-title', title: label }, label)
            : h('span', { className: 'dsh-bc16-stat' }, t('v16.summary', { count: sessions.length, running: runningCount })),
          selected !== null
            ? h('span', { className: 'dsh-bc16-stat' }, selectedBusy ? `${t('v16.agentBusy')} · ${t('v16.readonly')}` : t('v16.readonly'))
            : null,
        ),
        h('div', { className: 'dsh-bc16-toolbar-side' },
          totalErrors > 0
            ? h('button', {
                className: 'dsh-bc16-btn',
                type: 'button',
                style: { color: 'var(--dsw-alias-state-error-primary)' },
                'aria-expanded': errorOpen,
                onClick: () => setErrorOpen((value) => !value),
              }, `⚠ ${totalErrors}`)
            : null,
          selected !== null
            ? h('button', {
                className: 'dsh-bc16-btn',
                type: 'button',
                'aria-expanded': showLogs,
                onClick: () => setShowLogs((value) => !value),
              }, `${t('v16.log')}${selectedActivity.length === 0 ? '' : ` · ${selectedActivity.length}`}`)
            : null,
          selected !== null
            ? h('button', {
                className: 'dsh-bc16-icon',
                type: 'button',
                'aria-label': t('v16.menu'),
                'aria-expanded': menuOpen,
                onClick: () => setMenuOpen((value) => !value),
              }, '⋯')
            : null,
          menuOpen
            ? h('div', { className: 'dsh-bc16-menu', role: 'menu' },
                h('button', { type: 'button', role: 'menuitem', onClick: () => void copyAddress(selected) }, t('v16.copyUrl')),
                h('button', { type: 'button', role: 'menuitem', className: 'is-danger', title: t('v16.confirmClose'), onClick: () => void closeSession(selected) }, closeArmedId === selected?.sessionId ? t('v16.confirmCloseShort') : t('v16.closeSession')),
              )
            : null,
          errorOpen ? errorPanel : null,
        ),
      )

      const empty = h('div', { className: 'dsh-bc16-empty' },
        h('div', { className: 'dsh-bc16-empty-title' }, t('v16.emptyTitle')),
        h('div', { className: 'dsh-bc16-empty-body' }, t('v16.emptyBody')),
        h('button', {
          className: 'dsh-bc16-btn is-live',
          type: 'button',
          onClick: goChat,
        }, t('v16.emptyCta')),
      )

      const overview = h('div', {
        className: 'dsh-bc16-overview',
        ref: overviewRef,
        onScroll: (event) => { scrollTopRef.current = event.currentTarget.scrollTop },
      },
        h('div', { className: 'dsh-bc16-hero-row' },
          lead === null ? null : renderCard(lead, true),
          others.length === 0
            ? null
            : h('aside', {
                className: 'dsh-bc16-others',
                style: heroHeight > 0 ? { height: `${heroHeight}px` } : undefined,
                'aria-label': t('v16.others', { count: others.length }),
              },
              h('div', { className: 'dsh-bc16-others-head' }, t('v16.others', { count: others.length })),
              h('div', {
                className: 'dsh-bc16-others-list',
                ref: othersRef,
                onScroll: (event) => { othersScrollRef.current = event.currentTarget.scrollTop },
              }, others.map((entry) => renderCard(entry, false))),
            ),
        ),
      )

      const logs = selected !== null && showLogs
        ? h('section', { className: 'dsh-bc16-logs', ref: logsRef, 'aria-label': t('v16.log') },
            h('div', { className: 'dsh-bc16-logs-head' },
              h('span', null, `${t('v16.log')} · ${selectedActivity.length}`),
              selectedCurrent === null
                ? null
                : h('span', { className: 'dsh-bc16-sub' }, t('activity.now', { label: activityLabel(t, selectedCurrent) })),
            ),
            h('div', { className: 'dsh-bc16-logs-list' },
              selectedActivity.length === 0
                ? h('div', { className: 'dsh-bc16-empty-body' }, t('v16.logEmpty'))
                : groupedActivity.map(renderLogEntry),
            ),
          )
        : null

      const detail = selected === null
        ? null
        : h('div', { className: `dsh-bc16-detail${showLogs ? ' has-logs' : ''}`, ref: detailRef },
            h('div', { className: 'dsh-bc16-detail-stage' },
              h('div', { className: 'dsh-bc16-viewport' },
                h('div', {
                  className: 'dsh-bc16-canvas',
                  style: viewportBox === null ? undefined : { width: `${viewportBox.width}px`, height: `${viewportBox.height}px` },
                },
                  preview.frameUrl !== null
                    ? h('img', {
                        src: preview.frameUrl,
                        alt: label,
                        draggable: false,
                      })
                    : h('div', { className: 'dsh-bc16-canvas-center' },
                        selected.selfPage === true
                          ? t('v16.selfBody')
                          : preview.failed ? t('v16.previewFailed') : selected.phase === 'stopped' ? t('status.stopped') : t('overview.noFrame'),
                      ),
                  h('div', { className: 'dsh-bc16-live-chip' }, selectedBusy ? t('v16.agentBusy') : t('v16.readonly')),
                ),
              ),
              h('div', { className: 'dsh-bc16-foot', ref: footRef },
                h('span', null, 'URL ', h('code', null, selected.url || 'about:blank')),
                h('span', null, t('meta.title'), ' ', h('code', null, selected.title || '—')),
                h('span', null, `${selected.width ?? 0}×${selected.height ?? 0}`),
                h('span', null, t('v16.readonly')),
              ),
            ),
            logs,
          )

      const body = sessions.length === 0
        ? h('div', { className: 'dsh-bc16-body' }, empty)
        : selected !== null
          ? h('div', { className: 'dsh-bc16-body' }, detail)
          : h('div', { className: 'dsh-bc16-body' }, overview)

      return h('div', { className: 'dsh-bc-page dsh-bc-v16' },
        h('style', null, CSS + V16_CSS),
        h('div', { className: 'dsh-bc16' },
          toolbar,
          notice === null ? null : h('div', { className: `dsh-bc16-notice${noticeTone === 'ok' ? ' is-ok' : ''}`, role: 'alert' },
            h('span', null, notice),
            h('button', { type: 'button', 'aria-label': t('notice.dismiss'), onClick: () => setNotice(null) }, '×'),
          ),
          body,
        ),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en: EN, zh: ZH }), 'browser-control: dictionaries')
        const t = ctx.locale.bind(NS)
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 5,
          locale: NS,
          label: () => t('panel'),
        }, BrowserPanelIcon))
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: NS,
          inject: (sessionId) => ({
            sessionId,
            onActivate: () => { try { ctx.get('layout')?.closeRightbar() } catch {} },
            onGoChat: () => { try { ctx.get('layout')?.selectPanel(null) } catch {} },
          }),
        }, BrowserPanelV16))

        ctx.inject(['sidebarRightTabs', 'sidebarRight', 'layout'], (scope) => {
          scope.effect(() => scope.sidebarRightTabs.register({
            id: BROWSER_TAB_ID,
            kind: BROWSER_TAB_KIND,
            title: () => t('panel'),
            guide: [{
              id: 'browser-control',
              order: 10,
              title: () => t('panel'),
              description: () => t('guide.description'),
              icon: BrowserPanelIcon,
            }],
          }), 'browser-control: tab type')
          scope.slots.inject('sidebar.right.pane.tab', () => scope.slots.register({
            name: 'sidebar.right.pane.tab',
            key: BROWSER_TAB_ID,
            locale: NS,
            inject: (sessionId) => ({
              sessionId,
              onOpenPanel: () => {
                try {
                  scope.layout.selectPanel(PANEL_ID)
                } catch {
                  // A host without the main panel ignores the jump.
                }
              },
            }),
          }, BrowserTabBody))
          scope.slots.inject('conversation.session.header.utilities', () => scope.slots.register({
            name: 'conversation.session.header.utilities',
            id: 'browser-control',
            order: -6,
            locale: NS,
            inject: (sessionId) => ({ onOpen: () => openBrowserTab(ctx, sessionId) }),
          }, BrowserHeaderButton))
          scope.effect(() => {
            try {
              return scope.sidebarRight.registerCloseHandler(BROWSER_TAB_KIND, (sessionId) => {
                dismissBrowserTab(sessionId)
              })
            } catch {
              return () => {}
            }
          }, 'browser-control: tab dismissal')
          scope.slots.inject('conversation.input.dock', () => scope.slots.register({
            name: 'conversation.input.dock',
            id: 'browser-control',
            order: 10,
            locale: NS,
            inject: (sessionId) => ({
              sessionId,
              onOpen: () => openBrowserTab(ctx, sessionId),
              isTabOpen: () => browserTabVisible(),
              isDismissed: () => isTabDismissed(sessionId),
            }),
          }, BrowserStrip))
        })
      },
    }
  },
})
