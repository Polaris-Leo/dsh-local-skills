// Import first in each Node test process, including single-file runs.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const original = process.cwd()
// Do not let inherited TMPDIR, profile overrides, provider keys or Git config select a fixture.
for (const key of Object.keys(process.env)) {
  if (!/^(PATH|SystemRoot|ComSpec|PATHEXT|LANG|LC_ALL|TZ|NODE_TEST_CONTEXT)$/i.test(key)) delete process.env[key]
}
const base = realpathSync(tmpdir())
const root = mkdtempSync(join(base, 'dsh-test-'))
process.once('exit', () => {
  process.chdir(original)
  rmSync(root, { recursive: true, force: true, maxRetries: 3 })
})
function directory(name) {
  const dir = join(root, name)
  mkdirSync(dir, { mode: 0o700 })
  if (realpathSync(dir) !== dir) throw Error('Unexpected test directory')
  return dir
}
const home = directory('user')
const tmp = directory('tmp')
Object.assign(process.env, {
  HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp,
  APPDATA: directory('roaming'), LOCALAPPDATA: directory('local'),
  DSH_HOME: directory('dsh'), DSH_TELEMETRY_DISABLED: '1',
  GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
})
process.chdir(directory('project'))
