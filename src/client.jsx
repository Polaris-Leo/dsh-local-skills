import { directoryLabels, owner, paused } from './inventory.js'
import { Directories } from './directories.jsx'
import { version } from '../package.json'
import * as React from 'react'
import { useState, useEffect } from 'react'
import { Button, Input, Checkbox, Tag } from '@deepseek-ai/dsh-client-ui-primitives'

export const inject = ['slots', 'connection']
export function apply(ctx) {
  const listeners = new Set()
  ctx.inject(['remote'], (scope) => {
    scope.remote.$on('plugin-manager/changed', (change) => {
      if (change?.localSkillsChanged) for (const listener of listeners) listener()
    })
  })
  // First let the native skill source clear its per-session cache. Menus that
  // were already open need a new query, including those in other windows.
  ctx.inject(['sessions', 'inputTriggers', 'remote'], (scope) => {
    let disposed = false
    scope.effect(() => () => {
      disposed = true
    })
    scope.remote.$on('plugin-manager/changed', (change) => {
      if (!change?.localSkillsChanged) return
      queueMicrotask(() => {
        if (disposed) return
        const sessions = scope.get('sessions')
        const triggers = scope.get('inputTriggers')
        if (!sessions || !triggers) return
        for (const id of sessions.list.getSnapshot().ids) {
          const live = sessions.scope(id)
          if (live) triggers.sessionOf(live).refreshOpenMenu?.()
        }
      })
    })
  })
  const register = (name, options, component = Panel) =>
    ctx.effect(() =>
      ctx.slots.inject(name, () =>
        ctx.slots.register(
          {
            name,
            ...options,
            inject: () => ({ connection: ctx.connection, listeners }),
          },
          component,
        ),
      ),
    )
  register('plugins.tab', { id: 'local-skills', label: () => '本地技能', order: 61 })
  register('plugins.bundle.config', { key: '@nakiripolaris/dsh-local-skills' })
}

