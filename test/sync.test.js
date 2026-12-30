import '../scripts/isolated-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, rm, symlink, rename, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Manager, endpoint } from '../src/manager.js'

import { fixture, until } from './helpers/fixture.js'

test('background discovery follows deep folder, file, resource and rename events without a panel', async (t) => {
  const { m, root, begin, write, names, changes } = await fixture(t)
  await begin()
  await until(async () => (await m.status()).inventory.scanned.length === 1)
  const dir = await write(join(root, '.tool', 'tools', 'levels', 'example'))
  await until(async () => (await names()).includes('sample'))
  const [old] = await m.list()
  const n = changes()
  await write(dir, 'sample', 'v2')
  await until(async () => (await m.list())[0]?.description === 'description v2')
  assert(changes() > n)
  assert.equal(await m.provider.get(old), undefined)
  const [updated] = await m.list()
  assert.equal((await m.provider.get(updated)).content, 'v2')
  await writeFile(join(dir, 'notes.txt'), 'test')
  await until(async () => (await m.list())[0]?.locator.key !== updated.locator.key)
  const next = join(root, 'moved')
  await rename(dir, next)
  await until(async () => (await m.list())[0]?.resourceBase.path === next)
  await write(next, 'renamed')
  await until(async () => (await names()).join() === 'renamed')
  await rm(join(next, 'SKILL.md'))
  await until(async () => !(await names()).length)
  assert.equal((await m.status()).inventory.rows.length, 0)
  await write(next)
  await until(async () => (await names()).length)
  await rm(next, { recursive: true })
  await until(async () => !(await names()).length)
})

test('duplicates merge, conflicting or occupied names are display only, resolving them restores the menu', async (t) => {
  const { m, root, other, host, begin, write, names } = await fixture(t)
  const one = await write(join(root, 'a'))
  const two = await write(join(other, 'b'))
  host.add('blocked')
  await write(join(other, 'host'), 'blocked')
  await begin([root, other])
  await until(async () => (await names()).join() === 'sample')
  const status = await m.status()
  assert.equal(status.inventory.rows.length, 3)
  assert(status.inventory.rows.find((row) => row.name === 'blocked').occupied)
  await write(two, 'sample', 'v2')
  await until(async () => !(await names()).length)
  assert.equal((await m.status()).inventory.rows.length, 3)
  await rm(two, { recursive: true })
  await until(async () => (await names()).join() === 'sample')
  assert.equal((await m.list())[0].resourceBase.path, one)
  host.add('sample')
  m.monitor.request(0)
  await until(async () => !(await names()).length)
  host.clear()
  m.monitor.request(0)
  await until(async () => (await names()).join() === 'blocked,sample')
})

test('manual opt-outs survive edits, duplicate copies, restarts and toggling a directory', async (t) => {
  const { m, root, begin, write, names } = await fixture(t)
  const path = await write(join(root, 'a'))
  await begin()
  await until(async () => (await names()).length)
  const state = await m.status()
  const saved = await m.remove({ revision: state.revision, key: state.enabled[0].key })
  await write(path, 'sample', 'new')
  await write(join(root, 'copy'))
  await write(join(root, 'another'), 'other')
  await until(async () => (await names()).join() === 'other')
  const paused = await m.toggle({ revision: saved.revision, target: root, enabled: false })
  await write(join(root, 'another'), 'other', 'edited')
  await write(join(root, 'added'), 'added')
  assert.deepEqual(await names(), [])
  await m.toggle({ revision: paused.revision, target: root, enabled: true })
  await until(async () => (await names()).join() === 'added,other')
  const second = new Manager(m.dir, m.external)
  const life = new AbortController()
  t.after(() => life.abort())
  second.watch(life.signal)
  await until(async () => (await second.list()).length === 2)
  assert.deepEqual(
    (await second.list()).map((c) => c.name),
    ['added', 'other'],
  )
  await rm(join(root, 'copy'), { recursive: true })
  await until(async () => (await m.status()).inventory.rows.length === 3)
  assert.deepEqual(await names(), ['added', 'other'])
  assert.equal((await m.provider.get((await m.list())[1])).content, 'edited')
})

test('legacy selection keeps the chosen alias, source and exclusions after a body change', async (t) => {
  const { m, root, write, stop, names } = await fixture(t)
  const approved = await write(join(root, 'a'))
  await write(join(root, 'skip'), 'skipped')
  const preview = await m.scan([root])
  const selected = preview.items.find((x) => x.name === 'sample')
  await m.save({ ...preview, selection: [{ key: selected.key, alias: 'my-skill', path: approved }] })
  const legacy = JSON.parse(await readFile(m.file, 'utf8'))
  delete legacy.excluded
  await writeFile(m.file, JSON.stringify(legacy))
  await write(approved, 'sample', 'changed')
  await write(join(root, 'new'), 'new')
  m.watch(stop.signal)
  await until(async () => (await names()).join() === 'my-skill,new')
  const candidate = (await m.list()).find((c) => c.name === 'my-skill')
  assert.equal((await m.provider.get(candidate)).content, 'changed')
  await rm(approved, { recursive: true })
  await until(async () => (await names()).join() === 'new')
  await write(approved, 'sample', 'restored')
  await until(async () => (await names()).join() === 'my-skill,new')
  assert.equal(await m.provider.get(candidate), undefined)
  assert.deepEqual(JSON.parse(await readFile(m.file, 'utf8')), legacy)
})

