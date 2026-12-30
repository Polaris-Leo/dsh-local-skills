import '../scripts/isolated-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { lineDiff, visibleRows, fragments, changeCursor } from '../src/diff.mjs'

test('align lines by unchanged anchors, count replacements once, and reverse directions', () => {
  const left = 'title\nold\nsame\nremoved\nmiddle\nend\n'
  const right = 'title\nnew\nsame\nmiddle\nadded\nplus\nend\n'
  for (const reverse of [false, true]) {
    const result = reverse ? lineDiff(right, left) : lineDiff(left, right)
    assert.equal(result.modified, 1)
    assert.equal(result.added, reverse ? 1 : 2)
    assert.equal(result.removed, reverse ? 2 : 1)
    const rows = visibleRows(result, true).rows
    assert.equal(
      rows
        .filter((r) => r.left)
        .map((r) => r.left.text)
        .join(''),
      reverse ? right : left,
    )
    assert.equal(
      rows
        .filter((r) => r.right)
        .map((r) => r.right.text)
        .join(''),
      reverse ? left : right,
    )
    assert.deepEqual(rows.at(-1).left.number, reverse ? 7 : 6)
  }
})

test('wording, emoji, line endings and whitespace remain distinguishable', () => {
  const [a, b] = fragments('执行 👩‍💻 版本甲\n', '执行 👨‍💻 版本乙\r\n')
  assert.equal(a.map((p) => p.value).join(''), '执行 👩‍💻 版本甲\n')
  assert.equal(b.map((p) => p.value).join(''), '执行 👨‍💻 版本乙\r\n')
  assert(a.some((p) => p.changed && p.value.includes('👩‍💻')))
  assert(b.some((p) => p.changed && p.value.includes('乙')))
  assert.equal(lineDiff('x', 'x\n').modified, 1)
  assert.equal(lineDiff('x \n', 'x\n').modified, 1)
  assert.equal(lineDiff('', '\n').added, 1)
})

test('skip long matches and keep tail differences beyond the old excerpt limit', () => {
  const prefix = 'unchanged\n'.repeat(9200)
  const data = lineDiff(prefix + 'a', prefix + 'b')
  const view = visibleRows(data, false)
  assert(view.rows.length < 10)
  assert.equal(view.rows.at(-1).right.number, 9201)
  assert.equal(view.rows.at(-1).right.text, 'b')
  assert.equal(visibleRows(data, true, 0, 100).total, 9201)
  assert.equal(visibleRows(data, true, 92, 100).rows[0].left.text, 'a')
})

test('bound expensive diffs and paginate without hiding changes', () => {
  const result = lineDiff('a\n'.repeat(2000), 'b\n'.repeat(3000))
  assert.equal(result.simplified, true)
  assert.equal(result.modified, 2000)
  assert.equal(result.added, 1000)
  assert.equal(visibleRows(result, false, 29, 100).rows.at(-1).right.number, 3000)
  const long = '🙃'.repeat(40000)
  const [a, b] = fragments(long + 'abc', long + 'axy')
  assert.equal(a.map((p) => p.value).join(''), long + 'abc')
  assert.equal(b.map((p) => p.value).join(''), long + 'axy')
  assert.equal(b.at(-1).value, 'xy')
})

test('expanded context retains the line position across multiple separated edits', () => {
  const gap = 'same\n'.repeat(260)
  const plan = lineDiff(gap + 'old\n' + gap + 'keep\n', gap + 'new\n' + gap + 'edited\n')
  const compact = visibleRows(plan, false)
  assert.equal(compact.folded, true)
  assert.equal(compact.rows.filter((r) => r.skip).at(-1).position, 264)
  assert.equal(visibleRows(plan, true, 2).rows[64].right.number, 265)
})

test('adjacent modifications and extra lines form one stop, split by each unchanged line', () => {
  const plan = lineDiff('old\nkeep\nextra\nother\nend\n', 'edit\nmore\nkeep\nchange\nend\nnew\n')
  const { rows, changes } = visibleRows(plan, false)
  assert.deepEqual(changes, [
    { start: 0, end: 2 },
    { start: 3, end: 5 },
    { start: 6, end: 7 },
  ])
  assert.deepEqual(
    rows.map((r) => r.change),
    [0, 0, undefined, 1, 1, undefined, 2],
  )
  assert.deepEqual(visibleRows(lineDiff('a', 'a'), true).changes, [])
})

test('change offsets cover all pages and map to the same edits in both modes', () => {
  const text = (side) =>
    Array.from({ length: 38 }, (_, i) => 'line ' + i + side + '\n' + 'unchanged\n'.repeat(132)).join('')
  const plan = lineDiff(text('a'), text('b'))
  for (const full of [true, false]) {
    const { changes } = visibleRows(plan, full)
    assert.equal(changes.length, 38)
    assert(changes[37].start > 200)
    for (const [n, change] of changes.entries()) {
      const page = Math.floor(change.start / 100)
      const { rows } = visibleRows(plan, full, page)
      const row = rows[change.start % 100]
      assert.equal(row.change, n)
      assert.equal(row.right.text, 'line ' + n + 'b\n')
    }
  }
})

test('a single long replacement remains one stop when a page starts mid-change', () => {
  const plan = lineDiff('a\n'.repeat(170), 'b\n'.repeat(185))
  const { rows, changes } = visibleRows(plan, false, 1)
  assert.deepEqual(changes, [{ start: 0, end: 185 }])
  assert(rows.every((r) => r.change === 0))
})

test('navigation from a context-only page or a late page in a change does not skip stops', () => {
  const changes = [
    { start: 1, end: 2 },
    { start: 204, end: 361 },
    { start: 390, end: 395 },
  ]
  assert.deepEqual(changeCursor(changes, 0, 100, 0), { active: 0, previous: -1, next: 1 })
  assert.deepEqual(changeCursor(changes, 100, 100), { active: null, previous: 0, next: 1 })
  assert.deepEqual(changeCursor(changes, 300, 100), { active: 1, previous: 0, next: 2 })
  assert.deepEqual(changeCursor(changes, 300, 100, 2), { active: 2, previous: 1, next: 3 })
  assert.deepEqual(changeCursor(changes, 400, 100), { active: null, previous: 2, next: 3 })
  assert.deepEqual(changeCursor([], 0, 100), { active: null, previous: -1, next: 0 })
})

test('long skills still have distinct stops when the precise diff budget is exceeded', () => {
  const text = (side) =>
    Array.from({ length: 320 }, (_, i) => 'check ' + i + side + '\n' + 'same\n'.repeat(10)).join('')
  const plan = lineDiff(text('a'), text('b'))
  assert(plan.simplified)
  assert.equal(visibleRows(plan, false).changes.length, 320)
  assert.equal(plan.modified, 320)
})
