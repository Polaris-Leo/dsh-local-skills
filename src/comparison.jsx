import * as React from 'react'
import { useMemo, useState } from 'react'
import { Button, Input, Menu } from '@deepseek-ai/dsh-client-ui-primitives'
import { changeCursor, lineDiff, visibleRows } from './diff.mjs'
import { findMatches, highlightParts, readMatches } from './search.mjs'
import { SearchHistory, useSearchHistory } from './history.jsx'

const searchOptions = [
  { key: 'matchCase', icon: 'Aa', label: '区分大小写' },
  { key: 'wholeWord', icon: 'ab', label: '全词匹配' },
  { key: 'regex', icon: '.*', label: '正则表达式' },
]
const pendingSearch = readMatches({ pending: true })

// A native regular expression can spend an unbounded time in one exec().
// Only run user patterns in a disposable worker, never on the UI thread.
function useMatches(plan, left, right, search) {
  const [result, setResult] = useState(null)
  const asyncSearch = search.regex && !!search.query
  const literal = useMemo(
    () => (asyncSearch ? null : findMatches(plan, search.query, search.scope, search)),
    [plan, search, asyncSearch],
  )
  React.useEffect(() => {
    if (!asyncSearch) {
      setResult(null)
      return
    }
    let worker,
      url,
      deadline,
      closed = false
    function cancel() {
      if (closed) return
      closed = true
      clearTimeout(start)
      clearTimeout(deadline)
      worker?.terminate()
      if (url) URL.revokeObjectURL(url)
    }
    function finish(index) {
      if (closed) return
      cancel()
      setResult({ plan, search, matches: readMatches(index) })
    }
    const start = setTimeout(() => {
      try {
        url = URL.createObjectURL(new Blob([__SEARCH_WORKER__], { type: 'text/javascript' }))
        worker = new Worker(url)
        worker.onmessage = ({ data }) => finish(data)
        worker.onerror = (event) => {
          event.preventDefault()
          finish({ error: '正则搜索不可用' })
        }
        deadline = setTimeout(() => finish({ error: '搜索超时，请简化正则表达式' }), 1500)
        worker.postMessage({ left, right, groups: plan.groups, search })
      } catch {
        finish({ error: '正则搜索不可用' })
      }
    }, 80)
    return cancel
  }, [asyncSearch, plan, left, right, search])
  if (!asyncSearch) return literal
  return result?.search === search && result.plan === plan ? result.matches : pendingSearch
}

const types = { added: '新增', removed: '删除', modified: '修改', same: '相同' }
const scopes = [
  { id: 'both', label: '两侧全文', placeholder: '搜索左右版本全文' },
  { id: 'left', label: '仅左侧 A', placeholder: '搜索左侧版本' },
  { id: 'right', label: '仅右侧 B', placeholder: '搜索右侧版本' },
  {
    id: 'changes',
    label: '仅差异',
    placeholder: '搜索新增、删除或修改的文字',
    title: '只匹配两侧新增、删除或改动的文字',
  },
]
function Picker({ label, items, value, disabled, change, expanded, variant = 'ghost' }) {
  const [open, setOpen] = useState(false)
  const current = items.find((i) => i.id === value)
  const title = (
    <span className="ls-diff-title" title={current.title ?? current.label}>
      {current.label}
    </span>
  )
  if (items.length === 1) return title
  return (
    <Menu
      compact
      portal={!expanded}
      minWidthFromAnchor
      maxVisibleRows={9}
      open={open && !disabled}
      selectedId={value}
      items={items}
      className="ls-diff-menu"
      onClose={() => setOpen(false)}
      onSelect={(id) => {
        setOpen(false)
        if (value !== id) change(id)
      }}
      anchor={
        <Button
          size="sm"
          variant={variant}
          aria-label={label}
          aria-haspopup="menu"
          aria-expanded={open}
          disabled={disabled}
          onClick={() => setOpen(!open)}
        >
          {title}
          <svg width="12" height="12" aria-hidden="true" viewBox="0 0 12 12" fill="none">
            <path d="M2 4l4 4 4-4" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          </svg>
        </Button>
      }
    />
  )
}

