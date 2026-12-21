import { useEffect, useRef } from 'react'
import { Audience } from '../shared/Audience'
import { closeKiosk, desktop, recordKioskCue } from '../shared/bridge'
import { useKioskBackground, useStage } from '../shared/presentationSubscriptions'

export default function Kiosk() {
  const { stage } = useStage()
  const { background } = useKioskBackground()
  const { cue, revision, blackout } = stage
  const shownRevision = useRef<number | null>(null)

  useEffect(() => {
    if (!cue || (blackout && cue.kind !== 'audio')) {
      shownRevision.current = null
      return
    }
    if (shownRevision.current === revision) return
    shownRevision.current = revision
    void recordKioskCue(cue).catch(reason => console.error('Could not record Kiosk history.', reason))
  }, [cue, revision, blackout])

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (desktop) void closeKiosk()
      else window.close()
    }
    window.addEventListener('keydown', keydown)
    return () => window.removeEventListener('keydown', keydown)
  }, [])

  const fullscreen = desktop && location.hash === '#kiosk'
  return (
    <div className={fullscreen ? 'kiosk--fullscreen' : undefined}>
      <Audience key={stage.revision} cue={stage.cue} stage={stage} background={background?.url} output />
    </div>
  )
}
