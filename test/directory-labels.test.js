import '../scripts/isolated-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { directoryLabels, directoryStats, owner } from '../src/inventory.js'

test('each directory shows only as many parents as it needs, regardless of order', () => {
  const roots = [
    '/home/.claude/skills',
    '/work/team/.codex/skills',
    '/personal/team/.codex/skills',
    '/home/archive/.codex/skills',
    '/home/tools',
  ]
  const labels = directoryLabels(roots)
  assert.deepEqual(
    [...labels.values()],
    [
      '.claude/skills',
      'work/team/.codex/skills',
      'personal/team/.codex/skills',
      'archive/.codex/skills',
      'tools',
    ],
  )
  assert.deepEqual(directoryLabels([...roots].reverse()), labels)
  assert.equal(directoryLabels(roots.slice(0, 2)).get(roots[1]), '.codex/skills')
  assert.equal(directoryLabels([roots[1]]).get(roots[1]), 'skills')
})

test('labels compare whole segments and preserve a shorter absolute path that is also a suffix', () => {
  const roots = ['/a/skills', '/项目/a/skills', '/home/data/skills', '/home/my-skills', '/home/x\\y']
  assert.deepEqual(
    [...directoryLabels(roots).values()],
    ['/a/skills', '项目/a/skills', 'data/skills', 'my-skills', 'x\\y'],
  )
})

test('Windows labels can grow up to the drive or network server', () => {
  const roots = ['C:\\team\\skills', 'D:\\team\\skills', '\\\\one\\share\\skills', '\\\\two\\share\\skills']
  assert.deepEqual(
    [...directoryLabels(roots).values()],
    ['C:\\team\\skills', 'D:\\team\\skills', 'one\\share\\skills', 'two\\share\\skills'],
  )
})

test('directory counts retain order, skip shadowed rows and separate offline duplicates', () => {
  const roots = ['/a', '/a/b', '/c', '/empty']
  const row = (root, path, key = 'same') => ({ root, path, key, name: 'sample' })
  const inventory = { scanned: [], rows: [
    row('/c', '/c/old'), row('/a', '/a/b/child'), row('/a', '/a/first'),
    row('/a/b', '/a/b/child', 'other'), row('/a', '/a/second', 'second'),
  ] }
  const stats = directoryStats(roots, inventory, ['/c'])
  assert.deepEqual(stats.map(group => group.all.map(x => x.path)), [
    ['/a/first', '/a/second'], ['/a/b/child'], ['/c/old'], [],
  ])
  assert.deepEqual(stats.map(group => group.duplicates.length), [0, 0, 1, 0])
  assert.deepEqual(stats.map(group => group.conflicts.length), [2, 1, 1, 0])
})

test('bulk ownership matches single path lookup across platforms and segment boundaries', () => {
  for (const [roots, paths] of [
    [['/a', '/a/b'], ['/a', '/a/b/child', '/a/bc/file', '/ab', '/a/b\\child']],
    [['C:\\repo', 'C:\\repo\\skills'], ['C:\\repo', 'C:\\repo\\skills\\x', 'C:\\repos\\y']],
    [['\\\\one\\share'], ['\\\\one\\share\\skill', '\\\\two\\share\\skill']],
  ]) {
    const index = new Set(roots)
    for (const path of paths) assert.equal(owner(index, path), owner(roots, path))
  }
  assert.equal(owner(new Set(['/a', '/a/b']), '/a/bc/file'), '/a')
  assert.equal(owner(new Set(['/a', '/a/b']), '/a/b/file'), '/a/b')
  assert.equal(owner(new Set(['/a', '/a/b']), '/ab'), undefined)
})
