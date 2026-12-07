import { useEffect, useState, type RefObject } from 'react'
import { Video } from 'lucide-react'
import { useLanguage } from './i18n'

const channelName = 'lighthouse-live-video'
const frameInterval = 1000 / 30
const frameWidth = 320
const frameHeight = 180

type MirrorMessage =
  | { kind: 'request'; viewer: string; revision: number; cueId: string; lastTime?: number }
  | { kind: 'frame'; viewer: string; time: number; image: Blob }
  | { kind: 'unavailable'; viewer: string }

function openMirrorChannel() {
  if (typeof BroadcastChannel === 'undefined') return
  try {
    return new BroadcastChannel(channelName)
  } catch {
    // A mirror is optional, including when a webview blocks cross-window messaging.
  }
}

export function useLiveVideoSource(media: RefObject<HTMLMediaElement | null>, revision: number, cueId?: string) {
  useEffect(() => {
    const video = media.current
    if (cueId === undefined || !(video instanceof HTMLVideoElement)) return

    const channel = openMirrorChannel()
    if (!channel) return
    let canvas: HTMLCanvasElement | undefined
    let capturing = false
    let active = true
    let unavailable = false

    const reply = (message: MirrorMessage) => {
      if (active) channel.postMessage(message)
    }

    channel.onmessage = ({ data }: MessageEvent<MirrorMessage>) => {
      if (data?.kind !== 'request' || data.revision !== revision || data.cueId !== cueId) return
      const { viewer, lastTime } = data
      if (unavailable) {
        reply({ kind: 'unavailable', viewer })
        return
      }
      const time = video.currentTime
      const width = video.videoWidth
      const height = video.videoHeight
      if (capturing || video.seeking || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !width || !height || time === lastTime) return

      function captureFailed() {
        unavailable = true
        reply({ kind: 'unavailable', viewer })
      }

      try {
        canvas ??= document.createElement('canvas')
        const scale = Math.min(1, frameWidth / width, frameHeight / height)
        const scaledWidth = Math.max(1, Math.round(width * scale))
        const scaledHeight = Math.max(1, Math.round(height * scale))
        if (canvas.width !== scaledWidth) canvas.width = scaledWidth
        if (canvas.height !== scaledHeight) canvas.height = scaledHeight
        const context = canvas.getContext('2d', { alpha: false })
        if (!context) {
          captureFailed()
          return
        }
        capturing = true
        context.drawImage(video, 0, 0, canvas.width, canvas.height)
        canvas.toBlob(image => {
          capturing = false
          if (image) reply({ kind: 'frame', viewer, time, image })
          else captureFailed()
        }, 'image/jpeg', 0.65)
      } catch {
        captureFailed()
      }
    }

    return () => {
      active = false
      channel.close()
    }
  }, [media, revision, cueId])
}

export function LiveVideoMirror({ revision, cueId, title }: {
  revision: number; cueId: string; title: string
}) {
  const { t } = useLanguage()
  const [frame, setFrame] = useState<string>()
  const [unavailable, setUnavailable] = useState(false)

  useEffect(() => {
    if (unavailable) return
    const channel = openMirrorChannel()
    if (!channel) {
      setUnavailable(true)
      return
    }
    const viewer = crypto.randomUUID()
    let lastTime: number | undefined
    let objectUrl: string | undefined
    let timer: number | undefined

    const request = () => {
      const message: MirrorMessage = { kind: 'request', viewer, revision, cueId, lastTime }
      channel.postMessage(message)
    }

    function syncVisibility() {
      window.clearInterval(timer)
      if (document.hidden) return
      request()
      timer = window.setInterval(request, frameInterval)
    }

    channel.onmessage = ({ data }: MessageEvent<MirrorMessage>) => {
      if (!data || data.kind === 'request' || data.viewer !== viewer || document.hidden) return
      if (data.kind === 'unavailable') {
        setUnavailable(true)
        return
      }
      lastTime = data.time
      if (objectUrl) URL.revokeObjectURL(objectUrl)
      objectUrl = URL.createObjectURL(data.image)
      setFrame(objectUrl)
    }

    syncVisibility()
    document.addEventListener('visibilitychange', syncVisibility)
    return () => {
      document.removeEventListener('visibilitychange', syncVisibility)
      window.clearInterval(timer)
      channel.close()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [cueId, revision, unavailable])

  if (!unavailable && frame) return <img className="audience-image" src={frame} alt={title} />
  return (
    <div className="slide-empty" role="status">
      <Video size={24} /><span>{t(unavailable ? 'Preview unavailable' : 'Waiting for video…')}</span>
    </div>
  )
}
