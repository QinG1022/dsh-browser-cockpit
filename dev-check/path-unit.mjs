import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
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

if (failed > 0) process.exitCode = 1
