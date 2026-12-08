import type { KeyboardEvent } from 'react'
import { rowNavigationIndex } from './rowNavigation'

function resultColumns(list: HTMLUListElement, grid: boolean) {
  return grid ? getComputedStyle(list).gridTemplateColumns.trim().split(/\s+/).length : 1
}

export function navigateResultList(
  event: KeyboardEvent<HTMLElement>, list: HTMLUListElement | null, selectedIndex: number, grid: boolean,
  onBoundary?: (direction: -1 | 1) => void,
) {
  if (!list?.childElementCount || event.ctrlKey || event.metaKey) return
  const { key, target } = event
  const inResults = target instanceof Node && list.contains(target)
  const last = list.childElementCount - 1
  let index: number | undefined
  if (inResults) {
    const columns = resultColumns(list, grid)
    const current = Math.max(0, selectedIndex)
    const column = current % columns
    if (grid && key === 'ArrowLeft') index = column > 0 ? current - 1 : current
    else if (grid && key === 'ArrowRight') index = column + 1 < columns ? Math.min(current + 1, last) : current
    else index = rowNavigationIndex(key, list.children, current, columns)
  } else if (key === 'ArrowUp' || key === 'ArrowDown' || key === 'PageUp' || key === 'PageDown') {
    index = selectedIndex < 0 ? (key === 'ArrowUp' || key === 'PageUp' ? last : 0) : selectedIndex
  }
  if (index === undefined) return
  event.preventDefault()

  if (inResults && index === selectedIndex && onBoundary) {
    if (index === 0 && (key === 'ArrowUp' || key === 'ArrowLeft')) return onBoundary(-1)
    if (index === last && (key === 'ArrowDown' || key === 'ArrowRight')) return onBoundary(1)
  }

  focusResult(list, index)
}

export function focusResult(list: HTMLUListElement, index: number) {
  const button = list.children[index]?.querySelector<HTMLButtonElement>('[data-result-button]')
  button?.focus({ preventScroll: true })
  button?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}
