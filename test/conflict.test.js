import '../scripts/isolated-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { rm, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Manager, endpoint } from '../src/manager.js'
import { directoryStats } from '../src/inventory.js'
import { fixture, until } from './helpers/fixture.js'

async function conflict(t) {
  const f = await fixture(t)
  const a = await f.write(join(f.root, 'one'), 'sample', 'first')
  const b = await f.write(join(f.other, 'nested', 'two'), 'sample', 'second')
  await f.write(join(f.root, 'other'), 'unrelated')
  await f.begin([f.root, f.other])
  await until(async () => (await f.m.status()).inventory.rows.length === 3)
  async function choice(path, manager = f.m) {
    const state = await manager.status()
    const { name, key } = state.inventory.rows.find((i) => i.path === path)
    return { revision: state.revision, path, name, key }
  }
  return { ...f, a, b, choice }
}

test('choose either source directly, switch without scanning or rewriting unrelated selections, and undo', async (t) => {
  const { a, b, m, choice, names } = await conflict(t)
  assert.deepEqual(await names(), ['unrelated'])
  const input = await choice(b)
  m.scan = () => assert.fail('should not run a manual scan')
  assert.equal(await m.previewConflict(input), 'second')
  const state = await m.choose(input)
  assert.equal(state.choices[0].path, b)
  assert.deepEqual(await names(), ['sample', 'unrelated'])
  const stats = directoryStats(state.roots, state.inventory, state.disabled, state.choices)
  assert.deepEqual(
    stats.map((s) => [s.conflicts.length, s.resolved.length]),
    [
      [0, 1],
      [0, 1],
    ],
  )
  assert.deepEqual(
    m.read().enabled.map((i) => i.path),
    [b],
  )
  const old = (await m.list()).find((c) => c.name === 'sample')
  assert.equal((await m.provider.get(old)).content, 'second')
  await assert.rejects(m.choose(input), /变化|失效/)
  const changed = await m.choose(await choice(a))
  assert.equal(changed.choices[0].path, a)
  assert.equal(await m.provider.get(old), undefined)
  const active = (await m.list()).find((c) => c.name === 'sample')
  assert.equal(active.resourceBase.path, a)
  assert.equal((await m.provider.get(active)).content, 'first')
  await m.forget({ revision: changed.revision, name: 'sample', path: a })
  assert.deepEqual(await names(), ['unrelated'])
  assert.deepEqual((await m.status()).choices, [])
})

test('follow the same source through content and resource edits, unseen variants, restart and missing source recovery', async (t) => {
  const { a, b, root, m, choice, names, write, stop } = await conflict(t)
  const picked = await m.choose(await choice(b))
  const before = await readFile(m.file, 'utf8')
  const old = (await m.list()).find((x) => x.name === 'sample')
  await write(b, 'sample', 'updated')
  await writeFile(join(b, 'asset.txt'), 'changed')
  await write(join(root, 'third'), 'sample', 'third')
  await m.synchronize(stop.signal)
  assert.equal(await m.provider.get(old), undefined)
  const sample = (await m.list()).find((x) => x.name === 'sample')
  assert.equal((await m.provider.get(sample)).content, 'updated')
  assert.equal(sample.resourceBase.path, b)
  assert.equal((await m.status()).choices[0].active, true)
  assert.equal(await readFile(m.file, 'utf8'), before)
  const reopened = new Manager(m.dir, m.external)
  const life = new AbortController()
  t.after(() => life.abort())
  reopened.watch(life.signal)
  await until(async () => (await reopened.status()).choices[0]?.active)
  assert.equal((await reopened.list()).find((x) => x.name === 'sample').resourceBase.path, b)
  life.abort()
  await rm(b, { recursive: true })
  await rm(join(root, 'third'), { recursive: true })
  await m.synchronize(stop.signal)
  assert.equal((await m.status()).choices[0].active, false)
  assert.deepEqual(await names(), ['unrelated'])
  assert.equal((await choice(a)).revision, picked.revision)
  await write(b, 'sample', 'restored')
  await m.synchronize(stop.signal)
  assert.equal((await m.list()).find((x) => x.name === 'sample').resourceBase.path, b)
})

