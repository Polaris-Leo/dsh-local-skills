import * as React from 'react'
import { useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { createHistory, historyKey, historyLimit, parseHistory, sameSearch } from './search-history.mjs'

const store = createHistory()

export function useSearchHistory(settings, matches) {
  const [items, setItems] = useState(store.read)
  const [composing, setComposing] = useState(false)
  // Only user edits create a pending write. A render, file change or
  // navigation after deletion must never re-insert the current search.
  const pending = useRef(null)
  const commit = React.useCallback((notify = true) => {
    const draft = pending.current
    if (!draft) return
    if (!draft.ready) {
      draft.immediate = true
      return
    }
    pending.current = null
    const next = store.remember(draft.settings)
    if (notify) setItems(next)
  }, [])

  React.useLayoutEffect(() => {
    const draft = pending.current
    if (!draft || draft.settings !== settings || composing || matches.pending) return
    if (matches.error || (!matches.count && matches.empty)) {
      pending.current = null
      return
    }
    draft.ready = true
    if (draft.immediate) return commit()
    const timer = setTimeout(() => {
      if (pending.current === draft) commit()
    }, 800)
    return () => clearTimeout(timer)
  }, [settings, matches, composing, commit])

  React.useEffect(() => {
    function sync(event) {
      if (event.key !== historyKey && event.key !== null) return
      const draft = pending.current
      const items = store.read()
      if (draft) {
        const same = (item) => sameSearch(item, draft.settings)
        if (!event.newValue || (parseHistory(event.oldValue).some(same) && !items.some(same)))
          pending.current = null
      }
      setItems(items)
    }
    const save = () => commit(false)
    window.addEventListener('storage', sync)
    window.addEventListener('pagehide', save)
    return () => {
      window.removeEventListener('storage', sync)
      window.removeEventListener('pagehide', save)
      save()
    }
  }, [commit])

  return {
    items,
    commit,
    edit(next, reuse) {
      pending.current = next.query.trim() ? { settings: next, immediate: reuse } : null
    },
    composition(active) {
      if (active) pending.current = null
      setComposing(active)
    },
    refresh() {
      commit()
      setItems(store.read())
    },
    remove(item) {
      if (!item || (pending.current && sameSearch(item, pending.current.settings))) pending.current = null
      setItems(item ? store.remove(item) : store.clear())
    },
  }
}

export function SearchHistory({ history, scopes, options, reuse }) {
  const [open, setOpen] = useState(false)
  const anchor = useRef(null)
  const panel = useRef(null)
  const trigger = () => anchor.current.querySelector('button')
  const rows = () => [...panel.current.querySelectorAll('.ls-reuse')]
  React.useLayoutEffect(() => {
    if (!open) return
    const box = panel.current
    // Keep the popover inside the modal's DOM and above any scroll clipping.
    box.showPopover?.()
    function place() {
      const { top, bottom, right } = trigger().getBoundingClientRect()
      const above = innerHeight - bottom < 270 && top > innerHeight - bottom
      box.style.right = Math.max(8, Math.min(innerWidth - right, innerWidth - box.offsetWidth - 8)) + 'px'
      box.style.top = above ? 'auto' : bottom + 6 + 'px'
      box.style.bottom = above ? innerHeight - top + 6 + 'px' : 'auto'
      box.style.maxHeight = Math.max(96, (above ? top : innerHeight - bottom) - 16) + 'px'
    }
    function outside(event) {
      if (!anchor.current.contains(event.target)) setOpen(false)
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside, true)
    }
  }, [open])

  function keyDown(e) {
    if (!open) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      setOpen(false)
      trigger().focus({ preventScroll: true })
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const list = rows()
      const index = list.indexOf(e.target)
      const next = e.key === 'ArrowDown' ? index + 1 : index < 0 ? -1 : index - 1
      if (list.length) list.at(next % list.length).focus()
    }
  }

  const { items } = history
  return (
    <div ref={anchor} className="ls-history" onKeyDown={keyDown}>
      <Button
        size="sm"
        variant="outline"
        title="搜索历史"
        aria-label="搜索历史"
        aria-expanded={open}
        onClick={() => {
          if (!open) history.refresh()
          setOpen(!open)
        }}
      >
        <svg
          width="15"
          height="15"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M2.1 7a6 6 0 1 1 1.1 4.6M1.5 3.5V7H5M8 4.7V8l2.3 1.4" />
        </svg>
        <span>历史</span>
      </Button>
      {open && (
        <section ref={panel} className="ls-history-panel" popover="manual" aria-label="搜索历史记录">
          <div className="ls-row">
            <strong>搜索历史</strong>
            <span className="ls-sub">
              {items.length} / {historyLimit}
            </span>
            <span className="ls-grow" />
            <Button
              size="sm"
              variant="ghost"
              disabled={!items.length}
              aria-label="清空搜索历史"
              onClick={() => {
                history.remove()
                trigger().focus({ preventScroll: true })
              }}
            >
              清空历史
            </Button>
          </div>
          {!store.persistent && <div className="ls-warn">本地存储不可用，当前更改仅在本页有效。</div>}
          <div className="ls-history-items">
            {!items.length && <div className="ls-history-empty ls-sub">暂无搜索历史</div>}
            {items.map((item, index) => {
              const scope = scopes.find((s) => s.id === item.scope).label
              const flags = options.filter((o) => item[o.key]).map((o) => o.label)
              const description = [scope, ...flags].join(' · ')
              return (
                <div key={JSON.stringify(item)} className="ls-history-row">
                  <button
                    type="button"
                    className="ls-reuse"
                    title={item.query}
                    onClick={() => {
                      setOpen(false)
                      reuse(item)
                    }}
                  >
                    <bdi>{item.query}</bdi>
                    <span className="ls-sub">{description}</span>
                  </button>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={'删除记录 ' + (index + 1) + ' · ' + item.query + ' · ' + description}
                    title="删除这条记录"
                    onClick={() => {
                      const list = rows()
                      const target = list[index + 1] ?? list[index - 1] ?? trigger()
                      target.focus({ preventScroll: true })
                      history.remove(item)
                    }}
                  >
                    <svg
                      width="14"
                      height="14"
                      viewBox="0 0 16 16"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      strokeLinecap="round"
                      aria-hidden="true"
                    >
                      <path d="m4 4 8 8M12 4l-8 8" />
                    </svg>
                  </Button>
                </div>
              )
            })}
          </div>
        </section>
      )}
    </div>
  )
}
