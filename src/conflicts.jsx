import * as React from 'react'
import { useState } from 'react'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives'
import { owner } from './inventory.js'
import { Comparison } from './comparison.jsx'

function Version({ row, label, choice, blocked, locked, run, select, working }) {
  const [preview, show] = useState(null)
  const current = choice?.path === row.path
  const input = { name: row.name, path: row.path, key: row.key }
  return (
    <div className="ls-version" data-selected={!!(current && choice.active)}>
      <div className="ls-row">
        <b>{label}</b>
        <code className="ls-sub">{row.key.slice(0, 10)}</code>
        {row.duplicates && <span className="ls-sub">相同副本</span>}
        <span className="ls-grow" />
        <Button
          size="sm"
          variant="ghost"
          disabled={locked}
          onClick={() => (preview === null ? run('previewConflict', input, show) : show(null))}
        >
          {preview === null ? '查看正文' : '收起正文'}
        </Button>
        {current && choice.active ? (
          <span className="ls-badge">已选用</span>
        ) : (
          <Button size="sm" variant="outline" disabled={locked || blocked} onClick={() => select(input)}>
            {working ? '正在保存…' : choice?.active ? '改用此版本' : '使用此版本'}
          </Button>
        )}
      </div>
      {row.description && <div className="ls-description">{row.description}</div>}
      <div className="ls-path">{row.path}</div>
      {preview !== null && <pre>{preview}</pre>}
    </div>
  )
}

