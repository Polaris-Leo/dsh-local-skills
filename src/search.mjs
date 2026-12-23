function compile(query, { regex, matchCase, wholeWord }) {
  const flags = matchCase ? 'gu' : 'giu'
  // Validate the user's expression before adding the boundary group.
  const pattern = new RegExp(regex ? query : query.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&'), flags)
  if (!wholeWord) return pattern
  const word = '[\\p{L}\\p{M}\\p{N}\\p{Pc}]'
  return new RegExp('(?<!' + word + ')(?:' + pattern.source + ')(?!' + word + ')', flags)
}

// Each aligned row has two cells. Prefix counts let us jump to any match
// without allocating a result object for every occurrence in a large file.
export function buildMatchIndex({ groups, a, b, inline }, query, scope, options = {}) {
  let pattern
  try {
    if (query) pattern = compile(query, options)
  } catch {
    return { error: '正则表达式无效' }
  }
  const totals = [0, 0]
  const height = query ? groups.reduce((n, group) => n + group.count, 0) : 0
  const first = new Uint32Array(2 * height + 1)
  let spans = new Uint32Array(512),
    count = 0,
    empty = false
  if (height) {
    let cell = 0
    const left = scope !== 'right'
    const right = scope !== 'left'
    const changes = scope === 'changes'
    function index(text, side, modified, x, y) {
      first[cell++] = count
      if (text == null) return
      if (options.regex) text = text.replace(/\r?\n$/, '')
      pattern.lastIndex = 0
      let parts,
        part = 0,
        offset = 0
      // Scan each side's edit runs once, in match order. An insertion on
      // the other side can leave two adjacent unchanged runs on this side.
      function touchesEdit(from, to) {
        parts ??= inline(x, y)[side]
        while (part < parts.length && offset < to) {
          const { value, changed } = parts[part]
          if (changed && offset + value.length > from) return true
          offset += value.length
          part++
        }
        return false
      }
      for (let m; (m = pattern.exec(text));) {
        if (!m[0].length) {
          empty = true
          if (m.index === text.length) break
          pattern.lastIndex = m.index + (text.codePointAt(m.index) > 0xffff ? 2 : 1)
          continue
        }
        if (modified && !touchesEdit(m.index, pattern.lastIndex)) {
          if (part === parts.length) break
          // A rejected occurrence may overlap the first valid one. Start
          // at the earliest position that could reach the next run.
          const next = m.index + (text.codePointAt(m.index) > 0xffff ? 2 : 1)
          pattern.lastIndex = options.regex ? next : Math.max(next, offset - query.length + 1)
          continue
        }
        if (count * 2 === spans.length) {
          const next = new Uint32Array(spans.length * 2)
          next.set(spans)
          spans = next
        }
        spans[count * 2] = m.index
        spans[count * 2 + 1] = pattern.lastIndex
        count++
        totals[side]++
      }
    }
    for (const { kind, i, j, count: length } of groups) {
      if (changes && kind === 'same') {
        first.fill(count, cell, cell + 2 * length)
        cell += 2 * length
        continue
      }
      const modified = changes && kind === 'modified'
      for (let k = 0; k < length; k++) {
        index(left && kind !== 'added' ? a[i + k] : null, 0, modified, i + k, j + k)
        index(right && kind !== 'removed' ? b[j + k] : null, 1, modified, i + k, j + k)
      }
    }
    first[cell] = count
  }
  return { count, totals, first, spans, empty }
}

export function findMatches(plan, query, scope, options) {
  return readMatches(buildMatchIndex(plan, query, scope, options))
}

export function readMatches({ count = 0, totals = [0, 0], first, spans, empty, error, pending }) {
  function at(index) {
    if (!Number.isInteger(index) || index < 0 || index >= count) return
    let lo = 0,
      hi = first.length - 1
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1
      if (first[mid] <= index) lo = mid
      else hi = mid
    }
    return { row: lo >>> 1, side: lo % 2, start: spans[index * 2] }
  }
  function ranges(row, side, current, limit = 512) {
    if (!count) return []
    const cell = row * 2 + side
    const from = first[cell],
      to = first[cell + 1]
    if (from === to) return []
    // Keep the DOM bounded even for a one-character query in generated text.
    // All occurrences stay in the index, including those outside this window.
    const start = Math.max(from, Math.min(to - limit, current - Math.floor(limit / 2)))
    const result = []
    for (let i = start; i < Math.min(to, start + limit); i++)
      result.push({ index: i, start: spans[i * 2], end: spans[i * 2 + 1] })
    return result
  }
  return { count, totals, at, ranges, empty, error, pending }
}

// Match against the unbroken source, then split the original edit runs only
// at match boundaries. A keyword spanning several runs is one navigable hit.
export function highlightParts(edits, ranges) {
  const parts = []
  let part = 0,
    offset = 0,
    position = 0
  function take(end, index) {
    const pieces = []
    while (position < end && part < edits.length) {
      const { value, changed } = edits[part]
      const size = Math.min(end - position, value.length - offset)
      if (size) pieces.push({ value: value.slice(offset, offset + size), changed })
      position += size
      offset += size
      if (offset === value.length) {
        part++
        offset = 0
      }
    }
    if (pieces.length) parts.push({ pieces, index })
  }
  for (const hit of ranges) {
    take(hit.start)
    take(hit.end, hit.index)
  }
  take(Infinity)
  return parts
}
