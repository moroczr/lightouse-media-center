// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import Kiosk from '../src/kiosk/Kiosk'
import { Audience } from '../src/shared/Audience'
import { Preview } from '../src/studio/Preview'
import * as bridge from '../src/shared/bridge'
import { LanguageProvider } from '../src/shared/i18n'
import { builtInSlideDefaults, emptyStage, type AudienceTextCue, type BackgroundImage, type Stage } from '../src/shared/model'
import { SlideThemesProvider } from '../src/shared/SlideThemes'
import Studio from '../src/studio/Studio'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function slide(text: string): AudienceTextCue {
  return { id: text, kind: 'text', title: text, text, theme: builtInSlideDefaults.text }
}

let root: Root
let container: HTMLDivElement

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: Promise.resolve() } })
  vi.spyOn(bridge, 'loadProject').mockResolvedValue({
    version: 1, playlists: [{ id: 'service', kind: 'playlist', title: 'Service', children: [] }],
    sources: [], slideLibraries: [], textLibrary: [], displayId: null,
  })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

async function render(children: ReactNode) {
  await act(async () => root.render(
    <LanguageProvider><SlideThemesProvider>{children}</SlideThemesProvider></LanguageProvider>,
  ))
}

function expectBothOutputs(text: string) {
  expect(container.querySelector('.preview-panel--live .slide-text')?.textContent).toBe(text)
  expect(container.querySelector('.audience--output .slide-text')?.textContent).toBe(text)
}

it('records each cue at its latest showing, filters history, and replays the chosen cue', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
  const first = { id: 'media-pick-1', title: 'Welcome', kind: 'image', url: '/welcome.jpg' } as const
  const verse = {
    ...slide('John 1:1'), kind: 'scripture', caption: 'John 1:1', text: 'In the beginning was the Word',
    reference: { translation: 'kjv', book: 'John', chapter: 1, verse: 1 },
  } as const
  await render(<Studio />)
  await act(async () => { await bridge.present(first) })
  expect(await bridge.getKioskHistory()).toEqual([])

  await render(<><Studio /><Kiosk /></>)
  const loadImage = () => act(async () => {
    container.querySelector('.audience--output .audience-image')!.dispatchEvent(new Event('load'))
  })
  await loadImage()
  await act(async () => { container.querySelector<HTMLButtonElement>('#workspace-tab-history')!.click() })
  const panel = container.querySelector<HTMLElement>('#workspace-panel-history')!
  const shown = () => Array.from(panel.querySelectorAll('li'), row => [
    row.querySelector('strong')?.textContent,
    row.querySelector('time')?.dateTime,
  ])
  expect(shown()).toEqual([['Welcome', new Date(1000).toISOString()]])

  now.mockReturnValue(2000)
  await act(async () => { await bridge.setBlackout(true); await bridge.present(slide('Announcement')) })
  expect(shown()).toEqual([['Welcome', new Date(1000).toISOString()]])
  now.mockReturnValue(3000)
  await act(async () => { await bridge.setBlackout(false) })
  expect(shown()).toEqual([
    ['Announcement', new Date(3000).toISOString()],
    ['Welcome', new Date(1000).toISOString()],
  ])

  now.mockReturnValue(4000)
  await act(async () => { await bridge.present({ ...first, id: 'media-pick-2' }) })
  await loadImage()
  now.mockReturnValue(5000)
  await act(async () => { await bridge.controlPlayback((await bridge.getStage()).revision, { kind: 'volume', volume: 0.5 }) })
  expect(shown()).toEqual([
    ['Welcome', new Date(4000).toISOString()],
    ['Announcement', new Date(3000).toISOString()],
  ])
  now.mockReturnValue(6000)
  await act(async () => { await bridge.present(verse) })
  now.mockReturnValue(7000)
  await act(async () => { await bridge.present(slide('Announcement')) })
  now.mockReturnValue(8000)
  await act(async () => { await bridge.present({ ...verse, id: 'second-scripture-lookup' }) })
  expect(shown()).toEqual([
    ['John 1:1', new Date(8000).toISOString()],
    ['Announcement', new Date(7000).toISOString()],
    ['Welcome', new Date(4000).toISOString()],
  ])

  const search = panel.querySelector<HTMLInputElement>('input[aria-label="Search Kiosk history"]')!
  expect(document.activeElement).toBe(search)
  async function filter(value: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, value)
      search.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  await filter('missing')
  expect(panel.querySelector('[role="status"]')?.textContent).toBe('No matches found.')
  for (const [query, title, time] of [
    ['image', 'Welcome', 9000],
    [' announcement ', 'Announcement', 10000],
    ['BEGINNING was the Word', 'John 1:1', 11000],
  ] as const) {
    now.mockReturnValue(time)
    await filter(query)
    expect(shown().map(([title]) => title)).toEqual([title])
    const row = panel.querySelector<HTMLButtonElement>('[data-result-button]')!
    const revision = (await bridge.getStage()).revision
    await act(async () => row.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })))
    expect((await bridge.getStage()).revision).toBe(revision)
    await act(async () => {
      row.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }))
      row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, detail: 2 }))
    })
    expect((await bridge.getStage()).cue?.title).toBe(title)
    expect((await bridge.getStage()).revision).toBe(revision + 1)
    if (query === 'image') await loadImage()
    expect(shown()).toEqual([[title, new Date(time).toISOString()]])
  }
  await act(async () => { await bridge.present(null) })
})

