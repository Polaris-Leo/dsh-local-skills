export const historyKey = '@nakiripolaris/dsh-local-skills/comparison-history/v1'
export const historyLimit = 20
const scopes = ['both', 'left', 'right', 'changes']
const switches = ['matchCase', 'wholeWord', 'regex']

function entry(value) {
  const { query, scope, matchCase = false, wholeWord = false, regex = false } = value ?? {}
  if (typeof query !== 'string' || query.length > 4096 || !query.trim() || /[\r\n]/.test(query)) return
  if (!scopes.includes(scope) || ![matchCase, wholeWord, regex].every((v) => typeof v === 'boolean')) return
  return { query, scope, matchCase, wholeWord, regex }
}

export function sameSearch(a, b) {
  return a.query === b.query && a.scope === b.scope && switches.every((key) => !!a[key] === !!b[key])
}

export function parseHistory(raw) {
  const items = []
  if (!raw || raw.length > 600000) return items
  let data
  try {
    data = JSON.parse(raw)
  } catch {
    return items
  }
  if (!Array.isArray(data)) return items
  for (const value of data) {
    const item = entry(value)
    if (item && !items.some((other) => sameSearch(item, other))) items.push(item)
    if (items.length === historyLimit) break
  }
  return items
}

// Keep the history in the client. Re-read before editing so a stale window
// doesn't overwrite a newer search or restore a deletion from another tab.
export function createHistory(storage = () => window.localStorage) {
  let items = []
  let persistent = true
  function read() {
    if (persistent) {
      try {
        items = parseHistory(storage().getItem(historyKey))
      } catch {
        persistent = false
      }
    }
    return items
  }
  function write(next) {
    items = next
    try {
      if (items.length) storage().setItem(historyKey, JSON.stringify(items))
      else storage().removeItem(historyKey)
      persistent = true
    } catch {
      persistent = false
    }
    return items
  }
  return {
    get persistent() {
      return persistent
    },
    read,
    remember(value) {
      const item = entry(value)
      if (!item) return read()
      const rest = read().filter((other) => !sameSearch(item, other))
      return write([item, ...rest.slice(0, historyLimit - 1)])
    },
    remove(item) {
      return write(read().filter((other) => !sameSearch(item, other)))
    },
    clear: () => write([]),
  }
}
