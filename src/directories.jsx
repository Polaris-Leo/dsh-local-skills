import * as React from 'react'
import { useState } from 'react'
import { directoryStats } from './inventory.js'
import { directoryPickerSlot } from './directory-picker.mjs'
import { Conflicts } from './conflicts.jsx'
import {
  Button,
  Input,
  Switch,
  IconFolderOpenOutlineRegular,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'

function Folder() {
  return <IconFolderOpenOutlineRegular size={14} />
}

const metrics = { all: '技能', duplicates: '重复', conflicts: '冲突' }
function OtherSources({ row, group }) {
  const [open, setOpen] = useState(false)
  if (group.length < 2) return null
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>查看其他来源（{group.length - 1}）</summary>
      {open &&
        group
          .filter((x) => x.path !== row.path)
          .map((x) => (
            <div className="ls-sub" key={x.path}>
              {x.key === row.key ? '相同副本' : '不同版本'} · {x.path}
            </div>
          ))}
    </details>
  )
}

function Drilldown({ stats, metric, all, close }) {
  const [q, setQ] = useState('')
  const [limit, setLimit] = useState(30)
  const ref = React.useRef(null)
  React.useEffect(() => {
    ref.current?.scrollIntoView({ block: 'nearest' })
  }, [stats.root, metric])
  const groups = React.useMemo(() => {
    const map = new Map()
    for (const item of all) {
      if (!map.has(item.name)) map.set(item.name, [])
      map.get(item.name).push(item)
    }
    return map
  }, [all])
  const list = stats[metric]
  const matches = list.filter((i) => (i.name + ' ' + i.path).toLowerCase().includes(q.trim().toLowerCase()))
  return (
    <section ref={ref} className="ls-drill" aria-label="目录技能列表">
      <div className="ls-row">
        <strong>
          {metrics[metric]} · {list.length} 个
        </strong>
        <span className="ls-sub">{new Date(stats.at).toLocaleString()} 扫描</span>
        <span className="ls-grow" />
        <Button size="sm" variant="ghost" onClick={close}>
          收起列表
        </Button>
      </div>
      <div className="ls-path">{stats.root}</div>
      {list.length > 0 && (
        <Input
          type="search"
          aria-label="搜索目录内技能"
          placeholder="搜索此列表的名称或路径"
          value={q}
          onChange={(e) => {
            setQ(e.target.value)
            setLimit(30)
          }}
        />
      )}
      <div className="ls-matches">
        {matches.slice(0, limit).map((row) => {
          return (
            <div key={row.path} className="ls-match">
              <div className="ls-row">
                <strong>{row.name}</strong>
                {row.duplicates && (
                  <Tag className="ls-badge" tone="neutral">
                    内容相同
                  </Tag>
                )}
                {row.conflict && <span className="ls-warn">同名不同内容</span>}
                {row.occupied && <span className="ls-warn">DSH 已占用</span>}
                {row.aliasTaken && <span className="ls-warn">调用名已被其他本地技能占用</span>}
              </div>
              <div className="ls-path">{row.path}</div>
              <OtherSources row={row} group={groups.get(row.name)} />
            </div>
          )
        })}
        {!matches.length && (
          <div className="ls-sub">{q ? '没有匹配的技能。' : '此目录没有符合条件的技能。'}</div>
        )}
        {matches.length > limit && (
          <Button size="sm" variant="outline" onClick={() => setLimit(limit + 30)}>
            显示更多
          </Button>
        )}
      </div>
    </section>
  )
}