it.each(['audio', 'video'] as const)('starts %s playback again from the beginning from Kiosk history', async kind => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  const cue = { id: kind, title: `Recorded ${kind}`, kind, url: `/${kind}.media` }
  await render(<><Studio /><Kiosk /></>)
  await act(async () => { await bridge.present(cue) })
  await act(async () => {
    container.querySelector(`.audience--output ${kind}`)!.dispatchEvent(new Event('playing'))
  })
  await act(async () => {
    const { revision } = await bridge.getStage()
    await bridge.controlPlayback(revision, { kind: 'stop' })
    container.querySelector<HTMLButtonElement>('#workspace-tab-history')!.click()
  })
  expect((await bridge.getStage()).playing).toBe(false)
  const replay = container.querySelector<HTMLButtonElement>(`#workspace-panel-history [aria-label="Send ${cue.title} to Kiosk"]`)!
  await act(async () => replay.click())
  expect(await bridge.getStage()).toMatchObject({ cue, playing: true, position: 0 })
  await act(async () => { await bridge.present(null) })
})

it.each(['resolves', 'rejects'])('keeps the live stage in both windows when a late snapshot %s', async outcome => {
  const snapshot = deferred<Stage>()
  const load = vi.spyOn(bridge, 'getStage').mockReturnValue(snapshot.promise)
  await render(<><Studio /><Kiosk /></>)
  expect(load).toHaveBeenCalledTimes(2)

  await act(async () => { await bridge.present(slide('First cue')) })
  expectBothOutputs('First cue')
  await act(async () => { await bridge.present(slide('Latest cue')) })
  expectBothOutputs('Latest cue')

  await act(async () => {
    if (outcome === 'resolves') snapshot.resolve({ ...emptyStage, cue: slide('Old cue') })
    else snapshot.reject(new Error('Snapshot unavailable'))
  })
  expectBothOutputs('Latest cue')
  expect(container.querySelector('.problem')).toBeNull()
})

it('previews an opened image and sends it to both live screens as a still cue', async () => {
  const url = 'blob:http://localhost/welcome'
  vi.stubGlobal('URL', class extends URL { static createObjectURL = () => url })
  await render(<><Studio /><Kiosk /></>)
  await act(async () => container.querySelector<HTMLButtonElement>('#workspace-tab-media')!.click())
  const panel = container.querySelector('#workspace-panel-media')!
  const button = (label: string) => Array.from(panel.querySelectorAll('button')).find(el =>
    (el.getAttribute('aria-label') ?? el.textContent?.trim()) === label)!
  await act(async () => button('Images').click())
  await act(async () => button('Open file').click())
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!
  expect(input.accept.split(',')).toEqual(expect.arrayContaining(['.png', '.jpg', '.jpeg', '.webp']))
  Object.defineProperty(input, 'files', { value: [new File(['image'], 'Welcome.JPG', { type: 'image/jpeg' })] })
  await act(async () => input.dispatchEvent(new Event('change')))
  expect(container.querySelector('.preview-panel--next img[alt="Welcome"]')?.getAttribute('src')).toBe(url)
  const send = panel.querySelector<HTMLButtonElement>('.result-send')!
  await act(async () => send.click())
  for (const screen of ['.preview-panel--live', '.audience--output']) {
    expect(container.querySelector(`${screen} img[alt="Welcome"]`)?.getAttribute('src')).toBe(url)
  }
  expect((await bridge.getStage()).playing).toBe(false)
  expect(container.querySelector('.media-playback')).toBeNull()
  await act(async () => { await bridge.setBlackout(true) })
  expect(container.querySelector('.audience--output .slide-blackout')).toBeTruthy()
  await act(async () => { await bridge.setBlackout(false) })
})