export function Conflicts({ stats, all, choices, labels, locked, scan, paused, syncing, run, apply, close }) {
  const [q, setQuery] = useState('')
  const [limit, setLimit] = useState(20)
  const [working, setWorking] = useState('')
  const [aliases, editAliases] = useState(new Map())
  const [feedback, notify] = useState(null)
  const [comparison, setComparison] = useState(null)
  const [expanded, setExpanded] = useState(false)
  const ref = React.useRef(null)
  React.useEffect(() => {
    ref.current?.scrollIntoView({ block: 'nearest' })
  }, [stats.root, comparison?.name])
  const groups = React.useMemo(() => {
    const names = new Map()
    for (const row of [...stats.conflicts, ...stats.resolved])
      names.set(row.name, { name: row.name, rows: [] })
    for (const choice of choices) {
      if (!names.has(choice.name) && owner([...labels.keys()], choice.path) === stats.root)
        names.set(choice.name, { name: choice.name, rows: [] })
      const group = names.get(choice.name)
      if (group) group.choice = choice
    }
    for (const row of all) names.get(row.name)?.rows.push(row)
    return [...names.values()]
  }, [stats, all, choices, labels])
  const search = q.trim().toLowerCase()
  const matched = groups.filter((g) =>
    [g.name, g.choice?.path, ...g.rows.map((r) => r.path)].join(' ').toLowerCase().includes(search),
  )
  const resolved = groups.filter((g) => g.choice?.active).length
  const reason = scan
    ? '请先保存或取消扫描中的选择。'
    : paused
      ? '此目录已停用，启用后可选择版本。'
      : syncing
        ? '正在核对来源…'
        : ''
  const openGroup = comparison && groups.find((g) => g.name === comparison.name)
  const viewing =
    openGroup &&
    !reason &&
    [comparison.left, comparison.right].every((side) =>
      openGroup.rows.some((r) => r.path === side.path && r.key === side.key),
    )
  React.useLayoutEffect(() => {
    if (!viewing) setExpanded(false)
  }, [viewing])
  function resizeComparison() {
    const dialog = ref.current
    const body = dialog.querySelector('.ls-diff-body')
    const current = body?.querySelector('.ls-find-hit[aria-current]') ?? body?.querySelector('[data-current]')
    const visible = () =>
      current &&
      current.getBoundingClientRect().top >= body.getBoundingClientRect().top &&
      current.getBoundingClientRect().top < body.getBoundingClientRect().bottom
    const keepCurrent = visible()
    const offset = body?.scrollTop
    // Keep the same React tree and reserve the inline space while the
    // dialog is in the top layer, so the host doesn't lose its scroll.
    const frame = dialog.parentElement
    if (!expanded) frame.style.height = dialog.offsetHeight + 'px'
    dialog.close()
    if (expanded) {
      dialog.open = true
      frame.style.height = ''
    } else dialog.showModal()
    setExpanded(!expanded)
    dialog.querySelector('.ls-resize button')?.focus({ preventScroll: true })
    if (body) {
      body.scrollTop = offset
      if (keepCurrent && !visible())
        body.scrollTop +=
          current.getBoundingClientRect().top - body.getBoundingClientRect().top - body.clientHeight / 3
    }
  }
  React.useEffect(() => {
    if (comparison && !viewing) {
      setComparison(null)
      notify({ text: '对比的来源已变化，已返回最新列表。请重新对比。' })
    }
  }, [comparison, viewing])
  function compare(left, right, file = 'SKILL.md') {
    const side = ({ path, key }) => ({ path, key })
    const input = { name: left.name, left: side(left), right: side(right), file }
    notify(null)
    setWorking(left.name)
    run(
      'compareConflict',
      input,
      (data) => setComparison({ ...input, data }),
      (text) => {
        setComparison(null)
        notify({ error: true, text })
      },
    ).finally(() => setWorking(''))
  }
  async function change(action, input) {
    setWorking(input.path)
    notify(null)
    await run(
      action,
      input,
      (s) => {
        apply(s)
        setComparison(null)
        notify({
          text:
            action === 'choose'
              ? '已记住 ' + input.name + ' 的来源，后续自动同步将沿用此选择。'
              : '已取消 ' + input.name + ' 的选择。',
        })
      },
      (text) => notify({ error: true, text }),
    )
    setWorking('')
  }
  const Frame = viewing ? 'dialog' : 'section'
  return (
    <div key={viewing ? 'compare' : 'list'} className="ls-conflict-frame">
      <Frame
        className="ls-drill ls-conflicts"
        ref={ref}
        open={viewing || undefined}
        aria-label={viewing ? '版本对比 · ' + comparison.name : '冲突版本'}
        onCancel={
          viewing
            ? (e) => {
                e.preventDefault()
                if (expanded) resizeComparison()
              }
            : undefined
        }
      >
        <div className="ls-row">
          <strong>{viewing ? '版本对比' : '冲突处理'}</strong>
          {viewing ? (
            <strong>{comparison.name}</strong>
          ) : (
            <span className="ls-sub">
              {groups.length - resolved} 个待处理 · {resolved} 个已选用
            </span>
          )}
          <span className="ls-grow" />
          {viewing && (
            <span className="ls-resize">
              <Button size="sm" variant="outline" onClick={resizeComparison}>
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 16 16"
                  aria-hidden="true"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinejoin="round"
                >
                  <path
                    d={expanded ? 'M1 5h4V1m6 0v4h4M1 11h4v4m6 0v-4h4' : 'M2 6V2h4m4 0h4v4M2 10v4h4m4 0h4v-4'}
                  />
                </svg>
                {expanded ? '退出全屏' : '全屏查看'}
              </Button>
            </span>
          )}
          {viewing ? (
            <Button size="sm" variant="ghost" disabled={locked} onClick={() => setComparison(null)}>
              返回冲突列表
            </Button>
          ) : (
            <Button size="sm" variant="ghost" onClick={close}>
              收起列表
            </Button>
          )}
        </div>
        {!viewing && (
          <>
            <div className="ls-path">{stats.root}</div>
            <div className="ls-sub">
              {reason || '可对比同名版本的说明、正文和配套文件。选用后立即生效，可随时改选。'}
            </div>
            {(groups.length > 0 || q) && (
              <Input
                type="search"
                aria-label="搜索冲突技能"
                placeholder="搜索技能名称或来源路径"
                value={q}
                onChange={(e) => {
                  setQuery(e.target.value)
                  setLimit(20)
                }}
              />
            )}
          </>
        )}
        {feedback && (
          <div role={feedback.error ? 'alert' : 'status'} className={feedback.error ? 'ls-warn' : 'ls-sub'}>
            {feedback.text}
          </div>
        )}
        <div className={viewing ? 'ls-comparing' : 'ls-matches'}>
          {(viewing ? [openGroup] : matched.slice(0, limit)).map(({ name, rows, choice }) => {
            const occupied = rows.some((r) => r.occupied || r.aliasTaken)
            const comparable = new Set(rows.map((row) => row.key)).size > 1
            const selectable = !!choice || comparable
            const needsAlias =
              (occupied && (!choice || choice.alias === name)) ||
              (choice && !choice.active && rows.some((r) => r.path === choice.path))
            const alias = aliases.get(name)?.trim()
            const select = (input) => change('choose', needsAlias ? { ...input, alias } : input)
            const multiple = rows.filter((row) => row.activeAlias).length > 1
            return (
              <div key={name} className="ls-match">
                {!viewing && (
                  <div className="ls-row">
                    <strong>{name}</strong>
                    {choice?.active ? (
                      <span className="ls-sub">已记住来源</span>
                    ) : (
                      <span className="ls-warn">
                        {occupied ? '调用名已占用' : choice ? '已选来源不可用' : '同名不同内容'}
                      </span>
                    )}
                    <span className="ls-grow" />
                    {comparable && !reason && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={locked}
                        onClick={() => {
                          const left =
                            rows.find((row) => row.path === choice?.path) ??
                            rows.find((row) => row.root === stats.root) ??
                            rows[0]
                          const right =
                            rows.find((row) => row.key !== left.key && row.root === stats.root) ??
                            rows.find((row) => row.key !== left.key)
                          compare(left, right)
                        }}
                      >
                        {working === name ? '正在对比…' : '对比差异'}
                      </Button>
                    )}
                    {choice && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={locked || !!reason}
                        onClick={() => change('forget', { name, path: choice.path })}
                      >
                        取消选择
                      </Button>
                    )}
                  </div>
                )}
                {needsAlias &&
                  (selectable && !reason ? (
                    <label className="ls-row">
                      请使用其他调用名
                      <Input
                        aria-label={'调用名 ' + name}
                        placeholder="例如 review-local"
                        disabled={locked}
                        value={aliases.get(name) ?? ''}
                        onChange={(e) => editAliases(new Map(aliases).set(name, e.target.value))}
                      />
                    </label>
                  ) : (
                    <div className="ls-sub">调用名已被使用。可通过扫描设置不同的调用名。</div>
                  ))}
                {multiple && <div className="ls-warn">当前有多个调用名，选用后只保留所选版本。</div>}
                {choice?.alias && choice.alias !== name && (
                  <span className="ls-sub">调用名 · {choice.alias}</span>
                )}
                {choice && !choice.active && (
                  <div className="ls-path">已保留来源，等待恢复或改选 · {choice.path}</div>
                )}
                {viewing ? (
                  <Comparison
                    expanded={expanded}
                    comparison={comparison}
                    rows={rows}
                    choice={choice}
                    compare={compare}
                    labels={labels}
                    locked={locked}
                    blocked={needsAlias && !alias}
                    select={select}
                    working={working}
                  />
                ) : (
                  rows.map((row) =>
                    selectable && !reason ? (
                      <Version
                        key={row.path + row.key}
                        row={row}
                        label={labels.get(row.root)}
                        choice={choice}
                        locked={locked}
                        blocked={needsAlias && !alias}
                        run={run}
                        select={select}
                        working={working === row.path}
                      />
                    ) : (
                      <div key={row.path} className="ls-path">
                        {row.path}
                      </div>
                    ),
                  )
                )}
              </div>
            )
          })}
          {!viewing && !matched.length && (
            <div className="ls-sub">{q ? '没有匹配的技能。' : '此目录没有待处理的冲突。'}</div>
          )}
          {!viewing && matched.length > limit && (
            <Button size="sm" variant="outline" onClick={() => setLimit(limit + 20)}>
              显示更多
            </Button>
          )}
        </div>
      </Frame>
    </div>
  )
}
