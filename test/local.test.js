import '../scripts/isolated-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, symlink, realpath, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import semver from 'semver'
import { scan, parseSkill } from '../src/discovery.js'
import { Manager, endpoint } from '../src/manager.js'

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'local-skills-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  async function skill(path, name = 'demo', body = 'alpha', resource = 'same') {
    const dir = join(root, path)
    await mkdir(join(dir, 'scripts'), { recursive: true })
    await writeFile(join(dir, 'SKILL.md'), '---\nname: ' + name + '\ndescription: Test\n---\n' + body)
    await writeFile(join(dir, 'scripts/run.sh'), resource)
    return dir
  }
  return { root, skill }
}

test('recursive, overlapping roots, equivalent copies and different resources', async (t) => {
  const { root, skill } = await fixture(t)
  const a = await skill('.codex/extra/deep/a')
  await skill('.claude/b')
  await skill('c', 'demo', 'alpha', 'other')
  await skill('d', 'demo', 'beta')
  await skill('outer', 'parent')
  await skill('outer/nested/child', 'child')
  await skill('node_modules/no', 'unrelated')
  await symlink(root, join(root, 'loop'))
  const s = await scan([root, a, root])
  assert.equal(s.items.length, 5)
  const group = s.items.filter((x) => x.name === 'demo')
  assert.equal(group.length, 3)
  assert.deepEqual(group.map((x) => x.paths.length).sort(), [1, 1, 2])
  assert(s.issues.some((x) => x.includes('loop')))
  assert.deepEqual((await scan([a, root])).items, s.items)
})

test('identical siblings must never silently replace an approved path', async (t) => {
  const { root, skill } = await fixture(t)
  const a = await skill('a')
  await skill('b')
  const m = new Manager(join(root, 'profile'), async () => new Set())
  const s = await m.scan([root])
  const selection = [{ key: s.items[0].key, alias: 'demo' }]
  await m.save({ ...s, revision: 'initial', selection })
  const [c] = await m.provider.list()
  assert.equal(c.resourceBase.path, a)
  assert.equal((await m.provider.get(c)).content, 'alpha')
  await writeFile(join(a, 'scripts/run.sh'), 'modified')
  assert.equal(await m.provider.get(c), undefined)
  assert.equal((await m.provider.list()).length, 0)
})

const select = (s) => ({ ...s, selection: s.items.map(({ key, alias, path }) => ({ key, alias, path })) })

test('same name with multiple versions, host conflict, stable aliases and exact loads', async (t) => {
  const { root, skill } = await fixture(t)
  await skill('a', 'hello', 'first')
  await skill('b', 'hello', 'second')
  const m = new Manager(join(root, 'profile'), async () => new Set(['hello']))
  const s = await m.scan([root])
  assert(s.items.every((x) => x.occupied && x.conflict && !x.selected && x.alias !== 'hello'))
  const input = select(s)
  assert.equal(new Set(input.selection.map((x) => x.alias)).size, 2)
  await assert.rejects(
    m.save({ ...input, selection: input.selection.map((x) => ({ ...x, alias: 'dup' })) }),
    /相同调用名/,
  )
  await assert.rejects(m.save({ ...input, selection: [{ ...input.selection[0], alias: 'hello' }] }), /占用/)
  await m.save(input)
  const reopened = new Manager(m.dir, m.external)
  assert.deepEqual(await reopened.provider.list({ host: 'remote' }), [])
  const candidates = await reopened.provider.list()
  assert.equal(candidates.length, 2)
  for (const c of candidates) {
    const loaded = await reopened.provider.get(c)
    assert.equal(loaded.name, c.name)
    assert.equal(loaded.content, c.resourceBase.path === join(root, 'a') ? 'first' : 'second')
  }
  assert((await reopened.scan([root])).items.every((x) => x.selected))
})

test('dos line endings, BOM and invocation restrictions, malformed policies', () => {
  const doc = (fields) => '\uFEFF---\r\nname: x\r\ndescription: Demo\r\n' + fields + '\r\n---\r\nBody'
  const s = parseSkill(doc('disable-model-invocation: yes\r\nuser-invocable: 0'))
  assert.deepEqual(s.invocation, { modelInvocable: false, userInvocable: false })
  assert.equal(s.content, 'Body')
  for (const f of [
    'modelInvocable: true',
    'user-invocable: maybe',
    'user-invocable: null',
    'name: y',
    'disable-model-invocation: [true]',
  ])
    assert.throws(() => parseSkill(doc(f)))
})