it('mirrors live video as small frames and stops capturing when the mirror is hidden or blacked out', async () => {
  class MirrorChannel {
    static peers = new Set<MirrorChannel>()
    onmessage?: (event: { data: unknown }) => void

    constructor(private name: string) { MirrorChannel.peers.add(this) }
    postMessage(data: unknown) {
      for (const peer of MirrorChannel.peers) {
        if (peer !== this && peer.name === this.name) peer.onmessage?.({ data })
      }
    }
    close() { MirrorChannel.peers.delete(this) }
  }

  vi.stubGlobal('BroadcastChannel', MirrorChannel)
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  try {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
    vi.spyOn(bridge, 'isKioskOpen').mockResolvedValue(true)
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
    const drawImage = vi.fn()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob')
      .mockImplementation(callback => callback(new Blob(['frame'], { type: 'image/jpeg' })))
    let frames = 0
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = () => `blob:http://localhost/${++frames}`
      static revokeObjectURL = revokeObjectURL
    })
    const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
    const live = () => container.querySelector('.preview-panel--live')!
    const frame = () => live().querySelector('img[alt="4K clip"]')
    await render(<><Studio /><Kiosk /></>)
    await act(async () => {
      await bridge.present({ id: 'clip', kind: 'video', title: '4K clip', url: 'blob:http://localhost/clip' })
    })

    expect(live().querySelector('video')).toBeNull()
    const video = container.querySelector<HTMLVideoElement>('.audience--output video')!
    expect(video).toBeTruthy()
    Object.defineProperties(video, {
      videoWidth: { value: 3840 }, videoHeight: { value: 2160 }, readyState: { value: 2 },
    })
    video.currentTime = 1
    await tick(32)
    expect(drawImage).not.toHaveBeenCalled()
    await tick(2)
    expect(drawImage).toHaveBeenLastCalledWith(video, 0, 0, 320, 180)
    expect(frame()?.getAttribute('src')).toBe('blob:http://localhost/1')
    await tick(500)
    expect(drawImage).toHaveBeenCalledOnce()

    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Pause media"]')!.click())
    expect((await bridge.getStage()).playing).toBe(false)
    hidden.mockReturnValue(true)
    await act(async () => document.dispatchEvent(new Event('visibilitychange')))
    video.currentTime = 3
    await tick(500)
    expect(drawImage).toHaveBeenCalledOnce()

    hidden.mockReturnValue(false)
    await act(async () => document.dispatchEvent(new Event('visibilitychange')))
    expect(frame()?.getAttribute('src')).toBe('blob:http://localhost/2')
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:http://localhost/1')
    await act(async () => { await bridge.setBlackout(true) })
    await tick(500)
    expect(frame()).toBeNull()
    expect(drawImage).toHaveBeenCalledTimes(2)
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:http://localhost/2')
    expect(container.querySelector('.audience--output video')).toBe(video)
    await act(async () => { await bridge.present(null); await bridge.setBlackout(false) })
  } finally {
    await act(async () => root.render(null))
    vi.useRealTimers()
  }
})

