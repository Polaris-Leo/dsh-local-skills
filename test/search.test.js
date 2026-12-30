import '../scripts/isolated-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { alignedText, lineDiff, visibleRows, fragments } from '../src/diff.mjs'
import { buildMatchIndex, findMatches, highlightParts, readMatches } from '../src/search.mjs'

test('transferring the worker index preserves variable spans after a folded gap and the highlight limit', () => {
  const common = 'same\n'.repeat(225)
  const left = common + 'old\n'
  const right = common + 'v1 '.repeat(1024) + 'v2026\n'
  const plan = lineDiff(left, right)
  const data = buildMatchIndex(alignedText(left, right, plan.groups), 'v\\d+', 'right', { regex: true })
  const index = structuredClone(data, { transfer: [data.first.buffer, data.spans.buffer] })
  assert.equal(data.spans.byteLength, 0)
  const hits = readMatches(index)
  assert.equal(hits.count, 1025)
  assert.deepEqual(hits.at(1024), { row: 225, side: 1, start: 3072 })
  const visible = hits.ranges(225, 1, 1024)
  assert.equal(visible.length, 512)
  assert.deepEqual(visible.at(-1), { index: 1024, start: 3072, end: 3077 })
})

test('all eight option combinations compose with each scope and preserve the source side', () => {
  const plan = lineDiff('Tag tag Tags\nTag\ntail\n', 'Tag tag Tags\ntail\ntag\n')
  for (const regex of [false, true]) {
    for (const matchCase of [false, true]) {
      for (const wholeWord of [false, true]) {
        const common = 1 + Number(!matchCase) + Number(!wholeWord)
        const right = Number(!matchCase)
        const expected = {
          both: [common + 1, common + right],
          left: [common + 1, 0],
          right: [0, common + right],
          changes: [1, right],
        }
        for (const [scope, totals] of Object.entries(expected)) {
          const result = findMatches(plan, regex ? 'T[a]g' : 'Tag', scope, { regex, matchCase, wholeWord })
          assert.deepEqual(result.totals, totals, JSON.stringify({ regex, matchCase, wholeWord, scope }))
          for (let i = 0; i < result.count; i++) {
            const { row, side, start } = result.at(i)
            assert(totals[side] > 0)
            assert.equal(result.ranges(row, side, i).find((r) => r.index === i).end, start + 3)
          }
        }
      }
    }
  }
})

test('whole words respect Unicode letters, combining marks, digits, underscores and punctuation', () => {
  const search = (text, query) => findMatches(lineDiff(text, ''), query, 'both', { wholeWord: true }).count
  assert.equal(search('Git git-path GitHub git_token git2 2Git éGit git\u0301 (Git)', 'git'), 3)
  assert.equal(search('（部署） 部署中 预部署 部署_1，部署。', '部署'), 2)
  assert.equal(search('x.a+b a+b! a+bx', 'a+b'), 2)
  assert.equal(search('😀test😀 test\u{10400}', 'test'), 1)
})

test('regular expressions index actual lengths and work on logical lines with CRLF, LF and no final LF', () => {
  const plan = lineDiff('id=1\r\nid=2026\nid=🙂', 'ID=12\n')
  const hits = findMatches(plan, '^id=(?:\\d+|🙂)$', 'both', { regex: true })
  assert.deepEqual(hits.totals, [3, 1])
  assert.deepEqual(
    [0, 1, 2].map((row) => hits.ranges(row, 0, 0)[0].end),
    [4, 7, 5],
  )
  assert.equal(hits.ranges(0, 1, 0)[0].end, 5)
  const words = findMatches(lineDiff('a ab abc aaaa', ''), 'a|ab|abc', 'both', {
    regex: true,
    wholeWord: true,
  })
  assert.deepEqual(
    words.ranges(0, 0, 0).map(({ start, end }) => [start, end]),
    [
      [0, 1],
      [2, 4],
      [5, 8],
    ],
  )
  assert.equal(findMatches(plan, 'id=1\\s+id=2026', 'both', { regex: true }).count, 0)
})

test('invalid regex and empty matches produce no phantom hits and leave literal mode usable', () => {
  const plan = lineDiff('🙂🙂[cat cat', '')
  for (const query of ['[', '(', 'a)|(?:b', '\\']) {
    const result = findMatches(plan, query, 'left', { regex: true, wholeWord: true })
    assert(result.error)
    assert.equal(result.count, 0)
    assert.deepEqual(result.ranges(0, 0, 0), [])
  }
  for (const query of ['^', '$', '(?=🙂)', '(?:)']) {
    assert.equal(findMatches(plan, query, 'both', { regex: true }).count, 0)
  }
  const hits = findMatches(plan, '(?=🙂)|cat', 'both', { regex: true })
  assert.deepEqual(
    hits.ranges(0, 0, 0).map(({ start }) => start),
    [5, 9],
  )
  assert.equal(findMatches(plan, '[', 'left').count, 1)
})

