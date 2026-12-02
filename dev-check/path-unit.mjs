import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BrowserSession } from '../lib/browser.js'
import { assertInsideRoots, isPathInside, safeDownloadName, uniqueDownloadPath } from '../lib/paths.js'

let failed = 0
function check(name, fn) {
  try {
    fn()
    console.log(`ok ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}: ${error.message}`)
  }
}

async function checkAsync(name, fn) {
  try {
    await fn()
    console.log(`ok ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}: ${error.message}`)
  }
}

const root = path.resolve('/tmp/dsh-bc-root')
check('root is inside itself', () => assert.equal(isPathInside(root, root), true))
check('child is inside root', () => assert.equal(isPathInside(root, path.join(root, 'a', 'b.txt')), true))
check('sibling is outside root', () => assert.equal(isPathInside(root, path.resolve('/tmp/dsh-bc-other/file')), false))
check('traversal is outside root', () => assert.equal(isPathInside(root, path.join(root, '..', 'escape')), false))
check('assertInsideRoots accepts child', () => {
  assert.equal(assertInsideRoots(path.join(root, 'a.txt'), [root], 'upload file'), path.join(root, 'a.txt'))
})
check('assertInsideRoots rejects outside', () => {
  assert.throws(
    () => assertInsideRoots(path.resolve('/tmp/dsh-bc-other/file'), [root], 'upload file'),
    /must stay inside an allowed local directory/u,
  )
})
check('download name strips traversal', () => {
  assert.equal(safeDownloadName('../../x.txt', 'fallback'), 'x.txt')
  assert.equal(safeDownloadName('..', 'fallback'), 'fallback')
  assert.equal(safeDownloadName('a<b>c.txt', 'fallback'), 'a_b_c.txt')
})
check('unique download path adds suffix', () => {
  const used = new Set([path.join(root, 'report.csv')])
  assert.equal(uniqueDownloadPath(root, 'report.csv', used), path.join(root, 'report (1).csv'))
})

