// @vitest-environment jsdom
import { invoke } from '@tauri-apps/api/core'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { bible } from '../src/shared/bridge'
import type { VerseSearchRequest, VerseSearchResponse } from '../src/shared/verseSearchWorker'
import * as verseSearch from '../src/shared/verseSearch'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), isTauri: () => true }))

const load = vi.mocked(invoke)

function translation(text: string) {
  return {
    books: [{ id: 'GEN', name: 'Genesis', chapters: 1 }],
    verses: [['GEN', 1, 1, text]],
  }
}

function pendingTranslation() {
  let resolve!: (value: ReturnType<typeof translation>) => void
  const promise = new Promise<ReturnType<typeof translation>>(done => { resolve = done })
  return { promise, resolve }
}

class SearchWorker {
  static instances: SearchWorker[] = []
  static nextFailure: string | undefined
  static waitForIndex: Promise<void> | undefined
  queries: string[] = []
  onmessage?: (event: { data: VerseSearchResponse }) => void
  onerror?: (event: { message: string }) => void
  private search?: ReturnType<typeof verseSearch.createVerseSearch>
  private terminated = false

  constructor() {
    SearchWorker.instances.push(this)
  }

  postMessage(message: VerseSearchRequest) {
    if (message.kind === 'search') this.queries.push(message.query)
    queueMicrotask(async () => {
      if (message.kind === 'index') {
        await SearchWorker.waitForIndex
        if (this.terminated) return
        const error = SearchWorker.nextFailure
        SearchWorker.nextFailure = undefined
        if (error) this.onerror?.({ message: error })
        else {
          this.search = verseSearch.createVerseSearch(message.data.books, message.data.verses)
          this.onmessage?.({ data: { ready: true } })
        }
      } else if (!this.terminated) {
        this.onmessage?.({ data: { id: message.id, results: this.search!(message.query) } })
      }
    })
  }

  terminate = vi.fn(() => {
    this.terminated = true
    this.search = undefined
  })
}

beforeEach(() => {
  vi.restoreAllMocks()
  load.mockReset()
  vi.stubGlobal('Worker', SearchWorker)
  SearchWorker.instances = []
  SearchWorker.nextFailure = undefined
  SearchWorker.waitForIndex = undefined
})

afterEach(() => {
  bible.clearSearchCache()
  vi.unstubAllGlobals()
})

it('shares an index for concurrent searches and reloads a translation after switching away', async () => {
  const index = vi.spyOn(verseSearch, 'createVerseSearch')
  load.mockResolvedValue(translation('Let there be light'))
  const searches = await Promise.all([bible.search('a', 'light'), bible.search('a', 'let there')])
  expect(searches.map(results => results[0]?.text)).toEqual(['Let there be light', 'Let there be light'])
  expect(index).toHaveBeenCalledTimes(1)
  expect(load).toHaveBeenCalledTimes(1)

  bible.selectSearchTranslation('b')
  expect(SearchWorker.instances[0].terminate).toHaveBeenCalledOnce()
  await bible.search('a', 'light')
  await bible.search('b', 'light')
  await bible.search('a', 'light')
  expect(load.mock.calls).toEqual(['a', 'a', 'b', 'a'].map(translation => ['bible_search_data', { translation }]))
})

it('discards an aborted load and keeps the newer search cached when the old load finishes', async () => {
  const index = vi.spyOn(verseSearch, 'createVerseSearch')
  const old = pendingTranslation()
  const controller = new AbortController()
  load.mockReturnValueOnce(old.promise).mockResolvedValue(translation('New translation'))
  const stale = bible.search('a', 'old', controller.signal)
  bible.selectSearchTranslation('b')
  controller.abort()
  const current = await bible.search('b', 'new')
  old.resolve(translation('Old translation'))

  await expect(stale).resolves.toEqual([])
  await expect(bible.search('b', 'new')).resolves.toEqual(current)
  expect(index).toHaveBeenCalledTimes(1)
  expect(load).toHaveBeenCalledTimes(2)
})

it('finishes an overlapping search without replacing the current index', async () => {
  const old = pendingTranslation()
  load.mockReturnValueOnce(old.promise).mockResolvedValue(translation('New translation'))
  const previous = bible.search('a', 'old')
  const current = await bible.search('b', 'new')
  old.resolve(translation('Old translation'))

  expect((await previous)[0]?.text).toBe('Old translation')
  await expect(bible.search('b', 'new')).resolves.toEqual(current)
  expect(load).toHaveBeenCalledTimes(2)
  expect(SearchWorker.instances[1].terminate).toHaveBeenCalledOnce()
})

it('allows retrying a failed load and invalidates the index when the workspace changes', async () => {
  load.mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValueOnce(translation('Old translation'))
    .mockResolvedValueOnce(translation('New translation'))

  await expect(bible.search('a', 'old')).rejects.toThrow('Unavailable')
  expect((await bible.search('a', 'old'))[0]?.text).toBe('Old translation')
  bible.clearSearchCache()
  expect((await bible.search('a', 'new'))[0]?.text).toBe('New translation')
})

it('releases an abandoned load even if no other translation is selected', async () => {
  const index = vi.spyOn(verseSearch, 'createVerseSearch')
  const old = pendingTranslation()
  const controller = new AbortController()
  load.mockReturnValueOnce(old.promise).mockResolvedValue(translation('Fresh translation'))
  const stale = bible.search('a', 'old', controller.signal)
  controller.abort()
  old.resolve(translation('Old translation'))

  await expect(stale).resolves.toEqual([])
  expect(index).not.toHaveBeenCalled()
  expect((await bible.search('a', 'fresh'))[0]?.text).toBe('Fresh translation')
  expect(load).toHaveBeenCalledTimes(2)
})

it('rejects all waiting searches when the worker fails and replaces it on retry', async () => {
  load.mockResolvedValue(translation('Let there be light'))
  SearchWorker.nextFailure = 'Worker could not start'
  const first = bible.search('a', 'light')
  const second = bible.search('a', 'there')

  await expect(first).rejects.toThrow('Worker could not start')
  await expect(second).rejects.toThrow('Worker could not start')
  expect(SearchWorker.instances[0].terminate).toHaveBeenCalled()
  expect((await bible.search('a', 'light'))[0]?.text).toBe('Let there be light')
  expect(load).toHaveBeenCalledTimes(2)
})

it('drops a superseded query while the worker is indexing and reuses the index for the next query', async () => {
  let finishIndex!: () => void
  SearchWorker.waitForIndex = new Promise<void>(resolve => { finishIndex = resolve })
  load.mockResolvedValue(translation('Let there be light'))
  const controller = new AbortController()
  const previous = bible.search('a', 'there', controller.signal)
  await vi.waitFor(() => expect(SearchWorker.instances).toHaveLength(1))
  controller.abort()
  const next = bible.search('a', 'light')
  await expect(previous).resolves.toEqual([])
  finishIndex()

  expect((await next)[0]?.text).toBe('Let there be light')
  expect(SearchWorker.instances[0].queries).toEqual(['light'])
  expect(load).toHaveBeenCalledOnce()
})
