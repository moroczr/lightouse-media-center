/// <reference lib="webworker" />

import { createVerseSearch } from './verseSearch'
import type { VerseSearchRequest, VerseSearchResponse } from './verseSearchWorker'

const scope = self as unknown as DedicatedWorkerGlobalScope
let search: ReturnType<typeof createVerseSearch> | undefined

function reply(response: VerseSearchResponse) {
  scope.postMessage(response)
}

scope.onmessage = ({ data }: MessageEvent<VerseSearchRequest>) => {
  try {
    if (data.kind === 'index') {
      search = createVerseSearch(data.data.books, data.data.verses)
      reply({ ready: true })
    } else {
      if (!search) throw new Error('Scripture search index is unavailable.')
      reply({ id: data.id, results: search(data.query) })
    }
  } catch (reason) {
    reply({ error: reason instanceof Error ? reason.message : String(reason) })
  }
}
