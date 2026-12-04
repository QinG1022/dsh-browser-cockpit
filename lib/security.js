/**
 * Host and loopback checks shared by the panel routes and navigation policy.
 *
 * A prefix test such as `startsWith('127.')` accepts `127.evil.com`, which is a
 * public hostname, not an address. Loopback is therefore decided by
 * `net.isIP()` plus an IPv4 127/8 check, and IPv6 is handled explicitly.
 * @module dsh-browser-control/lib/security
 */

import net from 'node:net'

/**
 * Hide the value of a `token` query or fragment parameter inside an address or
 * an error message. The sign-in navigation is the only place this plugin puts
 * a secret in a URL; if that navigation fails, the error must still point at
 * the sign-in flow without echoing the secret. The parameter name stays so
 * diagnostics remain useful.
 * @param {string} value - an address or an error message.
 * @returns {string}
 */
export function redactTokenAddress(value) {
  return String(value).replace(/([?&#]token=)[^&#\s]*/giu, '$1<redacted>')
}

/**
 * Extract the hostname from a Host header or authority value.
 * @param {string | undefined} header - e.g. `localhost:3000`, `[::1]:3000`.
 * @returns {string} lowercase hostname, or an empty string.
 */
export function hostFromHeader(header) {
  if (typeof header !== 'string') return ''
  const value = header.trim().toLowerCase()
  if (value === '') return ''
  if (value.startsWith('[')) {
    const end = value.indexOf(']')
    if (end === -1) return ''
    return value.slice(1, end)
  }
  if (net.isIP(value) !== 0) return value
  const colon = value.indexOf(':')
  return colon === -1 ? value : value.slice(0, colon)
}

/**
 * Whether a hostname is the local machine.
 * @param {string | undefined} host - a hostname without a port.
 * @returns {boolean}
 */
export function isLoopbackHostname(host) {
  if (typeof host !== 'string') return false
  const name = host.trim().toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.$/u, '')
  // RFC 6761 reserves .localhost for loopback; browsers resolve every subdomain
  // to 127.0.0.1. Rejecting app.localhost would break local development.
  if (name === 'localhost' || name.endsWith('.localhost') || name === '::1') return true
  return net.isIP(name) === 4 && name.startsWith('127.')
}

/**
 * Whether a Host header points at the local machine.
 * @param {string | undefined} header - the request Host header.
 * @returns {boolean}
 */
export function isLoopbackHost(header) {
  return isLoopbackHostname(hostFromHeader(header))
}

/**
 * Whether a socket peer address is loopback. Node reports IPv4 peers on a
 * dual-stack listener as `::ffff:127.0.0.1`, so unwrap that prefix first.
 * @param {string | undefined} address - `req.socket.remoteAddress`.
 * @returns {boolean}
 */
export function isLoopbackAddress(address) {
  if (typeof address !== 'string') return false
  const text = address.trim().toLowerCase().replace(/^::ffff:/u, '')
  return isLoopbackHostname(text)
}
