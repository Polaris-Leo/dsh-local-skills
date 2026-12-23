import test from 'node:test'
import assert from 'node:assert/strict'
import { directoryLabels } from '../src/inventory.js'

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
