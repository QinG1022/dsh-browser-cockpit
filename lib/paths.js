import path from 'node:path'
import { realpathSync } from 'node:fs'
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

/** Require a file to live under at least one allowed root. */
export function assertInsideRoots(file, roots, label) {
  const target = path.resolve(file)
  if (!roots.some((root) => isPathInside(realRoot(root), target))) {
    throw new CdpError(`${label} must stay inside an allowed local directory: ${target}`)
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

/** Pick a path not already used by a recorded download. */
export function uniqueDownloadPath(directory, name, used) {
  const parsed = path.parse(name)
  let candidate = path.join(directory, name)
  let index = 1
  while (used.has(candidate)) {
    candidate = path.join(directory, `${parsed.name} (${index})${parsed.ext}`)
    index += 1
  }
  return candidate
}
