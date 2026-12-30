import '../scripts/isolated-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { directoryPickerSlot } from '../src/directory-picker.mjs'

function host(platform, bridge, browserPlatform = 'Win32') {
  return {
    document: { documentElement: { dataset: { platform } } },
    navigator: { platform: browserPlatform },
    __DSH_DIRECTORY_PICKER__: bridge,
  }
}

const desktop = { pick: () => assert.fail('only the DSH factory should open the dialog') }

test('Windows Desktop requests the native factory even when the adaptive picker advertises browse', () => {
  for (const kind of ['native', 'browse']) {
    const windows = host('win32', desktop)
    windows.__DSH_DIRECTORY_PICKER_BACKEND__ = { kind }
    assert.equal(directoryPickerSlot(windows), 'directory.browser.native')
  }
  assert.equal(directoryPickerSlot(host(undefined, desktop)), 'directory.browser.native')
})

test('Web on Windows and incomplete desktop bridges keep the host picker', () => {
  for (const bridge of [undefined, null, {}, { pick: true }]) {
    for (const platform of [undefined, 'win32']) {
      assert.equal(directoryPickerSlot(host(platform, bridge)), 'directory.browser')
    }
  }
})

test('other desktop platforms follow DSH even if the browser reports Windows', () => {
  for (const platform of ['darwin', 'linux']) {
    assert.equal(directoryPickerSlot(host(platform, desktop)), 'directory.browser')
  }
})