const ending = (s) => (s.endsWith('\r\n') ? 'CRLF' : s.endsWith('\n') ? 'LF' : '无换行')
function display(s, marked) {
  // Keep invisible direction controls and the BOM visible as text.
  const text = s
    .replace(/\r?\n$/, '')
    .replace(
      /[\ufeff\u202a-\u202e\u2066-\u2069\r]/g,
      (c) => '⟨U+' + c.charCodeAt(0).toString(16).toUpperCase() + '⟩',
    )
  return marked && /^\s+$/.test(text) ? text.replace(/ /g, '·').replace(/\t/g, '⇥') : text
}
function lineContent(line, edits, hits, selected, sign) {
  const pieces = edits || [{ value: line.text.replace(/\r?\n$/, '') }]
  function render(parts) {
    return parts.map(({ value, changed }, k) =>
      changed ? <mark key={k}>{display(value, true)}</mark> : display(value, !edits && !!sign),
    )
  }
  if (!hits.length) return render(pieces)
  return highlightParts(pieces, hits).map(({ pieces, index }, k) =>
    index == null ? (
      <React.Fragment key={k}>{render(pieces)}</React.Fragment>
    ) : (
      <mark className="ls-find-hit" key={k} aria-current={selected === index ? 'true' : undefined}>
        {render(pieces)}
      </mark>
    ),
  )
}
function DiffLine({ row, current, matches, selected }) {
  const { left, right, kind, edits } = row
  const hits = [matches.ranges(row.position, 0, selected), matches.ranges(row.position, 1, selected)]
  const eol = edits && ending(left.text) !== ending(right.text)
  return (
    <div
      className="ls-diff-row"
      data-kind={kind}
      data-change={row.change}
      data-current={current || undefined}
      data-matched={hits[0].length + hits[1].length > 0 || undefined}
    >
      {[left, right].map((line, i) => {
        if (!line) return <div key={i} className="ls-diff-empty" />
        const sign = kind === 'same' ? '' : i ? '+' : '−'
        return (
          <div key={i} className="ls-diff-cell" data-side={i ? 'right' : 'left'}>
            <span className="ls-diff-no">
              <span>{i ? 'B' : 'A'} </span>
              {line.number}
            </span>
            <span className="ls-diff-sign">{sign}</span>
            <code>
              {lineContent(line, edits && edits[i], hits[i], selected, sign)}
              {eol && <mark className="ls-eol">{ending(line.text)}</mark>}
            </code>
          </div>
        )
      })}
    </div>
  )
}

