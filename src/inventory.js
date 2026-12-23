// Canonical paths arrive from the host, which may differ from the browser OS.
const separator = (path) => (path.startsWith('/') ? '/' : '\\')

// Compare the whole list before filtering. Each label needs one more segment
// than the longest suffix it shares with another root.
export function directoryLabels(roots) {
  const parts = roots.map((path) => path.split(separator(path)))
  const labels = new Map()
  for (const [index, path] of roots.entries()) {
    const current = parts[index]
    let depth = 1
    for (const other of parts) {
      if (other === current) continue
      let shared = 0
      while (shared < current.length && current.at(-1 - shared) === other.at(-1 - shared)) shared++
      depth = Math.max(depth, shared + 1)
    }
    labels.set(path, current.slice(-depth).join(separator(path)))
  }
  return labels
}

// Overlapping roots must not give the same file two independent switches
// or count it as its own duplicate.
export function owner(roots, path) {
  let match
  for (const root of roots) {
    const sep = separator(root)
    if ((path === root || path.startsWith(root + sep)) && (!match || root.length > match.length)) match = root
  }
  return match
}

export function paused(state, path) {
  return !!state.disabled?.includes(owner(state.roots, path))
}

export function subset(inventory, roots) {
  const scanned = inventory?.scanned.filter((x) => roots.includes(x.root)) ?? []
  const rows = inventory?.rows.filter((x) => roots.includes(x.root) && owner(roots, x.path) === x.root) ?? []
  return { scanned, rows }
}

// A partial commit persists only configured roots, while other draft scans
// stay available to compare in this process until the next full save.
export function overlay(saved, draft, roots) {
  const recent = subset(draft, roots)
  const missing = roots.filter((root) => !recent.scanned.some((x) => x.root === root))
  const older = subset(saved, roots)
  return {
    scanned: [...recent.scanned, ...older.scanned.filter((x) => missing.includes(x.root))],
    rows: [...recent.rows, ...older.rows.filter((x) => missing.includes(x.root))],
  }
}

export function mergeInventory(previous, roots, result, external) {
  const updated = new Set(result.roots)
  const inventory = subset(previous, roots)
  const scanned = inventory.scanned.filter((s) => !updated.has(s.root))
  const rows = inventory.rows.filter((row) => !updated.has(row.root))
  const at = Date.now()
  for (const root of updated) scanned.push({ root, at })
  for (const { key, name, paths } of result.items) {
    for (const path of paths) rows.push({ key, name, path, root: owner(roots, path) })
  }
  return {
    scanned,
    rows: rows.map((row) => ({
      ...row,
      occupied: external ? external.has(row.name) : (row.occupied ?? false),
    })),
  }
}

export function classify(rows) {
  const copies = new Map(),
    variants = new Map()
  for (const row of rows) {
    copies.set(row.key, (copies.get(row.key) ?? 0) + 1)
    if (!variants.has(row.name)) variants.set(row.name, new Set())
    variants.get(row.name).add(row.key)
  }
  return rows.map((row) => ({
    ...row,
    duplicates: copies.get(row.key) > 1,
    conflict: variants.get(row.name).size > 1,
  }))
}

export function directoryStats(roots, inventory, disabled = [], choices = []) {
  const selected = new Map(choices.map((row) => [row.name, row]))
  const { scanned, rows } = subset(inventory, roots)
  const all = classify(rows.filter((row) => !disabled.includes(row.root)))
  // Offline evidence is useful in its own drilldown but should never make
  // an active directory appear to have duplicates or unresolved conflicts.
  const previous = disabled.length ? classify(rows) : []
  return roots.map((root) => {
    const matches = (disabled.includes(root) ? previous : all).filter((row) => row.root === root)
    return {
      root,
      at: scanned.find((x) => x.root === root)?.at,
      all: matches,
      duplicates: matches.filter((x) => x.duplicates),
      conflicts: matches.filter((x) => {
        const choice = selected.get(x.name)
        return choice ? !choice.active : x.conflict || x.occupied || x.aliasTaken
      }),
      resolved: matches.filter((x) => selected.get(x.name)?.active),
    }
  })
}
