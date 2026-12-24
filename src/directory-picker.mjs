// The Desktop preload marks the document with process.platform. A browser
// running on Windows can be connected to a different machine.
export function directoryPickerSlot(host) {
  const platform = host.document?.documentElement?.dataset?.platform ?? host.navigator?.platform
  const windows = /^win32$/i.test(platform)
  return windows && typeof host.__DSH_DIRECTORY_PICKER__?.pick === 'function'
    ? 'directory.browser.native'
    : 'directory.browser'
}