const pageSize = 100
function TextDiff({ left, right, search: settings, setSearch, expanded }) {
  const { query, scope, regex } = settings
  const [normal, setNormal] = useState({ full: false, page: 0, selected: 0 })
  const [find, setFind] = useState({ index: 0 })
  const body = React.useRef(null)
  const input = React.useRef(null)
  const savedScroll = React.useRef(null)
  const { placeholder } = scopes.find((item) => item.id === scope)
  const plan = useMemo(() => lineDiff(left, right), [left, right])
  const matches = useMatches(plan, left, right, settings)
  const history = useSearchHistory(settings, matches)
  const hit = useMemo(() => matches.at(find.index), [matches, find.index])
  // A search gets its own expanded view. Leaving it restores the original
  // fold state, page and change cursor without another read from the host.
  const position = useMemo(
    () =>
      matches.pending && find.hold
        ? find.hold
        : hit
          ? (find.view ?? { full: true, page: Math.floor(hit.row / pageSize), hit })
          : normal,
    [find, hit, normal, matches.pending],
  )
  const { full, page, selected } = position
  function move(next) {
    if (hit) setFind({ ...find, view: next })
    else setNormal(next)
  }
  function search(patch, reuse = false) {
    const next = { ...settings, ...patch }
    history.edit(next, reuse)
    if (!hit && !matches.pending && next.query && body.current)
      savedScroll.current = { normal, top: body.current.scrollTop }
    setSearch(next)
    setFind({ index: 0, hold: position })
  }
  function step(delta) {
    history.commit()
    if (matches.count) setFind({ index: (find.index + delta + matches.count) % matches.count })
  }
  function clearSearch() {
    // An explicit clear finishes the search. Backspacing to an empty
    // field instead discards the unfinished prefix.
    history.commit()
    search({ query: '' })
    input.current?.focus({ preventScroll: true })
  }
  const { rows, total, folded, changes } = visibleRows(plan, full, page, pageSize)
  const pages = Math.ceil(total / pageSize)
  const { active, previous, next } = position.hit
    ? changeCursor(changes, position.hit.row, 1)
    : changeCursor(changes, page * pageSize, pageSize, selected)
  function jump(index, showAll = full) {
    const stops = showAll === full ? changes : visibleRows(plan, showAll, 0, 0).changes
    if (!stops[index]) return
    move({ full: showAll, page: Math.floor(stops[index].start / pageSize), selected: index })
  }
  React.useLayoutEffect(() => {
    const list = body.current
    if (!list || matches.pending) return
    if (position === normal && savedScroll.current) {
      const saved = savedScroll.current
      savedScroll.current = null
      if (normal === saved.normal) {
        list.scrollTop = saved.top
        return
      }
    }
    if (position.hit) {
      const target = list.querySelector('.ls-find-hit[aria-current]')
      if (target) {
        const pane = list.getBoundingClientRect()
        const bounds = target.getBoundingClientRect()
        if (bounds.top < pane.top + 2 || bounds.bottom > pane.bottom - 2)
          list.scrollTop += bounds.top - pane.top - Math.max(0, (pane.height - bounds.height) / 2)
      }
      return
    }
    // Scroll just the code pane after the selected page is mounted. The
    // host settings panel and the comparison controls must stay in place.
    const row = position.line == null ? list.querySelector('[data-current]') : list.children[position.line]
    if (!row || position.manual) {
      list.scrollTop = 0
      return
    }
    const pane = list.getBoundingClientRect()
    const block = list.querySelectorAll('[data-current]')
    const last = position.line == null ? block[block.length - 1] : row
    if (row.getBoundingClientRect().top >= pane.top && last.getBoundingClientRect().bottom <= pane.bottom)
      return
    const inset = Math.max(0, Math.min(list.clientHeight / 3, (list.clientHeight - row.offsetHeight) / 2))
    list.scrollTop += row.getBoundingClientRect().top - pane.top - inset
  }, [position, normal, matches.pending])
  return (
    <>
      <div className="ls-find" role="search" aria-label="对比内容搜索">
        <div
          className="ls-find-query"
          onCompositionStartCapture={() => history.composition(true)}
          onCompositionEndCapture={() => history.composition(false)}
        >
          <Picker
            label="搜索范围"
            items={scopes}
            value={scope}
            expanded={expanded}
            variant="outline"
            change={(id) => {
              search({ scope: id })
              requestAnimationFrame(() => input.current?.focus({ preventScroll: true }))
            }}
          />
          <Input
            className="ls-find-input"
            ref={input}
            icon={
              <svg
                aria-hidden="true"
                width="16"
                height="16"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
              >
                <circle cx="7" cy="7" r="4.75" />
                <path d="M10.5 10.5 14 14" />
              </svg>
            }
            aria-label={scope === 'both' ? '搜索左右版本' : placeholder}
            placeholder={regex ? '输入正则表达式' : placeholder}
            aria-invalid={!!matches.error}
            autoComplete="off"
            spellCheck={false}
            maxLength={4096}
            value={query}
            onChange={(e) => search({ query: e.target.value })}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return
              if (e.key === 'Enter' || (e.key === 'Escape' && query)) {
                e.preventDefault()
                e.stopPropagation()
                if (e.key === 'Escape') clearSearch()
                else step(e.shiftKey ? -1 : 1)
              }
            }}
          />
          <div className="ls-find-options" role="group" aria-label="搜索选项">
            {searchOptions.map(({ key, icon, label }) => (
              <Button
                key={key}
                size="sm"
                variant="ghost"
                aria-label={label}
                title={label}
                aria-pressed={!!settings[key]}
                onClick={(event) => {
                  search({ [key]: !settings[key] })
                  if (event.detail) input.current?.focus({ preventScroll: true })
                }}
              >
                <span className="ls-find-symbol" data-option={key} aria-hidden="true">
                  {icon}
                </span>
                <span className="ls-find-label">{label}</span>
              </Button>
            ))}
          </div>
          <SearchHistory
            history={history}
            scopes={scopes}
            options={searchOptions}
            reuse={(item) => {
              search(item, true)
              input.current?.focus({ preventScroll: true })
            }}
          />
        </div>
        <div className="ls-find-controls">
          <span
            className="ls-sub"
            data-error={!!matches.error || undefined}
            role="status"
            aria-live="polite"
            aria-atomic="true"
            title={
              hit ? 'A 匹配 ' + matches.totals[0] + ' 处，B 匹配 ' + matches.totals[1] + ' 处' : undefined
            }
          >
            {matches.error ||
              (matches.pending ? (
                '搜索中…'
              ) : hit ? (
                <>
                  <b>
                    {find.index + 1} / {matches.count}
                  </b>{' '}
                  · {hit.side ? 'B' : 'A'}
                </>
              ) : matches.empty ? (
                '仅匹配空位置'
              ) : query ? (
                '无匹配'
              ) : (
                '输入关键词'
              ))}
          </span>
          <Button
            size="sm"
            variant="outline"
            disabled={!hit || (matches.count === 1 && !find.view)}
            title="Shift + Enter"
            onClick={() => step(-1)}
          >
            上一个匹配
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={!hit || (matches.count === 1 && !find.view)}
            title="Enter"
            onClick={() => step(1)}
          >
            下一个匹配
          </Button>
          {query && (
            <Button size="sm" variant="ghost" aria-label="清空对比搜索" onClick={clearSearch}>
              清空
            </Button>
          )}
        </div>
      </div>
      {left !== right && (
        <div className="ls-row ls-diff-stats">
          {['added', 'removed', 'modified'].map((kind) => (
            <span key={kind} data-kind={kind}>
              {types[kind]} {plan[kind]} 行
            </span>
          ))}
          <span className="ls-grow" />
          <div className="ls-diff-nav" role="group" aria-label="差异导航">
            <Button size="sm" variant="outline" disabled={previous < 0} onClick={() => jump(previous)}>
              上一处差异
            </Button>
            <span role="status" aria-live="polite" aria-atomic="true">
              {active === null
                ? position.hit
                  ? '相同内容'
                  : '本页无差异'
                : active + 1 + ' / ' + changes.length + ' 处'}
            </span>
            <Button size="sm" variant="outline" disabled={next >= changes.length} onClick={() => jump(next)}>
              下一处差异
            </Button>
          </div>
          {pages > 1 && (
            <div className="ls-diff-pages">
              <Button
                size="sm"
                variant="ghost"
                disabled={!page}
                onClick={() => move({ full, page: page - 1, manual: true })}
              >
                上一页
              </Button>
              <span className="ls-sub">
                {page + 1} / {pages} 页
              </span>
              <Button
                size="sm"
                variant="ghost"
                disabled={page + 1 >= pages}
                onClick={() => move({ full, page: page + 1, manual: true })}
              >
                下一页
              </Button>
            </div>
          )}
          {!hit && (full || folded) && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => jump(active ?? Math.min(next, changes.length - 1), !full)}
            >
              {full ? '仅看差异' : '展开全文'}
            </Button>
          )}
        </div>
      )}
      {plan.simplified && <div className="ls-warn">差异较大，中间部分按行顺序简化对齐，行数为估算。</div>}
      {(left !== right || hit) && (
        <div ref={body} tabIndex={0} role="region" aria-label="逐行差异" className="ls-diff-body">
          {rows.map((row, k) =>
            row.skip ? (
              <button
                type="button"
                className="ls-diff-gap"
                key={k}
                onClick={() =>
                  move({
                    full: true,
                    page: Math.floor(row.position / pageSize),
                    line: row.position % pageSize,
                  })
                }
              >
                展开全文 · 此处省略 {row.skip} 行相同内容
              </button>
            ) : (
              <DiffLine
                key={k}
                row={row}
                current={active === row.change}
                matches={matches}
                selected={find.index}
              />
            ),
          )}
        </div>
      )}
    </>
  )
}