test('stale selection, changed body and missing root do not replace state', async (t) => {
  const { root, skill } = await fixture(t)
  const dir = await skill('x')
  const m = new Manager(join(root, 'p'), async () => new Set())
  const s = await m.scan([root])
  const state = await m.save(select(s))
  await assert.rejects(m.save(select(s)), /变化/)
  const next = await m.scan([root])
  await skill('x', 'demo', 'edited')
  await assert.rejects(m.save(select(next)), /变化/)
  await assert.rejects(m.preview({ signature: next.signature, key: next.items[0].key }), /变化/)
  await assert.rejects(m.scan([join(root, 'gone')]), /不存在/)
  assert.equal(m.read().revision, state.revision)
  await rm(join(dir, 'SKILL.md'))
  assert.equal((await new Manager(m.dir, m.external).status()).invalid.length, 1)
  await m.remove({ revision: state.revision, key: s.items[0].key })
  assert.equal((await m.list()).length, 0)
})

test('a changed final catalog, incomplete snapshot or cancellation blocks publication', async (t) => {
  const { root, skill } = await fixture(t)
  await skill('a')
  let last = new Set(),
    calls = 0
  const m = new Manager(join(root, 'profile'), async () => (++calls === 3 ? last : new Set()))
  const s = await m.scan([root])
  for (const value of [new Set(['demo']), null]) {
    calls = 1
    last = value
    await assert.rejects(m.save(select(s)), /占用|不完整/)
    assert.equal(m.read().revision, 'initial')
  }
  m.external = async () => null
  assert((await m.scan([root])).warning)
  await assert.rejects(m.save(select(s)), /不完整/)
  await assert.rejects(m.scan([root], AbortSignal.abort()), { name: 'AbortError' })
})

test('broken metadata, special paths, links and oversized bundles are isolated', async (t) => {
  const { root, skill } = await fixture(t)
  const good = await skill('valid')
  const bad = await skill('bad', 'Bad Name')
  await skill('nested', 'nested')
  await symlink(good, join(root, 'nested/link'))
  await symlink(good, join(root, 'alias'))
  const huge = await skill('huge')
  await writeFile(join(huge, 'SKILL.md'), 'a'.repeat(1024 ** 2 + 1))
  const result = await scan([root, join(root, 'alias'), join(root, 'missing')])
  assert.deepEqual(
    result.items.map((x) => x.paths),
    [[good]],
  )
  assert(result.issues.some((x) => x.includes(bad)))
  assert(result.issues.some((x) => x.includes('missing')))
  for (const path of ['relative', '/', '~/', '/tmp/\x00']) await assert.rejects(scan([path]))
})

test('alternate source selection is explicit, persisted and limited to verified identical copies', async (t) => {
  const { root, skill } = await fixture(t)
  await skill('a')
  const b = await skill('b')
  const m = new Manager(join(root, 'p'), async () => new Set())
  const s = await m.scan([root])
  const input = select(s)
  input.selection[0].path = root
  await assert.rejects(m.save(input), /变化/)
  input.selection[0].path = b
  await m.save(input)
  assert.equal((await m.scan([root])).items[0].path, b)
  assert.equal((await m.list())[0].resourceBase.path, b)
})

test('concurrent writers and a reader holding a stale candidate', async (t) => {
  const { root, skill } = await fixture(t)
  await skill('a')
  const manager = () => new Manager(join(root, 'p'), async () => new Set())
  const a = manager(),
    b = manager()
  const s = await a.scan([root])
  const results = await Promise.allSettled([a.save(select(s)), b.save(select(s))])
  assert.equal(results.filter((i) => i.status === 'fulfilled').length, 1)
  const [candidate] = await a.list()
  const read = a.verify.bind(a)
  a.verify = async (...args) => {
    const skill = await read(...args)
    await b.remove({ revision: b.read().revision, key: s.items[0].key })
    return skill
  }
  assert.equal(await a.provider.get(candidate), undefined)
  assert.deepEqual(await a.list(), [])
})

test('owner, writable profile and lifecycle required for scanning', async (t) => {
  const { root } = await fixture(t)
  const lifetime = new AbortController()
  const m = new Manager(join(root, 'profile'), async () => new Set())
  const rpc = endpoint(m, () => false, lifetime.signal)
  const call = (action, kind = 'owner') =>
    rpc(action, { roots: [root] }, new AbortController().signal, { principal: { kind } })
  assert.equal((await call('list', 'member')).ok, false)
  assert.equal((await call('list')).ok, true)
  for (const action of ['scan', 'configure', 'toggle', 'remove']) {
    assert.match((await call(action)).error.message, /只读/)
    assert.equal((await call(action, 'member')).ok, false)
  }
  lifetime.abort()
  assert.equal((await call('list')).ok, false)
})