it('opens the action panel with Ctrl+Shift+P and runs a browser action', async () => {
  HTMLDialogElement.prototype.showModal ??= function () { this.open = true }
  HTMLDialogElement.prototype.close ??= function () { this.open = false }
  await render(<Studio />)
  const open = () => act(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', ctrlKey: true, shiftKey: true }))
  })
  await open()
  const option = (name: string) => Array.from(container.querySelectorAll<HTMLButtonElement>('.action-panel [role="option"]'))
    .find(row => row.querySelector('span')?.textContent === name)!
  expect(option('Go live').textContent).toContain('Ctrl+Enter')
  expect(option('Media').textContent).toContain('Ctrl+M')
  expect(option('Cue List').textContent).toContain('Alt+1')
  expect(option('Media').textContent).toContain('Alt+2')
  expect(option('Bible lookup').textContent).toContain('Alt+3')
  expect(option('Slides').textContent).toContain('Alt+4')
  await act(async () => option('Media').click())
  expect(container.querySelector('#workspace-panel-media')?.hasAttribute('hidden')).toBe(false)
  await open()
  await act(async () => option('Tile view').click())
  expect(container.querySelector('#workspace-panel-media [aria-label="Tile view"]')?.getAttribute('aria-pressed')).toBe('true')
})

it('sends the selected cue to Kiosk with Ctrl+Enter and queues the next cue only once', async () => {
  vi.mocked(bridge.loadProject).mockResolvedValue({
    version: 1, displayId: null, sources: [], textLibrary: [], slideLibraries: [],
    playlists: [{ id: 'list', kind: 'playlist', title: 'Service', children: [
      { id: 'slides', kind: 'text', title: 'Slides', entries: [
        { id: 'one', text: 'First' }, { id: 'two', text: 'Second' }, { id: 'three', text: 'Third' },
      ] },
    ] }],
  })
  await render(<><Studio /><Kiosk /></>)
  await act(async () => container.querySelector<HTMLButtonElement>('.playlist-link')!.click())
  await act(async () => container.querySelector<HTMLButtonElement>('.cue-select')!.click())
  const second = container.querySelector<HTMLButtonElement>('[data-cue-order-item="two"] .cue-select')!
  await act(async () => { second.focus(); second.click() })
  const press = async (repeat: boolean) => {
    const event = new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, repeat, bubbles: true, cancelable: true })
    await act(async () => { second.dispatchEvent(event) })
    expect(event.defaultPrevented).toBe(true)
  }
  await press(false)
  await press(true)
  expectBothOutputs('Second')
  expect(container.querySelector('.preview-panel--next .slide-text')?.textContent).toBe('Third')
})

it('auto plays the cue list after media finishes and cancels the still timer when unchecked', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  const kiosk = new BroadcastChannel('lighthouse-stage')
  try {
    vi.spyOn(bridge, 'isKioskOpen').mockResolvedValue(true)
    vi.spyOn(bridge, 'loadProject').mockResolvedValue({
      version: 1, displayId: null, sources: [], textLibrary: [], slideLibraries: [],
      playlists: [{ id: 'list', kind: 'playlist', title: 'Service', children: [
        { id: 'song', kind: 'audio', title: 'Song', path: '/song.mp3' },
        { id: 'group', kind: 'playlist', title: 'Images', children: [
          { id: 'welcome', kind: 'image', title: 'Welcome', path: '/welcome.jpg' },
          { id: 'closing', kind: 'image', title: 'Closing', path: '/closing.jpg' },
        ] },
      ] }],
    })
    vi.spyOn(bridge, 'resolveCue').mockImplementation(async cue => {
      if (!('path' in cue)) throw new Error('Expected media')
      return { id: cue.id, title: cue.title, kind: cue.kind, url: cue.path }
    })
    const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
    await render(<Studio />)
    const panel = container.querySelector('#workspace-panel-cues')!
    const checkbox = panel.querySelector<HTMLInputElement>('input[type=checkbox]')!
    expect(checkbox.checked).toBe(false)
    await act(async () => container.querySelector<HTMLButtonElement>('.playlist-link')!.click())
    await act(async () => checkbox.click())
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Go live"]')!.click())
    const song = await bridge.getStage()
    expect(song.cue?.id).toBe('song')
    await act(async () => { await bridge.controlPlayback(song.revision, { kind: 'pause' }) })
    await tick(6000)
    expect((await bridge.getStage()).revision).toBe(song.revision)
    const playing = await act(async () => bridge.controlPlayback(song.revision, { kind: 'play' }))
    await act(async () => {
      const reported = new Promise<void>(resolve => window.addEventListener('lighthouse-stage', () => resolve(), { once: true }))
      kiosk.postMessage({ type: 'report', revision: playing.revision, playbackRevision: playing.playbackRevision,
        report: { position: 9, duration: 9, ended: true, error: null } })
      await reported
    })
    await tick(1999)
    expect((await bridge.getStage()).cue?.id).toBe('song')
    await tick(1)
    expect((await bridge.getStage()).cue?.id).toBe('welcome')
    await tick(6000)
    await act(async () => checkbox.click())
    await tick(6000)
    expect((await bridge.getStage()).cue?.id).toBe('welcome')
    await act(async () => checkbox.click())
    await tick(6999)
    expect((await bridge.getStage()).cue?.id).toBe('welcome')
    await tick(1)
    expect((await bridge.getStage()).cue?.id).toBe('closing')
    await tick(8000)
    expect((await bridge.getStage()).cue?.id).toBe('closing')
  } finally {
    kiosk.close()
    vi.useRealTimers()
  }
})

