import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Manager } from '../../src/manager.js'

export async function fixture(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'dsh-live-')))
  const root = join(base, 'skills'),
    other = join(base, 'other')
  await mkdir(root)
  await mkdir(other)
  const stop = new AbortController()
  t.after(async () => {
    stop.abort()
    await rm(base, { recursive: true, force: true })
  })
  const write = async (path, name = 'sample', text = 'v1') => {
    await mkdir(path, { recursive: true })
    await writeFile(
      join(path, 'SKILL.md'),
      '---\nname: ' + name + '\ndescription: description ' + text + '\n---\n' + text,
    )
    return path
  }
  const host = new Set()
  const m = new Manager(join(base, 'profile'), async () => host)
  let changes = 0
  m.invalidate = () => changes++
  const begin = async (roots = [root]) => {
    m.watch(stop.signal)
    await m.configure({ revision: m.read().revision, roots }, stop.signal)
  }
  const names = async () => (await m.provider.list()).map((x) => x.name).sort()
  return { base, root, other, write, m, begin, host, stop, names, changes: () => changes }
}

export async function until(check) {
  const limit = Date.now() + 6500
  while (!(await check())) {
    if (Date.now() > limit) assert.fail('Timeout waiting for ' + check)
    await sleep(50)
  }
}