function FileDiff({ file, data, search, setSearch, expanded }) {
  const { left, right, files } = data
  const kind = files.find((f) => f.path === file)?.kind
  if (file.endsWith('/'))
    return (
      <div className="ls-diff-hint">
        {types[kind]}目录 · {file}
      </div>
    )
  const modeChanged = left && right && left.mode !== right.mode
  const mode = (m) => ['所有者', '用户组', '其他人'].filter((_, i) => m & (64 >> (3 * i))).join('、') || '无'
  const binary = left?.reason || right?.reason
  const description = (part) =>
    part ? [part.reason, part.size + ' 字节'].filter(Boolean).join(' · ') : '无此文件'
  return (
    <>
      {modeChanged && (
        <div className="ls-warn">
          执行权限变化 · A {mode(left.mode)} → B {mode(right.mode)}
        </div>
      )}
      {binary ? (
        <div className="ls-diff-hint">
          无法逐行对比 · A {description(left)}　B {description(right)}
        </div>
      ) : !left?.text && !right?.text ? (
        <div className="ls-diff-hint">{left && right ? '文件内容相同' : types[kind] + '空文件'}</div>
      ) : (
        <>
          {left?.text === right?.text && (
            <div className="ls-diff-hint">
              {!kind ? 'SKILL.md 完全相同。请从文件菜单选择有变化的脚本或资源。' : '文件内容相同'}
            </div>
          )}
          <TextDiff
            left={left?.text ?? ''}
            right={right?.text ?? ''}
            search={search}
            setSearch={setSearch}
            expanded={expanded}
          />
        </>
      )}
    </>
  )
}