it('shows a rejected initial load in Studio and recovers in both windows on the next event', async () => {
  vi.spyOn(bridge, 'getStage').mockRejectedValue(new Error('Stage unavailable'))
  await render(<><Studio /><Kiosk /></>)
  expect(container.querySelector('.problem[role="alert"]')?.textContent).toContain('Could not sync live output: Stage unavailable')
  expect(container.querySelector('.audience--output')?.textContent).toBe('')

  await act(async () => { await bridge.present(slide('Recovered cue')) })
  expectBothOutputs('Recovered cue')
  expect(container.querySelector('.problem')).toBeNull()
})

it('reports listener registration failure without starting a snapshot', async () => {
  vi.spyOn(bridge, 'listenStage').mockRejectedValue(new Error('Listener unavailable'))
  const load = vi.spyOn(bridge, 'getStage')
  await render(<Studio />)
  expect(load).not.toHaveBeenCalled()
  expect(container.querySelector('.problem[role="alert"]')?.textContent).toContain('Listener unavailable')
})

it('releases late registrations once and only loads snapshots for the mounted Kiosk', async () => {
  const stageRegistration = deferred<() => void>()
  const backgroundRegistration = deferred<() => void>()
  const releaseStage = vi.fn()
  const releaseBackground = vi.fn()
  const stages = vi.spyOn(bridge, 'listenStage').mockReturnValueOnce(stageRegistration.promise)
  vi.spyOn(bridge, 'listenKioskBackground').mockReturnValueOnce(backgroundRegistration.promise)
  const loadStage = vi.spyOn(bridge, 'getStage').mockResolvedValue({ ...emptyStage, cue: slide('Current snapshot') })
  const loadBackground = vi.spyOn(bridge, 'loadKioskBackground').mockResolvedValue(null)

  await render(<Kiosk />)
  expect(loadStage).not.toHaveBeenCalled()
  expect(loadBackground).not.toHaveBeenCalled()
  await render(null)
  await render(<Kiosk />)
  await act(async () => {
    stageRegistration.resolve(releaseStage)
    backgroundRegistration.resolve(releaseBackground)
    stages.mock.calls[0][0]({ ...emptyStage, cue: slide('Obsolete listener') })
  })
  expect(releaseStage).toHaveBeenCalledTimes(1)
  expect(releaseBackground).toHaveBeenCalledTimes(1)
  expect(loadStage).toHaveBeenCalledTimes(1)
  expect(loadBackground).toHaveBeenCalledTimes(1)
  expect(container.querySelector('.audience--output .slide-text')?.textContent).toBe('Current snapshot')
})

it('keeps a background removal received while the saved image is loading', async () => {
  const snapshot = deferred<BackgroundImage | null>()
  vi.spyOn(bridge, 'getStage').mockResolvedValue(emptyStage)
  const load = vi.spyOn(bridge, 'loadKioskBackground').mockReturnValue(snapshot.promise)
  await render(<Kiosk />)
  expect(load).toHaveBeenCalledTimes(1)
  await act(async () => { await bridge.saveKioskBackground(null) })
  await act(async () => snapshot.resolve({ name: 'Old image', url: '/old.png' }))
  expect(container.querySelector('.audience-background')).toBeNull()
})

