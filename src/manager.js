import { DirectoryMonitor } from './monitor.js'
import { compareFiles } from './comparison.js'
import { preferences, exclusions, selectLive } from './selection.js'
import { owner, paused, mergeInventory, classify, overlay } from './inventory.js'
import { randomUUID } from 'node:crypto'
import { readFileSync, statSync, renameSync, watchFile, unwatchFile } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join, isAbsolute, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { check, digest, directoryPath, inspect, Notice, scan, validName } from './discovery.js'

const stale = '目录或选择已变化，请重新载入并扫描。'
const incomplete = 'DSH 技能目录暂不完整，无法核对重名，请稍后重新扫描。'
const conflictChanged = '版本或目录已变化，请在自动刷新的列表中重新选择。'
const provider = 'local-skills'
const initial = { revision: 'initial', roots: [], enabled: [], disabled: [] }

function validate(state) {
  check(
    typeof state.revision === 'string' &&
      Array.isArray(state.roots) &&
      state.roots.every(isAbsolute) &&
      Array.isArray(state.enabled),
    '配置无效',
  )
  // The directory index is informational. Damaged statistics cannot
  // authorize a skill or prevent the owner from scanning again.
  const index = state.inventory
  if (
    index &&
    !(
      Array.isArray(index.scanned) &&
      Array.isArray(index.rows) &&
      index.scanned.every((x) => state.roots.includes(x?.root) && Number.isFinite(x.at)) &&
      index.rows.every(
        (x) =>
          validName(x?.name) &&
          typeof x.path === 'string' &&
          typeof x.key === 'string' &&
          state.roots.includes(x.root) &&
          owner(state.roots, x.path) === x.root,
      )
    )
  )
    delete state.inventory
  state.disabled ??= []
  check(
    Array.isArray(state.disabled) && state.disabled.every((root) => state.roots.includes(root)),
    '目录状态无效',
  )
  check(state.roots.length <= 32, '最多支持 32 个目录')
  if (state.excluded !== undefined)
    check(
      Array.isArray(state.excluded) &&
        state.excluded.every(
          (row) =>
            validName(row?.name) &&
            typeof row.path === 'string' &&
            owner(state.roots, row.path) &&
            /^[a-f0-9]{64}$/.test(row.key),
        ),
      '停用记录无效',
    )
  const preferred = new Set()
  const aliases = new Set(),
    keys = new Set()
  for (const row of state.enabled) {
    check(
      validName(row.alias) &&
        validName(row.name) &&
        !aliases.has(row.alias) &&
        !keys.has(row.key) &&
        /^[a-f0-9]{64}$/.test(row.key),
      '技能记录无效',
    )
    check(
      isAbsolute(row.path) &&
        state.roots.some((root) => {
          const p = relative(root, row.path)
          return !isAbsolute(p) && !/^\.\.(?:[\\/]|$)/.test(p)
        }),
      '来源不在已确认目录中',
    )
    if (row.preferred !== undefined) {
      check(row.preferred === true && !preferred.has(row.name), '技能选择记录无效')
      preferred.add(row.name)
    }
    aliases.add(row.alias)
    keys.add(row.key)
  }
  return state
}

