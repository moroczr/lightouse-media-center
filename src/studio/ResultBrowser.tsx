import { useLayoutEffect, useRef, type KeyboardEvent, type PointerEvent, type ReactNode, type Ref } from 'react'
import { ChevronRight, ListPlus, Search } from 'lucide-react'
import { COMMAND_KEY } from '../shared/commandKey'
import { useLanguage } from '../shared/i18n'
import type { ItemKind } from '../shared/model'
import { SendToKioskButton } from './Editors'
import type { CueDragStart } from './useCueDrag'
import { focusResult, navigateResultList } from './resultNavigation'

export type BrowserItem = {
  key: string
  label: string
  description?: string
  title?: string
  icon?: ReactNode
  thumbnail?: ReactNode
  badge?: ReactNode
  actions?: ReactNode
  add?: () => void
  kind?: ItemKind
  select: () => void
} & (
  | { open: () => void; openOnClick?: boolean; live?: never; pick?: never }
  | { open?: never; openOnClick?: never; live?: () => void; pick?: () => void }
)

type BrowserOptions = {
  items: BrowserItem[]
  selectedIndex: number
  grid: boolean
  disabled: boolean
  active: boolean
  loading?: boolean
  onBoundary?: (direction: -1 | 1) => void
}

export function useResultBrowser(options: BrowserOptions) {
  const { items, selectedIndex, grid, disabled, active, loading, onBoundary } = options
  const listRef = useRef<HTMLUListElement>(null)
  const pendingFocus = useRef<HTMLInputElement>(null)
  const enteringTab = useRef(false)

  useLayoutEffect(() => {
    if (active) return
    enteringTab.current = true
    pendingFocus.current = null
  }, [active])

  function onResultFocus(index: number) {
    enteringTab.current = false
    if (index !== selectedIndex) items[index].select()
  }

  function cancelPendingFocus() {
    pendingFocus.current = null
  }

  // Honor a request to enter the results once the current search has loaded.
  useLayoutEffect(() => {
    const input = pendingFocus.current
    if (!input || (loading && !items.length)) return
    pendingFocus.current = null
    if (input !== document.activeElement || input.closest('[hidden]') || !listRef.current) return
    focusResult(listRef.current, enteringTab.current ? 0 : Math.max(0, selectedIndex))
  }, [items.length, loading, selectedIndex])

  function onSearchKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if ((event.key === 'ArrowDown' || event.key === 'PageDown') && loading && !items.length) {
      event.preventDefault()
      pendingFocus.current = event.currentTarget
      return
    }
    // On tab entry, start at the edge of the results even when a previous selection is still visible.
    navigateResultList(event, listRef.current, enteringTab.current ? -1 : selectedIndex, grid)
  }

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event[COMMAND_KEY.other] || event.shiftKey) return
    const target = event.target
    if (!(target instanceof HTMLElement)) return
    const inList = listRef.current?.contains(target)
    const onRow = inList && target.closest('[data-result-button]')
    const inSearch = target instanceof HTMLInputElement && ['text', 'search'].includes(target.type)
    if (event.key === 'Enter') {
      const item = items[selectedIndex]
      if (!event[COMMAND_KEY.pressed] && !onRow && !inSearch) return
      const action = event[COMMAND_KEY.pressed] ? item?.live : item?.pick
      if (!action) return
      event.preventDefault()
      if (!disabled && !event.repeat) action()
    } else if (inList) {
      navigateResultList(event, listRef.current, selectedIndex, grid, onBoundary)
    }
  }

  return { ...options, listRef, onKeyDown, onSearchKeyDown, onResultFocus, cancelPendingFocus }
}

export function ResultSearchBox({ browser, label, placeholder = label, value, onChange, inputRef }: {
  browser: Pick<ReturnType<typeof useResultBrowser>, 'onSearchKeyDown' | 'cancelPendingFocus'>
  label: string
  placeholder?: string
  value: string
  onChange: (value: string) => void
  inputRef?: Ref<HTMLInputElement>
}) {
  return (
    <label className="search-box">
      <Search size={17} aria-hidden="true" />
      <input type="search" ref={inputRef} aria-label={label} placeholder={placeholder} value={value}
        onKeyDown={browser.onSearchKeyDown} onBlur={browser.cancelPendingFocus}
        onChange={event => {
          browser.cancelPendingFocus()
          onChange(event.target.value)
        }} />
    </label>
  )
}