test('host compatibility excludes unsupported prereleases', async () => {
  const { engines } = JSON.parse(await readFile(new URL('../package.json', import.meta.url)))
  const lock = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url)))
  assert.deepEqual(lock.packages[''].engines, engines)
  for (const v of ['0.4.0-rc.1', '0.4.0-rc.2', '0.4.0', '0.4.1', '0.4.99']) assert(semver.satisfies(v, engines.dsh))
  for (const v of ['0.2.2', '0.3.0-rc.1', '0.3.0-rc.5', '0.3.0', '0.3.99', '0.4.0-alpha.3', '0.4.0-rc.0', '0.4.1-rc.1', '0.5.0-rc.1', '0.5.0'])
    assert(!semver.satisfies(v, engines.dsh))
})

test('directory editor resolves aliases before scanning and rejects inaccessible paths', async (t) => {
  const { root, skill } = await fixture(t)
  const dir = await skill('two words')
  await symlink(dir, join(root, 'shortcut'))
  const manager = new Manager(join(root, 'p'), async () => new Set())
  const life = new AbortController()
  const checkPath = (path, kind = 'owner', writable = true) =>
    endpoint(manager, () => writable, life.signal)('directory', { paths: [path] }, life.signal, {
      principal: { kind },
    })
  assert.deepEqual(await checkPath(join(root, 'shortcut')), { ok: true, value: [dir] })
  assert.deepEqual(await checkPath(dir + '/'), { ok: true, value: [dir] })
  for (const bad of [join(dir, 'SKILL.md'), join(root, 'absent'), 'relative', '/', '~/', '\n']) {
    assert.equal((await checkPath(bad)).ok, false)
  }
  assert.equal((await checkPath(dir, 'member')).ok, false)
  assert.equal((await checkPath(dir, 'owner', false)).ok, false)
  assert.equal(manager.read().revision, 'initial')
})

test('bulk add resolves all paths, deduplicates, and reports the failing row', async (t) => {
  const { root, skill } = await fixture(t)
  const a = await skill('a'),
    b = await skill('b')
  const m = new Manager(join(root, 'profile'), async () => new Set())
  const validate = (paths) => m.directory({ paths }, new AbortController().signal)
  assert.deepEqual(await validate([b, a, b + '/']), [b, a])
  await assert.rejects(validate([a, join(root, 'missing')]), /第 2 个目录/)
  await assert.rejects(validate(Array(33).fill(a)), /32/)
  assert.equal(m.read().revision, 'initial')
})

test('directory pause preserves pinned sources, denies stale candidates and restores only verified approvals', async (t) => {
  const { root, skill } = await fixture(t)
  const a = await skill('a', 'first'),
    b = await skill('b', 'second')
  const m = new Manager(join(root, 'profile'), async () => new Set())
  const state = await m.save(select(await m.scan([a, b])))
  const first = (await m.list()).find((x) => x.name === 'first')
  const paused = await m.toggle({ revision: state.revision, target: a, enabled: false })
  assert.deepEqual(paused.disabled, [a])
  assert.equal(await m.provider.get(first), undefined)
  assert.deepEqual(
    (await new Manager(m.dir, m.external).list()).map((x) => x.name),
    ['second'],
  )
  const s = await m.scan([a, b])
  assert.deepEqual(
    s.items.map((x) => x.name),
    ['second'],
  )
  const saved = await m.save(select(s))
  assert.equal(saved.enabled.length, 2)
  await assert.rejects(m.toggle({ revision: paused.revision, target: a, enabled: true }), /变化/)
  m.external = async () => new Set(['first'])
  await assert.rejects(m.toggle({ revision: saved.revision, target: a, enabled: true }), /占用/)
  m.external = async () => new Set()
  const active = await m.toggle({ revision: saved.revision, target: a, enabled: true })
  assert.equal((await m.list()).length, 2)
  await m.toggle({ revision: active.revision, target: a, enabled: false })
  await skill('a', 'first', 'changed')
  await assert.rejects(m.toggle({ revision: m.read().revision, target: a, enabled: true }), /变化/)
})

