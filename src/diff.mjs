import { diffArrays } from 'diff'

// Retain LF, CRLF, empty lines and a missing final newline.
const lines = (text) => text.match(/[^\n]*\n|[^\n]+$/g) ?? []

// Reuse the original row alignment in the search worker, including when
// the initial comparison had to simplify a large diff.
export function alignedText(before, after, groups) {
  const a = lines(before),
    b = lines(after)
  // Share the same inline edits between search and rendering. Compute them
  // only for visible rows and rows containing a candidate match. Repeated
  // rows in generated files can share the result if both texts agree.
  const edits = new Map()
  function inline(x, y) {
    const left = a[x],
      right = b[y]
    const cached = edits.get(left)
    if (cached?.right === right) return cached.parts
    const parts = fragments(left.replace(/\r?\n$/, ''), right.replace(/\r?\n$/, ''))
    if (cached || edits.size < 4096) edits.set(left, { right, parts })
    return parts
  }
  return { a, b, groups, inline }
}

export function lineDiff(before, after) {
  const result = { ...alignedText(before, after, []), added: 0, removed: 0, modified: 0, simplified: false }
  const { a, b, groups } = result
  let i = 0,
    j = 0
  function push(kind, count) {
    if (!count) return
    groups.push({ kind, count, i, j })
    if (kind !== 'same') result[kind] += count
    if (kind !== 'added') i += count
    if (kind !== 'removed') j += count
  }
  function replace(deletions, insertions) {
    const paired = Math.min(deletions, insertions)
    push('modified', paired)
    push('removed', deletions - paired)
    push('added', insertions - paired)
  }
  // Peel shared ends even on very large inputs. Bound Myers' search on
  // unrelated or generated files, then fall back to a linear pass.
  let start = 0,
    end = 0
  const n = Math.min(a.length, b.length)
  while (start < n && a[start] === b[start]) start++
  while (end < n - start && a.at(-end - 1) === b.at(-end - 1)) end++
  push('same', start)
  const x = a.length - start - end,
    y = b.length - start - end
  if (!x || !y) replace(x, y)
  else {
    const parts =
      x + y <= 100000 &&
      diffArrays(a.slice(start, start + x), b.slice(start, start + y), { maxEditLength: 500, timeout: 70 })
    if (!parts) {
      result.simplified = true
      // Keep matching runs as navigation boundaries in a large replacement.
      // Cap the index size on generated files alternating every single line.
      const paired = Math.min(x, y)
      let k = 0
      while (k < paired && groups.length < 8192) {
        const first = k
        const same = a[start + k] === b[start + k]
        do k++
        while (k < paired && (a[start + k] === b[start + k]) === same)
        push(same ? 'same' : 'modified', k - first)
      }
      replace(x - k, y - k)
    } else {
      let removed = 0,
        added = 0
      for (const part of parts) {
        if (part.removed) removed += part.count
        else if (part.added) added += part.count
        else {
          replace(removed, added)
          removed = added = 0
          push('same', part.count)
        }
      }
      replace(removed, added)
    }
  }
  push('same', end)
  return result
}

// Materialize only the current page. Each side keeps its original line numbers.
export function visibleRows({ groups, a, b, inline }, full, page = 0, size = 100) {
  const rows = []
  // Offsets refer to the whole current view, including gap buttons. Keep
  // contiguous replacements together even when a page cuts through them.
  const changes = []
  let total = 0,
    unfolded = 0,
    folded = false
  const offset = page * size
  function range({ kind, i, j }, start, count, skip = 0) {
    let change
    if (kind !== 'same') {
      if (changes.at(-1)?.end === total) changes.at(-1).end += count
      else changes.push({ start: total, end: total + count })
      change = changes.length - 1
    }
    for (let k = Math.max(0, offset - total); k < Math.min(count, offset + size - total); k++) {
      const x = i + start + k,
        y = j + start + k
      rows.push(
        skip
          ? { skip, position: unfolded + start }
          : {
              kind,
              edits: kind === 'modified' && inline(x, y),
              position: unfolded + start + k,
              change,
              left: kind === 'added' ? null : { number: x + 1, text: a[x] },
              right: kind === 'removed' ? null : { number: y + 1, text: b[y] },
            },
      )
    }
    total += count
  }
  groups.forEach((group, index) => {
    const { count, kind } = group
    const first = index === 0 ? 0 : 3,
      last = index === groups.length - 1 ? 0 : 3
    if (full || kind !== 'same' || count <= first + last + 1) range(group, 0, count)
    else {
      folded = true
      range(group, 0, first)
      range(group, first, 1, count - first - last)
      range(group, count - last, last)
    }
    unfolded += count
  })
  return { rows, total, folded, changes }
}

// An expanded page can contain only context. Navigation should then reach
// the edits directly before and after that page, without skipping either.
export function changeCursor(changes, offset, size, selected) {
  let index = changes.findIndex((c) => c.end > offset)
  if (index === -1) index = changes.length
  const chosen = changes[selected]
  const active =
    chosen?.end > offset && chosen.start < offset + size
      ? selected
      : changes[index]?.start < offset + size
        ? index
        : null
  return {
    active,
    previous: (active ?? index) - 1,
    next: active === null ? index : active + 1,
  }
}

const segmenter =
  typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null
const split = (text) => (segmenter ? Array.from(segmenter.segment(text), (p) => p.segment) : Array.from(text))
export function fragments(left, right) {
  const parts =
    left.length + right.length <= 4096 &&
    diffArrays(split(left), split(right), { maxEditLength: 80, timeout: 3 })
  if (parts)
    return [false, true].map((side) =>
      parts
        .filter((part) => !(side ? part.removed : part.added))
        .map((part) => ({ value: part.value.join(''), changed: !!(part.added || part.removed) })),
    )
  let p = 0,
    s = 0
  const n = Math.min(left.length, right.length)
  while (p < n && left[p] === right[p]) p++
  while (s < n - p && left.at(-1 - s) === right.at(-1 - s)) s++
  if (p && /[\uD800-\uDBFF]/.test(left[p - 1])) p--
  if (s && /[\uDC00-\uDFFF]/.test(left.at(-s))) s--
  return [left, right].map((text) =>
    [
      { value: text.slice(0, p) },
      { value: text.slice(p, text.length - s), changed: true },
      { value: text.slice(text.length - s) },
    ].filter((part) => part.value),
  )
}
