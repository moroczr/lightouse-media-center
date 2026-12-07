import type { Book } from './model'
import type { PassageVerse } from './scripture'
import type { BibleVerseRow } from './verseSearch'

export type BibleData = { books: Book[]; verses: BibleVerseRow[] }

export type VerseSearchRequest =
  | { kind: 'index'; data: BibleData }
  | { kind: 'search'; id: number; query: string }

export type VerseSearchResponse =
  | { ready: true }
  | { id: number; results: PassageVerse[] }
  | { error: string }

type WaitingSearch = {
  query: string
  resolve: (results: PassageVerse[]) => void
  reject: (error: unknown) => void
}

export function startVerseSearchWorker(data: BibleData, onFailure: () => void) {
  const worker = new Worker(new URL('./verseSearch.worker.ts', import.meta.url), { type: 'module' })
  const waiting = new Map<number, WaitingSearch>()
  let nextId = 0
  let ready = false
  let stopped = false

  function stop(reason: unknown) {
    if (stopped) return
    stopped = true
    worker.terminate()
    for (const request of waiting.values()) request.reject(reason)
  }

  function fail(reason: unknown) {
    stop(reason)
    onFailure()
  }

  worker.onmessage = ({ data }: MessageEvent<VerseSearchResponse>) => {
    if ('error' in data) {
      fail(new Error(data.error))
    } else if ('ready' in data) {
      ready = true
      for (const [id, request] of waiting) sendQuery(id, request.query)
    } else {
      waiting.get(data.id)?.resolve(data.results)
    }
  }
  worker.onerror = event => fail(new Error(event.message || 'Scripture search worker failed.'))
  worker.onmessageerror = () => fail(new Error('Could not read the scripture search response.'))

  function send(message: VerseSearchRequest) {
    worker.postMessage(message)
  }

  function sendQuery(id: number, query: string) {
    try {
      send({ kind: 'search', id, query })
    } catch (reason) {
      fail(reason)
    }
  }

  try {
    send({ kind: 'index', data })
  } catch (reason) {
    stop(reason)
    throw reason
  }

  return {
    search(query: string, signal?: AbortSignal): Promise<PassageVerse[]> {
      if (signal?.aborted) return Promise.resolve([])
      const id = ++nextId
      return new Promise((resolve, reject) => {
        function cleanup() {
          waiting.delete(id)
          signal?.removeEventListener('abort', cancel)
        }
        function cancel() {
          cleanup()
          resolve([])
        }

        signal?.addEventListener('abort', cancel, { once: true })
        waiting.set(id, {
          query,
          resolve(results) {
            cleanup()
            resolve(results)
          },
          reject(reason) {
            cleanup()
            reject(reason)
          },
        })
        if (ready) sendQuery(id, query)
      })
    },
    dispose() {
      stop(new Error('Scripture search worker was closed.'))
    },
  }
}
