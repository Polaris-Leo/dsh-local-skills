import { watch } from 'node:fs'
import { lstat, realpath, stat } from 'node:fs/promises'
import { basename, join, sep } from 'node:path'
import { ignored } from './discovery.js'
import { owner } from './inventory.js'

// Keep one subscription per enabled root. An inode can be replaced while its
// old watcher remains open. Check the identity again on each reconciliation.
export class DirectoryMonitor {
  watches = new Map()
  retryAfter = new Map()
  running = false
  pending = false
  constructor(signal, sync) {
    this.signal = signal
    this.sync = sync
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(this.timer)
        for (const w of this.watches.values()) w.handle.close()
        this.watches.clear()
        this.retryAfter.clear()
      },
      { once: true },
    )
  }

  configure({ roots, disabled }) {
    this.roots = roots
    this.active = roots.filter((p) => !disabled.includes(p))
    for (const root of this.watches.keys()) if (!this.active.includes(root)) this.drop(root)
    for (const root of this.retryAfter.keys()) if (!this.active.includes(root)) this.retryAfter.delete(root)
    this.request(0)
  }
  drop(root) {
    this.watches.get(root)?.handle.close()
    this.watches.delete(root)
  }
  request(delay = 320) {
    if (this.signal.aborted) return
    this.pending = true
    if (this.running) return
    // Coalesce bursts without letting a busy tool directory starve a refresh.
    this.first ??= Date.now()
    this.schedule(Math.min(delay, Math.max(0, this.first + 1600 - Date.now())))
  }
  schedule(ms) {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.run(), ms)
    this.timer.unref()
  }
  async attach(root) {
    try {
      if (this.retryAfter.get(root) > Date.now()) return
      this.retryAfter.delete(root)
      if ((await realpath(root)) !== root) return this.drop(root)
      const st = await stat(root)
      if (!st.isDirectory() || !this.active.includes(root) || this.signal.aborted) return this.drop(root)
      const id = st.dev + ':' + st.ino
      if (this.watches.get(root)?.id === id) return
      this.drop(root)
      // On Linux Node's recursive watch opens handles throughout the tree.
      // Use bounded polling there, including on systems without native support.
      if (!['darwin', 'win32'].includes(process.platform)) return
      const handle = watch(root, { recursive: true, persistent: false }, (event, file) => {
        if (file) {
          const path = join(root, file)
          if (file.split(sep).some((x) => ignored.has(x)) || owner(this.roots, path) !== root) return
          // Tool roots can also contain frequently written session logs.
          if (basename(path) !== 'SKILL.md' && this.sources && !owner(this.sources, path)) {
            if (event === 'change') return
            if (!this.sources.some((source) => source.startsWith(path + sep))) {
              // A directory moved into the tree may already contain skills.
              // A new or rotated log outside a skill needs no rescan.
              lstat(path)
                .then((st) => {
                  if (st.isDirectory()) this.request()
                })
                .catch(() => {})
              return
            }
          }
        }
        this.request()
      })
      handle.on('error', () => {
        if (this.watches.get(root)?.handle !== handle) return
        this.drop(root)
        // A watcher can fail asynchronously right after construction (e.g.
        // EMFILE). Reattaching it on every event would perpetually rescan.
        this.retryAfter.set(root, Date.now() + 60000)
        if (!this.running && !this.pending && !this.signal.aborted) this.schedule(3000)
      })
      this.watches.set(root, { id, handle })
    } catch {
      this.drop(root)
    }
  }
  async run() {
    if (this.signal.aborted || this.running) return
    this.pending = false
    this.running = true
    this.first = undefined
    let retry = false
    try {
      await Promise.all((this.active ?? []).map((root) => this.attach(root)))
      if (!this.signal.aborted) retry = await this.sync(this.signal)
    } catch {
      retry = true
    } finally {
      this.running = false
      if (!this.signal.aborted) {
        if (this.pending) this.request()
        else if (this.active?.length)
          this.schedule(retry || this.watches.size < this.active.length ? 3000 : 60000)
      }
    }
  }
}