it('shows the audio background and equalizer in Studio and Kiosk while keeping playback in Kiosk', async () => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  const cue = { id: 'song', kind: 'audio', title: 'Song', url: '/song.mp3' } as const
  const show = (stage: Stage, background?: string) => render(<>
    <Preview stage={stage} next={cue} standby={null} background={background} nextError="" kiosk busy={false}
      dropTarget={null} browserDrag={false} onBlackout={vi.fn()} onNavigateVerse={vi.fn()} onPlayback={vi.fn()} />
    <Audience stage={stage} cue={cue} background={background} output />
  </>)
  const stage = { ...emptyStage, cue, playing: true }
  await show(stage, '/first.jpg')
  const outputs = ['.preview-panel--live', '.preview-panel--next', '.audience--output']
  for (const selector of outputs) {
    expect(container.querySelector(selector + ' .audience-background')?.getAttribute('src')).toBe('/first.jpg')
    expect(container.querySelector(selector + ' .audio-equalizer')?.getAttribute('data-playing'))
      .toBe(String(selector !== '.preview-panel--next'))
  }
  const audio = container.querySelector('.audience--output audio')
  expect(audio).toBeTruthy()
  expect(container.querySelectorAll('audio')).toHaveLength(1)

  await show({ ...stage, playing: false }, '/second.jpg')
  expect(container.querySelector('.audio-equalizer[data-playing="true"]')).toBeNull()
  await show({ ...stage, blackout: true }, '/second.jpg')
  for (const selector of ['.preview-panel--live', '.audience--output']) {
    expect(container.querySelector(selector + ' .audio-equalizer')).toBeNull()
    expect(container.querySelector(selector + ' .slide-blackout img')?.getAttribute('src')).toBe('/second.jpg')
  }
  expect(container.querySelector('audio')).toBe(audio)
  await show(stage)
  expect(container.querySelector('.audience-background')).toBeNull()
  expect(container.querySelector('.audience--output .audio-equalizer[data-playing="true"]')).toBeTruthy()
})

it('restores the last Fade setting in a fresh browser session', async () => {
  vi.stubGlobal('BroadcastChannel', class { postMessage() {} })
  vi.resetModules()
  let session = await import('../src/shared/bridge')
  for (const enabled of [true, false]) {
    await session.controlPlayback(0, { kind: 'fade', enabled })
    vi.resetModules()
    session = await import('../src/shared/bridge')
    expect(await session.getStage()).toMatchObject({ fade: enabled, cue: null, playing: false })
  }
})

it.each(['video', 'audio'] as const)('keeps the selected timeline position while a playing %s seeks', async kind => {
  const command = deferred<Stage>()
  const onPlayback = vi.fn(() => command.promise)
  vi.spyOn(HTMLMediaElement.prototype, 'readyState', 'get').mockReturnValue(4)
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  const initial: Stage = {
    ...emptyStage, revision: 1, duration: 60, position: 7, playing: true,
    cue: { id: 'media', kind, title: 'Media cue', url: '/media' },
  }
  const show = (stage: Stage) => render(<>
    <Preview stage={stage} standby={null} next={null} nextError="" kiosk busy={false}
      dropTarget={null} browserDrag={false} onBlackout={vi.fn()} onNavigateVerse={vi.fn()} onPlayback={onPlayback} />
    <Audience cue={stage.cue} stage={stage} output />
  </>)
  await show(initial)
  const timeline = container.querySelector<HTMLInputElement>('.media-timeline')!
  const media = container.querySelector<HTMLMediaElement>(`.audience--output ${kind}`)!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(timeline, '44')
    timeline.dispatchEvent(new Event('input', { bubbles: true }))
    timeline.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(onPlayback).toHaveBeenCalledExactlyOnceWith({ kind: 'seek', position: 44 })
  expect(timeline.valueAsNumber).toBe(44)

  await show({ ...initial, position: 8 })
  expect(timeline.valueAsNumber).toBe(44)

  const sought = { ...initial, position: 44, playbackRevision: 1, seek: { position: 44, revision: 1 } }
  await act(async () => command.resolve(sought))
  expect(timeline.valueAsNumber).toBe(44)

  await show(sought)
  expect(media.currentTime).toBe(44)
  expect(container.querySelector<HTMLButtonElement>('[aria-label="Pause media"]')?.disabled).toBe(false)
  await show({ ...sought, position: 45 })
  expect(timeline.valueAsNumber).toBe(45)
})

