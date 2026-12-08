function viewportHeight(row: Element) {
  for (let parent = row.parentElement; parent; parent = parent.parentElement) {
    const overflow = getComputedStyle(parent).overflowY
    if ((overflow === 'auto' || overflow === 'scroll') && parent.clientHeight > 0) return parent.clientHeight
  }
  return window.innerHeight
}

function pageIndex(rows: ArrayLike<Element>, index: number, columns: number, direction: -1 | 1) {
  const height = viewportHeight(rows[index])
  const top = rows[index].getBoundingClientRect().top
  const column = index % columns
  const last = rows.length - 1
  let next = index

  for (let row = Math.floor(index / columns) + direction; row >= 0 && row * columns <= last; row += direction) {
    const candidate = Math.min(row * columns + column, last)
    // Always advance at least one row, even when a single row exceeds the viewport.
    if (next !== index && Math.abs(rows[candidate].getBoundingClientRect().top - top) > height) break
    next = candidate
  }
  return next
}

export function rowNavigationIndex(key: string, rows: ArrayLike<Element>, index: number, columns = 1) {
  const last = rows.length - 1
  switch (key) {
    case 'Home': return 0
    case 'End': return last
    case 'ArrowUp': return index >= columns ? index - columns : index
    case 'ArrowDown': return index - index % columns + columns <= last ? Math.min(index + columns, last) : index
    case 'PageUp': return pageIndex(rows, index, columns, -1)
    case 'PageDown': return pageIndex(rows, index, columns, 1)
  }
}