test('individual scans compare cached copies, keep other selections and reject out-of-scope saves', async (t) => {
  const { root, skill } = await fixture(t)
  const a = join(root, 'a'),
    b = join(root, 'b')
  await skill('a/one', 'example')
  await skill('b/two', 'example')
  await skill('a/diff', 'collision', 'A')
  await skill('b/diff', 'collision', 'B')
  await skill('a/extra', 'host')
  const m = new Manager(join(root, 'profile'), async () => new Set(['host']))
  const roots = [a, b]
  const one = await m.scan({ roots, target: a })
  assert.equal(one.items.length, 3)
  const two = await m.scan({ roots, target: b })
  assert.equal(two.items.length, 2)
  assert.equal(two.items.find((i) => i.name === 'collision').conflict, true)
  const { directoryStats } = await import('../src/inventory.js')
  const stats = directoryStats(roots, two.inventory)
  assert.deepEqual(
    stats.map((r) => [r.all.length, r.duplicates.length, r.conflicts.length]),
    [
      [3, 1, 2],
      [2, 1, 1],
    ],
  )
  const all = await m.scan(roots)
  await m.save(select(all))
  const pinned = m.read().enabled.filter((x) => x.path.startsWith(a + '/'))
  await skill('b/new', 'unique')
  const partial = await m.scan({ roots, target: b })
  const copy = partial.items.find((i) => i.name === 'example')
  assert(copy.reserved)
  await assert.rejects(m.save(select(partial)), /其他目录/)
  const saved = await m.save({
    ...partial,
    selection: select(partial).selection.filter((x) => x.key !== copy.key),
  })
  assert.equal(saved.enabled.length, 5)
  assert(pinned.every((x) => saved.enabled.some((y) => y.key === x.key && x.path === y.path)))
  assert.equal((await new Manager(m.dir, m.external).status()).inventory.rows.length, 6)
})

test('nested boundaries, paused rescan, and persistent counts including zero', async (t) => {
  const { root, skill } = await fixture(t)
  const parent = join(root, 'tree'),
    child = join(parent, 'sub'),
    empty = join(root, 'empty')
  await mkdir(empty)
  await skill('tree/a', 'parent')
  await skill('tree/sub/b', 'child')
  const m = new Manager(join(root, 'p'), async () => new Set())
  const roots = [parent, child, empty]
  const saved = await m.save(select(await m.scan(roots)))
  const { directoryStats } = await import('../src/inventory.js')
  const stats = directoryStats(roots, saved.inventory)
  assert.deepEqual(
    stats.map((x) => x.all.length),
    [1, 1, 0],
  )
  assert(stats.every((s) => s.at > 0))
  await m.toggle({ revision: saved.revision, target: child, enabled: false })
  await skill('tree/sub/b', 'child', 'changed')
  const full = await m.scan(roots)
  assert.deepEqual(
    full.items.map((x) => x.name),
    ['parent'],
  )
  const single = await m.scan({ roots, target: child })
  assert.deepEqual(
    single.items.map((x) => x.name),
    ['child'],
  )
  const next = await m.save(select(single))
  assert.equal((await m.list()).length, 1)
  await m.toggle({ revision: next.revision, target: child, enabled: true })
  const c = (await m.list()).find((x) => x.name === 'child')
  assert.equal((await m.provider.get(c)).content, 'changed')
})

test('single save and following single scan retain the other preview for comparison', async (t) => {
  const { root, skill } = await fixture(t)
  const a = await skill('a', 'dup'),
    b = await skill('b', 'dup')
  const m = new Manager(join(root, 'p'), async () => new Set())
  const roots = [a, b]
  await m.scan({ roots, target: b })
  const s = await m.scan({ roots, target: a })
  await m.save({ ...s, selection: [] })
  const again = await m.scan({ roots, target: a })
  assert.equal(again.inventory.rows.length, 2)
  assert.deepEqual(m.read().roots, [a])
  assert.equal(m.read().inventory.rows.length, 1)
})

test('single scan never revisits a missing sibling and refreshing only it replaces stale evidence', async (t) => {
  const { root, skill } = await fixture(t)
  const a = await skill('a', 'dup'),
    b = await skill('b', 'dup')
  const m = new Manager(join(root, 'p'), async () => new Set())
  const roots = [a, b]
  await m.scan(roots)
  await rm(b, { recursive: true })
  const s = await m.scan({ roots, target: a })
  assert.deepEqual(s.issues, [])
  assert.equal(s.inventory.rows.length, 2)
  await assert.rejects(m.scan({ roots, target: b }), /不存在/)
  await mkdir(b)
  const refreshed = await m.scan({ roots, target: b })
  assert.equal(refreshed.inventory.rows.length, 1)
  assert.deepEqual(refreshed.items, [])
})