const layouts = {
  catalog: { list: 'media-entries media-entries--list', grid: 'media-entries media-entries--tile', button: 'media-result' },
  thumbnail: { list: 'media-entries', grid: 'media-entries text-library-grid', button: 'media-result text-library-row-main' },
  passage: { list: 'scripture-scroll verse-results', grid: 'scripture-scroll verse-results verse-results--mosaic', button: 'verse-result' },
}

export function ResultBrowser({ browser, variant = 'catalog', className = '', label, loading, selectedRef, onCuePointerDown }: {
  browser: ReturnType<typeof useResultBrowser>
  variant?: keyof typeof layouts
  className?: string
  label?: string
  loading?: boolean
  selectedRef?: Ref<HTMLButtonElement>
  onCuePointerDown?: CueDragStart
}) {
  const { t } = useLanguage()
  const { items, selectedIndex, grid, disabled, listRef } = browser
  const firstClick = useRef<HTMLButtonElement | null>(null)
  const thumbnail = variant === 'thumbnail'
  const passage = variant === 'passage'
  const layout = layouts[variant]
  const listClass = grid ? layout.grid : layout.list

  return (
    <ul className={`${listClass} ${className}`.trim()} ref={listRef} aria-label={label} aria-busy={loading}>
      {items.map((item, index) => {
        const selected = index === selectedIndex
        const { add, live, kind } = item
        const hasActions = item.actions || add || live
        const startDrag = !disabled && (live || add) && kind && onCuePointerDown
          ? (event: PointerEvent<HTMLButtonElement>) => onCuePointerDown(event, {
            title: item.label, kind, preview: live && item.select, live, add,
          })
          : undefined
        const addLabel = add && t('Add {name} to playlist', { name: item.label })
        const text = <><strong>{item.label}</strong>{item.description && <span>{item.description}</span>}</>
        return (
          <li key={item.key} className={thumbnail ? 'text-library-row' : hasActions ? 'result-with-actions' : undefined}
            onFocus={() => browser.onResultFocus(index)}>
            {grid && item.thumbnail && <div className="text-library-thumbnail" aria-hidden="true">{item.thumbnail}</div>}
            <button type="button" data-result-button="" data-selected={selected ? '' : undefined} className={layout.button + (startDrag ? ' cue-draggable' : '')}
              title={item.title} tabIndex={index === Math.max(0, selectedIndex) ? 0 : -1}
              ref={selected ? selectedRef : undefined} aria-pressed={item.open ? undefined : selected}
              aria-keyshortcuts={live && !disabled ? `${COMMAND_KEY.aria}+Enter` : undefined}
              onPointerDown={startDrag}
              onClick={event => {
                // Extra clicks in the same sequence may land on a new row after opening a folder.
                if (event.detail > 1 && firstClick.current !== event.currentTarget) return
                firstClick.current = event.currentTarget
                // Native keyboard and assistive technology activation has a click detail of zero.
                if (item.open && (item.openOnClick || event.detail === 0)) {
                  item.open()
                  return
                }
                if (document.activeElement !== event.currentTarget) event.currentTarget.focus({ preventScroll: true })
                else if (!selected) item.select()
              }}
              onDoubleClick={event => {
                if (firstClick.current !== event.currentTarget) return
                if (item.open) item.open()
                else if (!disabled) live?.()
              }}>
              {item.icon}
              {passage ? text : <span className="media-result-text">{text}</span>}
              {item.badge && <span className="media-result-type">{item.badge}</span>}
              {item.open && <ChevronRight className="media-folder-chevron" size={15} aria-hidden="true" />}
            </button>
            {hasActions && (
              <div className="result-actions" role="group" aria-label={t('Actions for {name}', { name: item.label })}>
                {add && <button type="button" className="icon-button" disabled={disabled}
                  title={addLabel} aria-label={addLabel} onClick={add}><ListPlus size={15} aria-hidden="true" /></button>}
                {item.actions}
                {live && <SendToKioskButton name={item.label} disabled={disabled} onClick={live} />}
              </div>
            )}
          </li>
        )
      })}
    </ul>
  )
}
