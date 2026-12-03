/**
 * Browser control: one local Chrome page the agent and the human can drive
 * together, with a live panel entry in the left sidebar.
 *
 * Configuration accepted from the bundle row:
 * - `browserPath`: Chrome-family executable; defaults to the usual Chrome/Edge locations.
 * - `headless`: `false` to show the browser window; defaults to a headless page.
 * - `width` / `height`: initial viewport; defaults to 1440x900.
 * - `profileDir`: Chrome profile directory; defaults to ~/.dsh/browser-control/profile.
 * - `dialogBehavior`: `dismiss` (default), `accept`, or `manual` for JavaScript dialogs.
 * - `followNewTabs`: `false` disables switching to tabs opened by the current page.
 * - `idleTimeoutMs`: close the browser after this much inactivity; `0` disables (default 5 minutes).
 * - `downloadDir`: directory for page downloads; defaults to ~/.dsh/browser-control/downloads.
 * - `storageStateDir`: directory for exported storage-state files; defaults to ~/.dsh/browser-control/state.
 * - `uploadRoots`: directories from which file uploads may read; defaults to the Host working directory and downloads.
 * - `storageStateRoots`: directories allowed for storage-state import/export; defaults to the state dir.
 * - `secrets`: values to redact from tool output and activity details, as an array or `{ name: { value, domains? } }`.
 * - `allowedHosts`: extra HTTP hosts the browser may open, as a comma-separated string or array; loopback is always allowed.
 * - `allowFileUrls`: `true` permits `file://` navigation; defaults to false.
 * @module dsh-browser-cockpit
 */

import { ActivityLog } from './lib/activity.js'
import { BrowserSession } from './lib/browser.js'
import { registerPanelRoutes } from './lib/routes.js'
import { createTargetResolver } from './lib/targets.js'
import { registerBrowserTools } from './lib/tools.js'

export const inject = ['tools']

/**
 * Activate the plugin: one browser session, its tools, and its panel routes.
 * @param {object} ctx - the host plugin context.
 * @param {{ browserPath?: string, headless?: boolean, width?: number, height?: number, profileDir?: string, dialogBehavior?: 'dismiss' | 'accept' | 'manual', followNewTabs?: boolean, idleTimeoutMs?: number, downloadDir?: string, storageStateDir?: string, uploadRoots?: string[], storageStateRoots?: string[], secrets?: unknown, allowedHosts?: string | string[], allowFileUrls?: boolean }} [config] - row configuration.
 */
export function apply(ctx, config = {}) {
  const settings = config !== null && typeof config === 'object' ? config : {}
  // File uploads stay inside an allowlist. When the operator did not configure
  // one explicitly, resolve the Host working directory for the calling session
  // instead of the plugin process directory.
  const uploadRootsResolver = (sessionId) => {
    try {
      const workingDirectory = ctx.get('workingDirectory')
      if (workingDirectory === undefined || workingDirectory === null) return []
      if (typeof sessionId === 'string' && sessionId !== '') {
        const live = ctx.get('sessions')?.get?.(sessionId)
        if (live !== undefined) {
          const fromSession = workingDirectory.get?.(live)
          if (typeof fromSession === 'string' && fromSession !== '') return [fromSession]
        }
      }
      const fallback = workingDirectory.defaultDirectory
      return typeof fallback === 'string' && fallback !== '' ? [fallback] : []
    } catch {
      return []
    }
  }
  const session = new BrowserSession({
    browserPath: typeof settings.browserPath === 'string' ? settings.browserPath : undefined,
    headless: settings.headless !== false,
    width: typeof settings.width === 'number' ? settings.width : undefined,
    height: typeof settings.height === 'number' ? settings.height : undefined,
    profileDir: typeof settings.profileDir === 'string' ? settings.profileDir : undefined,
    dialogBehavior: typeof settings.dialogBehavior === 'string' ? settings.dialogBehavior : undefined,
    followNewTabs: settings.followNewTabs !== false,
    idleTimeoutMs: typeof settings.idleTimeoutMs === 'number' ? settings.idleTimeoutMs : undefined,
    downloadDir: typeof settings.downloadDir === 'string' ? settings.downloadDir : undefined,
    storageStateDir: typeof settings.storageStateDir === 'string' ? settings.storageStateDir : undefined,
    uploadRoots: Array.isArray(settings.uploadRoots) ? settings.uploadRoots : undefined,
    uploadRootsResolver,
    storageStateRoots: Array.isArray(settings.storageStateRoots) ? settings.storageStateRoots : undefined,
    secrets: settings.secrets,
    allowedHosts: settings.allowedHosts,
    allowFileUrls: settings.allowFileUrls === true,
  })

  ctx.effect(() => () => {
    void session.dispose()
  }, 'browser-control: browser session')

  // Secret values that are empty, non-string, missing, or shorter than four
  // characters cannot be redacted reliably; warn about their names (never
  // their values) so a misconfiguration is visible.
  try {
    const dropped = session.droppedSecretNames
    if (dropped.length > 0) {
      const message = `browser-control: ignored ${dropped.length} invalid secret(s): ${dropped.join(', ')}`
      const logger = ctx.get('logger')
      if (typeof logger?.warn === 'function') logger.warn(message)
      else console.warn(message)
    }
  } catch {
    // Startup diagnostics must never prevent the plugin from loading.
  }

  // The Harness signs a browser in through a tokenized URL. Register those
  // token values as redactions before any tool can return a page URL or body.
  try {
    const connection = ctx.get('connection')
    const webServer = ctx.get('webServer')
    const origin = webServer?.getOrigin?.()
    if (connection?.authenticatedUrl !== undefined && typeof origin === 'string' && origin !== '') {
      const authenticated = connection.authenticatedUrl(origin)
      if (typeof authenticated === 'string') {
        const tokenized = new URL(authenticated)
        for (const value of tokenized.searchParams.values()) session.addRedaction(value)
        if (tokenized.hash.includes('=')) {
          for (const value of new URLSearchParams(tokenized.hash.slice(1)).values()) session.addRedaction(value)
        }
      }
    }
  } catch {
    // No token available (or an older Host); tool-result scrubbing still runs.
  }

  const resolveTarget = createTargetResolver(ctx)
  const activity = new ActivityLog()
  session.setSessionTitleResolver((sessionId) => {
    try {
      const sessions = ctx.get('sessions')
      const live = sessions?.get?.(sessionId)
      if (live === undefined) return null
      const titles = ctx.get('sessionTitle')
      const snapshot = titles?.get?.(live)
      return typeof snapshot?.title === 'string' ? snapshot.title : null
    } catch {
      return null
    }
  })
  session.setConversationResolver(() => {
    try {
      const sessions = ctx.get('sessions')
      if (typeof sessions?.list !== 'function') return []
      const titles = ctx.get('sessionTitle')
      return sessions.list()
        .filter((live) => live?.header?.origin !== 'subagent')
        .map((live) => ({
          sessionId: String(live.id),
          title: titles?.get?.(live)?.title ?? null,
          createdAt: live.header?.createdAt ?? null,
        }))
    } catch {
      return []
    }
  })
  registerBrowserTools(ctx, session, resolveTarget, activity)

  ctx.inject(['webServer'], (scope) => {
    try {
      const origin = scope.webServer?.getOrigin?.()
      if (typeof origin === 'string' && origin !== '') session.setSelfOrigins([origin])
    } catch {
      // A missing origin only disables the recursive-capture guard.
    }
    scope.effect(() => registerPanelRoutes(scope, session, resolveTarget, activity), 'browser-control: panel routes')
  })
}