export function Directories({
  drill,
  detailPage,
  setDrill,
  disabled,
  onToggle,
  inventory,
  choices,
  syncing,
  applyChoice,
  scanning,
  editor,
  edit,
  roots,
  labels,
  scan,
  change,
  run,
  busy,
  renderFactorySlot,
  onScan,
}) {
  const stats = React.useMemo(
    () => directoryStats(roots, inventory, disabled, choices),
    [roots, inventory, disabled, choices],
  )
  const active = stats.find((s) => s.root === drill?.path && s.at)
  const [search, filter] = useState('')
  const [pickerSlot, setPickerSlot] = useState(null)
  const [notice, warn] = useState('')
  const term = search.trim().toLowerCase()
  const rows = roots.filter((path) => path.toLowerCase().includes(term))
  const locked = !!busy || !!pickerSlot
  const full = roots.length >= 32
  const button = (text, click, disabled = false, variant = 'ghost') => (
    <Button type="button" size="sm" variant={variant} disabled={locked || disabled} onClick={click}>
      {text}
    </Button>
  )
  function start(original = '') {
    setDrill(null)
    warn('')
    edit({ original, value: original })
  }
  function close() {
    setPickerSlot(null)
    edit(null)
    warn('')
  }
  function accept(...paths) {
    setPickerSlot(null)
    warn('')
    const previous = editor?.original
    run(
      'directory',
      { paths },
      (resolved) => {
        const path = resolved[0]
        if (path === previous) {
          close()
          return
        }
        const additions = resolved.filter((p) => !roots.includes(p))
        if (!additions.length) {
          warn('此目录已在列表中。')
          filter('')
          return
        }
        if (!previous && roots.length + additions.length > 32) {
          warn('最多支持 32 个目录，请减少添加数量。')
          return
        }
        const accepted = change(
          previous ? roots.map((p) => (p === previous ? path : p)) : [...roots, ...additions],
        )
        close()
        filter('')
        return accepted
      },
      warn,
    )
  }
  function browse() {
    setDrill(null)
    warn('')
    setPickerSlot(directoryPickerSlot(globalThis))
  }
  function enterPath() {
    // Unmount DSH's picker so a late native result cannot replace the draft.
    setPickerSlot(null)
    if (!editor) start()
  }
  const blocked = locked || !!editor || !!scan
  return (
    <section
      className={detailPage ? 'ls-directories ls-directory-detail' : 'ls-block ls-directories'}
      aria-label={detailPage ? '目录详情' : '扫描目录管理'}
    >
      {detailPage && active ? (
        <div className="ls-row">
          <h2>{drill.metric === 'conflicts' ? '目录冲突' : '目录技能'}</h2>
          <span className="ls-sub ls-path" title={active.root}>
            {labels.get(active.root)}
          </span>
        </div>
      ) : (
        <>
          <div className="ls-row">
            <strong>扫描目录</strong>
            <span className="ls-sub">{roots.length} / 32</span>
            <span className="ls-grow" />
            {button('输入路径', () => start(), blocked || full, 'outline')}
            {button('添加目录', browse, blocked || full, 'primary')}
          </div>
          <div className="ls-row">
            <span className="ls-sub">快速添加</span>
            {['~/.claude', '~/.codex', '~/.agents/skills'].map((path) => (
              <React.Fragment key={path}>
                {button(path, () => accept(path), blocked || full, 'outline')}
              </React.Fragment>
            ))}
          </div>
          {editor && (
            <form
              className="ls-editor"
              onPaste={(e) => {
                const paths = e.clipboardData
                  .getData('text/plain')
                  .split(/\r?\n/)
                  .map((p) => p.trim())
                  .filter(Boolean)
                if (paths.length <= 1) return
                e.preventDefault()
                if (editor.original) return warn('编辑时只能替换一个目录。')
                if (paths.length > 32) return warn('一次最多粘贴 32 个目录。')
                if (!locked) accept(...paths)
              }}
              onSubmit={(e) => {
                e.preventDefault()
                if (!locked && editor.value.trim()) accept(editor.value.trim())
              }}
            >
              <label className="ls-sub" htmlFor="ls-path">
                {editor.original ? '编辑目录' : '输入目录路径，或粘贴多行路径批量添加'}
              </label>
              <div className="ls-row">
                <Input
                  id="ls-path"
                  className="ls-grow"
                  aria-label="目录路径"
                  autoFocus
                  value={editor.value}
                  placeholder="~/skills 或 /path/to/skills"
                  disabled={locked}
                  onChange={(e) => {
                    warn('')
                    edit({ ...editor, value: e.target.value })
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape' && !e.nativeEvent.isComposing) close()
                  }}
                />
                {button('浏览', browse)}
                {button('取消编辑', close)}
                <Button size="sm" type="submit" variant="primary" disabled={locked || !editor.value.trim()}>
                  {editor.original ? '应用修改' : '添加'}
                </Button>
              </div>
            </form>
          )}
          {pickerSlot === 'directory.browser.native' && (
            <div className="ls-row">
              <span className="ls-sub">未看到系统窗口？</span>
              <Button type="button" size="sm" variant="outline" onClick={enterPath}>
                改为输入路径
              </Button>
            </div>
          )}
          {pickerSlot &&
            renderFactorySlot(
              pickerSlot,
              {
                open: true,
                busy: false,
                onPicked: (path) => accept(path),
                onCancel: () => setPickerSlot(null),
                onError: () => {
                  setPickerSlot(null)
                  warn('无法打开选择器，请使用输入路径。')
                },
              },
              {
                fallback: (
                  <div className="ls-row">
                    目录选择器不可用，请直接输入路径。
                    <Button size="sm" onClick={() => setPickerSlot(null)}>
                      关闭
                    </Button>
                  </div>
                ),
              },
            )}
          {notice && (
            <div className="ls-warn" role="alert">
              {notice}
            </div>
          )}
          <div className="ls-row">
            <Input
              className="ls-grow"
              type="search"
              aria-label="搜索目录"
              placeholder="搜索目录名称或路径"
              value={search}
              onChange={(e) => filter(e.target.value)}
            />
            {term && (
              <span className="ls-sub" role="status">
                匹配 {rows.length} 个
              </span>
            )}
            {search && button('清除搜索', () => filter(''))}
          </div>
          <div className="ls-scroll">
            <table aria-label="扫描目录">
              <thead>
                <tr>
                  <th scope="col">目录路径</th>
                  <th scope="col">启用</th>
                  {Object.entries(metrics).map(([key, title]) => (
                    <th key={key} scope="col">
                      {title}
                    </th>
                  ))}
                  <th scope="col">操作</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((path) => {
                  const stat = stats.find((x) => x.root === path)
                  const selectedNames = new Set(stat.resolved.map((x) => x.name)).size
                  const savedLabel = selectedNames ? '已选 ' + selectedNames : ''
                  const off = disabled.includes(path)
                  const skipped =
                    scan &&
                    (!scan.target || scan.target === path) &&
                    !off &&
                    !scan.scannedRoots.includes(path)
                  const status = skipped ? '已跳过' : off ? '已停用' : '已启用'
                  return (
                    <tr key={path}>
                      <td>
                        <div className="ls-location">
                          <Folder />
                          <div>
                            <div className="ls-row">
                              <b title={path}>{labels.get(path)}</b>
                              <span className={skipped ? 'ls-warn' : 'ls-sub'}>{status}</span>
                            </div>
                            <div className="ls-sub">{path}</div>
                          </div>
                        </div>
                      </td>
                      <td className="ls-enable">
                        <Switch
                          label={'启用目录 ' + path}
                          checked={!off}
                          disabled={blocked}
                          onChange={() => {
                            setDrill(null)
                            onToggle(path)
                          }}
                        />
                      </td>
                      {Object.entries(metrics).map(([key, title]) => (
                        <td key={key} className="ls-metric">
                          <span className="ls-mobile">{title}</span>
                          {stat.at ? (
                            <Button
                              size="sm"
                              variant={active?.root === path && drill.metric === key ? 'primary' : 'outline'}
                              className="ls-count"
                              type="button"
                              title={'查看' + title + ' · ' + path}
                              aria-label={
                                title +
                                ' ' +
                                stat[key].length +
                                (key === 'conflicts' && savedLabel ? ' ' + savedLabel : '') +
                                ' · ' +
                                path
                              }
                              aria-pressed={active?.root === path && drill.metric === key}
                              disabled={locked || !!editor}
                              onClick={() => setDrill({ path, metric: key })}
                            >
                              {stat[key].length}
                              {key === 'conflicts' && savedLabel && (
                                <small className="ls-resolved">{savedLabel}</small>
                              )}
                            </Button>
                          ) : (
                            <span title="尚未扫描">—</span>
                          )}
                        </td>
                      ))}
                      <td className="ls-operations">
                        <div className="ls-tools">
                          {button(
                            busy === 'scan' && scanning === path ? '扫描中' : '扫描',
                            () => {
                              setDrill(null)
                              onScan(path)
                            },
                            blocked,
                            'outline',
                          )}
                          {button('编辑', () => start(path), blocked)}
                          {button(
                            '移除',
                            () => {
                              warn('')
                              change(roots.filter((p) => p !== path))
                            },
                            blocked,
                          )}
                        </div>
                      </td>
                    </tr>
                  )
                })}
                {!rows.length && (
                  <tr>
                    <td colSpan={6} className="ls-empty">
                      {term ? '没有匹配的目录。' : '尚未添加目录。选择文件夹或使用上方快捷按钮。'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      )}
      {active && drill.metric === 'conflicts' && (
        <Conflicts
          key={active.root}
          stats={active}
          choices={choices}
          labels={labels}
          all={stats
            .filter((x) => disabled.includes(active.root) || !disabled.includes(x.root))
            .flatMap((x) => x.all)}
          locked={locked || !!editor}
          scan={scan}
          paused={disabled.includes(active.root)}
          syncing={syncing}
          run={run}
          apply={applyChoice}
          close={() => setDrill(null)}
        />
      )}
      {active && drill.metric !== 'conflicts' && (
        <Drilldown
          key={active.root + drill.metric}
          stats={active}
          metric={drill.metric}
          all={stats
            .filter((x) => disabled.includes(active.root) || !disabled.includes(x.root))
            .flatMap((x) => x.all)}
          close={() => setDrill(null)}
        />
      )}
      {!detailPage && (
        <>
          <div className="ls-sub">
            点击数字查看列表。冲突列只统计待处理的路径，点击「已选」可改选。停用目录保留上次统计。
          </div>
          <div className="ls-row">
            <span className="ls-grow ls-sub">
              {term
                ? '搜索只筛选列表，批量扫描包含全部启用目录。'
                : '扫描可调整技能选择、别名和副本。批量扫描跳过停用目录。'}
            </span>
            {button(
              busy === 'scan' && !scanning ? '扫描中…' : '扫描目录',
              () => {
                setDrill(null)
                onScan()
              },
              blocked || !roots.length,
              'primary',
            )}
          </div>
        </>
      )}
    </section>
  )
}