function Panel({ connection, renderFactorySlot, listeners, page: route, openPage, closePage }) {
  const [state, update] = useState()
  const [roots, setRoots] = useState([])
  const labels = React.useMemo(() => directoryLabels(roots), [roots])
  const [editor, edit] = useState(null)
  const [disabled, setDisabled] = useState([])
  const [inventory, setInventory] = useState()
  const [drill, setDrill] = useState(null)
  const detailPage = route === 'directory'
  // Only route from the plugin tab. Bundle settings keep their inline drilldown.
  const openDirectory = (next) => {
    setDrill(next)
    if (next && openPage && closePage) openPage('directory')
  }
  const wasDetail = React.useRef(false)
  React.useLayoutEffect(() => {
    if (detailPage && !drill) closePage?.()
    else if (!detailPage && wasDetail.current) setDrill(null)
    wasDetail.current = detailPage
  }, [detailPage, drill, closePage])
  const [scanning, setScanning] = useState(null)
  const [scan, setScan] = useState(null)
  const [epoch, bump] = React.useReducer((n) => n + 1, 0)
  const [error, fail] = useState('')
  const [busy, setBusy] = useState('')
  const [detail, show] = useState(null)
  const [query, setQuery] = useState('')
  const [mode, setMode] = useState('全部')
  const [page, setPage] = useState(0)
  function filter(q) {
    setQuery(q)
    setPage(0)
    setMode('全部')
  }
  const [confirm, ask] = useState(false)
  const locked = !!busy || !!editor
  const selected = scan?.items.filter((i) => i.selected) ?? []
  const removed = scan
    ? state.enabled.filter((x) => {
        if (scan.target && owner(roots, x.path) !== scan.target) return false
        if (!scan.target && paused({ roots, disabled }, x.path)) return false
        return !selected.some((i) => i.key === x.key && i.path === x.path)
      })
    : []
  function change(next) {
    setDisabled((old) => next.filter((p) => old.includes(p) || state?.disabled.includes(p)))
    setDrill(null)
    setRoots(next)
    setScan(null)
    show(null)
    ask(false)
    filter('')
    fail('')
  }
  function ready(s) {
    update(s)
    change(s.roots)
    setInventory(s.inventory)
    setDisabled(s.disabled)
  }
  function scanDirectories(target = null) {
    setScanning(target)
    run('scan', { roots, disabled, target }, (s) => {
      setDrill(null)
      if (state.revision !== s.revision) return fail('其他窗口已修改设置，请重新载入。')
      filter('')
      show(null)
      ask(false)
      setInventory(s.inventory)
      setScan(s)
    })
  }
  function toggle(target) {
    run('toggle', { target, enabled: disabled.includes(target) })
  }
  async function run(action, payload = {}, done = ready, reject = fail) {
    setBusy(action)
    fail('')
    try {
      const response = await connection.rpc.call('/local-skills', action, {
        revision: state?.revision,
        ...payload,
      })
      if (response.ok) await done(response.value)
      else reject(response.error.message)
    } catch {
      reject('连接失败，请重新载入。')
    } finally {
      setBusy('')
    }
  }
  useEffect(() => {
    listeners.add(bump)
    run('list')
    return () => listeners.delete(bump)
  }, [connection, listeners])
  // Changes may arrive while a modal, selection draft or RPC is open. Defer
  // the read until it closes. Don't clear searches or an open count drilldown.
  useEffect(() => {
    if (!epoch || busy || editor || scan) return
    let disposed = false
    connection.rpc
      .call('/local-skills', 'list', {})
      .then((response) => {
        if (disposed || !response.ok) return
        const next = response.value
        update(next)
        setRoots(next.roots)
        setDisabled(next.disabled)
        setInventory(next.inventory)
        setDrill((old) => (old && next.roots.includes(old.path) ? old : null))
      })
      .catch(() => {})
    return () => {
      disposed = true
    }
  }, [epoch, busy, editor, scan, connection])
  const button = (text, click, disabled = false, variant = 'ghost') => (
    <Button size="sm" variant={variant} disabled={locked || disabled} onClick={click}>
      {text}
    </Button>
  )
  function patch(fn) {
    ask(false)
    setScan({ ...scan, items: scan.items.map(fn) })
  }
  function save() {
    if (removed.length && !confirm) return ask(true)
    run(
      'save',
      {
        roots: scan.roots,
        target: scan.target,
        disabled: scan.disabled,
        signature: scan.signature,
        selection: selected.map(({ key, alias, path }) => ({ key, alias, path })),
      },
      ready,
    )
  }
  function render(item) {
    const { key, name, alias, path } = item
    const modify = (changes) => patch((i) => (i.key === key ? { ...i, ...changes } : i))
    const open = detail?.key === key
    return (
      <div className="ls-entry" key={key}>
        <div className="ls-row">
          {scan ? (
            <Checkbox
              label={name}
              checked={item.selected}
              disabled={locked || !!item.reserved}
              onChange={(selected) => modify({ selected })}
            />
          ) : (
            <strong>{alias}</strong>
          )}
          {!scan && name !== alias && <span>原名 {name}</span>}
          {item.reserved && (
            <Tag className="ls-badge" tone="neutral">
              其他目录已选用此副本
            </Tag>
          )}
          {item.conflict && <span className="ls-warn">同名不同内容</span>}
          {item.aliasTaken && <span className="ls-warn">本地调用名已占用</span>}
          {item.occupied && <span className="ls-warn">DSH 已占用</span>}
          {item.paths?.length > 1 && (
            <Tag className="ls-badge" tone="neutral">
              合并 {item.paths.length} 份
            </Tag>
          )}
          <span className="ls-grow" />
          {scan
            ? button(open ? '收起' : '查看正文', () =>
                open
                  ? show(null)
                  : run('preview', { signature: scan.signature, key, path }, (text) => show({ key, text })),
              )
            : button('停用', () =>
                run('remove', { key }, (s) => {
                  update(s)
                }),
              )}
        </div>
        {item.description && <div>{item.description}</div>}
        <div className="ls-path">{path}</div>
        {item.paths?.length > 1 && (
          <details>
            <summary>其他相同副本</summary>
            {item.paths
              .filter((p) => p !== path)
              .map((p) => (
                <div className="ls-path" key={p}>
                  {p}{' '}
                  {button('使用此副本', () => {
                    show(null)
                    modify({ path: p })
                  })}
                </div>
              ))}
          </details>
        )}
        {scan && (
          <div className="ls-row">
            <code>{key.slice(0, 12)}</code>
            {!item.invocation.modelInvocable && <span>禁止模型调用</span>}
            {!item.invocation.userInvocable && <span>禁止手动调用</span>}
            {item.selected && (
              <label className="ls-row">
                调用名
                <Input
                  aria-label={'调用名 ' + name}
                  value={alias}
                  disabled={locked}
                  onChange={(e) => modify({ alias: e.target.value })}
                />
              </label>
            )}
          </div>
        )}
        {open && <pre>{detail.text}</pre>}
      </div>
    )
  }
  const items =
    scan?.items ??
    state?.enabled.filter((row) => !paused(state, row.path) && !state.invalid.includes(row.key)) ??
    []
  const matched = items.filter((i) =>
    [i.name, i.alias, i.description, i.path, ...(i.paths ?? [])]
      .join(' ')
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  )
  const visible = matched.filter(
    (i) =>
      mode === '全部' ||
      (mode === '已选' && i.selected) ||
      (mode === '重名' && (i.occupied || i.conflict || i.aliasTaken)) ||
      (mode === '有副本' && i.paths.length > 1),
  )
  const pages = Math.ceil(visible.length / 30)
  const current = Math.min(page, Math.max(0, pages - 1))
  const duplicates = scan?.items.reduce((n, i) => n + i.paths.length - 1, 0)
  const conflictCount = scan?.items.filter((i) => i.conflict || i.occupied || i.aliasTaken).length
  return (
    <section className="ls-panel" aria-busy={locked}>
      {!detailPage && (
        <div className="ls-header">
          <div className="ls-row">
            <h2>本地技能</h2>
            <span className="ls-grow ls-sub">v{version}</span>
            {state && (
              <span role="status">
                <Tag tone="info">
                  {state.syncing
                    ? '正在同步…'
                    : state.roots.length > state.disabled.length
                      ? '自动同步中'
                      : '暂无启用目录'}
                </Tag>
              </span>
            )}
            {error && button('重新载入', () => run('list'))}
          </div>
          <div className="ls-sub">
            只添加可信目录。文件增删或修改会自动同步，无冲突的新技能会直接启用。同名不同内容时，点击冲突数量对比并选用版本。
          </div>
        </div>
      )}
      {state && (
        <>
          <Directories
            roots={roots}
            labels={labels}
            editor={editor}
            edit={edit}
            scan={scan}
            change={(next) => run('configure', { roots: next })}
            run={run}
            busy={busy}
            renderFactorySlot={renderFactorySlot}
            onScan={scanDirectories}
            scanning={scanning}
            disabled={disabled}
            onToggle={toggle}
            inventory={inventory}
            choices={state.choices}
            syncing={state.syncing}
            applyChoice={(next) => {
              update(next)
              setInventory(next.inventory)
            }}
            drill={drill}
            setDrill={openDirectory}
            detailPage={detailPage}
          />
          {!detailPage && !scan && !!state.issues?.length && (
            <details className="ls-warn">
              <summary>同步提示 · {state.issues.length} 条</summary>
              {state.issues.map((v, i) => (
                <div key={i}>{v}</div>
              ))}
            </details>
          )}
          {!drill && (
            <>
              <div className="ls-row">
                <strong className="ls-grow">
                  {scan?.target
                    ? '单目录扫描 · ' + items.length + ' 个'
                    : scan
                      ? '扫描结果 · ' + items.length + ' 个'
                      : '已启用 · ' + items.length + ' 个'}
                </strong>
                {scan && button('取消', () => change(roots))}
                {scan &&
                  button(
                    '选中无冲突项',
                    () =>
                      patch((i) =>
                        !visible.includes(i) || i.conflict || i.occupied || i.aliasTaken || i.reserved
                          ? i
                          : { ...i, selected: true },
                      ),
                    !visible.length,
                    'outline',
                  )}
              </div>
              {scan && (
                <>
                  {scan.target && (
                    <div className="ls-path">
                      仅保存此目录的选择 · {scan.target}
                      {disabled.includes(scan.target) ? '（已停用，保存后仍保持停用）' : ''}
                    </div>
                  )}
                  <div className="ls-sub">
                    已合并 {duplicates} 份副本，{conflictCount}{' '}
                    个技能涉及重名。可用不同调用名同时启用。仅预览正文，请另行核对脚本和资源。
                  </div>
                  {scan.issues.length > 0 && (
                    <details className="ls-warn">
                      <summary>有 {scan.issues.length} 条扫描提示</summary>
                      {scan.issues.map((v, i) => (
                        <div key={i}>{v}</div>
                      ))}
                    </details>
                  )}
                  {scan.warning && (
                    <div role="alert" className="ls-warn">
                      {scan.warning}
                    </div>
                  )}
                </>
              )}
              {(items.length > 0 || query) && (
                <Input
                  aria-label="搜索技能"
                  placeholder="搜索名称、说明或路径"
                  value={query}
                  onChange={(e) => {
                    setPage(0)
                    setQuery(e.target.value)
                  }}
                />
              )}
              {scan && items.length > 3 && (
                <div className="ls-row">
                  {['全部', '重名', '有副本', '已选'].map((m) => (
                    <React.Fragment key={m}>
                      {button(
                        m,
                        () => {
                          setMode(m)
                          setPage(0)
                        },
                        false,
                        mode === m ? 'primary' : 'outline',
                      )}
                    </React.Fragment>
                  ))}
                  <span className="ls-sub">匹配 {visible.length} 个 · 批量选择包含所有匹配页</span>
                </div>
              )}
              {pages > 1 && (
                <div className="ls-row">
                  {button('上一页', () => setPage(current - 1), !current)}
                  <span>
                    {current + 1} / {pages}
                  </span>
                  {button('下一页', () => setPage(current + 1), current === pages - 1)}
                </div>
              )}
              {visible.length ? (
                <div className="ls-list">{visible.slice(current * 30, current * 30 + 30).map(render)}</div>
              ) : (
                <div className="ls-sub">
                  {query || mode !== '全部'
                    ? '没有匹配的技能。'
                    : scan
                      ? '未找到可用技能。'
                      : state.syncing
                        ? '正在读取目录…'
                        : state.roots.length
                          ? '暂无启用技能。可点击目录数量查看详情，或通过扫描调整选择。'
                          : '添加可信目录后将自动识别技能。'}
                </div>
              )}
            </>
          )}
        </>
      )}
      <div className="ls-actions">
        {error && (
          <div role="alert" className="ls-warn">
            {error}
          </div>
        )}
        {!drill && confirm && (
          <div className="ls-warn">
            将停用{' '}
            {removed
              .slice(0, 5)
              .map((i) => i.alias)
              .join('、')}
            {removed.length > 5 ? ' 等 ' + removed.length + ' 个技能' : ''}。原文件会保留。
          </div>
        )}
        {!drill && scan && (
          <div className="ls-row">
            <span className="ls-grow ls-selection">
              {scan.target && <b title={scan.target}>{labels.get(scan.target)}</b>}
              <span>已选 {selected.length} 个</span>
              {removed.length > 0 && <span>将停用 {removed.length} 个</span>}
            </span>
            {button(
              busy === 'save' ? '正在核对…' : confirm ? '确认保存' : scan.target ? '保存此目录' : '保存选择',
              save,
              !!scan.warning && !!selected.length,
              'primary',
            )}
          </div>
        )}
      </div>
    </section>
  )
}
