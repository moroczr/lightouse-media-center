import { useRef, type KeyboardEvent, type PointerEvent } from 'react'
import { useLanguage } from '../shared/i18n'

const minWidth = 30
const maxWidth = 70
const keyboardStep = 5

export function WorkspaceDivider({ width, onResize, controls }: {
  width: number
  onResize: (width: number) => void
  controls: string
}) {
  const { t } = useLanguage()
  const drag = useRef<{ pointerId: number; x: number; width: number; availableWidth: number } | null>(null)
  const label = t('Resize Cue List')

  function resize(value: number) {
    onResize(Math.min(maxWidth, Math.max(minWidth, Math.round(value))))
  }

  function start(event: PointerEvent<HTMLDivElement>) {
    const availableWidth = event.currentTarget.parentElement?.clientWidth
    if (!availableWidth || !event.isPrimary || event.button !== 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { pointerId: event.pointerId, x: event.clientX, width, availableWidth }
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current
    if (start?.pointerId !== event.pointerId) return
    resize(start.width + (event.clientX - start.x) / start.availableWidth * 100)
  }

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    switch (event.key) {
      case 'ArrowLeft': resize(width - keyboardStep); break
      case 'ArrowRight': resize(width + keyboardStep); break
      case 'Home': resize(minWidth); break
      case 'End': resize(maxWidth); break
      default: return
    }
    event.preventDefault()
  }

  return (
    <div className="workspace-divider" role="separator" aria-orientation="vertical" aria-label={label}
      aria-controls={controls} aria-valuemin={minWidth} aria-valuemax={maxWidth} aria-valuenow={width}
      tabIndex={0} title={label} onKeyDown={navigate} onPointerDown={start} onPointerMove={move}
      onLostPointerCapture={event => {
        if (drag.current?.pointerId === event.pointerId) drag.current = null
      }} />
  )
}