test('change-only regex keeps overlapping candidates and exact highlights across edit fragments', () => {
  const found = findMatches(lineDiff('aaa', 'aab'), 'a{2}', 'changes', { regex: true })
  assert.deepEqual(found.at(0), { row: 0, side: 0, start: 1 })
  const plan = lineDiff('timeout=5 ms\n', 'timeout=1200 ms\n')
  const result = findMatches(plan, 'timeout=\\d+', 'changes', {
    regex: true,
    wholeWord: true,
    matchCase: true,
  })
  assert.deepEqual(result.totals, [1, 1])
  const spans = result.ranges(0, 1, 1)
  assert.equal(spans[0].end, 12)
  const [highlight] = highlightParts(plan.inline(0, 0)[1], spans)
  assert.equal(highlight.pieces.map((p) => p.value).join(''), 'timeout=1200')
  assert.equal(findMatches(plan, 'time.+?t', 'changes', { regex: true }).count, 0)
})

test('side scopes preserve original row offsets, including hidden lines and one-sided changes', () => {
  const gap = 'context\n'.repeat(150)
  const plan = lineDiff('key A\n' + gap + 'Key\nend\n', gap + 'Key\nend\nKEY B\n')
  const all = findMatches(plan, 'key', 'both')
  assert.deepEqual(all.totals, [2, 2])
  for (const [side, scope] of ['left', 'right'].entries()) {
    const found = findMatches(plan, 'key', scope)
    assert.equal(found.count, 2)
    assert.equal(found.totals[1 - side], 0)
    const expected = Array.from({ length: all.count }, (_, i) => all.at(i)).filter((m) => m.side === side)
    for (const [index, hit] of expected.entries()) {
      assert.deepEqual(found.at(index), hit)
      assert.deepEqual(found.ranges(hit.row, 1 - side, index), [])
      assert.equal(found.ranges(hit.row, side, index)[0].index, index)
    }
  }
  assert.equal(findMatches(lineDiff('key', ''), 'key', 'right').count, 0)
  assert.equal(findMatches(lineDiff('key', ''), 'key', 'left').count, 1)
})

test('changes scope includes added and removed text but skips unchanged parts of modified lines', () => {
  const plan = lineDiff('key deleted\nanchor\nkey old\nkey\n', 'anchor\nkey new\nkey\nkey added\n')
  const found = findMatches(plan, 'KEY', 'changes')
  assert.deepEqual(found.totals, [1, 1])
  assert.deepEqual(found.at(0), { row: 0, side: 0, start: 0 })
  assert.deepEqual(found.at(1), { row: 4, side: 1, start: 0 })
  assert.deepEqual(found.ranges(2, 0, 0), [])
  assert.deepEqual(found.ranges(2, 1, 0), [])
  assert.equal(findMatches(plan, 'anchor', 'changes').count, 0)
  assert.equal(findMatches(plan, 'key').count, 6)
})

test('only occurrences touching an edit count, including whole phrases spanning several fragments', () => {
  const plan = lineDiff('标签=甲，标签=甲，标签=甲', '标签=乙，标签=甲，标签=乙')
  const found = findMatches(plan, '标签=甲', 'changes')
  assert.deepEqual(found.totals, [2, 0])
  assert.deepEqual(
    found.ranges(0, 0, 0).map((m) => m.start),
    [0, 10],
  )
  assert.equal(findMatches(plan, '标签=', 'changes').count, 0)
  assert.deepEqual(findMatches(plan, '乙，标签=甲，标签=乙', 'changes').totals, [0, 1])
  assert.deepEqual(findMatches(lineDiff('timeout=30', 'timeout=60'), 'timeout=60', 'changes').totals, [0, 1])
})

test('changes scope ignores line ending changes and equal files, preserves graphemes and page offsets', () => {
  const gap = 'unchanged\n'.repeat(226)
  const plan = lineDiff('x\r\n' + gap + '👩‍💻 x\n', 'x\n' + gap + '👨‍💻 x\n')
  assert.equal(findMatches(plan, 'x', 'changes').count, 0)
  assert.deepEqual(findMatches(plan, '👨‍💻', 'changes').at(0), { row: 227, side: 1, start: 0 })
  assert.equal(findMatches(lineDiff(gap, gap), 'x', 'changes').count, 0)
  assert.equal(findMatches(plan, '', 'changes').count, 0)
})

test('an edit on the other side can split unchanged text without marking any of it changed', () => {
  for (const [a, b] of [
    ['ac', 'abc'],
    ['abc', 'ac'],
  ]) {
    const plan = lineDiff(a, b)
    assert.equal(findMatches(plan, 'ac', 'changes').count, 0)
    assert.equal(findMatches(plan, 'abc', 'changes').count, 1)
  }
})