const symlinkRoot = mkdtempSync(path.join(os.tmpdir(), 'dsh-bc-paths-'))
try {
  const inside = path.join(symlinkRoot, 'inside')
  const outside = path.join(symlinkRoot, 'outside')
  mkdirSync(inside)
  mkdirSync(outside)
  writeFileSync(path.join(outside, 'secret.txt'), 'secret')
  writeFileSync(path.join(inside, 'report.csv'), 'old')
  check('existing download on disk gets a suffix', () => {
    assert.equal(uniqueDownloadPath(inside, 'report.csv', new Set()), path.join(inside, 'report (1).csv'))
  })
  try {
    symlinkSync(outside, path.join(inside, 'linkdir'), 'junction')
    check('symlink target outside root is rejected', () => {
      assert.throws(
        () => assertInsideRoots(path.join(inside, 'linkdir', 'secret.txt'), [inside], 'upload file'),
        /must stay inside an allowed local directory/u,
      )
    })
  } catch (error) {
    if (error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error
    console.log('skip symlink target test: symlink permission unavailable')
  }
  const linkedRoot = path.join(symlinkRoot, 'root-link')
  try {
    symlinkSync(inside, linkedRoot, 'junction')
    check('symlinked root still admits its real children', () => {
      assert.equal(assertInsideRoots(path.join(inside, 'normal.txt'), [linkedRoot], 'upload file'), path.join(inside, 'normal.txt'))
    })
  } catch (error) {
    if (error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error
    console.log('skip symlinked-root test: symlink permission unavailable')
  }
} finally {
  rmSync(symlinkRoot, { recursive: true, force: true })
}

// v1.7.6 OI-18: the rejection message must show the allowed roots so users can
// tell which directory to add; format-agnostic assertion (paths only).
const rootA = path.resolve('/tmp/dsh-bc-root-a')
const rootB = path.resolve('/tmp/dsh-bc-root-b')
check('upload roots error lists every allowed root and the target', () => {
  const target = path.resolve('/tmp/dsh-bc-outside', 'secret.txt')
  let rejected = false
  try {
    assertInsideRoots(target, [rootA, rootB], 'upload file')
  } catch (error) {
    rejected = true
    assert.match(String(error.message), /must stay inside an allowed local directory/u)
    assert.ok(error.message.includes(rootA), `error must list allowed root ${rootA}: ${error.message}`)
    assert.ok(error.message.includes(rootB), `error must list allowed root ${rootB}: ${error.message}`)
    assert.ok(error.message.includes(target), `error must name the rejected target ${target}: ${error.message}`)
  }
  assert.equal(rejected, true, 'assertInsideRoots must reject a path outside every root')
})

// v1.7.6 OI-25: screenshots in one millisecond must not overwrite each other,
// and pruning must only touch old `shot-*.png` files. `saveScreenshot` is a
// public method; pointing os.tmpdir() at a temp dir keeps the test isolated
// (no Chrome is started by writing a buffer).
function useTempOsDir(directory) {
  const keys = ['TEMP', 'TMP', 'TMPDIR']
  const previous = new Map(keys.map((key) => [key, process.env[key]]))
  for (const key of keys) process.env[key] = directory
  return () => {
    for (const key of keys) {
      const value = previous.get(key)
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

const shotRoot = mkdtempSync(path.join(os.tmpdir(), 'dsh-bc-shot-'))
const restoreShotEnv = useTempOsDir(shotRoot)
try {
  await checkAsync('concurrent screenshots get unique file names', async () => {
    const session = new BrowserSession()
    const files = await Promise.all(Array.from({ length: 10 }, (_, index) => session.saveScreenshot(Buffer.from(`png-${index}`))))
    for (const file of files) assert.ok(file, 'saveScreenshot returned null for a valid buffer')
    assert.equal(new Set(files).size, files.length, `duplicate screenshot paths: ${files.join(', ')}`)
    for (const file of files) {
      assert.match(path.basename(file), /^shot-.+\.png$/u)
      assert.equal(existsSync(file), true, `screenshot was not written: ${file}`)
    }
  })
} finally {
  restoreShotEnv()
  rmSync(shotRoot, { recursive: true, force: true })
}

const pruneRoot = mkdtempSync(path.join(os.tmpdir(), 'dsh-bc-prune-'))
const restorePruneEnv = useTempOsDir(pruneRoot)
try {
  await checkAsync('screenshot pruning only removes old shot-*.png files', async () => {
    const session = new BrowserSession()
    const seeded = await session.saveScreenshot(Buffer.from('seed'))
    assert.ok(seeded, 'saveScreenshot returned null')
    const directory = path.dirname(seeded)
    for (let index = 0; index < 41; index += 1) {
      writeFileSync(path.join(directory, `shot-${String(index).padStart(3, '0')}.png`), 'old')
    }
    const keepFile = path.join(directory, 'keep.txt')
    const keepDir = path.join(directory, 'keep-dir')
    writeFileSync(keepFile, 'keep')
    mkdirSync(keepDir)
    const fresh = await session.saveScreenshot(Buffer.from('fresh'))
    assert.ok(fresh, 'saveScreenshot returned null')
    const shots = readdirSync(directory).filter((name) => /^shot-.*\.png$/u.test(name))
    assert.equal(shots.length, 40, `expected 40 screenshots after pruning, got ${shots.length}`)
    assert.equal(existsSync(keepFile), true, 'pruning must not delete unrelated files')
    assert.equal(statSync(keepDir).isDirectory(), true, 'pruning must not delete directories')
    assert.equal(existsSync(fresh), true, 'the newest screenshot must survive')
    assert.equal(existsSync(path.join(directory, 'shot-000.png')), false, 'the oldest screenshot should be pruned')
    assert.equal(existsSync(path.join(directory, 'shot-040.png')), true, 'a recent screenshot should be kept')
  })
} finally {
  restorePruneEnv()
  rmSync(pruneRoot, { recursive: true, force: true })
}

if (failed > 0) process.exitCode = 1
