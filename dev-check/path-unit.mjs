import assert from 'node:assert/strict'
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

if (failed > 0) process.exitCode = 1