export class Manager {
  state = initial
  invalid = new Set()
  version = 0
  previews = new Map()
  constructor(dir, external) {
    this.dir = dir
    this.file = join(dir, 'state.json')
    this.external = external
    this.provider = {
      name: provider,
      list: async (options) => (options?.host ? [] : this.list()),
      get: (c, options) => this.get(c, options?.signal),
    }
  }
  read() {
    try {
      // A saved index may contain thousands of paths. Avoid synchronously
      // rereading it for every get while still noticing atomic replacements.
      const st = statSync(this.file, { bigint: true })
      const stamp = [st.dev, st.ino, st.ctimeNs, st.mtimeNs, st.size].join(':')
      if (stamp === this.stamp) return this.cached
      const value = validate(JSON.parse(readFileSync(this.file, 'utf8')))
      this.stamp = stamp
      this.cached = value
      return value
    } catch (e) {
      if (e.code === 'ENOENT') return initial
      throw new Notice('配置无法读取，请检查 local-skills/state.json。')
    }
  }
  refresh() {
    const current = this.read()
    if (current.revision !== this.state.revision) {
      this.state = current
      if (this.monitor) {
        this.monitor.configure(current)
        this.live = undefined
        this.summary = undefined
        this.issues = []
        this.syncing = current.roots.some((p) => !current.disabled.includes(p))
        // No new skill is exposed until live discovery has checked its name.
        this.state = { ...current, enabled: current.enabled.filter((row) => paused(current, row.path)) }
      }
      this.inventory = current.inventory
      this.catalog = undefined
      this.invalid.clear()
      this.previews.clear()
      this.invalidate?.()
    }
    return this.state
  }
  watch(signal) {
    this.monitor = new DirectoryMonitor(signal, (stop) => this.synchronize(stop))
    this.monitor.configure(this.state)
    const refresh = () => {
      try {
        this.refresh()
      } catch {
        this.catalog = undefined
        this.state = initial
        this.previews.clear()
        this.live = undefined
        this.summary = undefined
        this.inventory = undefined
        this.monitor.configure(initial)
        this.invalidate?.()
      }
    }
    refresh()
    watchFile(this.file, { persistent: false, interval: 450 }, refresh)
    signal.addEventListener(
      'abort',
      () => {
        unwatchFile(this.file, refresh)
        this.previews.clear()
      },
      { once: true },
    )
  }
  async synchronize(signal) {
    this.refresh()
    const config = this.read()
    const { roots, disabled } = config
    const paths = roots.filter((p) => !disabled.includes(p))
    let result
    const sources = []
    let retry = false
    try {
      result = await scan(paths, signal, roots, { live: true, onSkill: (path) => sources.push(path) })
    } catch (e) {
      signal.throwIfAborted()
      result = {
        roots: [],
        items: [],
        issues: [e instanceof Notice ? e.message : '暂时无法读取目录，稍后自动重试。'],
      }
      retry = true
    }
    signal.throwIfAborted()
    if (this.refresh().revision !== config.revision) return true
    const version = this.version
    const external = result.items.length ? await this.external(signal) : new Set()
    signal.throwIfAborted()
    if (this.refresh().revision !== config.revision || version !== this.version) return true
    this.monitor.sources = sources
    this.publish(config, result, external)
    return retry || !external || result.roots.length !== paths.length
  }
  publish(config, result, external) {
    const { roots, disabled } = config
    const paths = roots.filter((p) => !disabled.includes(p))
    const { enabled, issues } = selectLive(config, result.items, external, this.state.enabled)
    if (!external) issues.push('DSH 技能目录暂不完整，稍后自动核对重名。')
    issues.push(...result.issues)
    // Even a missing root needs a fresh zero count, without dropping its configuration.
    const inventory = mergeInventory(config.inventory, roots, { ...result, roots: paths }, external)
    const aliases = new Map(
      enabled.filter((row) => !paused(config, row.path)).map((row) => [row.alias, row.name]),
    )
    for (const row of inventory.rows) {
      row.aliasTaken = aliases.has(row.name) && aliases.get(row.name) !== row.name
    }
    const summary = digest([config.revision, enabled, inventory.rows, issues])
    if (this.summary !== summary || this.invalid.size) {
      this.live = result
      this.summary = summary
      this.syncing = false
      this.issues = issues
      this.state = { ...config, enabled, inventory }
      this.inventory = inventory
      const found = new Map(result.items.map((i) => [i.key, i]))
      this.catalog = enabled
        .filter((row) => !paused(config, row.path))
        .map((row) => this.candidate(row, found.get(row.key)))
      this.invalid.clear()
      this.invalidate?.()
    }
  }
  async configure({ roots, revision }, signal) {
    const state = this.refresh()
    check(revision === state.revision, stale)
    check(
      Array.isArray(roots) && roots.length <= 32 && new Set(roots).size === roots.length,
      '目录列表无效。',
    )
    for (const root of roots) {
      check(typeof root === 'string' && isAbsolute(root), '目录路径无效。')
      if (!state.roots.includes(root)) check((await directoryPath(root)) === root, stale)
    }
    const next = preferences(
      this.read(),
      roots,
      state.disabled.filter((p) => roots.includes(p)),
    )
    check(next.revision === revision, stale)
    next.inventory = overlay(state.inventory, null, roots)
    return this.commit(next, signal, [])
  }
  async verify(row, signal, capture) {
    try {
      const skill = await inspect(row.path, signal, undefined, capture)
      if (skill.hash === row.key && skill.name === row.name) return skill
    } catch {
      signal?.throwIfAborted()
    }
  }
  candidate(row, skill) {
    return {
      name: row.alias,
      description: skill.description,
      invocation: skill.invocation,
      whenToUse: skill.whenToUse,
      source: 'custom',
      rank: Number.MAX_SAFE_INTEGER,
      provider,
      locator: row,
      path: join(row.path, 'SKILL.md'),
      resourceBase: { kind: 'directory', path: row.path },
    }
  }
  async build(state) {
    const list = []
    for (const row of state.enabled) {
      if (this.state.revision !== state.revision) break
      if (paused(state, row.path)) continue
      const skill = await this.verify(row)
      if (!skill) {
        if (this.state.revision === state.revision) this.invalid.add(row.key)
        continue
      }
      list.push(this.candidate(row, skill))
    }
    return list
  }
  async list() {
    const state = this.refresh()
    const items = await (this.catalog ??= this.build(state))
    if (this.refresh() !== state) return this.list()
    return items.filter((c) => !this.invalid.has(c.locator.key))
  }
  active(row) {
    return (
      this.refresh().enabled.some((x) => x.key === row.key && x.alias === row.alias && x.path === row.path) &&
      !paused(this.state, row.path) &&
      !this.invalid.has(row.key)
    )
  }
  async get(candidate, signal) {
    const row = candidate.locator
    if (!this.active(row)) return
    const skill = await this.verify(row, signal)
    if (!this.active(row)) return
    if (!skill) {
      this.invalid.add(row.key)
      this.monitor?.request()
      this.invalidate?.()
      return
    }
    return { ...candidate, content: skill.content, metadata: skill.metadata }
  }
  async directory({ paths }, signal) {
    check(Array.isArray(paths) && paths.length > 0 && paths.length <= 32, '每次可添加 1 至 32 个目录。')
    const result = new Set()
    for (const [index, path] of paths.entries()) {
      signal.throwIfAborted()
      try {
        result.add(await directoryPath(path))
      } catch (e) {
        if (paths.length > 1 && e instanceof Notice)
          throw new Notice('第 ' + (index + 1) + ' 个目录 · ' + e.message)
        throw e
      }
    }
    signal.throwIfAborted()
    return [...result]
  }
  async scan(input, signal) {
    const state = this.refresh()
    const { roots, target = null } = Array.isArray(input) ? { roots: input } : input
    check(Array.isArray(roots) && roots.length <= 32 && roots.every(isAbsolute), '目录列表无效。')
    const disabled = input.disabled ?? state.disabled.filter((p) => roots.includes(p))
    check(Array.isArray(disabled) && disabled.every((p) => roots.includes(p)), '目录状态无效。')
    check(!target || roots.includes(target), '选定目录不存在。')
    const paths = target ? [target] : roots.filter((path) => !disabled.includes(path))
    const result = await scan(paths, signal, roots)
    // A previously canonical directory may have been replaced by a symlink.
    check(
      result.roots.every((p) => paths.includes(p)),
      stale,
    )
    const external = await this.external(signal)
    check(this.refresh().revision === state.revision, stale)
    const inventory = mergeInventory(overlay(state.inventory, this.inventory, roots), roots, result, external)
    check(inventory.rows.length <= 64000, '目录索引过大，请缩小范围。')
    const keep = state.enabled.filter((row) =>
      target ? owner(roots, row.path) !== target : paused({ roots, disabled }, row.path),
    )
    const existing = new Map(keep.map((x) => [x.key, x]))
    const observed = new Map(inventory.rows.map((x) => [x.path, x]))
    for (const x of keep) if (!observed.has(x.path)) observed.set(x.path, x)
    const relevant = [...observed.values()].filter(
      (row) => !paused({ roots, disabled }, row.path) || owner(roots, row.path) === target,
    )
    const facts = new Map(classify(relevant).map((x) => [x.key, x]))
    const aliases = new Set(
      state.enabled.filter((x) => x.name !== x.alias && !paused(state, x.path)).map((x) => x.alias),
    )
    for (const item of result.items) {
      const previous = state.enabled.find((x) => x.key === item.key && item.paths.includes(x.path))
      item.path = previous?.path ?? item.paths[0]
      item.conflict = facts.get(item.key)?.conflict ?? false
      item.aliasTaken = aliases.has(item.name)
      item.occupied = external?.has(item.name) ?? false
      item.reserved = existing.get(item.key)?.path ?? null
      item.alias =
        previous?.alias ??
        (item.conflict || item.occupied || item.aliasTaken
          ? item.name.slice(0, 110).replace(/-$/, '') + '-local-' + item.key.slice(0, 8)
          : item.name)
      item.selected = !!previous
    }
    const signature = digest([roots, target, disabled, result.roots, result.items])
    this.rememberPreview(signature, result.items)
    this.inventory = inventory
    return {
      ...result,
      roots,
      scannedRoots: result.roots,
      disabled,
      target,
      inventory,
      signature,
      revision: state.revision,
      warning: external ? '' : incomplete,
    }
  }
  rememberPreview(signature, items) {
    if (this.previews.size >= 6) this.previews.delete(this.previews.keys().next().value)
    this.previews.set(signature, { items, expires: Date.now() + 900000 })
  }