test('a filtered match cannot hide an overlapping phrase that includes the edit', () => {
  for (const token of ['a', '🙂']) {
    const result = findMatches(lineDiff(token.repeat(3), token.repeat(2) + 'b'), token.repeat(2), 'changes')
    assert.deepEqual(result.totals, [1, 0])
    assert.deepEqual(result.at(0), { row: 0, side: 0, start: token.length })
  }
})

test('repeated left lines paired with different right lines use the correct inline edits', () => {
  const plan = lineDiff('a1\na1\na1\n', 'a2\nb1\na2\n')
  const result = findMatches(plan, 'a', 'changes')
  assert.deepEqual(result.totals, [1, 0])
  assert.deepEqual(result.at(0), { row: 1, side: 0, start: 0 })
  assert.deepEqual(findMatches(plan, '1', 'changes').totals, [2, 0])
})

test('order by aligned row then A and B, retaining distinct occurrences on both sides', () => {
  const plan = lineDiff('Needle needle\nanchor\nonly NEEDLE\n', 'needle\nanchor\nother\nextra needle\n')
  const found = findMatches(plan, 'needle')
  assert.deepEqual(found.totals, [3, 2])
  assert.equal(found.count, 5)
  assert.deepEqual(
    Array.from({ length: 5 }, (_, i) => found.at(i)),
    [
      { row: 0, side: 0, start: 0 },
      { row: 0, side: 0, start: 7 },
      { row: 0, side: 1, start: 0 },
      { row: 2, side: 0, start: 5 },
      { row: 3, side: 1, start: 6 },
    ],
  )
  assert.equal(found.at(5), undefined)
  assert.equal(found.at(-1), undefined)
  assert.equal(findMatches(plan, '').count, 0)
  assert.equal(findMatches(plan, 'nothing').count, 0)
})

test('literal special characters, Unicode offsets and case, no regex or markup interpretation', () => {
  const text = 'İ路径🙂.*[x]$  <script>  A+B..'
  const plan = lineDiff(text, '')
  for (const word of ['🙂', '.*[X]$', '<script>', 'a+b', '..', '路径']) {
    const found = findMatches(plan, word)
    assert.equal(found.count, 1)
    assert.equal(
      found.at(0).start,
      text.indexOf(word === '.*[X]$' ? '.*[x]$' : word === 'a+b' ? 'A+B' : word),
    )
  }
  assert.equal(findMatches(plan, '^路径').count, 0)
})

test('hidden identical lines and matches past page boundaries are addressable on both sides', () => {
  const gap = 'context\n'.repeat(6600)
  const plan = lineDiff('A\n' + gap + 'KEY\nold', 'B\n' + gap + 'KEY\nnew')
  assert(visibleRows(plan, false).folded)
  const hits = findMatches(plan, 'context')
  assert.equal(hits.count, 13200)
  for (const index of [0, 1, 199, 200, 4555, 13199]) {
    const { row, side } = hits.at(index)
    const item = visibleRows(plan, true, Math.floor(row / 100)).rows[row % 100]
    assert.equal(item.position, row)
    assert.equal(hits.ranges(item.position, side, index)[0].index, index)
    assert.equal(item[side ? 'right' : 'left'].text, 'context\n')
  }
})

test('one match spanning edit fragments keeps the original inline edits', () => {
  const a = '先执行安全审查，再执行检查',
    b = '先执行代码审查，再执行检查'
  const [edits] = fragments(a, b)
  const hits = findMatches(lineDiff(a, b), '执行安全审查')
  const parts = highlightParts(edits, hits.ranges(0, 0, 0))
  const text = (p) => p.pieces.map((piece) => piece.value).join('')
  assert.equal(parts.map(text).join(''), a)
  const marked = parts.filter((p) => p.index != null)
  assert.equal(marked.length, 1)
  assert.equal(text(marked[0]), '执行安全审查')
  assert.equal(
    marked[0].pieces
      .filter((p) => p.changed)
      .map((p) => p.value)
      .join(''),
    '安全',
  )
})

test('adjacent hits and frequent terms in a long line keep the last hit reachable', () => {
  const text = 'x'.repeat(150000)
  const hits = findMatches(lineDiff(text, text), 'x')
  assert.equal(hits.count, 300000)
  const spans = hits.ranges(0, 1, 299999)
  assert(spans.length <= 512)
  assert.equal(spans.at(-1).start, 149999)
  assert.equal(spans.at(-1).index, 299999)
  const short = findMatches(lineDiff('aaaa', ''), 'aa')
  assert.deepEqual(
    short.ranges(0, 0, 0).map((x) => x.start),
    [0, 2],
  )
})