it('fades Kiosk audio for mute and transport while preserving the selected volume', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] })
  const playing = new WeakSet<HTMLMediaElement>()
  vi.spyOn(HTMLMediaElement.prototype, 'paused', 'get').mockImplementation(function (this: HTMLMediaElement) {
    return !playing.has(this)
  })
  vi.spyOn(HTMLMediaElement.prototype, 'readyState', 'get').mockReturnValue(4)
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function (this: HTMLMediaElement) {
    playing.add(this)
  })
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
    playing.delete(this)
  })
  const click = async (label: string) => {
    const button = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!
    expect(button.disabled).toBe(false)
    await act(async () => button.click())
  }
  const tick = async (ms: number) => { await act(async () => vi.advanceTimersByTime(ms)) }

  try {
    await bridge.controlPlayback(0, { kind: 'volume', volume: 0.6 })
    await bridge.present({ id: 'song', kind: 'audio', title: 'Song', url: '/song.mp3' })
    await render(<><Studio /><Kiosk /></>)
    const audio = container.querySelector('audio')!
    const fade = container.querySelector<HTMLInputElement>('.media-fade input')!
    const slider = container.querySelector<HTMLInputElement>('input[aria-label="Kiosk volume"]')!
    expect(audio.volume).toBe(0.6)
    expect(fade.checked).toBe(false)

    await click('Mute Kiosk audio')
    expect(audio.muted).toBe(true)
    await click('Mute Kiosk audio')
    expect(audio.muted).toBe(false)
    await act(async () => fade.click())
    expect((await bridge.getStage()).fade).toBe(true)

    await click('Mute Kiosk audio')
    expect(audio.volume).toBe(0.6)
    await tick(500)
    expect(audio.volume).toBeCloseTo(0.3)
    expect(audio.muted).toBe(false)
    const volumeDuringMute = audio.volume
    await click('Mute Kiosk audio')
    expect(audio.volume).toBe(volumeDuringMute)
    await tick(1000)
    expect(audio.volume).toBe(0.6)

    await click('Mute Kiosk audio')
    await tick(1000)
    expect(audio.volume).toBe(0)
    expect(audio.muted).toBe(true)
    expect(slider.value).toBe('60')
    await click('Mute Kiosk audio')
    await tick(500)
    expect(audio.volume).toBeCloseTo(0.3)
    await tick(500)
    expect(audio.volume).toBe(0.6)

    audio.currentTime = 12
    await click('Pause media')
    await tick(500)
    expect(audio.paused).toBe(false)
    expect(audio.volume).toBeCloseTo(0.3)
    await tick(500)
    expect(audio.paused).toBe(true)
    expect(audio.currentTime).toBe(12)

    await click('Play media')
    expect(audio.paused).toBe(false)
    expect(audio.volume).toBe(0)
    await tick(1000)
    expect(audio.volume).toBe(0.6)

    await click('Stop media')
    await tick(500)
    expect(audio.paused).toBe(false)
    expect(audio.currentTime).toBe(12)
    await tick(500)
    expect(audio.paused).toBe(true)
    expect(audio.currentTime).toBe(0)
    expect(audio.volume).toBe(0)

    await act(async () => { await bridge.present(null) })
    expect((await bridge.getStage()).fade).toBe(true)
    expect(slider.value).toBe('60')
  } finally {
    await act(async () => {
      await bridge.present(null)
      await bridge.controlPlayback(0, { kind: 'fade', enabled: false })
      await bridge.controlPlayback(0, { kind: 'mute', muted: false })
      await bridge.controlPlayback(0, { kind: 'volume', volume: 1 })
    })
    vi.useRealTimers()
  }
})

it('retries Kiosk stage registration and acknowledges the staged cue', async () => {
  await bridge.present(slide('Ready after retry'))
  const listen = bridge.listenStage
  const subscription = vi.spyOn(bridge, 'listenStage')
    .mockRejectedValueOnce(new Error('Transient subscription failure'))
    .mockImplementation(listen)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await render(<Kiosk />)
    expect(container.querySelector('.audience--output .slide-text')).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(250) })
    expect(container.querySelector('.audience--output .slide-text')?.textContent).toBe('Ready after retry')
    const stage = await bridge.getStage()
    expect(stage.kioskRevision).toBe(stage.revision)
    expect(subscription).toHaveBeenCalledTimes(2)
  } finally {
    vi.useRealTimers()
    await act(async () => { await bridge.present(null) })
  }
})

