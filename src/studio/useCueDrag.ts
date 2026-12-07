import { useCallback, useEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react'
import type { ItemKind } from '../shared/model'

export type PreviewDropTarget = 'live' | 'next'
export type CueDropTarget = PreviewDropTarget | 'playlist'

export type CueListPosition = { playlistId: string; itemId: string; slideId?: string }
export type CueListPlacement = { anchorId: string; side: 'before' | 'after' }
export type MoveCue = (position: CueListPosition, placement: CueListPlacement) => void

const browserAction = { live: 'live', next: 'preview', playlist: 'add' } as const

export type CueDragItem = { title: string; kind: ItemKind } & (
  | { cueId: string | undefined; position: CueListPosition }
  | { preview?: () => void; live?: () => void; add?: () => void }
)

export type CueDragStart = (event: PointerEvent<HTMLButtonElement>, item: CueDragItem) => void

interface CueDrag {
  item: CueDragItem
  pointerId: number
  x: number
  y: number
  started: boolean
}

function targetAt(element: Element | null): CueDropTarget | null {
  const screen = element?.closest('[data-cue-drop-target]')
  const target = screen?.getAttribute('data-cue-drop-target')
  return target === 'live' || target === 'next' || target === 'playlist' ? target : null
}

function placementAt(element: Element | null, y: number, position: CueListPosition): CueListPlacement | undefined {
  const row = element?.closest<HTMLElement>('[data-cue-order-item]')
  const anchorId = row?.dataset.cueOrderItem
  if (!anchorId || anchorId === position.itemId
    || row.dataset.cueOrderList !== (position.slideId ?? position.playlistId)) return
  const { top, height } = row.getBoundingClientRect()
  return { anchorId, side: y < top + height / 2 ? 'before' : 'after' }
}

function positionPreview(element: HTMLDivElement, { x, y }: { x: number; y: number }) {
  const gap = 14
  const inset = 8
  const width = element.offsetWidth
  const height = element.offsetHeight
  const left = x + gap + width + inset <= window.innerWidth ? x + gap : Math.max(inset, x - gap - width)
  const top = y + gap + height + inset <= window.innerHeight ? y + gap : Math.max(inset, y - gap - height)
  element.style.transform = `translate3d(${left}px, ${top}px, 0)`
}

export function useCueDrag(onDrop: (id: string, target: PreviewDropTarget) => void, onMove: MoveCue) {
  const drag = useRef<CueDrag | null>(null)
  const suppressClick = useRef(false)
  const previewElement = useRef<HTMLDivElement | null>(null)
  const [preview, setPreview] = useState<{
    item: CueDragItem; target: CueDropTarget | null; placement?: CueListPlacement
  } | null>(null)

  const previewRef = useCallback((element: HTMLDivElement | null) => {
    previewElement.current = element
    if (element && drag.current) positionPreview(element, drag.current)
  }, [])

  useEffect(() => {
    function cancel(event: KeyboardEvent) {
      if (event.key !== 'Escape' || !drag.current?.started) return
      drag.current = null
      suppressClick.current = true
      setPreview(null)
    }

    window.addEventListener('keydown', cancel)
    return () => window.removeEventListener('keydown', cancel)
  }, [])

  function start(event: PointerEvent<HTMLButtonElement>, item: CueDragItem) {
    if (!event.isPrimary || event.button !== 0 || event.pointerType === 'touch') return
    // Result rows select on focus, so defer focus to their click handler.
    if (!('cueId' in item)) event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { item, pointerId: event.pointerId, x: event.clientX, y: event.clientY, started: false }
  }

  function actionFor(item: CueDragItem, target: CueDropTarget) {
    if ('cueId' in item) {
      const { cueId } = item
      return cueId && target !== 'playlist' ? () => onDrop(cueId, target) : undefined
    }
    return item[browserAction[target]]
  }

  function dropAt(event: PointerEvent, item: CueDragItem) {
    const element = document.elementFromPoint(event.clientX, event.clientY)
    const placement = 'cueId' in item ? placementAt(element, event.clientY, item.position) : undefined
    const destination = targetAt(element)
    const target = destination && actionFor(item, destination) ? destination : null
    return { target, placement }
  }

  function move(event: PointerEvent) {
    const current = drag.current
    if (!current || current.pointerId !== event.pointerId) return
    if (!current.started && Math.hypot(event.clientX - current.x, event.clientY - current.y) < 6) return
    current.started = true
    current.x = event.clientX
    current.y = event.clientY
    if (previewElement.current) positionPreview(previewElement.current, current)

    const item = current.item
    const { target, placement } = dropAt(event, item)
    setPreview(previous => previous?.item === item && previous.target === target
      && previous.placement?.anchorId === placement?.anchorId && previous.placement?.side === placement?.side
      ? previous : { item, target, placement })
  }

  function end(event: PointerEvent) {
    const current = drag.current
    if (!current || current.pointerId !== event.pointerId) return
    drag.current = null
    if (!current.started) return
    suppressClick.current = true
    setPreview(null)
    if (event.type === 'pointerup') {
      const { item } = current
      const { target, placement } = dropAt(event, item)
      if (placement && 'cueId' in item) onMove(item.position, placement)
      else if (target) actionFor(item, target)?.()
    }
  }

  function blockClick(event: MouseEvent) {
    // Pointer capture can send a click back to the source after a drag.
    if (!suppressClick.current || event.detail === 0) return
    event.preventDefault()
    event.stopPropagation()
  }

  return {
    preview,
    previewRef,
    start,
    handlers: {
      onPointerDownCapture: () => { suppressClick.current = false },
      onPointerMove: move,
      onPointerUp: end,
      onPointerCancel: end,
      onLostPointerCapture: end,
      onClickCapture: blockClick,
      onDoubleClickCapture: blockClick,
    },
  }
}
