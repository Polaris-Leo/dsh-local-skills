import '../scripts/isolated-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { writeFileSync, realpathSync } from 'node:fs'

test('test process owns its workspace, user data and harness home', () => {
  const root = dirname(process.cwd())
  for (const [dir, name] of [[process.cwd(), 'project'], [homedir(), 'user'], [tmpdir(), 'tmp'], [process.env.DSH_HOME, 'dsh']]) {
    assert.equal(realpathSync(dir), join(root, name))
    writeFileSync(join(dir, 'probe'), 'fixture', { flag: 'wx' })
  }
  for (const key of ['DSH_PROFILE', 'DSH_PATCH', 'OPENAI_API_KEY', 'DSH_HUB_DIR', 'HTTPS_PROXY']) {
    assert.equal(key in process.env, false, key)
  }
})