it('reports a failed Kiosk image and records only a successful showing', async () => {
  const cue = { id: 'decode-test', title: 'Image test', kind: 'image', url: '/decode-test.jpg' } as const
  await render(<><Studio /><Kiosk /></>)
  const first = await act(async () => bridge.present(cue))
  const image = () => container.querySelector('.audience--output .audience-image')!
  await act(async () => { image().dispatchEvent(new Event('error')) })
  expect(container.querySelector('.problem')?.textContent).toContain('The image could not be displayed on Kiosk.')
  expect((await bridge.getKioskHistory()).some(entry => entry.cue.id === cue.id)).toBe(false)
  await act(async () => { await bridge.present(cue); await bridge.reportImageError(first.revision) })
  expect((await bridge.getStage()).error).toBeNull()
  await act(async () => { image().dispatchEvent(new Event('load')) })
  expect((await bridge.getKioskHistory()).some(entry => entry.cue.id === cue.id)).toBe(true)
  await act(async () => { await bridge.present(null) })
})

it('keeps the original autoplay deadline when the displayed text theme changes', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    let refresh = () => {}
    vi.spyOn(bridge, 'isKioskOpen').mockResolvedValue(true)
    vi.spyOn(bridge.slideSettings, 'listen').mockImplementation(async callback => {
      refresh = callback
      return () => {}
    })
    const loadThemes = vi.spyOn(bridge.slideSettings, 'load').mockResolvedValue({
      backgrounds: [], defaultThemes: builtInSlideDefaults,
    })
    vi.spyOn(bridge, 'loadProject').mockResolvedValue({
      version: 1, displayId: null, sources: [], textLibrary: [], slideLibraries: [],
      playlists: [{ id: 'list', kind: 'playlist', title: 'Service', children: [
        { id: 'set', kind: 'text', title: 'Set', entries: [{ id: 'one', text: 'One' }, { id: 'two', text: 'Two' }] },
      ] }],
    })
    await render(<Studio />)
    const click = (selector: string) => act(async () => container.querySelector<HTMLInputElement>(selector)!.click())
    await click('.playlist-link')
    await click('#workspace-panel-cues input[type=checkbox]')
    await click('button[aria-label="Go live"]')
    const first = await bridge.getStage()
    expect(first.cue?.id).toBe('one')
    await act(async () => { await vi.advanceTimersByTimeAsync(3500) })
    loadThemes.mockResolvedValue({ backgrounds: [], defaultThemes: { text: 'forest', scripture: 'violet' } })
    await act(async () => refresh())
    expect(await bridge.getStage()).toMatchObject({ revision: first.revision, cue: { theme: 'forest' } })
    await act(async () => { await vi.advanceTimersByTimeAsync(3500) })
    expect(await bridge.getStage()).toMatchObject({ revision: first.revision + 1, cue: { id: 'two', theme: 'forest' } })
  } finally {
    vi.useRealTimers()
    await act(async () => { await bridge.present(null) })
  }
})

it('merges history updates with a late snapshot and leaves hidden results unmounted', async () => {
  const snapshot = deferred<Awaited<ReturnType<typeof bridge.getKioskHistory>>>()
  vi.spyOn(bridge, 'getKioskHistory').mockReturnValue(snapshot.promise)
  let update!: Parameters<typeof bridge.listenKioskHistory>[0]
  vi.spyOn(bridge, 'listenKioskHistory').mockImplementation(async receive => {
    update = receive
    return () => {}
  })
  await render(<Studio />)
  const newest = { id: 'newest', cue: slide('New history item'), shownAt: 3000 }
  await act(async () => update([newest]))
  await act(async () => snapshot.resolve([
    { ...newest, shownAt: 1000 },
    { id: 'older', cue: slide('Previous history item'), shownAt: 2000 },
  ]))
  const panel = container.querySelector('#workspace-panel-history')!
  expect(panel.querySelectorAll('li')).toHaveLength(0)
  await act(async () => container.querySelector<HTMLButtonElement>('#workspace-tab-history')!.click())
  expect([...panel.querySelectorAll('li strong')].map(row => row.textContent))
    .toEqual(['New history item', 'Previous history item'])
})