export function Comparison({
  comparison,
  rows,
  choice,
  compare,
  labels,
  locked,
  blocked,
  select,
  working,
  expanded,
}) {
  const { name, left, right, file, data } = comparison
  const [search, setSearch] = useState({ query: '', scope: 'both' })
  const pair = [left, right].map((side) => rows.find((r) => r.path === side.path))
  const files =
    data.files[0]?.path === 'SKILL.md' ? data.files : [{ path: 'SKILL.md', kind: 'same' }, ...data.files]
  const label = (row) => labels.get(row.root) + row.path.slice(row.root.length)
  const source = (row, i) => {
    const other = pair[1 - i]
    const chosen = choice?.active && row.path === choice.path
    const options = rows
      .filter((r) => r.key !== other.key)
      .map((r) => ({ id: r.path, label: label(r), title: r.path }))
    return (
      <div className="ls-diff-source" data-chosen={!!chosen}>
        <div className="ls-row">
          <b>{i ? 'B' : 'A'}</b>
          <Picker
            expanded={expanded}
            label={i ? '切换对比版本' : '切换基准版本'}
            value={row.path}
            items={options}
            disabled={locked}
            change={(path) => {
              const next = rows.find((r) => r.path === path)
              if (next) i ? compare(other, next) : compare(next, other)
            }}
          />
        </div>
        <div className="ls-row">
          <code className="ls-sub" title={row.path}>
            {row.key.slice(0, 10)}
          </code>
          <span className="ls-grow" />
          {chosen ? (
            <span className="ls-badge">已选用</span>
          ) : (
            <Button
              size="sm"
              variant="outline"
              disabled={locked || blocked}
              onClick={() =>
                select({
                  name,
                  path: row.path,
                  key: row.key,
                  compared: { path: other.path, key: other.key },
                })
              }
            >
              {working === row.path ? '正在保存…' : choice?.active ? '改用此版本' : '使用此版本'}
            </Button>
          )}
        </div>
      </div>
    )
  }
  return (
    <div className="ls-diff" aria-busy={locked}>
      <div className="ls-diff-sources">
        {source(pair[0], 0)}
        {source(pair[1], 1)}
      </div>
      <div className="ls-row ls-diff-bar">
        <Picker
          expanded={expanded}
          label="选择对比文件"
          items={files.map((f) => ({ id: f.path, label: types[f.kind] + ' · ' + f.path }))}
          value={file}
          disabled={locked}
          change={(path) => compare(...pair, path)}
        />
        <span className="ls-sub">{data.files.length} 项变化</span>
        <span className="ls-grow" />
        {working === name && (
          <span role="status" className="ls-sub">
            正在对比…
          </span>
        )}
        <Button size="sm" variant="ghost" disabled={locked} onClick={() => compare(pair[1], pair[0], file)}>
          交换 A / B
        </Button>
      </div>
      <FileDiff
        key={left.key + right.key + file}
        file={file}
        data={data}
        search={search}
        setSearch={setSearch}
        expanded={expanded}
      />
    </div>
  )
}
