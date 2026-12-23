import { owner, paused } from './inventory.js'

// A saved selection from older versions was an allow-list. Do not turn
// previously unchecked entries on when opening that configuration.
export function exclusions(state) {
  if (state.excluded) return state.excluded
  const selected = new Set(state.enabled.map((row) => row.key))
  return (state.inventory?.rows ?? [])
    .filter((row) => !selected.has(row.key))
    .map(({ path, name, key }) => ({ path, name, key }))
}

export function preferences(state, roots, disabled) {
  const belongs = (row) => !!owner(roots, row.path)
  return {
    roots,
    disabled,
    revision: state.revision,
    enabled: state.enabled.filter(belongs),
    excluded: exclusions(state).filter(belongs),
  }
}

// Persist only user choices. Everything derived from a filesystem scan lives
// in the provider, so a missing volume cannot erase a choice or write a new
// profile revision in another DSH process.
export function selectLive(config, items, external, previous) {
  const excluded = exclusions(config)
  const blockedPaths = new Set(excluded.map((i) => i.path))
  const blockedKeys = new Set(excluded.map((i) => i.key))
  const counts = new Map()
  const byPath = new Map()
  for (const item of items) {
    counts.set(item.name, (counts.get(item.name) ?? 0) + 1)
    for (const path of item.paths) byPath.set(path, item)
  }
  const enabled = config.enabled.filter((row) => paused(config, row.path))
  const aliases = new Set(config.enabled.map((row) => row.alias))
  const preferredNames = new Set(config.enabled.filter((row) => row.preferred).map((row) => row.name))
  const keys = new Set(enabled.map((row) => row.key))
  const pinned = new Set()
  const active = new Map(previous.map((row) => [row.path, row]))
  const issues = []
  const allowed = (row) =>
    external
      ? !external.has(row.alias)
      : active.get(row.path)?.key === row.key && active.get(row.path)?.alias === row.alias
  // Explicit choices may resolve a conflict. A missing pin or a second
  // variant is never authority to silently switch to another source.
  for (const row of config.enabled) {
    if (paused(config, row.path)) continue
    const item = byPath.get(row.path)
    if (!item || item.name !== row.name) {
      pinned.add(row.key)
      continue
    }
    pinned.add(item.key)
    const next = { ...row, key: item.key }
    if (keys.has(item.key) || !allowed(next)) {
      issues.push(row.path + ' · 调用名被占用、内容重复或暂时无法核对，已暂停。')
      continue
    }
    enabled.push(next)
    keys.add(item.key)
  }
  for (const { key, name, paths } of items) {
    if (
      preferredNames.has(name) ||
      pinned.has(key) ||
      keys.has(key) ||
      blockedKeys.has(key) ||
      counts.get(name) > 1 ||
      aliases.has(name)
    )
      continue
    const candidates = paths.filter((p) => !blockedPaths.has(p))
    if (!candidates.length) continue
    const path = candidates.find((p) => active.has(p)) ?? candidates[0]
    const row = { key, name, path, alias: name }
    if (!allowed(row)) continue
    enabled.push(row)
    aliases.add(name)
    keys.add(key)
  }
  return { enabled, issues }
}
