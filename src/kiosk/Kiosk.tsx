import { useEffect, useRef, useState } from 'react'
import { Audience } from '../shared/Audience'
import { acknowledgeKioskStage, closeKiosk, desktop, recordKioskCue } from '../shared/bridge'
import { useKioskBackground, useStage } from '../shared/presentationSubscriptions'

export default function Kiosk() {
  const { stage, ready, error } = useStage()
  const { background } = useKioskBackground()
  const { cue, revision, blackout, error: cueError } = stage
  const [mediaRevision, setMediaRevision] = useState<number>()
  const shownRevision = useRef<number | null>(null)

  useEffect(() => {
    if (!ready || error) return
    let active = true
    let retry: number | undefined
    function acknowledge() {
      void acknowledgeKioskStage(revision).catch(() => {
        if (active) retry = window.setTimeout(acknowledge, 1000)
      })
    }
    acknowledge()
    return () => { active = false; window.clearTimeout(retry) }
  }, [ready, error, revision])

  useEffect(() => {
    if (!cue || (blackout && cue.kind !== 'audio')) {
      shownRevision.current = null
      return
    }
    if (cueError || ('url' in cue && mediaRevision !== revision) || shownRevision.current === revision) return
    shownRevision.current = revision
    void recordKioskCue(cue).catch(reason => console.error('Could not record Kiosk history.', reason))
  }, [cue, revision, blackout, mediaRevision, cueError])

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
      <Audience key={stage.revision} cue={stage.cue} stage={stage} background={background?.url} output onMediaReady={setMediaRevision} />
    </div>
  )
}