test('a missing or redirected root is never followed and is automatically reattached when it returns', async (t) => {
  const { m, root, other, begin, write, names } = await fixture(t)
  await write(root)
  await write(other, 'unsafe')
  await begin()
  await until(async () => (await names()).length)
  await rm(root, { recursive: true })
  await symlink(other, root)
  await until(async () => !(await names()).length)
  assert.deepEqual(m.read().roots, [root])
  assert((await m.status()).issues.length)
  await rm(root)
  await write(root, 'restored')
  await until(async () => (await names()).join() === 'restored')
  await write(root, 'edited')
  await until(async () => (await names()).join() === 'edited')
})

test('incomplete catalog holds new names, no state writes on events, and shutdown closes watches', async (t) => {
  const { m, root, begin, write, names, stop, changes } = await fixture(t)
  m.external = async () => null
  await write(join(root, 'test'))
  await begin()
  await until(async () => (await m.status()).issues.length)
  assert.deepEqual(await names(), [])
  const before = await readFile(m.file, 'utf8')
  m.external = async () => new Set()
  m.monitor.request(0)
  await until(async () => (await names()).length)
  const events = changes()
  for (let i = 0; i < 50; i++) m.monitor.request()
  await sleep(570)
  assert.equal(changes(), events)
  assert.equal(await readFile(m.file, 'utf8'), before)
  stop.abort()
  assert.equal(m.monitor.watches.size, 0)
  await write(join(root, 'extra'), 'extra')
  await sleep(550)
  assert.equal(changes(), events)
})

test('owner endpoints for manual skill and plugin upgrades have been removed', async (t) => {
  const { m, stop } = await fixture(t)
  const rpc = endpoint(m, () => true, stop.signal)
  for (const action of ['checkUpdates', 'applyUpdates', 'checkPlugin', 'upgradePlugin', 'pluginStatus']) {
    const reply = await rpc(action, {}, stop.signal, { principal: { kind: 'owner' } })
    assert.equal(reply.ok, false)
    assert.match(reply.error.message, /操作无效/)
  }
})

test('paused nested roots retain their own inventory but cannot cause live conflicts or surface through a parent', async (t) => {
  const { m, root, write, begin, names } = await fixture(t)
  const nested = join(root, 'nested')
  await write(join(root, 'aa'))
  await write(join(nested, 'bb'), 'sample', 'different')
  await begin([root, nested])
  await until(async () => (await m.status()).inventory.rows.length === 2)
  assert.deepEqual(await names(), [])
  await m.toggle({ target: nested, revision: m.read().revision, enabled: false })
  await until(async () => (await names()).join() === 'sample')
  const s = await m.status()
  const { directoryStats } = await import('../src/inventory.js')
  const stats = directoryStats(s.roots, s.inventory, s.disabled)
  assert.equal(stats[0].conflicts.length, 0)
  assert.equal(stats[1].all.length, 1)
  assert.equal((await m.scan(s.roots)).items[0].conflict, false)
  await write(join(nested, 'cc'), 'paused')
  await write(join(root, 'live'), 'live')
  await until(async () => (await names()).join() === 'live,sample')
  assert.equal((await m.status()).inventory.rows.length, 3)
  await m.toggle({ target: nested, revision: m.read().revision, enabled: true })
  await until(async () => (await names()).join() === 'live,paused')
})

test('a custom alias blocks new skills with that invocation name, and stale draft saves fail', async (t) => {
  const { m, root, write, begin, names } = await fixture(t)
  const a = await write(join(root, 'a'))
  await begin()
  await until(async () => (await names()).join() === 'sample')
  const s = await m.scan([root])
  await m.save({ ...s, selection: [{ key: s.items[0].key, alias: 'custom', path: a }] })
  await until(async () => (await names()).join() === 'custom')
  const draft = await m.scan([root])
  await write(join(root, 'b'), 'custom')
  await until(async () => (await m.status()).inventory.rows.some((r) => r.aliasTaken))
  assert.deepEqual(await names(), ['custom'])
  await assert.rejects(m.save({ ...draft, selection: [] }), /变化/)
  assert.equal((await m.scan([root])).items.find((i) => i.name === 'custom').aliasTaken, true)
  assert.deepEqual(await names(), ['custom'])
})

test('a late scan cannot republish a removed directory or a disabled source', async (t) => {
  const { m, root, write, begin, names } = await fixture(t)
  await write(join(root, 'one'))
  let reading = false
  const release = Promise.withResolvers()
  m.external = async () => {
    reading = true
    return release.promise
  }
  await begin()
  // The monitor's unref'ed timer alone cannot keep a test process alive.
  await until(() => reading)
  await m.configure({ roots: [], revision: m.read().revision })
  release.resolve(new Set())
  await until(() => !m.monitor.running && !m.monitor.pending)
  assert.deepEqual(await names(), [])
  assert.equal(m.monitor.watches.size, 0)
  assert.equal((await m.status()).inventory.rows.length, 0)
})

test('an asynchronous native watch error falls back to polling without a rapid retry loop', async (t) => {
  const { root, stop } = await fixture(t)
  const { DirectoryMonitor } = await import('../src/monitor.js')
  let calls = 0
  const monitor = new DirectoryMonitor(stop.signal, async () => {
    calls++
  })
  monitor.configure({ roots: [root], disabled: [] })
  await until(() => calls > 0)
  // Native file events for fixture creation can still be queued on macOS.
  await sleep(750)
  const baseline = calls
  const handle = monitor.watches.get(root)?.handle
  if (handle) handle.emit('error', Object.assign(new Error('file limit'), { code: 'EMFILE' }))
  await sleep(1100)
  assert.equal(calls, baseline)
  assert.equal(monitor.watches.size, 0)
  await until(() => calls === baseline + 1)
  assert.equal(monitor.watches.size, 0)
})
