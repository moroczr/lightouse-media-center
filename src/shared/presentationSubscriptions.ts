import { useEffect, useState } from 'react'
import { getKioskHistory, getStage, listenKioskHistory, listenStage, listenKioskBackground, loadKioskBackground } from './bridge'
import { emptyStage, type BackgroundImage, type KioskHistoryEntry, type Stage } from './model'

function useSubscribedValue<T>(
  initial: T, listen: (receive: (value: T) => void) => Promise<() => void>, load: () => Promise<T>,
) {
  const [state, setState] = useState({ value: initial, error: '', ready: false })

  useEffect(() => {
    let active = true
    let receivedEvent = false
    let unlisten: (() => void) | undefined
    let retry: number | undefined
    let delay = 250

    async function disconnect(listener?: () => void) {
      try {
        await listener?.()
      } catch (reason) {
        console.error('Could not remove presentation listener.', reason)
      }
    }

    async function connect() {
      try {
        if (!unlisten) {
          const listener = await listen(value => {
            if (!active) return
            receivedEvent = true
            window.clearTimeout(retry)
            setState({ value, error: '', ready: true })
          })
          if (!active) {
            await disconnect(listener)
            return
          }
          unlisten = listener
        }
        if (receivedEvent) return
        const value = await load()
        if (active && !receivedEvent) setState({ value, error: '', ready: true })
      } catch (reason) {
        if (!active || (unlisten && receivedEvent)) return
        const error = reason instanceof Error ? reason.message : String(reason)
        setState(current => ({ ...current, error }))
        retry = window.setTimeout(() => void connect(), delay)
        delay = Math.min(delay * 2, 5000)
      }
    }

    void connect()
    return () => {
      active = false
      window.clearTimeout(retry)
      void disconnect(unlisten)
    }
  }, [listen, load])

  return state
}

export function useStage(initial: Stage = emptyStage) {
  const { value: stage, error, ready } = useSubscribedValue(initial, listenStage, getStage)
  return { stage, error, ready }
}

export function useKioskBackground() {
  const { value: background, error } = useSubscribedValue<BackgroundImage | null>(null, listenKioskBackground, loadKioskBackground)
  return { background, error }
}

export function useKioskHistory() {
  return useSubscribedValue<KioskHistoryEntry[]>([], listenKioskHistory, getKioskHistory)
}
