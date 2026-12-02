import path from 'node:path'
import { existsSync, realpathSync } from 'node:fs'
import { CdpError } from './cdp.js'

/** Whether target resolves inside root (root itself counts). */
export function isPathInside(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target))
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

/** Resolve a root through realpath so symlinked directories still compare correctly. */
export function realRoot(root) {
  try {
    return realpathSync.native(root)
  } catch {
    return path.resolve(root)
  }
}

/**
 * Resolve the real location of a target, including a target that does not exist
 * yet. For a missing file, resolve its nearest existing parent and append the
 * missing suffix; otherwise a symlinked parent could still escape the root.
 * @param {string} target - resolved or relative file path.
 * @returns {string} real path used for the containment check.
 */
function realTarget(target) {
  const resolved = path.resolve(target)
  const suffix = []
  let cursor = resolved
  for (;;) {
    try {
      const real = realpathSync.native(cursor)
      return suffix.length === 0 ? real : path.join(real, ...suffix.reverse())
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') return resolved
      const parent = path.dirname(cursor)
      if (parent === cursor) return resolved
      suffix.push(path.basename(cursor))
      cursor = parent
    }
  }
}

/** Require a file to live under at least one allowed root, following symlinks. */
export function assertInsideRoots(file, roots, label) {
  const target = path.resolve(file)
  const real = realTarget(target)
  const allowed = roots.map((root) => realRoot(root))
  if (!allowed.some((root) => isPathInside(root, real))) {
    const resolved = real === target ? '' : ` (resolved target: ${real})`
    const rootsText = allowed.length === 0 ? '(none configured)' : allowed.join(', ')
    throw new CdpError(`${label} must stay inside an allowed local directory: ${target} (allowed roots: ${rootsText})${resolved}`)
  }
  return target
}

/** Keep the basename, strip traversal and reserved characters, and cap the length. */
export function safeDownloadName(name, fallback) {
  const base = path.basename(String(name ?? ''))
    .replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '_')
    .replace(/[. ]+$/gu, '')
    .trim()
  if (base === '' || base === '.' || base === '..') return fallback
  return base.slice(0, 180)
}

/** Pick a path not already used by a recorded download and not present on disk. */
export function uniqueDownloadPath(directory, name, used) {
  const parsed = path.parse(name)
  let candidate = path.join(directory, name)
  let index = 1
  // The recorded set is per-process; after a restart the disk is authoritative.
  while (used.has(candidate) || existsSync(candidate)) {
    candidate = path.join(directory, `${parsed.name} (${index})${parsed.ext}`)
    index += 1
  }
  return candidate
}
