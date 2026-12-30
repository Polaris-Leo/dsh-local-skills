import '../scripts/isolated-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHistory, historyKey, sameSearch } from '../src/search-history.mjs'

function memory() {
  const values = new Map()
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  }
}
const query = { query: 'Timeout=\\d+', scope: 'changes', regex: true, wholeWord: true, matchCase: true }

test('same keyword with different scope or switches stays distinct, exact reuse moves to the front', () => {
  const storage = memory()
  const history = createHistory(() => storage)
  const variations = [
    query,
    ...['left', 'right', 'both'].map((scope) => ({ ...query, scope })),
    ...['matchCase', 'wholeWord', 'regex'].map((key) => ({ ...query, [key]: false })),
  ]
  for (const entry of variations) history.remember(entry)
  history.remember({ ...query })
  const reopened = createHistory(() => storage)
  assert.deepEqual(reopened.read(), [query, ...variations.slice(1).reverse()])
  assert(
    sameSearch(
      { query: 'abc', scope: 'both' },
      { query: 'abc', scope: 'both', regex: false, wholeWord: false, matchCase: false },
    ),
  )
  assert(!sameSearch(query, { ...query, query: query.query.toLowerCase() }))
})

test('history caps at twenty, preserves literal whitespace and saves only the five search fields', () => {
  const storage = memory()
  const history = createHistory(() => storage)
  for (let i = 0; i < 25; i++)
    history.remember({ query: ' 词 ' + i + ' ', scope: 'left', file: 'private.txt', content: 'secret' })
  const items = history.read()
  assert.equal(items.length, 20)
  assert.deepEqual(items[0], {
    query: ' 词 24 ',
    scope: 'left',
    regex: false,
    matchCase: false,
    wholeWord: false,
  })
  assert.equal(items.at(-1).query, ' 词 5 ')
  assert(!storage.getItem(historyKey).includes('private.txt'))
  assert(!storage.getItem(historyKey).includes('secret'))
})

test('delete and clear preserve other settings and never revive entries from a second stale window', () => {
  const storage = memory()
  storage.setItem('other', 'keep')
  const a = createHistory(() => storage),
    b = createHistory(() => storage)
  const other = { ...query, scope: 'left' }
  a.remember(query)
  b.remember(other)
  assert.equal(a.read().length, 2)
  b.remove({ ...query })
  assert.deepEqual(a.read(), [other])
  a.clear()
  assert.equal(storage.getItem(historyKey), null)
  assert.deepEqual(b.read(), [])
  b.remember(query)
  assert.deepEqual(a.read(), [query])
  b.remove(query)
  assert.equal(storage.getItem(historyKey), null)
  assert.equal(storage.getItem('other'), 'keep')
})

test('bad JSON, malformed records, duplicates, empty queries and overlong input do not break history', () => {
  const storage = memory()
  const history = createHistory(() => storage)
  const bad = [
    null,
    1,
    {},
    { ...query, regex: 'false' },
    { ...query, scope: 'all' },
    { ...query, query: '\n' },
    { ...query, query: ' ' },
    { ...query, query: 'x'.repeat(4097) },
    { ...query, query: 'abc\ndef' },
  ]
  for (const value of ['{', 'null', '{}', JSON.stringify(bad)]) {
    storage.setItem(historyKey, value)
    assert.deepEqual(history.read(), [])
  }
  storage.setItem(historyKey, JSON.stringify([...bad, query, query]))
  for (const item of bad) history.remember(item)
  assert.deepEqual(history.read(), [query])
  history.clear()
  assert.deepEqual(history.read(), [])
})

test('unavailable or full storage still supports temporary reuse, deletion and clearing', () => {
  const fail = () => {
    throw new Error('storage disabled')
  }
  for (const get of [fail, () => ({ ...memory(), setItem: fail })]) {
    const history = createHistory(get)
    history.remember(query)
    assert.equal(history.persistent, false)
    assert.deepEqual(history.read(), [query])
    history.remove(query)
    assert.deepEqual(history.read(), [])
    history.remember(query)
    history.clear()
    assert.deepEqual(history.read(), [])
  }
})