test('stale, fabricated, paused, unrelated or altered targets and host collisions cannot replace a choice', async (t) => {
  const { m, a, b, root, other, choice, host, write } = await conflict(t)
  await m.choose(await choice(a))
  const before = await readFile(m.file, 'utf8')
  const input = await choice(b)
  for (const fake of [
    { ...input, key: '0'.repeat(64) },
    { ...input, path: root + '/../other/nested/two' },
    { ...input, name: 'unrelated' },
    await choice(join(root, 'other')),
  ]) {
    await assert.rejects(m.choose(fake), /变化/)
    await assert.rejects(m.previewConflict(fake), /变化/)
  }
  host.add('sample')
  await assert.rejects(m.choose(input), /占用/)
  host.clear()
  m.external = async () => null
  await assert.rejects(m.choose(input), /不完整/)
  m.external = async () => host
  await write(b, 'sample', 'replaced')
  await assert.rejects(m.choose(input), /变化/)
  assert.equal(await readFile(m.file, 'utf8'), before)
  const disabled = await m.toggle({ revision: input.revision, target: other, enabled: false })
  await until(async () => !(await m.status()).syncing)
  await assert.rejects(m.choose({ ...input, revision: disabled.revision }), /变化/)
  assert.equal(m.read().enabled[0].path, a)
})

test('owner only, writable profile, aborted RPC and concurrent windows', async (t) => {
  const { a, b, m, choice, stop } = await conflict(t)
  const other = new Manager(m.dir, m.external)
  other.watch(stop.signal)
  await until(async () => (await other.status()).inventory.rows.length === 3 && !!other.live)
  const input = await choice(a)
  const message = (action, kind, writable = true, signal = stop.signal) =>
    endpoint(m, () => writable, stop.signal)(action, input, signal, { principal: { kind } })
  for (const action of ['choose', 'forget', 'previewConflict']) {
    assert.equal((await message(action, 'member')).ok, false)
    assert.equal((await message(action, 'owner', false)).ok, false)
    assert.equal((await message(action, 'owner', true, AbortSignal.abort())).ok, false)
  }
  const changes = await Promise.allSettled([m.choose(input), other.choose(await choice(b, other))])
  assert.equal(changes.filter((x) => x.status === 'fulfilled').length, 1)
  assert.equal(m.read().enabled.length, 1)
  await until(async () => (await m.status()).choices[0]?.active && (await other.status()).choices[0]?.active)
  assert.equal((await m.status()).choices[0].path, (await other.status()).choices[0].path)
})

test('remember a custom alias, preserve manual opt-outs and keep the preference after a normal save', async (t) => {
  const { a, b, m, root, choice, write, stop, names } = await conflict(t)
  const scan = await m.scan(m.read().roots)
  const item = scan.items.find((r) => r.path === a)
  await m.save({ ...scan, selection: [{ path: a, key: item.key, alias: 'custom' }] })
  await until(async () => (await names()).join() === 'custom')
  await m.choose(await choice(b))
  assert.deepEqual(await names(), ['custom'])
  assert.equal((await m.list())[0].resourceBase.path, b)
  const preview = await m.scan(m.read().roots)
  await m.save({
    ...preview,
    selection: preview.items.filter((r) => r.selected).map(({ path, key, alias }) => ({ path, key, alias })),
  })
  await until(async () => (await m.status()).choices[0]?.active)
  await write(join(root, 'other'), 'unrelated', 'changed')
  await m.synchronize(stop.signal)
  assert.deepEqual(await names(), ['custom'])
  await rm(b, { recursive: true })
  await m.synchronize(stop.signal)
  assert.deepEqual(await names(), [])
  await m.choose(await choice(a))
  assert.deepEqual(await names(), ['custom'])
})

test('an occupied name needs a free alias, and saving while offline keeps the selected path', async (t) => {
  const { m, host, a, b, choice, stop, names, write } = await conflict(t)
  host.add('sample')
  const target = await choice(a)
  await assert.rejects(m.choose({ ...target, alias: 'unrelated' }), /占用/)
  await assert.rejects(m.choose({ ...target, alias: 'Bad Alias' }), /调用名/)
  await m.choose({ ...target, alias: 'sample-work' })
  assert.deepEqual(await names(), ['sample-work', 'unrelated'])
  await rm(a, { recursive: true })
  await m.synchronize(stop.signal)
  const preview = await m.scan(m.read().roots)
  await m.save({
    ...preview,
    selection: preview.items.filter((i) => i.selected).map(({ path, key, alias }) => ({ path, key, alias })),
  })
  await until(async () => !(await m.status()).syncing)
  assert.equal((await m.status()).choices[0]?.path, a)
  await write(a, 'sample', 'restored')
  await m.synchronize(stop.signal)
  await m.choose(await choice(b))
  assert.equal((await m.status()).choices[0].alias, 'sample-work')
  assert.deepEqual(await names(), ['sample-work', 'unrelated'])
})
