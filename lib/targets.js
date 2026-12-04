/**
 * Turn a requested address into the URL the controlled browser should load.
 *
 * The Harness Web GUI answers an unauthenticated browser with 401 until the
 * process token signs it in. Opening the Harness origin therefore uses the
 * tokenized URL once, and the token is removed from the address bar right after
 * the login cookie exists, so the token never lands in the session log, the
 * panel, or a screenshot.
 * @module dsh-browser-cockpit/lib/targets
 */

import { normalizeUrl, redactTokenAddress } from './browser.js'

/**
 * Build the resolver for this plugin's context.
 * @param {object} ctx - host plugin context.
 * @returns {(url: string) => { target: string, cleanAfterLoad: boolean }}
 */
export function createTargetResolver(ctx) {
  return (url) => {
    const normalized = normalizeUrl(url)
    const connection = ctx.get('connection')
    const webServer = ctx.get('webServer')
    if (connection === undefined || webServer === undefined) return { target: normalized, cleanAfterLoad: false }
    let origin
    try {
      origin = new URL(webServer.getOrigin()).origin
    } catch {
      return { target: normalized, cleanAfterLoad: false }
    }
    let requested
    try {
      requested = new URL(normalized)
    } catch {
      return { target: normalized, cleanAfterLoad: false }
    }
    if (requested.origin !== origin) return { target: normalized, cleanAfterLoad: false }
    try {
      return { target: connection.authenticatedUrl(normalized), cleanAfterLoad: true }
    } catch {
      return { target: normalized, cleanAfterLoad: false }
    }
  }
}

/**
 * Read a fragment as query parameters only when it has that shape. A plain
 * fragment such as `#section` must stay untouched.
 * @param {string} hash - location hash, including `#`.
 * @returns {URLSearchParams}
 */
function hashParameters(hash) {
  const body = hash.startsWith('#') ? hash.slice(1) : hash
  if (!body.includes('=')) return new URLSearchParams()
  try {
    return new URLSearchParams(body)
  } catch {
    return new URLSearchParams()
  }
}

/**
 * Collect the query/hash parameter names the resolver added for the sign-in
 * navigation. Only names are returned: the browser-side rewrite never needs
 * the secret in its expression.
 * @param {URL} requested - the address the caller asked for.
 * @param {URL} target - the tokenized address handed to the browser.
 * @returns {string[]} parameter names present in the target but not the request.
 */
function injectedParameterNames(requested, target) {
  const names = new Set()
  for (const [name, value] of target.searchParams) {
    if (!requested.searchParams.getAll(name).includes(value)) names.add(name)
  }
  const requestedHash = hashParameters(requested.hash)
  for (const [name, value] of hashParameters(target.hash)) {
    if (!requestedHash.getAll(name).includes(value)) names.add(name)
  }
  return [...names]
}

/**
 * Build the expression that removes the injected parameters from the *current*
 * location. The app may redirect to another path after sign-in, so the
 * address bar is cleaned in place instead of being rebuilt from the requested
 * URL; only the injected names are deleted and the app's actual pathname,
 * query, and hash stay.
 * @param {string[]} names - parameter names injected for the sign-in.
 * @returns {string} a JavaScript expression resolving to the cleaned URL, or null.
 */
function cleanAddressExpression(names) {
  return `(() => {
  const names = ${JSON.stringify(names)}
  if (names.length === 0) return null
  const current = new URL(location.href)
  let changed = false
  for (const name of names) {
    if (current.searchParams.has(name)) {
      current.searchParams.delete(name)
      changed = true
    }
  }
  const fragment = current.hash.startsWith('#') ? current.hash.slice(1) : current.hash
  if (fragment.includes('=')) {
    const hashParams = new URLSearchParams(fragment)
    let fragmentChanged = false
    for (const name of names) {
      if (hashParams.has(name)) {
        hashParams.delete(name)
        fragmentChanged = true
      }
    }
    if (fragmentChanged) {
      const next = hashParams.toString()
      current.hash = next === '' ? '' : '#' + next
      changed = true
    }
  }
  if (!changed) return null
  history.replaceState(null, '', current.pathname + current.search + current.hash)
  return current.href
})()`
}

/**
 * Best-effort address cleanup after a failed navigation. The page may still
 * expose its previous location, or may be parked on the failed address; either
 * way only the injected names are removed. A failed cleanup must never replace
 * the navigation error, so every failure here is ignored.
 * @param {import('./browser.js').BrowserSession} session - the controlled page.
 * @param {string} url - requested address.
 * @param {string} target - the tokenized address handed to the browser.
 */
async function cleanAddressAfterFailure(session, url, target) {
  try {
    const requested = new URL(normalizeUrl(url))
    const tokenized = new URL(target)
    const names = injectedParameterNames(requested, tokenized)
    if (names.length > 0) await session.evaluate(cleanAddressExpression(names))
  } catch {
    // The navigation already failed; the caller still gets the original error.
  }
}

/**
 * Return the original navigation error with token values hidden in its message.
 * Keeping the same error object preserves its type and cause for callers.
 * @param {unknown} error - the error thrown by `session.open`.
 * @returns {unknown}
 */
function redactedNavigationError(error) {
  if (error instanceof Error) {
    const message = redactTokenAddress(error.message)
    if (message !== error.message) {
      try {
        error.message = message
      } catch {
        // A frozen error keeps its text; callers should not fail because of it.
      }
    }
    return error
  }
  return new Error(redactTokenAddress(String(error)))
}

/**
 * Open one address, signing in to the Harness GUI when that is what it points at.
 * @param {import('./browser.js').BrowserSession} session - the controlled page.
 * @param {(url: string) => { target: string, cleanAfterLoad: boolean }} resolve - the target resolver.
 * @param {string} url - requested address.
 * @param {{ waitUntil?: 'load' | 'networkIdle' | 'none', timeoutMs?: number }} [options] - navigation wait.
 * @returns {Promise<object>} the page state after loading.
 */
export async function openTarget(session, resolve, url, options) {
  const { target, cleanAfterLoad } = resolve(url)
  try {
    await session.open(target, options)
  } catch (error) {
    // A failed navigation still leaves the tokenized address behind; clean it
    // before reporting the failure, but never let the cleanup throw again.
    if (cleanAfterLoad) await cleanAddressAfterFailure(session, url, target)
    throw redactedNavigationError(error)
  }
  if (cleanAfterLoad) {
    try {
      // The tokenized URL is used for the initial navigation only. Read the
      // current location, not the requested URL: after sign-in the app may
      // redirect to a different path, and rebuilding the address bar from the
      // request would overwrite where the app actually landed. Only the
      // parameters the resolver injected are removed.
      const requested = new URL(normalizeUrl(url))
      const tokenized = new URL(target)
      const names = injectedParameterNames(requested, tokenized)
      if (names.length > 0) {
        await session.evaluate(cleanAddressExpression(names))
      }
      await session.refreshIdentity()
    } catch {
      // The tokenized URL still works if the app refuses the rewrite.
    }
  }
  return session.getState()
}
