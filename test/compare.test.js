import '../scripts/isolated-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { endpoint } from '../src/manager.js'
import { fixture, until } from './helpers/fixture.js'

async function pair(t, edit = () => {}) {
  const f = await fixture(t)
  const a = await f.write(join(f.root, 'team'))
  const b = await f.write(join(f.other, 'personal'), 'sample', 'v2')
  await edit(a, b, f)
  await f.begin([f.root, f.other])
  await until(() => f.m.live?.items?.length >= 2)
  const { inventory, revision } = await f.m.status()
  const row = (path) => inventory.rows.find((r) => r.path === path)
  const input = { revision, name: 'sample', left: row(a), right: row(b) }
  const rpc = endpoint(f.m, () => true, f.stop.signal)
  const compare = (patch = {}, kind = 'owner') =>
    rpc('compareConflict', { ...input, ...patch }, f.stop.signal, { principal: { kind } })
  return { ...f, a, b, input, compare }
}

test('compare two verified versions without scanning, exposing other files, or changing the preference', async (t) => {
  const head = '---\nname: sample\ndescription: shared\n'
  const tail = '---\n' + 'same line\n'.repeat(7000)
  const { m, compare, input } = await pair(t, async (a, b) => {
    await writeFile(join(a, 'SKILL.md'), head + tail + 'old')
    await writeFile(join(b, 'SKILL.md'), head + 'user-invocable: false\n' + tail + 'new')
    await writeFile(join(b, 'extra.txt'), 'hidden until requested')
  })
  const before = await readFile(m.file, 'utf8')
  m.scan = () => assert.fail('no scan')
  const result = await compare()
  assert.equal(result.ok, true)
  const { left, right, files } = result.value
  assert.equal(left.text, head + tail + 'old')
  assert.equal(right.text, head + 'user-invocable: false\n' + tail + 'new')
  assert.deepEqual(files, [
    { path: 'SKILL.md', kind: 'modified' },
    { path: 'extra.txt', kind: 'added' },
  ])
  assert(!JSON.stringify(result).includes('hidden until requested'))
  assert.equal((await compare({ file: 'extra.txt' })).value.right.text, 'hidden until requested')
  const reverse = await compare({ left: input.right, right: input.left })
  assert.equal(reverse.value.files[1].kind, 'removed')
  assert.equal(await readFile(m.file, 'utf8'), before)
})

test('resource-only conflicts show changed paths, executable bits, binaries and large files', async (t) => {
  const { compare } = await pair(t, async (a, b, f) => {
    await f.write(b)
    for (const p of [a, b]) await writeFile(join(p, 'run.sh'), 'echo hi')
    await chmod(join(a, 'run.sh'), 0o755)
    await chmod(join(b, 'run.sh'), 0o644)
    await writeFile(join(a, 'old.txt'), 'old')
    await writeFile(join(b, 'image.png'), Buffer.from([1, 0, 255]))
    await writeFile(join(b, 'large.txt'), 'x'.repeat(1024 * 1024 + 1))
  })
  const result = await compare()
  assert.equal(result.ok, true)
  assert.equal(result.value.left.text, result.value.right.text)
  assert.deepEqual(
    result.value.files.map((f) => f.path),
    ['image.png', 'large.txt', 'old.txt', 'run.sh'],
  )
  const run = (await compare({ file: 'run.sh' })).value
  assert.notEqual(run.left.mode, run.right.mode)
  for (const file of ['image.png', 'large.txt']) {
    const { right } = (await compare({ file })).value
    assert(right.reason && !right.text)
  }
})

test('reject fabricated, stale, cross-name, duplicate, non-owner and linked inputs', async (t) => {
  const { input, a, b, compare, m, stop, write, other } = await pair(t, async (a, b, f) => {
    await f.write(join(f.other, 'unrelated'), 'another')
    await f.write(join(f.root, 'copy'))
  })
  const rows = (await m.status()).inventory.rows
  for (const patch of [
    { left: input.right },
    { left: rows.find((r) => r.path.endsWith('/copy')), right: input.left },
    { right: rows.find((r) => r.name === 'another') },
    { file: '../SKILL.md' },
    { file: join(a, 'SKILL.md') },
    { file: 'missing' },
    { revision: 'wrong' },
    { left: { ...input.left, path: b } },
    { name: 'another' },
  ])
    assert.equal((await compare(patch)).ok, false)
  assert.equal((await compare({}, 'member')).ok, false)
  await write(b, 'sample', 'v3')
  assert.equal((await compare()).ok, false)
  await write(b, 'sample', 'v2')
  await symlink(join(a, 'SKILL.md'), join(b, 'other.txt'))
  assert.equal((await compare({ file: 'other.txt' })).ok, false)
  const off = await m.toggle({ revision: input.revision, target: other, enabled: false }, stop.signal)
  await until(() => !m.syncing)
  assert.equal((await compare({ revision: off.revision })).ok, false)
})

test('saving from a comparison rejects a changed peer even when the chosen file is unchanged', async (t) => {
  const { m, a, input, compare, write } = await pair(t)
  assert((await compare()).ok)
  const before = await readFile(m.file, 'utf8')
  await write(a, 'sample', 'unseen edit')
  await assert.rejects(m.choose({ ...input.right, revision: input.revision, compared: input.left }), /变化/)
  assert.equal(await readFile(m.file, 'utf8'), before)
})