  async toggle({ revision, target, enabled }, signal) {
    const state = this.refresh()
    check(state.revision === revision && state.roots.includes(target) && typeof enabled === 'boolean', stale)
    check(state.disabled.includes(target) === enabled, stale)
    const disabled = enabled ? state.disabled.filter((x) => x !== target) : [...state.disabled, target]
    if (enabled) check((await directoryPath(target)) === target, stale)
    const next = preferences(this.read(), state.roots, disabled)
    check(next.revision === revision, stale)
    next.inventory = overlay(state.inventory, this.inventory, state.roots)
    // A standalone writer cannot rely on an attached provider to check the
    // host before restoring old pins. Live instances reconcile each row.
    const restoring =
      enabled && !this.monitor ? next.enabled.filter((row) => owner(next.roots, row.path) === target) : []
    return this.commit(next, signal, restoring, { verifyFiles: true })
  }
  // Only a path observed by this provider in a live scan is eligible.
  // Saved statistics and a client's list of alternatives are never authority.
  conflictSource({ revision, name, path, key }) {
    const state = this.refresh()
    check(revision === state.revision && this.live && !this.syncing && !this.invalid.size, conflictChanged)
    const variants = this.live.items.filter((item) => item.name === name)
    const item = variants.find((item) => item.key === key && item.paths.includes(path))
    check(item && owner(state.roots, path) && !paused(state, path), conflictChanged)
    const config = this.read()
    check(config.revision === revision, conflictChanged)
    check(
      variants.length > 1 || config.enabled.some((row) => row.preferred && row.name === name),
      conflictChanged,
    )
    return { config, row: { name, path, key } }
  }
  async previewConflict(input, signal) {
    const { row } = this.conflictSource(input)
    const skill = await this.verify(row, signal)
    this.conflictSource(input)
    if (!skill) this.monitor.request()
    check(skill, conflictChanged)
    return this.excerpt(skill.content)
  }
  async compareConflict({ revision, name, left, right, file = 'SKILL.md' }, signal) {
    check(
      left && right && left.key !== right.key && typeof file === 'string' && file.length <= 4096,
      conflictChanged,
    )
    const source = ({ path, key }) => this.conflictSource({ revision, name, path, key }).row
    const rows = [source(left), source(right)]
    const captures = [{ path: file }, { path: file }]
    for (const [i, row] of rows.entries()) {
      if (!(await this.verify(row, signal, captures[i]))) {
        this.monitor.request()
        throw new Notice(conflictChanged)
      }
    }
    signal?.throwIfAborted()
    // A settings change or a live refresh may have retired either version.
    for (const row of rows) source(row)
    return compareFiles(...captures)
  }
  excerpt(content) {
    return content.length > 65536 ? content.slice(0, 65536) + '\n…（已截断）' : content
  }
  async choose(input, signal) {
    const { config, row } = this.conflictSource(input)
    let compared
    if (input.compared !== undefined) {
      check(input.compared && input.compared.key !== row.key, conflictChanged)
      const { path, key } = input.compared
      compared = this.conflictSource({ revision: input.revision, name: row.name, path, key }).row
    }
    const next = preferences(config, config.roots, config.disabled)
    const previous = next.enabled.filter(
      (x) => x.name === row.name && (x.preferred || !paused(config, x.path)),
    )
    const existing =
      previous.find((x) => x.path === row.path) ??
      previous.find((x) => x.preferred) ??
      (previous.length === 1 ? previous[0] : null)
    const alias = input.alias ?? existing?.alias ?? row.name
    check(validName(alias), '调用名应为 1–128 个小写英文、数字和单短横线。')
    check(
      !this.state.enabled.some((x) => x.name !== row.name && x.alias === alias),
      '调用名已被其他本地技能占用。',
    )
    const chosen = { ...row, alias, preferred: true }
    next.enabled = next.enabled.filter((x) => !previous.includes(x))
    check(
      !next.enabled.some((x) => x.alias === chosen.alias || x.key === row.key || x.path === row.path),
      '该版本或调用名已被其他选择占用，请检查已停用目录或已有别名。',
    )
    next.enabled.push(chosen)
    next.excluded = next.excluded.filter((x) => x.key !== row.key && x.path !== row.path)
    next.inventory = this.state.inventory
    return this.commit(next, signal, [chosen], { live: this.live, verifyFiles: true, compared })
  }
  async forget({ revision, name, path }, signal) {
    this.refresh()
    const config = this.read()
    check(revision === config.revision && this.live && !this.invalid.size, conflictChanged)
    const next = preferences(config, config.roots, config.disabled)
    const previous = next.enabled.find((row) => row.preferred && row.name === name && row.path === path)
    check(previous, conflictChanged)
    next.enabled = next.enabled.filter((row) => row !== previous)
    next.inventory = this.state.inventory
    return this.commit(next, signal, [], { live: this.live })
  }
  async preview({ signature, key, path }, signal) {
    const data = this.previews.get(signature)
    const row = data?.items.find((x) => x.key === key && x.paths?.includes(path ?? x.path))
    check(row && data.expires > Date.now(), '预览已过期，请重新检查或扫描。')
    const skill = await this.verify({ ...row, path: path ?? row.path }, signal)
    check(skill, stale)
    return this.excerpt(skill.content)
  }
  async save(input, signal) {
    const { selection, revision } = input
    check(revision === this.refresh().revision, stale)
    check(Array.isArray(selection) && selection.length <= 2000, '选择无效')
    const state = this.state
    const config = this.read()
    const current = await this.scan(input, signal)
    check(current.signature === input.signature, stale)
    const { target, disabled } = current
    check(
      current.roots.every(
        (p) => !state.roots.includes(p) || disabled.includes(p) === state.disabled.includes(p),
      ),
      stale,
    )
    check(!selection.length || !current.warning, incomplete)
    if (!target)
      check(
        current.roots.every((p) => disabled.includes(p) || current.scannedRoots.includes(p)),
        '有目录不可读，已保留原选择。',
      )
    const roots = target
      ? [...new Set([...state.roots, target])]
      : current.roots.filter((root) => disabled.includes(root) || current.scannedRoots.includes(root))
    const pausedRoots = target
      ? [...new Set([...state.disabled, ...disabled.filter((p) => p === target)])]
      : disabled
    const byKey = new Map(current.items.map((item) => [item.key, item]))
    const byPath = new Map(current.items.flatMap((item) => item.paths.map((path) => [path, item.name])))
    const selectedNames = new Set(selection.map((row) => byKey.get(row.key)?.name))
    const kept = config.enabled.filter((row) => {
      // Saving unrelated selections during a source outage must not drop
      // the preferred path. It can still be released in the conflict list.
      if (
        row.preferred &&
        owner(roots, row.path) &&
        byPath.get(row.path) !== row.name &&
        !selectedNames.has(row.name)
      )
        return true
      return target
        ? owner(roots, row.path) !== target || owner(current.roots, row.path) !== target
        : paused({ roots, disabled: pausedRoots }, row.path)
    })
    const enabled = selection.map(({ key, alias, path }) => {
      const item = byKey.get(key)
      check(item, stale)
      check(
        !item.reserved && !kept.some((x) => x.key === key),
        '其他目录已经选用了该技能，请在全部扫描中切换副本。',
      )
      check(validName(alias), '调用名应为 1–128 个小写英文、数字和单短横线。')
      check(item.paths.includes(path ?? item.path), stale)
      check(!target || owner(roots, path ?? item.path) === target, stale)
      return { key, alias, name: item.name, path: path ?? item.path }
    })
    for (const row of enabled) {
      const preferred = config.enabled.find((x) => x.preferred && x.name === row.name && x.path === row.path)
      if (preferred && enabled.filter((x) => x.name === row.name).length === 1) row.preferred = true
    }
    const chosen = new Set(enabled.map((x) => x.key))
    const affected = (path) =>
      target ? owner(roots, path) === target : !paused({ roots, disabled: pausedRoots }, path)
    const excluded = exclusions(config).filter(
      (x) => owner(roots, x.path) && !chosen.has(x.key) && (!affected(x.path) || !byPath.has(x.path)),
    )
    for (const item of current.items) {
      if (
        chosen.has(item.key) ||
        item.reserved ||
        (!item.selected && (item.conflict || item.occupied || item.aliasTaken))
      )
        continue
      for (const path of item.paths) excluded.push({ path, key: item.key, name: item.name })
    }
    const combined = [...kept, ...enabled]
    check(
      new Set(combined.map((x) => x.alias)).size === combined.length,
      '多个技能使用了相同调用名，请修改别名。',
    )
    return this.commit(
      {
        revision,
        enabled: combined,
        excluded,
        roots,
        disabled: pausedRoots,
        inventory: overlay(state.inventory, current.inventory, roots),
      },
      signal,
      enabled,
      { keepDraft: !!target, verifyFiles: true },
    )
  }
  async remove({ revision, key }, signal) {
    const state = this.refresh()
    check(state.revision === revision && state.enabled.some((x) => x.key === key), stale)
    const config = this.read()
    check(config.revision === revision, stale)
    const row = state.enabled.find((x) => x.key === key && !paused(state, x.path))
    check(row, stale)
    const next = preferences(config, state.roots, state.disabled)
    next.enabled = next.enabled.filter((x) => x.path !== row.path)
    const copies = state.inventory?.rows.filter((x) => x.key === key) ?? []
    next.excluded = [
      ...next.excluded,
      ...(copies.length ? copies : [row]).map(({ path, key, name }) => ({ path, key, name })),
    ]
    next.inventory = state.inventory
    return this.commit(next, signal, [])
  }
  async commit(next, signal, checkRows, { keepDraft = true, verifyFiles = false, live, compared } = {}) {
    const draft = this.inventory
    const previous = next.revision
    const state = validate({ ...next, revision: randomUUID() })
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    const temp = join(this.dir, state.revision + '.tmp')
    let lock
    try {
      await writeFile(temp, JSON.stringify(state, null, 2), { flag: 'wx', mode: 0o600 })
      const version = this.version
      let external
      if (checkRows.length || live) {
        external = await this.external(signal)
        check(external, live ? 'DSH 技能目录暂不完整，请稍后重试。' : incomplete)
        if (checkRows.some((x) => external.has(x.alias))) {
          this.monitor?.request()
          throw new Notice('调用名已被 DSH 占用，请改用别名。')
        }
        if (verifyFiles) {
          // The other side of a diff influenced the choice too. Verify it
          // first and keep the chosen file as the last read before saving.
          for (const row of compared ? [compared, ...checkRows] : checkRows) {
            if (!(await this.verify(row, signal))) {
              this.monitor?.request()
              throw new Notice(live ? conflictChanged : '原文件已变化，请重新扫描。')
            }
          }
        }
        if (live) check(live === this.live && !this.invalid.size && version === this.version, conflictChanged)
        else check(version === this.version, stale)
      }
      signal?.throwIfAborted()
      // Only serialize the compare-and-replace, never hold a lock while scanning.
      lock = new DatabaseSync(join(this.dir, 'writer.sqlite'))
      lock.exec('BEGIN IMMEDIATE')
      check(this.read().revision === previous, live ? conflictChanged : stale)
      renameSync(temp, this.file)
      if (live) {
        // Only the preferred source changed. Reuse the live inventory and
        // publish once, without temporarily withdrawing unrelated commands.
        lock.close()
        lock = undefined
        this.previews.clear()
        this.publish(state, live, external)
      }
    } finally {
      lock?.close()
      await rm(temp, { force: true }).catch(() => {})
    }
    const status = await this.status()
    if (!this.monitor && keepDraft && draft && status.revision === state.revision) this.inventory = draft
    return status
  }
  async status() {
    const entries = await this.list()
    const descriptions = new Map(entries.map((c) => [c.locator.path, c.description]))
    const inventory = overlay(this.state.inventory, this.inventory, this.state.roots)
    const details = new Map(this.live?.items.map((item) => [item.key, item.description.slice(0, 220)]))
    const aliases = new Map(entries.map((c) => [c.locator.path, c.name]))
    inventory.rows = inventory.rows.map((row) => ({
      ...row,
      description: details.get(row.key),
      activeAlias: aliases.get(row.path),
    }))
    const choices = this.read()
      .enabled.filter((row) => row.preferred)
      .map(({ name, path, alias }) => ({
        name,
        path,
        alias,
        active: entries.some((c) => c.locator.name === name && c.locator.path === path),
      }))
    return {
      ...this.state,
      choices,
      enabled: this.state.enabled.map((row) => ({ ...row, description: descriptions.get(row.path) })),
      inventory,
      invalid: [...this.invalid],
      syncing: !!this.syncing,
      issues: this.issues ?? [],
    }
  }
}

export function endpoint(manager, writable, lifetime) {
  let busy = false
  return async (action, input, signal, peer) => {
    try {
      check(peer?.principal?.kind === 'owner', '仅 DSH 所有者可以管理本地技能。')
      const stop = AbortSignal.any([signal, lifetime])
      stop.throwIfAborted()
      if (action === 'list') return { ok: true, value: await manager.status() }
      check(writable(), '当前设置只读。')
      check(!busy, '正在处理其他操作，请稍后重试。')
      check(input, '操作无效。')
      busy = true
      try {
        check(
          [
            'directory',
            'configure',
            'scan',
            'toggle',
            'preview',
            'save',
            'remove',
            'choose',
            'forget',
            'previewConflict',
            'compareConflict',
          ].includes(action),
          '操作无效。',
        )
        const value = await manager[action](input, stop)
        return { ok: true, value }
      } finally {
        busy = false
      }
    } catch (e) {
      return {
        ok: false,
        error: {
          code: 'local-skills/rejected',
          message: e instanceof Notice ? e.message : '操作失败，请检查目录权限或重新载入。',
          details: {},
        },
      }
    }
  }
}
