// @vitest-environment jsdom
import { act, Profiler } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as bridge from '../src/shared/bridge'
import { readLanguage, translate, writeLanguage } from '../src/shared/messages'
import { LanguageProvider } from '../src/shared/i18n'
import { flatten, type Project, type SlideSettings } from '../src/shared/model'
import { SlideThemesProvider } from '../src/shared/SlideThemes'
import Studio from '../src/studio/Studio'

vi.hoisted(() => {
  Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' })
})

const saved: Project = {
  version: 1, displayId: null, slideLibraries: [], textLibrary: [],
  playlists: [{ id: 'service', kind: 'playlist', title: 'Saved service', children: [] }],
  sources: [
    { id: 'audio', name: 'Audio', path: '/audio' },
    { id: 'video', name: 'Video', path: '/video' },
  ],
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

let root: Root
let container: HTMLDivElement

beforeEach(async () => {
  // jsdom does not implement native dialog open/close methods.
  HTMLDialogElement.prototype.showModal ??= function () { this.open = true }
  HTMLDialogElement.prototype.close ??= function () { this.open = false }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await bridge.saveProject(saved)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

async function openStudio() {
  await act(async () => root.render(
    <LanguageProvider><SlideThemesProvider><Studio /></SlideThemesProvider></LanguageProvider>,
  ))
}

function button(label: string) {
  const element = Array.from(container.querySelectorAll('button')).find(item =>
    (item.getAttribute('aria-label') ?? item.textContent) === label)
  if (!element) throw new Error(`Missing button: ${label}`)
  return element
}

async function openDialog(label: string) {
  await act(async () => button(label).click())
}

async function editSearch(input: HTMLInputElement, value: string) {
  await act(async () => {
    // Use the native setter to simulate editing a React-controlled input.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

it('remembers the Kiosk display across restarts and a change in monitor layout', async () => {
  const studio = { id: 'Studio:0:0', name: 'Studio', width: 1440, height: 900, studio: true }
  const spare = { ...studio, id: 'Spare:1440:0', name: 'Spare', studio: false }
  const projector = { ...spare, id: 'Projector:3360:0', name: 'Projector' }
  const displays = vi.spyOn(bridge, 'displays').mockResolvedValue([studio, spare, projector])
  const selector = () => container.querySelector<HTMLSelectElement>('select[aria-label="Kiosk display"]')!
  await openStudio()
  expect(selector().value).toBe(spare.id)
  await act(async () => {
    selector().value = projector.id
    selector().dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect((await bridge.loadProject())?.displayId).toBe(projector.id)

  await act(async () => root.render(null))
  displays.mockResolvedValue([studio, spare])
  await openStudio()
  expect(selector().value).toBe(spare.id)
  expect((await bridge.loadProject())?.displayId).toBe(projector.id)

  await act(async () => root.render(null))
  const moved = { ...projector, id: 'Projector:-1920:0' }
  displays.mockResolvedValue([spare, moved, studio])
  const launch = vi.spyOn(bridge, 'openKiosk').mockResolvedValue(undefined)
  await openStudio()
  expect(selector().value).toBe(moved.id)
  expect(launch).not.toHaveBeenCalled()
  await act(async () => button('Launch Kiosk').click())
  expect(launch).toHaveBeenCalledWith(moved.id)
  expect((await bridge.loadProject())?.displayId).toBe(moved.id)
})

it('polls displays every five seconds without rendering Studio for unchanged results', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  try {
    const studio = { id: 'Studio:0:0', name: 'Studio', width: 1440, height: 900, studio: true }
    const projector = { id: 'Projector:1440:0', name: 'Projector', width: 1920, height: 1080, studio: false }
    let connected = [studio, projector]
    const displays = vi.spyOn(bridge, 'displays').mockImplementation(async () => connected.map(item => ({ ...item })))
    const kioskOpen = vi.spyOn(bridge, 'isKioskOpen').mockResolvedValue(false)
    const open = vi.spyOn(bridge, 'openKiosk').mockResolvedValue(undefined)
    const close = vi.spyOn(bridge, 'closeKiosk').mockResolvedValue(undefined)
    const onRender = vi.fn()
    const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
    const selector = () => container.querySelector<HTMLSelectElement>('select[aria-label="Kiosk display"]')!

    await act(async () => root.render(
      <LanguageProvider><SlideThemesProvider>
        <Profiler id="Studio" onRender={onRender}><Studio /></Profiler>
      </SlideThemesProvider></LanguageProvider>,
    ))
    expect(displays).toHaveBeenCalledOnce()
    expect(selector().value).toBe(projector.id)
    onRender.mockClear()

    await tick(4_999)
    expect(displays).toHaveBeenCalledOnce()
    expect(kioskOpen).toHaveBeenCalledOnce()
    await tick(1)
    expect(displays).toHaveBeenCalledTimes(2)
    expect(kioskOpen).toHaveBeenCalledTimes(2)
    expect(onRender).not.toHaveBeenCalled()

    connected = [studio, { ...projector, width: 1280, height: 720 }]
    await tick(5_000)
    expect(selector().title).toBe('1280 × 720')
    await act(async () => button('Launch Kiosk').click())
    expect(open).toHaveBeenCalledWith(projector.id)
    kioskOpen.mockResolvedValue(true)

    connected = [studio]
    await tick(5_000)
    expect(close).toHaveBeenCalledOnce()
    expect(button('Launch Kiosk')).toBeTruthy()
    expect(selector().value).toBe(studio.id)
    expect(container.textContent).toContain('Kiosk display disconnected.')
  } finally {
    await act(async () => root.render(null))
    vi.useRealTimers()
  }
})

it('keeps editor controls, shortcuts and autosave inactive until the saved workspace loads', async () => {
  const load = deferred<Project>()
  vi.spyOn(bridge, 'loadProject').mockReturnValueOnce(load.promise)
  const save = vi.spyOn(bridge, 'saveProject')
  await openStudio()
  expect(container.querySelector('[role="status"]')?.textContent).toBe('Loading workspace…')
  expect(container.querySelector('button, input, select, textarea')).toBeNull()
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', metaKey: true }))
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
  })
  expect(container.querySelector('dialog, [role="tablist"]')).toBeNull()
  expect(save).not.toHaveBeenCalled()

  await act(async () => load.resolve(saved))
  expect(button('Remove playlist Saved service')).toBeTruthy()
  expect(save).not.toHaveBeenCalled()
})

it('preserves stored data on load failure and opens it when Retry succeeds', async () => {
  const load = vi.spyOn(bridge, 'loadProject').mockRejectedValueOnce(new Error('Storage unavailable'))
  const save = vi.spyOn(bridge, 'saveProject')
  await openStudio()
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('Storage unavailable')
  expect(Array.from(container.querySelectorAll('button'), item => item.textContent)).toEqual(['Retry'])
  expect(save).not.toHaveBeenCalled()

  await act(async () => button('Retry').click())
  expect(load).toHaveBeenCalledTimes(2)
  expect(button('Remove playlist Saved service')).toBeTruthy()
  expect(save).not.toHaveBeenCalled()
})

it('opens an empty draft when no saved playlists remain', async () => {
  await openStudio()
  await openDialog('Remove playlist Saved service')
  await act(async () => button('Remove').click())
  expect((await bridge.loadProject())?.playlists).toEqual([])
  await act(async () => root.render(null))
  await openStudio()
  expect(button('Add cue').disabled).toBe(false)
  expect(container.querySelector('.playlist-link')).toBeNull()
})

it('confirms media source removal from the list and tile actions', async () => {
  const save = vi.spyOn(bridge, 'saveProject')
  await openStudio()
  await act(async () => button('Media').click())
  const panel = document.getElementById('workspace-panel-media')!
  const removeAudio = () => panel.querySelector<HTMLButtonElement>('[aria-label="Remove source Audio"]')
  const row = removeAudio()!.closest('li')!
  expect(row.querySelector('[data-result-button]')?.textContent).toContain('Audio')
  expect(row.lastElementChild?.contains(removeAudio())).toBe(true)
  expect(removeAudio()?.querySelector('svg.lucide-trash2')).toBeTruthy()

  await openDialog('Remove source Audio')
  const dialog = container.querySelector('dialog[open]')
  expect(dialog?.getAttribute('aria-label')).toBe('Remove from workspace')
  expect(dialog?.textContent).toContain('Remove “Audio”?')
  expect(save).not.toHaveBeenCalled()

  await act(async () => button('Cancel').click())
  expect(container.querySelector('dialog[open]')).toBeNull()
  expect(removeAudio()).toBeTruthy()
  expect(save).not.toHaveBeenCalled()

  await act(async () => row.querySelector<HTMLButtonElement>('[data-result-button]')!.click())
  expect(panel.querySelector('[aria-current="location"]')?.textContent).toBe('Audio')
  expect(panel.querySelector('.media-path [aria-haspopup="dialog"]')).toBeNull()
  expect(removeAudio()).toBeNull()

  await act(async () => button('Media sources').click())
  await act(async () => button('Tile view').click())
  expect(removeAudio()?.closest('.media-entries--tile')).toBeTruthy()
  await openDialog('Remove source Audio')
  await act(async () => button('Remove').click())

  expect(removeAudio()).toBeNull()
  expect((await bridge.loadProject())?.sources).toEqual([saved.sources[1]])
})

it('saves two rapid edits in order while the first write is pending', async () => {
  await openStudio()
  const firstWrite = deferred<void>()
  const write = bridge.saveProject
  const save = vi.spyOn(bridge, 'saveProject').mockImplementationOnce(async project => {
    await firstWrite.promise
    await write(project)
  })

  expect(container.querySelector('aside')?.textContent).not.toContain('Media sources')
  await act(async () => button('Media').click())
  const mediaPanel = document.getElementById('workspace-panel-media')!
  for (const source of saved.sources) {
    await openDialog(`Remove source ${source.name}`)
    await act(async () => button('Remove').click())
    expect(mediaPanel.querySelector('[aria-current="location"]')?.textContent).toBe('Media sources')
  }
  expect(mediaPanel.querySelector('[data-result-button]')).toBeNull()
  expect(save.mock.calls.map(([project]) => project.sources)).toEqual([[saved.sources[1]]])
  expect(await bridge.loadProject()).toEqual(saved)

  await act(async () => firstWrite.resolve())
  expect(save.mock.calls.map(([project]) => project.sources)).toEqual([[saved.sources[1]], []])
  expect(await bridge.loadProject()).toEqual({ ...saved, sources: [] })
})

async function press(target: EventTarget, key: string, modifiers: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...modifiers })
  await act(async () => { target.dispatchEvent(event) })
  return event.defaultPrevented
}

it.each([
  { label: 'Presentation workspace', opener: null },
  { label: 'Settings sections', opener: 'Settings' },
  { label: 'Cue sources', opener: 'Add cue' },
])('supports keyboard navigation and linked panels in $label', async ({ label, opener }) => {
  vi.spyOn(bridge.bible, 'settings').mockResolvedValue({
    defaultId: 'test', databases: [{ id: 'test', name: 'Test', enabled: true, fileName: null }],
  })
  vi.spyOn(bridge.bible, 'books').mockResolvedValue([{ id: 'GEN', name: 'Genesis', chapters: 1 }])
  await openStudio()
  if (opener) await openDialog(opener)
  const list = container.querySelector<HTMLElement>(`[role="tablist"][aria-label="${label}"]`)!
  const tabs = Array.from(list.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
  const panels = tabs.map(tab => document.getElementById(tab.getAttribute('aria-controls')!)!)
  const last = tabs.length - 1

  function expectSelected(index: number, fromTab = false) {
    const search = opener !== 'Settings' && panels[index].querySelector('.search-box input:not(:disabled)')
    const cuePanel = !opener && index === 0 ? panels[index] : null
    expect(document.activeElement).toBe((!fromTab && (search || cuePanel)) || tabs[index])
    tabs.forEach((tab, i) => {
      expect(tab.getAttribute('aria-selected')).toBe(String(i === index))
      expect(tab.tabIndex).toBe(i === index ? 0 : -1)
      expect(document.getElementById(tab.getAttribute('aria-controls')!)).toBe(panels[i])
      expect(panels[i].getAttribute('role')).toBe('tabpanel')
      expect(panels[i].getAttribute('aria-labelledby')).toBe(tab.id)
      expect(panels[i].hidden).toBe(i !== index)
    })
  }

  if (opener === 'Add cue') {
    expect(tabs.map(tab => tab.textContent)).toEqual(['Media', 'Bible lookup', 'Slides'])
    expectSelected(0)
  }
  tabs[0].focus()
  expectSelected(0, true)
  for (const modifier of ['ctrlKey', 'altKey', 'metaKey', 'shiftKey']) {
    expect(await press(tabs[0], 'ArrowLeft', { [modifier]: true })).toBe(false)
    expectSelected(0, true)
  }
  for (const [key, index] of [
    ['ArrowLeft', last], ['ArrowRight', 0], ['ArrowRight', 1], ['End', last], ['Home', 0],
  ] as const) {
    await act(async () => list.querySelector<HTMLButtonElement>('[aria-selected="true"]')!.focus())
    expect(await press(document.activeElement!, key)).toBe(true)
    expectSelected(index)
  }
  await act(async () => tabs[1].click())
  expectSelected(1)
  if (opener === 'Settings') {
    expect(await press(tabs[1], '4', { altKey: true })).toBe(false)
    expectSelected(1, true)
  } else {
    const offset = opener ? 2 : 1
    for (const i of [opener ? last : last - 1, 1, 0]) {
      const digit = i + offset
      expect(tabs[i].getAttribute('aria-keyshortcuts')?.split(' ')).toContain(`Alt+${digit}`)
      expect(await press(document.activeElement!, String(digit), { altKey: true })).toBe(true)
      expectSelected(i)
    }
  }
  if (opener === 'Add cue') {
    expect(await press(document.activeElement!, '1', { altKey: true })).toBe(false)
    expectSelected(0)
    expect(await press(tabs[1], 't', { metaKey: true })).toBe(true)
    expectSelected(2)
    expect(await press(tabs[2], 'b', { metaKey: true })).toBe(true)
    expectSelected(1)
    expect(await press(document.activeElement!, 'k', { metaKey: true })).toBe(false)
    expectSelected(1)
  } else if (!opener) {
    expect(tabs[last].textContent).toBe('Kiosk history')
    expect(tabs[last].getAttribute('aria-keyshortcuts')).toBe('Meta+K')
    expect(await press(document.activeElement!, 'k', { metaKey: true })).toBe(true)
    expectSelected(last)
  }
})

it('handles Option symbols from the number row without changing Bible search or capturing other modifiers', async () => {
  vi.spyOn(bridge.bible, 'settings').mockResolvedValue({
    defaultId: 'test', databases: [{ id: 'test', name: 'Test', enabled: true, fileName: null }],
  })
  vi.spyOn(bridge.bible, 'books').mockResolvedValue([{ id: 'GEN', name: 'Genesis', chapters: 1 }])
  await openStudio()
  for (const extra of [{ ctrlKey: true }, { shiftKey: true }, { metaKey: true }, { isComposing: true }]) {
    expect(await press(window, '£', { code: 'Digit3', altKey: true, ...extra })).toBe(false)
  }
  expect(await press(window, '5', { code: 'Digit5', altKey: true })).toBe(false)
  expect(button('Cue List').getAttribute('aria-selected')).toBe('true')
  expect(await press(window, '£', { code: 'Digit3', altKey: true })).toBe(true)
  const input = document.activeElement as HTMLInputElement
  expect(input.getAttribute('aria-label')).toBe('Reference')
  await editSearch(input, 'Ge')
  const value = input.value
  expect(await press(input, '@', { code: 'Digit2', altKey: true })).toBe(true)
  expect(button('Media').getAttribute('aria-selected')).toBe('true')
  expect(input.value).toBe(value)
  expect(await press(document.activeElement!, '¡', { code: 'Digit1', altKey: true })).toBe(true)
  expect(document.activeElement?.id).toBe('workspace-panel-cues')
})

it('keeps the active playlist and the selected browser visible in a resizable split view', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: Promise.resolve() } })
  await bridge.present(null)
  await bridge.saveProject({
    ...saved,
    playlists: [{ ...saved.playlists[0], children: [{ kind: 'text', id: 'welcome', title: 'Welcome',
      entries: [{ id: 'welcome-entry', text: 'Welcome cue' }],
    }] }],
    slideLibraries: ['Songs'],
    textLibrary: [{ folder: 'Songs', slide: { kind: 'text', id: 'song', title: 'Morning song',
      entries: [{ id: 'song-entry', text: 'First verse' }],
    } }],
  })
  await openStudio()
  const click = async (target: HTMLElement) => { await act(async () => target.click()) }
  const cuePanel = document.getElementById('workspace-panel-cues')!
  const slidesPanel = document.getElementById('workspace-panel-text')!
  const search = slidesPanel.querySelector<HTMLInputElement>('input[type="search"]')!
  const toggle = Array.from(cuePanel.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))
    .find(input => input.labels?.[0].textContent === 'Split view')!
  expect(toggle.checked).toBe(false)
  await click(container.querySelector<HTMLButtonElement>('.playlist-link[title="Saved service"]')!)
  await click(button('Slides'))
  await editSearch(search, 'Morning')
  await click(button('Cue List'))
  await click(toggle)

  const tabNames = (label: string) => Array.from(
    container.querySelectorAll(`[role="tablist"][aria-label="${label}"] [role="tab"]`), tab => tab.textContent,
  )
  expect(tabNames('Cue List')).toEqual(['Cue List'])
  expect(tabNames('Browse cues')).toEqual(['Media', 'Bible lookup', 'Slides', 'Kiosk history'])
  expect(button('Slides').getAttribute('aria-selected')).toBe('true')
  expect(cuePanel.hidden).toBe(false)
  expect(slidesPanel.hidden).toBe(false)
  expect(search.value).toBe('Morning')

  await click(slidesPanel.querySelector<HTMLButtonElement>('[data-result-button][title="Morning song"]')!)
  await click(slidesPanel.querySelector<HTMLButtonElement>('[data-result-button][title="First verse"]')!)
  const preview = () => container.querySelector('.preview-panel--next .slide-text')?.textContent
  expect(preview()).toBe('First verse')
  expect(await press(document.activeElement!, '1', { altKey: true })).toBe(true)
  expect(document.activeElement).toBe(cuePanel.querySelector('.cue-row--next > .cue-select'))
  expect(preview()).toBe('Welcome cue')
  expect(await press(document.activeElement!, 'Enter', { ctrlKey: true })).toBe(false)
  expect(await press(document.activeElement!, 'Enter', { metaKey: true })).toBe(true)
  expect((await bridge.getStage()).cue?.id).toBe('welcome-entry')
  await act(async () => { await bridge.present(null) })
  await click(cuePanel.querySelector<HTMLButtonElement>('button[title^="Cue Welcome"]')!)
  expect(slidesPanel.hidden).toBe(false)

  await press(button('Slides'), 'ArrowRight')
  expect(button('Kiosk history').getAttribute('aria-selected')).toBe('true')
  expect(document.getElementById('workspace-panel-history')?.hidden).toBe(false)
  expect(cuePanel.hidden).toBe(false)
  await press(button('Kiosk history'), 'ArrowRight')
  expect(button('Media').getAttribute('aria-selected')).toBe('true')
  const divider = container.querySelector<HTMLElement>('[role="separator"]')!
  const workspace = divider.parentElement!
  const width = () => workspace.style.getPropertyValue('--cue-pane-width')
  await press(divider, 'ArrowRight')
  expect(width()).toBe('47%')
  await press(divider, 'Home')
  expect(width()).toBe('30%')

  Object.defineProperty(workspace, 'clientWidth', { value: 1000 })
  const capture = vi.fn()
  divider.setPointerCapture = capture
  const pointer = (type: string, clientX: number) => Object.assign(
    new MouseEvent(type, { clientX, bubbles: true }), { isPrimary: true, pointerId: 1 },
  )
  await act(async () => divider.dispatchEvent(pointer('pointerdown', 300)))
  await act(async () => divider.dispatchEvent(pointer('pointermove', 550)))
  expect(capture).toHaveBeenCalledWith(1)
  expect(width()).toBe('55%')

  await click(toggle)
  expect(tabNames('Presentation workspace')).toEqual(['Cue List', 'Media', 'Bible lookup', 'Slides', 'Kiosk history'])
  expect(cuePanel.hidden).toBe(false)
  expect(slidesPanel.hidden).toBe(true)
  expect(container.querySelector('[role="separator"]')).toBeNull()

  await click(toggle)
  expect(width()).toBe('55%')
  expect(button('Media').getAttribute('aria-selected')).toBe('true')
  expect(document.getElementById('workspace-panel-text')).toBe(slidesPanel)
  expect(cuePanel.textContent).toContain('Welcome cue')
})

it('browses saved media libraries in Add cue and adds the selected file to the playlist', async () => {
  const file = { kind: 'audio', name: 'Morning', path: '/audio/morning.mp3' } as const
  const scan = vi.spyOn(bridge, 'listMedia').mockImplementation(async source => source.id === 'audio' ? [file] : [])
  await openStudio()
  await openDialog('Add cue')
  const panel = document.getElementById('cue-picker-panel-media')!
  const entries = () => Array.from(panel.querySelectorAll<HTMLButtonElement>('[data-result-button]'))
  const names = () => entries().map(row => row.querySelector('strong')?.textContent)
  const add = panel.querySelector<HTMLButtonElement>('.media-footer button')!

  expect(names()).toEqual(['Audio', 'Video'])
  expect(scan).not.toHaveBeenCalled()
  expect(add.disabled).toBe(true)
  await act(async () => entries()[1].click())
  expect(names()).toEqual([])
  expect(panel.textContent).toContain('No supported media files in this folder.')
  await act(async () => panel.querySelector<HTMLButtonElement>('nav button')!.click())
  expect(names()).toEqual(['Audio', 'Video'])

  await act(async () => entries()[0].click())
  expect(panel.querySelector('[aria-current="location"]')?.textContent).toBe('Audio')
  expect(names()).toEqual(['Morning'])
  await act(async () => entries()[0].click())
  await act(async () => add.click())
  expect(container.querySelector('dialog')).toBeNull()
  expect(container.querySelector('.cue-title')?.textContent).toBe('Morning')
  expect(container.querySelector('.playlist-link[aria-current]')).toBeNull()
  expect((await bridge.loadProject())?.playlists).toEqual(saved.playlists)

  await openDialog('Save')
  await editSearch(container.querySelector<HTMLInputElement>('dialog input')!, 'Morning service')
  await act(async () => button('Save playlist').click())
  const lists = (await bridge.loadProject())!.playlists
  expect(lists[0]).toEqual(saved.playlists[0])
  expect(lists[1]).toMatchObject({ title: 'Morning service', children: [
    { kind: 'audio', title: 'Morning', path: file.path },
  ] })
  expect(button('Save').disabled).toBe(true)
})

it.each(['add icon', 'drag and drop'] as const)('adds media, Bible verses and slides to the active playlist using %s', async method => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: Promise.resolve() } })
  await bridge.present(null)
  await bridge.saveProject({ ...saved, slideLibraries: ['Songs'], textLibrary: [{
    folder: 'Songs',
    slide: {
      kind: 'text', id: 'song', title: 'Morning song', captionFromFirstEntry: true,
      entries: [
        { id: 'caption', text: 'Morning song' }, { id: 'one', text: 'First verse' }, { id: 'two', text: 'Second verse' },
      ],
    },
  }] })
  vi.spyOn(bridge, 'listMedia').mockResolvedValue([{ name: 'Morning.mp3', kind: 'audio', path: '/audio/morning.mp3' }])
  vi.spyOn(bridge.bible, 'settings').mockResolvedValue({
    defaultId: 'test', databases: [{ id: 'test', name: 'Test', enabled: true, fileName: null }],
  })
  vi.spyOn(bridge.bible, 'books').mockResolvedValue([{ id: 'GEN', name: 'Genesis', chapters: 1 }])
  vi.spyOn(bridge.bible, 'verses').mockResolvedValue([{ verse: 1, text: 'First' }, { verse: 2, text: 'Second' }])
  await openStudio()
  const click = async (target: HTMLButtonElement) => { await act(async () => target.click()) }
  await click(container.querySelector<HTMLButtonElement>('.playlist-link[title="Saved service"]')!)
  await click(button('Media'))
  await click(container.querySelector<HTMLButtonElement>('#workspace-panel-media [data-result-button][title="Audio"]')!)
  const cuePanel = document.getElementById('workspace-panel-cues')!
  document.elementFromPoint ??= () => null
  const hitTest = vi.spyOn(document, 'elementFromPoint')
  async function add(name: string, row: HTMLButtonElement, target = cuePanel) {
    if (method === 'add icon') return click(button(`Add ${name} to playlist`))
    const pointer = (type: string, clientX: number) => row.dispatchEvent(Object.assign(
      new MouseEvent(type, { clientX, bubbles: true, cancelable: true }),
      { isPrimary: true, pointerId: 1, pointerType: 'mouse' },
    ))
    row.setPointerCapture = vi.fn()
    hitTest.mockReturnValue(target)
    await act(async () => pointer('pointerdown', 0))
    await act(async () => pointer('pointermove', 30))
    expect(container.querySelector('[data-playlist-drop="playlist"]')).toBeTruthy()
    await act(async () => pointer('pointerup', 30))
    expect(container.querySelector('[data-playlist-drop]')).toBeNull()
  }

  await add('Morning.mp3', container.querySelector<HTMLButtonElement>('[data-result-button][title="/audio/morning.mp3"]')!, button('Cue List'))
  expect(button('Media').getAttribute('aria-selected')).toBe('true')
  if (method === 'drag and drop') {
    await click(button('Cue List'))
    const toggle = Array.from(cuePanel.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))
      .find(input => input.labels?.[0].textContent === 'Split view')!
    await click(toggle)
  }

  await click(button('Bible lookup'))
  await editSearch(container.querySelector<HTMLInputElement>('#workspace-panel-scripture [role="combobox"]')!, 'Genesis 1:1')
  const verse = button('Add Genesis 1:2 to playlist').closest('li')!.querySelector<HTMLButtonElement>('[data-result-button]')!
  await add('Genesis 1:2', verse)

  await click(button('Slides'))
  const slideRow = (title: string) => container.querySelector<HTMLButtonElement>(`#workspace-panel-text [data-result-button][title="${title}"]`)!
  await click(slideRow('Songs'))
  const addSet = button('Add Morning song to playlist')
  expect(addSet.parentElement).toBe(button('Edit slide Morning song').parentElement)
  expect(addSet.parentElement).toBe(button('Delete slide Morning song').parentElement)
  await add('Morning song', slideRow('Morning song'))
  await click(slideRow('Morning song'))
  await add('Second verse', slideRow('Second verse'))
  expect((await bridge.getStage()).cue).toBeNull()
  expect((await bridge.loadProject())?.playlists).toEqual(saved.playlists)

  await click(button('Cue List'))
  await openDialog('Save')
  await click(button('Save changes'))
  const [playlist] = (await bridge.loadProject())!.playlists
  expect(playlist.id).toBe('service')
  const cues = flatten(playlist.children)
  expect(cues).toMatchObject([
    { kind: 'audio', title: 'Morning', path: '/audio/morning.mp3' },
    { kind: 'scripture', reference: { translation: 'test', book: 'GEN', chapter: 1, verse: 2 } },
    { kind: 'text', text: 'First verse', caption: 'Morning song' },
    { kind: 'text', text: 'Second verse', caption: 'Morning song' },
    { kind: 'text', text: 'Second verse', caption: 'Morning song' },
  ])
  expect(new Set(cues.map(cue => cue.id)).size).toBe(cues.length)
})

it('navigates visible cue rows with plain arrows and updates the queued cue', async () => {
  const audio = (id: string, title: string) => ({ id, title, kind: 'audio' as const, path: `/audio/${id}.mp3` })
  const playlist = {
    ...saved.playlists[0],
    children: [
      audio('opening', 'Opening'),
      { kind: 'playlist' as const, id: 'group', title: 'Group', children: [audio('one', 'One'), audio('two', 'Two')] },
      audio('closing', 'Closing'),
    ],
  }
  await bridge.present(null)
  await bridge.saveProject({ ...saved, playlists: [playlist] })
  await openStudio()
  await act(async () => container.querySelector<HTMLButtonElement>('.playlist-link[title="Saved service"]')!.click())

  const row = (id: string) => container.querySelector<HTMLButtonElement>(`[data-cue-order-item="${id}"] > .cue-select`)!
  function expectQueued(id: string) {
    expect(document.activeElement).toBe(row(id))
    expect(row(id).parentElement!.classList.contains('cue-row--next')).toBe(true)
  }

  expectQueued('opening')
  expect(await press(document.activeElement!, 'ArrowUp')).toBe(true)
  expectQueued('opening')
  expect(await press(document.activeElement!, 'ArrowDown')).toBe(true)
  expectQueued('group')
  expect(row('one')).toBeNull()
  await act(async () => button('Media').click())
  await act(async () => button('Cue List').click())
  expectQueued('group')
  await act(async () => button('Cue List').click())
  expectQueued('group')
  await press(document.activeElement!, 'ArrowDown')
  expectQueued('closing')
  await press(document.activeElement!, 'ArrowDown')
  expectQueued('closing')

  await act(async () => button('Expand Group').click())
  const scroll = container.querySelector<HTMLElement>('.cue-scroll')!
  scroll.style.overflowY = 'auto'
  vi.spyOn(scroll, 'clientHeight', 'get').mockReturnValue(80)
  for (const [index, id] of ['opening', 'group', 'one', 'two', 'closing'].entries()) {
    vi.spyOn(row(id), 'getBoundingClientRect').mockReturnValue(new DOMRect(0, index * 36, 200, 36))
  }
  expect(await press(document.activeElement!, 'Home')).toBe(true)
  expectQueued('opening')
  expect(await press(document.activeElement!, 'PageDown')).toBe(true)
  expectQueued('one')
  expect(await press(document.activeElement!, 'PageUp')).toBe(true)
  expectQueued('opening')
  expect(await press(document.activeElement!, 'End')).toBe(true)
  expectQueued('closing')

  await press(document.activeElement!, 'ArrowUp')
  expectQueued('two')
  await press(document.activeElement!, 'ArrowUp')
  expectQueued('one')
  await press(document.activeElement!, 'ArrowUp')
  expect(document.activeElement).toBe(row('group'))
  await press(document.activeElement!, 'ArrowUp')
  expectQueued('opening')
  expect(button('Save').disabled).toBe(true)
  expect((await bridge.getStage()).cue).toBeNull()
})

it('reorders cue rows, nested playlists, and slides with arrows and before-or-after drops', async () => {
  const audio = (id: string, title: string) => ({ id, title, kind: 'audio' as const, path: `/audio/${id}.mp3` })
  const playlist = {
    ...saved.playlists[0],
    children: [
      audio('opening', 'Opening'),
      { kind: 'playlist' as const, id: 'group', title: 'Group', children: [audio('one', 'One'), audio('two', 'Two')] },
      { kind: 'playlist' as const, id: 'empty', title: 'Empty group', children: [] },
      { kind: 'text' as const, id: 'slides', title: 'Slide set', captionFromFirstEntry: true as const, entries: [
        { id: 'caption', text: 'Slide set' }, { id: 'first', text: 'First slide' },
        { id: 'second', text: 'Second slide' }, { id: 'third', text: 'Third slide' },
      ] },
      audio('closing', 'Closing'),
    ],
  }
  await bridge.present(null)
  await bridge.saveProject({ ...saved, playlists: [playlist] })
  await openStudio()
  const click = async (target: HTMLButtonElement) => { await act(async () => target.click()) }
  await click(container.querySelector<HTMLButtonElement>('.playlist-link[title="Saved service"]')!)

  const row = (id: string) => container.querySelector<HTMLElement>(`[data-cue-order-item="${id}"]`)!
  const order = (id: string) => Array.from(
    container.querySelectorAll<HTMLElement>(`[data-cue-order-list="${id}"]`), item => item.dataset.cueOrderItem,
  )
  document.elementFromPoint ??= () => null
  const hit = vi.spyOn(document, 'elementFromPoint')
  async function drag(from: string, to: string, side: 'before' | 'after', allowed = true) {
    const source = row(from).querySelector<HTMLButtonElement>('.cue-select')!
    const target = row(to)
    source.setPointerCapture = vi.fn()
    hit.mockReturnValue(target)
    const bounds = vi.spyOn(target, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 60, 200, 40))
    const y = side === 'before' ? 70 : 90
    const pointer = (type: string, clientX: number, clientY: number) => source.dispatchEvent(Object.assign(
      new MouseEvent(type, { clientX, clientY, bubbles: true, cancelable: true }),
      { isPrimary: true, pointerId: 1, pointerType: 'mouse' },
    ))
    await act(async () => pointer('pointerdown', 5, 30))
    await act(async () => pointer('pointermove', 30, y))
    expect(target.getAttribute('data-cue-order-side')).toBe(allowed ? side : null)
    await act(async () => pointer('pointerup', 30, y))
    expect(container.querySelector('[data-cue-order-side]')).toBeNull()
    bounds.mockRestore()
  }

  const opening = row('opening').querySelector<HTMLButtonElement>('.cue-select')!
  await click(opening)
  for (const modifiers of [{ ctrlKey: true }, { metaKey: true }]) {
    expect(await press(document.activeElement!, 'ArrowUp', modifiers)).toBe(true)
    expect(order('service')[0]).toBe('opening')
    expect(await press(document.activeElement!, 'ArrowDown', modifiers)).toBe(true)
    expect(order('service').slice(0, 2)).toEqual(['group', 'opening'])
    expect(document.activeElement).toBe(opening)
    expect(await press(document.activeElement!, 'ArrowUp', modifiers)).toBe(true)
    expect(order('service').slice(0, 2)).toEqual(['opening', 'group'])
    expect(document.activeElement).toBe(opening)
  }

  expect(button('Move Opening up').disabled).toBe(true)
  expect(button('Move Closing down').disabled).toBe(true)
  await click(button('Move Closing up'))
  await drag('empty', 'opening', 'before')
  await drag('opening', 'slides', 'after')
  expect(order('service')).toEqual(['empty', 'group', 'closing', 'slides', 'opening'])
  expect(row('opening').classList.contains('cue-row--next')).toBe(true)

  await click(button('Expand Group'))
  await click(button('Move Two up'))
  expect(order('group')).toEqual(['two', 'one'])
  await drag('two', 'one', 'after')
  await drag('one', 'slides', 'before', false)
  expect(order('group')).toEqual(['one', 'two'])
  expect(order('service')).toEqual(['empty', 'group', 'closing', 'slides', 'opening'])

  await click(button('Expand Slide set'))
  await click(button('Move First slide down'))
  await drag('third', 'second', 'before')
  expect(order('slides')).toEqual(['third', 'second', 'first'])
  expect((await bridge.getStage()).cue).toBeNull()

  await openDialog('Save')
  await click(button('Save changes'))
  const [persisted] = (await bridge.loadProject())!.playlists
  expect(persisted.children.map(item => item.id)).toEqual(order('service'))
  expect(persisted.children[1]).toMatchObject({ children: [{ id: 'one' }, { id: 'two' }] })
  expect(persisted.children[3]).toMatchObject({
    captionFromFirstEntry: true, entries: [{ id: 'caption' }, { id: 'third' }, { id: 'second' }, { id: 'first' }],
  })
})

it('confirms changes to saved playlists and retains the draft after a failed save', async () => {
  const lists: Project['playlists'] = [...saved.playlists, {
    id: 'morning', kind: 'playlist', title: 'Morning service',
    children: [{ id: 'morning-song', kind: 'audio', title: 'Morning', path: '/audio/morning.mp3' }],
  }]
  // Older workspaces recorded which playlist was selected on exit.
  const legacyProject = { ...saved, activeId: 'morning', playlists: lists }
  await bridge.saveProject(legacyProject)
  await openStudio()
  expect(container.querySelector('.playlist-link[aria-current]')).toBeNull()
  await act(async () => container.querySelector<HTMLButtonElement>('.playlist-link[title="Morning service"]')!.click())
  expect(button('Save').disabled).toBe(true)
  await openDialog('Remove all')
  await act(async () => button('Remove all cues').click())
  expect(container.querySelector('.cue-title')).toBeNull()
  await openDialog('New playlist')
  await act(async () => button('Cancel').click())
  await openDialog('Save')
  await act(async () => button('Cancel').click())
  expect((await bridge.loadProject())?.playlists).toEqual(lists)

  // A settings write while editing must preserve the saved cues.
  await act(async () => button('Media').click())
  await openDialog('Remove source Audio')
  await act(async () => button('Remove').click())
  expect((await bridge.loadProject())?.playlists).toEqual(lists)
  await act(async () => button('Cue List').click())

  const write = vi.spyOn(bridge, 'saveProject').mockRejectedValueOnce(new Error('Storage unavailable'))
  await openDialog('Save')
  await act(async () => button('Save changes').click())
  expect(container.querySelector('.problem')?.textContent).toContain('Storage unavailable')
  expect(button('Save').disabled).toBe(false)
  expect((await bridge.loadProject())?.playlists).toEqual(lists)
  await openDialog('Save')
  await act(async () => button('Save changes').click())
  expect(write).toHaveBeenCalledTimes(2)
  expect((await bridge.loadProject())?.playlists).toEqual([lists[0], { ...lists[1], children: [] }])
  expect(button('Save').disabled).toBe(true)
  await act(async () => root.render(null))
  await openStudio()
  expect(container.querySelector('.playlist-link[aria-current]')).toBeNull()
  expect(container.querySelector('.cue-title')).toBeNull()
})

it('opens the action panel with Command+Shift+P and filters actions and contextual shortcuts', async () => {
  await openStudio()
  const open = () => press(document.activeElement!, 'P', { metaKey: true, shiftKey: true })
  const panel = () => container.querySelector<HTMLDialogElement>('dialog[aria-label="Action panel"]')
  const search = () => panel()!.querySelector('input')!
  const selected = () => panel()!.querySelector('[aria-selected="true"]')!
  expect(button('Action panel').getAttribute('aria-keyshortcuts')).toBe('Meta+Shift+P')
  expect(await press(window, 'p', { ctrlKey: true, shiftKey: true })).toBe(false)
  expect(await press(window, 'p', { metaKey: true })).toBe(false)
  expect(await press(window, 'p', { metaKey: true, shiftKey: true, isComposing: true })).toBe(false)
  expect(panel()).toBeNull()
  expect(await open()).toBe(true)
  expect(document.activeElement).toBe(search())
  expect(selected().textContent).toContain('Go live')
  expect(selected().getAttribute('aria-disabled')).toBe('true')
  await press(search(), 'Enter')
  expect(panel()?.open).toBe(true)
  await press(search(), 'ArrowDown')
  expect(selected().textContent).toContain('Add cue')
  await press(search(), 'ArrowUp')
  await editSearch(search(), 'no-such-action')
  expect(panel()!.querySelector('[role="status"]')?.textContent).toBe('No matches found.')
  expect(await press(search(), '4', { altKey: true })).toBe(false)
  await editSearch(search(), '⌥+4')
  expect(selected().textContent).toContain('Slides')
  expect(selected().textContent).toContain('Option+4')
  await editSearch(search(), '⌘+B')
  expect(selected().textContent).toContain('Bible lookup')
  await editSearch(search(), 'cmd+shift+b')
  expect(selected().textContent).toContain('Blackout')
  await act(async () => button('Shortcuts').click())
  for (const keys of ['⌘+Shift+P', '⌘+Enter', '⌘+Shift+B', '⌘+M', '⌘+B', '⌘+T', 'Option+1', 'Option+2', 'Option+3', 'Option+4', 'Page Down', 'Backspace', '@', '/']) {
    expect(panel()!.querySelector('.action-results')?.textContent).toContain(keys)
  }
  await editSearch(search(), 'reference segment')
  expect(panel()!.querySelectorAll('.action-keys')).toHaveLength(1)
  await press(search(), 'Escape')
  expect(panel()).toBeNull()

  await open()
  await editSearch(search(), 'split view')
  await press(search(), 'Enter')
  expect(panel()).toBeNull()
  expect(container.querySelector('[role="separator"]')).toBeTruthy()
  await openDialog('Action panel')
  await editSearch(search(), 'shrink left pane')
  await act(async () => (selected() as HTMLButtonElement).click())
  expect(button('Expand sidebar')).toBeTruthy()
  await open()
  await editSearch(search(), 'add item to cue')
  await press(search(), 'Enter')
  expect(container.querySelector('dialog[aria-label="Add cue"]')?.hasAttribute('open')).toBe(true)
  await open()
  expect(panel()).toBeNull()
  expect(container.querySelectorAll('dialog')).toHaveLength(1)
})

it('runs Go live for the queued cue from the action panel and preserves the queue order', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: Promise.resolve() } })
  await bridge.present(null)
  await bridge.saveProject({ ...saved, playlists: [{ ...saved.playlists[0], children: [
    { kind: 'text', id: 'set', title: 'Welcome', entries: [
      { id: 'first', text: 'Hello' }, { id: 'second', text: 'Next slide' },
    ] },
  ] }] })
  await openStudio()
  await act(async () => container.querySelector<HTMLButtonElement>('.playlist-link')!.click())
  await openDialog('Action panel')
  const search = container.querySelector<HTMLInputElement>('.action-search input')!
  await editSearch(search, 'go live')
  await press(search, 'Enter', { repeat: true })
  expect((await bridge.getStage()).cue).toBeNull()
  await press(search, 'Enter')
  expect((await bridge.getStage()).cue?.id).toBe('first')
  expect(container.querySelector('.preview-panel--next .slide-text')?.textContent).toBe('Next slide')
  await act(async () => { await bridge.present(null) })
})

it('focuses the Media search field from the Studio shortcut and preserves it across tab changes', async () => {
  await openStudio()
  const mediaTab = container.querySelector<HTMLButtonElement>('[role="tab"][aria-keyshortcuts~="Meta+M"]')!
  const panel = document.getElementById(mediaTab.getAttribute('aria-controls')!)!
  const search = panel.querySelector<HTMLInputElement>('input[type="search"]')!

  expect(await press(window, 'm', { ctrlKey: true })).toBe(false)
  expect(await press(window, 'm', { ctrlKey: true, metaKey: true })).toBe(false)
  expect(await press(window, 'm', { metaKey: true })).toBe(true)
  await new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()))
  expect(panel.hidden).toBe(false)
  expect(document.activeElement).toBe(search)
  await editSearch(search, 'morning')
  await press(mediaTab, 'Home')
  expect(panel.hidden).toBe(true)
  await act(async () => mediaTab.click())
  expect(panel.hidden).toBe(false)
  expect(panel.querySelector('input[type="search"]')).toBe(search)
  expect(search.value).toBe('morning')
})

it.each([
  { scope: 'workspace', language: 'en' },
  { scope: 'cue-picker', language: 'hu' },
] as const)('keeps layout choices and searches independent in $scope', async ({ scope, language }) => {
  writeLanguage(language)
  vi.spyOn(bridge, 'listMedia').mockResolvedValue([{ kind: 'audio', name: 'Morning', path: '/audio/morning.mp3' }])
  vi.spyOn(bridge.bible, 'settings').mockResolvedValue({
    defaultId: 'test', databases: [{ id: 'test', name: 'Test', enabled: true, fileName: null }],
  })
  vi.spyOn(bridge.bible, 'books').mockResolvedValue([{ id: 'GEN', name: 'Genesis', chapters: 1 }])
  await bridge.saveProject({ ...saved, slideLibraries: ['Services'] })
  await openStudio()
  if (scope === 'cue-picker') await openDialog(translate(language, 'Add cue'))

  for (const [id, groupLabel, gridLabel, gridSelector] of [
    ['media', 'Media view', 'Tile view', '.media-entries--tile'],
    ['text', 'Text slide view', 'Mosaic view', '.text-library-grid'],
    ['scripture', 'Bible view', 'Mosaic view', '.media-entries--tile'],
  ] as const) {
    const tab = document.getElementById(`${scope}-tab-${id}`)!
    await act(async () => tab.click())
    const panel = document.getElementById(tab.getAttribute('aria-controls')!)!
    const group = panel.querySelector(`[role="group"][aria-label="${translate(language, groupLabel)}"]`)!
    const list = group.querySelector<HTMLButtonElement>(`[aria-label="${translate(language, 'List view')}"]`)!
    const grid = group.querySelector<HTMLButtonElement>(`[aria-label="${translate(language, gridLabel)}"]`)!
    const search = panel.querySelector<HTMLInputElement>('.search-box input')!

    expect(list.getAttribute('aria-pressed')).toBe('true')
    expect(grid.getAttribute('aria-pressed')).toBe('false')
    await act(async () => grid.click())
    expect(panel.querySelector(gridSelector)).not.toBeNull()
    expect(list.getAttribute('aria-pressed')).toBe('false')
    expect(grid.getAttribute('aria-pressed')).toBe('true')
    for (const other of container.querySelectorAll<HTMLButtonElement>(`button[aria-label="${translate(language, 'List view')}"]`)) {
      if (other !== list) expect(other.getAttribute('aria-pressed')).toBe('true')
    }

    await editSearch(search, 'morning')
    await act(async () => list.click())
    expect(panel.querySelector('.search-box input')).toBe(search)
    expect(search.value).toBe('morning')
    expect(list.getAttribute('aria-pressed')).toBe('true')
    expect(grid.getAttribute('aria-pressed')).toBe('false')
    expect(panel.querySelector(gridSelector)).toBeNull()
  }
})

it.each(['List view', 'Mosaic view'])('opens slide sets and presents the chosen entry in %s', async view => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: Promise.resolve() } })
  await bridge.present(null)
  await bridge.saveProject({ ...saved, slideLibraries: ['Songs'], textLibrary: [{
    folder: 'Songs', slide: { kind: 'text', id: 'song', title: 'Morning song', captionFromFirstEntry: true,
      entries: [
        { id: 'caption', text: 'Morning song' }, { id: 'one', text: 'First verse' },
        { id: 'two', text: 'Second verse' }, { id: 'three', text: 'Final verse' },
      ] },
  }] })
  await openStudio()
  const panel = container.querySelector<HTMLElement>('#workspace-panel-text')!
  const click = async (element: HTMLElement, detail = 1, type = 'click') => {
    await act(async () => { element.dispatchEvent(new MouseEvent(type, { detail, bubbles: true })) })
  }
  const row = (title: string) => panel.querySelector<HTMLButtonElement>(`.text-library-row-main[title="${title}"]`)!
  const preview = () => container.querySelector('.preview-panel--next .slide-text')?.textContent
  const live = () => container.querySelector('.preview-panel--live .slide-text')?.textContent
  await click(button('Slides'))
  await click(row('Songs'))
  expect(row('Morning song')).toBeNull()
  await click(row('Songs'), 2)
  await click(row('Songs'), 2, 'dblclick')
  await click(panel.querySelector<HTMLButtonElement>(`button[aria-label="${view}"]`)!)
  await act(async () => row('Morning song').focus())
  expect(await press(document.activeElement!, ' ')).toBe(false)
  expect((await bridge.getStage()).cue).toBeNull()
  await click(row('Morning song'))
  expect(panel.querySelector('[aria-current="location"]')?.textContent).toBe('Songs')
  expect(row('First verse')).toBeNull()
  await click(row('Morning song'), 2)
  await click(row('Morning song'), 2, 'dblclick')
  expect(panel.querySelector('[aria-current="location"]')?.textContent).toBe('Morning song')
  expect(Array.from(panel.querySelectorAll('.text-library-row-main strong'), el => el.textContent))
    .toEqual(['First verse', 'Second verse', 'Final verse'])

  // An extra click in the same sequence must never activate a newly rendered row.
  await click(row('First verse'), 2)
  await click(row('First verse'), 2, 'dblclick')
  expect((await bridge.getStage()).cue).toBeNull()
  await click(row('Second verse'))
  expect(preview()).toBe('Second verse')
  expect(live()).toBeUndefined()
  await click(row('Second verse'), 2)
  await click(row('Second verse'), 2, 'dblclick')
  expect(live()).toBe('Second verse')
  expect(container.querySelector('.preview-panel--live .slide-caption')?.textContent).toBe('Morning song')
  await click(button('Next slide'))
  expect(live()).toBe('Final verse')

  HTMLElement.prototype.scrollIntoView ??= () => {}
  const search = panel.querySelector<HTMLInputElement>('input[type="search"]')!
  search.focus()
  await press(search, 'ArrowDown')
  await press(document.activeElement!, 'ArrowUp')
  expect(document.activeElement).toBe(row('First verse'))
  expect(preview()).toBe('First verse')
  expect(live()).toBe('Final verse')
  expect(await press(document.activeElement!, ' ')).toBe(false)
  expect(live()).toBe('Final verse')
  expect(await press(document.activeElement!, 'Enter', { metaKey: true })).toBe(true)
  expect(live()).toBe('First verse')
  expect((await bridge.getStage()).cue).toMatchObject({ kind: 'text', text: 'First verse' })

  await editSearch(search, 'Second')
  await click(row('Second verse'))
  expect(preview()).toBe('Second verse')
  expect(live()).toBe('First verse')
  await click(button('Go live'))
  expect(live()).toBe('Second verse')
  expect(button('Previous slide').disabled).toBe(false)
  await click(Array.from(panel.querySelectorAll<HTMLButtonElement>('.text-library-path button')).find(el => el.textContent === 'Songs')!)
  expect(row('Morning song')).toBeTruthy()
  expect(live()).toBe('Second verse')
})

it.each(['Command+Enter', 'Go live'])('opens the passage after presenting a Bible text match with %s', async action => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: Promise.resolve() } })
  await bridge.present(null)
  const book = { id: 'GEN', name: 'Genesis', chapters: 2 }
  const chapterOne = [{ verse: 1, text: 'First match' }, { verse: 2, text: 'Middle' }, { verse: 3, text: 'Last match' }]
  const chapterTwo = Array.from({ length: 12 }, (_, i) => ({ verse: i + 1, text: `Following verse ${i + 1}` }))
  vi.spyOn(bridge.bible, 'settings').mockResolvedValue({
    defaultId: 'test', databases: [{ id: 'test', name: 'Test', enabled: true, fileName: null }],
  })
  vi.spyOn(bridge.bible, 'books').mockResolvedValue([book])
  vi.spyOn(bridge.bible, 'verses').mockImplementation(async (_id, _book, chapter) => chapter === 1 ? chapterOne : chapterTwo)
  const search = vi.spyOn(bridge.bible, 'search').mockResolvedValue([chapterOne[0], chapterOne[2]].map(verse => ({ ...verse, book, chapter: 1 })))
  await openStudio()
  await act(async () => button('Bible lookup').click())
  const panel = container.querySelector<HTMLElement>('#workspace-panel-scripture')!
  const mode = panel.querySelector<HTMLButtonElement>('.scripture-modes button[aria-keyshortcuts="/"]')!
  await act(async () => mode.click())
  const input = panel.querySelector<HTMLInputElement>('.search-box input')!
  await editSearch(input, 'match')
  const list = (label: string) => panel.querySelector(`ul[aria-label="${label}"]`)
  const rows = () => Array.from(panel.querySelectorAll<HTMLButtonElement>('.verse-result'))
  expect(document.activeElement).toBe(input)
  expect(await press(input, 'ArrowDown')).toBe(true)
  await act(async () => { await vi.waitFor(() => expect(search).toHaveBeenCalledWith('test', 'match', expect.any(AbortSignal))) })
  expect(rows()).toHaveLength(2)
  expect(document.activeElement).toBe(rows()[0])
  expect(await press(document.activeElement!, 'ArrowDown')).toBe(true)
  expect(document.activeElement).toBe(rows()[1])
  expect(list('Matching verses')).toBeTruthy()
  expect(container.querySelector('.preview-panel--next .slide-text')?.textContent).toBe('Last match')
  expect((await bridge.getStage()).cue).toBeNull()

  const activate = () => action === 'Command+Enter'
    ? press(rows()[1], 'Enter', { metaKey: true })
    : act(async () => button('Go live').click())
  vi.spyOn(bridge, 'present').mockRejectedValueOnce(new Error('Could not send'))
  await activate()
  expect(list('Matching verses')).toBeTruthy()
  expect(input.value).toBe('match')
  await activate()
  expect((await bridge.getStage()).cue).toMatchObject({ kind: 'scripture', title: 'Genesis 1:3' })
  expect(list('Matching verses')).toBeNull()
  expect(input.value).toBe('Genesis 1:3')
  expect(rows().slice(0, 3).map(row => row.querySelector('strong')?.textContent))
    .toEqual(['Genesis 1:3', 'Genesis 2:1', 'Genesis 2:2'])
  expect(document.activeElement).toBe(rows()[0])
  await press(document.activeElement!, 'ArrowDown')
  expect(container.querySelector('.preview-panel--next .slide-text')?.textContent).toBe('Following verse 1')
  expect((await bridge.getStage()).cue?.title).toBe('Genesis 1:3')
  await act(async () => mode.click())
  expect(input.value).toBe('match')
  expect(list('Matching verses')).toBeTruthy()
})

it.each(['workspace', 'cue-picker'])('highlights the selection and starts at the first result when returning to a tab in the %s', async scope => {
  await bridge.present(null)
  HTMLElement.prototype.scrollIntoView ??= () => {}
  vi.spyOn(bridge, 'listMedia').mockResolvedValue([
    { kind: 'audio', name: 'Morning', path: '/audio/morning.mp3' },
    { kind: 'audio', name: 'Theme', path: '/audio/theme.mp3' },
  ])
  vi.spyOn(bridge.bible, 'settings').mockResolvedValue({
    defaultId: 'test', databases: [{ id: 'test', name: 'Test', enabled: true, fileName: null }],
  })
  vi.spyOn(bridge.bible, 'books').mockResolvedValue([
    { id: 'GEN', name: 'Genesis', chapters: 1 }, { id: 'EXO', name: 'Exodus', chapters: 1 },
  ])
  await bridge.saveProject({ ...saved, slideLibraries: ['Songs', 'Readings'] })
  await openStudio()
  if (scope === 'cue-picker') await openDialog('Add cue')
  for (const id of ['media', 'scripture', 'text']) {
    const tab = document.getElementById(`${scope}-tab-${id}`)!
    const panel = document.getElementById(tab.getAttribute('aria-controls')!)!
    await act(async () => tab.click())
    const input = panel.querySelector<HTMLInputElement>('.search-box input')!
    expect(document.activeElement).toBe(input)
    const [first, second] = panel.querySelectorAll('[data-result-button]')
    expect(await press(input, 'ArrowDown')).toBe(true)
    expect(document.activeElement).toBe(first)
    expect(first.hasAttribute('data-selected')).toBe(true)
    expect(await press(first, 'ArrowDown')).toBe(true)
    expect(document.activeElement).toBe(second)
    expect(second.hasAttribute('data-selected')).toBe(true)
    expect(first.hasAttribute('data-selected')).toBe(false)

    const other = id === 'media' ? 'text' : 'media'
    await act(async () => document.getElementById(`${scope}-tab-${other}`)!.click())
    await act(async () => tab.click())
    expect(document.activeElement).toBe(input)
    expect(second.hasAttribute('data-selected')).toBe(true)
    expect(await press(input, 'ArrowDown')).toBe(true)
    expect(document.activeElement).toBe(first)
    expect(first.hasAttribute('data-selected')).toBe(true)
    expect(second.hasAttribute('data-selected')).toBe(false)
  }
})

it('shares backgrounds imported in Settings with the Slides and Bible theme pickers', async () => {
  const themes: SlideSettings = {
    defaultThemes: { text: null, scripture: 'forest' },
    backgrounds: [],
  }
  vi.spyOn(bridge.slideSettings, 'load').mockImplementation(async () => structuredClone(themes))
  const importBackground = vi.spyOn(bridge.slideSettings, 'importBackground').mockImplementation(async () => {
    themes.backgrounds.push({ id: 'image:sky', name: 'Sky', url: '/sky.png' })
    return true
  })
  const save = vi.spyOn(bridge.slideSettings, 'saveDefault').mockImplementation(async (kind, theme) => {
    themes.defaultThemes[kind] = theme
  })
  await openStudio()
  await openDialog('Settings')

  const panel = (id: string) => container.querySelector<HTMLElement>('#settings-panel-' + id)!
  const picker = (id: string) => panel(id).querySelector<HTMLSelectElement>('.slide-default select')!
  const selectTab = (id: string) => act(async () => {
    container.querySelector<HTMLButtonElement>('#settings-tab-' + id)!.click()
  })
  await selectTab('backgrounds')
  expect(panel('backgrounds').hidden).toBe(false)
  expect(panel('backgrounds').querySelector('select')).toBeNull()
  expect(container.querySelectorAll('.slide-settings-heading')).toHaveLength(1)
  const add = panel('backgrounds').querySelector<HTMLButtonElement>('.slide-settings-heading button')!
  expect(add.textContent?.trim()).toBe('Add background image')
  await act(async () => add.click())
  expect(importBackground).toHaveBeenCalledOnce()
  await act(async () => button('Sky').click())
  expect(panel('backgrounds').querySelector('.theme-preview img')?.getAttribute('src')).toBe('/sky.png')

  await selectTab('slides')
  const slides = picker('slides')
  expect(slides.closest('label')?.textContent).toContain('Default text slide theme')
  expect(slides.value).toBe('')
  await act(async () => {
    slides.value = 'image:sky'
    slides.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(save).toHaveBeenLastCalledWith('text', 'image:sky')
  expect(panel('slides').querySelector('.theme-preview img')?.getAttribute('src')).toBe('/sky.png')

  await selectTab('bible')
  expect(picker('bible').value).toBe('forest')
  expect(picker('bible').querySelector('option[value="image:sky"]')?.textContent).toBe('Sky')
})

it('sets the default Bible verse background from the Bible settings tab', async () => {
  const themes: SlideSettings = {
    defaultThemes: { text: 'forest', scripture: null },
    backgrounds: [{ id: 'image:sky', name: 'Sky', url: '/sky.png' }],
  }
  vi.spyOn(bridge.slideSettings, 'load').mockImplementation(async () => structuredClone(themes))
  const save = vi.spyOn(bridge.slideSettings, 'saveDefault').mockImplementation(async (kind, theme) => {
    themes.defaultThemes[kind] = theme
  })
  await openStudio()
  await openDialog('Settings')
  const click = (label: string) => act(async () => button(label).click())
  await click('Bible')
  const picker = () => container.querySelector<HTMLSelectElement>('#settings-panel-bible .slide-default select')!
  const preview = () => container.querySelector('#settings-panel-bible .theme-preview')!
  expect(picker().closest('label')?.textContent).toContain('Default Bible verse theme')
  expect(picker().value).toBe('')
  expect(preview().querySelector('figcaption')?.textContent).toBe('Violet')
  const choose = (value: string) => act(async () => {
    const select = picker()
    select.value = value
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })

  await choose('image:sky')
  expect(save).toHaveBeenLastCalledWith('scripture', 'image:sky')
  expect(preview().querySelector('img')?.getAttribute('src')).toBe('/sky.png')
  await choose('midnight')
  expect(save).toHaveBeenLastCalledWith('scripture', 'midnight')
  expect(themes.defaultThemes.text).toBe('forest')
  await click('Done')
  await click('Bible lookup')
  expect(container.querySelector('#workspace-panel-scripture .background-picker-trigger')?.getAttribute('title')).toBe('Midnight Blue')

  await openDialog('Settings')
  await click('Bible')
  expect(picker().value).toBe('midnight')
  await choose('')
  expect(save).toHaveBeenLastCalledWith('scripture', null)
  expect(preview().querySelector('figcaption')?.textContent).toBe('Violet')
})

it('manages individual downloads and keeps the available translations and default in sync', async () => {
  vi.spyOn(bridge.slideSettings, 'load').mockResolvedValue({
    defaultThemes: { text: null, scripture: null }, backgrounds: [],
  })
  const one = { id: 'One', name: 'First translation.sqlite3', enabled: true, fileName: 'One.sqlite3' }
  const two = { id: 'Two', name: 'Second translation', enabled: true, fileName: 'Two.sqlite3' }
  const initial = { databases: [one], defaultId: one.id }
  vi.spyOn(bridge.bible, 'settings').mockResolvedValue(initial)
  const catalog = vi.spyOn(bridge.bible, 'catalog').mockResolvedValue({
    revision: 'pinned-commit', translations: [one, two].map(edition => ({
      ...edition, language: 'en', collection: 'Complete Bible', source: null, books: 66, verses: 31102, bytes: 2048,
    })),
  })
  vi.spyOn(bridge.bible, 'onDownloadProgress').mockResolvedValue(() => {})
  const download = vi.spyOn(bridge.bible, 'download')
    .mockRejectedValueOnce(new Error('Connection interrupted'))
    .mockResolvedValue({ databases: [one, two], defaultId: one.id })
  const remove = vi.spyOn(bridge.bible, 'remove').mockResolvedValue({ databases: [two], defaultId: two.id })
  await openStudio()
  vi.spyOn(bridge, 'desktop', 'get').mockReturnValue(true)
  await openDialog('Settings')
  const click = (label: string) => act(async () => button(label).click())
  await click('Bible')
  const available = document.getElementById('bible-settings-panel-available')!
  expect(available.hidden).toBe(false)
  expect(available.textContent).toContain('First translation')
  expect(available.textContent).not.toMatch(/database|sqlite|shared folder/i)
  expect(catalog).not.toHaveBeenCalled()

  await click('Download translations')
  expect(available.hidden).toBe(true)
  expect(button('Remove First translation').closest('li')?.textContent).toContain('Downloaded')
  await click('Download Second translation')
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('Download failed.')
  await click('Download Second translation')
  expect(download).toHaveBeenCalledWith('pinned-commit', 'Two')
  expect(button('Remove Second translation').closest('li')?.textContent).toContain('Downloaded')
  await click('Remove First translation')
  expect(remove).toHaveBeenCalledWith('One')
  expect(button('Download First translation').closest('li')?.textContent).not.toContain('Downloaded')

  await click('Available translations')
  expect(available.querySelectorAll('input:checked')).toHaveLength(1)
  expect(available.querySelector('select')?.value).toBe('Two')
  expect(available.textContent).not.toContain('First translation')
})

it('previews a text file and imports its slides under an editable filename in the open library', async () => {
  await bridge.saveProject({ ...saved, slideLibraries: ['Songs'] })
  await openStudio()
  await act(async () => button('Slides').click())
  await act(async () => container.querySelector<HTMLButtonElement>('#workspace-panel-text [title="Songs"]')!.click())
  await openDialog('Import text file')
  const dialog = container.querySelector('dialog')!
  const picker = dialog.querySelector<HTMLInputElement>('input[type="file"]')!
  const name = dialog.querySelector<HTMLInputElement>('input:not([type="file"])')!
  async function chooseFile(filename: string, content: string) {
    const bytes = new TextEncoder().encode(content)
    const file = new File([bytes], filename)
    // jsdom's File lacks the browser's Blob.arrayBuffer method.
    Object.defineProperty(file, 'arrayBuffer', { value: async () => bytes.buffer })
    Object.defineProperty(picker, 'files', { configurable: true, value: [file] })
    await act(async () => { picker.dispatchEvent(new Event('change', { bubbles: true })) })
  }

  await chooseFile('Empty.txt', '\n \t\r\n\n')
  expect(dialog.querySelector('[role="alert"]')?.textContent).toBe('The file contains no slide text.')
  expect(button('Import').disabled).toBe(true)
  await chooseFile('Sunday.service.TXT', '\uFEFF\r\nÖröm//\r\n2026/11/30\r\n \t\r\nhttps://example.org/\r\n//\r\n\r\n\r\nAmen/\n\n')
  expect(name.value).toBe('Sunday.service')
  const texts = ['Öröm//\n2026/11/30', 'https://example.org/\n//', 'Amen/']
  expect(Array.from(dialog.querySelectorAll('li > div'), item => item.textContent)).toEqual(texts)
  await editSearch(name, ' ')
  expect(button('Import 3 slides').disabled).toBe(true)
  expect((await bridge.loadProject())?.textLibrary).toEqual([])
  await editSearch(name, 'Sunday worship')
  await act(async () => button('Import 3 slides').click())

  expect(container.querySelector('dialog')).toBeNull()
  const library = (await bridge.loadProject())!.textLibrary
  expect(library).toHaveLength(1)
  expect(library[0]).toMatchObject({ folder: 'Songs', slide: { title: 'Sunday worship', showCaption: false } })
  expect(library[0].slide.entries.map(entry => entry.text)).toEqual(texts)
  expect(container.querySelector('#workspace-panel-text [data-selected]')?.textContent).toContain('Sunday worship')
})

it('names the initial workspace, exports with packed media, and switches to an imported workspace', async () => {
  vi.spyOn(bridge, 'desktop', 'get').mockReturnValue(true)
  vi.spyOn(bridge, 'listenStudioCloseRequested').mockResolvedValue(() => {})
  vi.spyOn(bridge, 'loadProject').mockImplementation(async () => currentId === 2 ? {
    ...saved, playlists: [{ id: 'imported', kind: 'playlist', title: 'Imported service', children: [] }],
  } : saved)
  const workspaces: { id: number; name: string }[] = []
  let currentId: number | null = null
  const ipc = vi.fn(async (command: string, args: { name?: string; id?: number } = {}) => {
    switch (command) {
      case 'list_workspaces': return { currentId, workspaces: [...workspaces] }
      case 'create_workspace':
        workspaces.push({ id: 1, name: args.name! })
        currentId = 1
        break
      case 'workspace_preview': return { token: 7, name: 'Sunday', packedMedia: true }
      case 'workspace_import':
        workspaces.push({ id: 2, name: args.name! })
        break
      case 'workspace_export': return true
      case 'select_workspace':
        currentId = args.id!
        return { warnings: ['Could not close the old Kiosk.'] }
    }
  })
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke: ipc })

  await openStudio()
  expect(container.textContent).toContain('Set up your workspace')
  expect(button('Create').disabled).toBe(true)
  await editSearch(container.querySelector('input')!, 'First')
  const picker = container.querySelector<HTMLSelectElement>('form select')!
  const chooseLanguage = (language: string) => act(async () => {
    picker.value = language
    picker.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await chooseLanguage('hu')
  expect(button(translate('hu', 'Create')).disabled).toBe(false)
  expect(container.querySelector('input')?.value).toBe('First')
  expect(readLanguage()).toBe('hu')
  await chooseLanguage('en')
  const click = (label: string) => act(async () => button(label).click())
  await click('Create')
  expect(currentId).toBe(1)

  const panel = container.querySelector('aside section[aria-labelledby="workspaces-heading"]')!
  expect(panel.nextElementSibling?.getAttribute('aria-labelledby')).toBe('playlists-heading')
  expect(button('Switch workspace').disabled).toBe(true)
  await openDialog('New workspace')
  expect(panel.querySelector('dialog input')).toBeTruthy()
  await click('Cancel')
  await openDialog('Rename workspace')
  expect(panel.querySelector<HTMLInputElement>('dialog input')?.value).toBe('First')
  await click('Cancel')
  await openDialog('Delete workspace')
  expect(panel.querySelector('dialog')?.textContent).toContain('Delete “First” and its settings?')
  await click('Cancel')
  await openDialog('Export current workspace')
  await act(async () => panel.querySelector<HTMLInputElement>('input[type=checkbox]')!.click())
  await click('Export')
  expect(ipc).toHaveBeenCalledWith('workspace_export', expect.objectContaining({
    workspaceId: 1, packMedia: true, project: saved,
  }), undefined)

  await click('Import workspace')
  expect(panel.querySelector('input')?.value).toBe('Sunday')
  await click('Import')
  expect(ipc).toHaveBeenCalledWith('workspace_import', { token: 7, name: 'Sunday' }, undefined)
  expect(panel.textContent).toContain('Workspace imported.')
  expect(currentId).toBe(1)
  await act(async () => {
    const select = panel.querySelector('select')!
    select.value = '2'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await click('Switch workspace')
  expect(currentId).toBe(2)
  expect(container.textContent).toContain('Imported service')
  expect(container.textContent).toContain('Could not close the old Kiosk.')
  expect(container.querySelector('.workspace-selector option:checked')?.textContent).toBe('Sunday (current)')
})

it('protects unsaved playlist changes when native Studio requests close', async () => {
  vi.spyOn(bridge, 'desktop', 'get').mockReturnValue(true)
  let requestClose: (() => void) | undefined
  vi.spyOn(bridge, 'listenStudioCloseRequested').mockImplementation(async receive => {
    requestClose = receive
    return () => {}
  })
  const service: Project = { ...saved, playlists: [{
    ...saved.playlists[0], children: [{ id: 'song', title: 'Song', kind: 'audio', path: '/audio/song.mp3' }],
  }] }
  vi.spyOn(bridge, 'loadProject').mockResolvedValue(service)
  const invoke = vi.fn(async (command: string) => command === 'list_workspaces'
    ? { currentId: 1, workspaces: [{ id: 1, name: 'Current' }] }
    : undefined)
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke })
  await openStudio()
  await act(async () => container.querySelector<HTMLButtonElement>('.playlist-link')!.click())
  await openDialog('Remove all')
  await openDialog('Remove all cues')
  await act(async () => requestClose?.())
  expect(container.querySelector('dialog[aria-label="Unsaved changes"]')).toBeTruthy()
  expect(invoke).not.toHaveBeenCalledWith('close_studio', expect.anything(), undefined)
  await openDialog('Keep editing')
  expect(container.querySelector('dialog[aria-label="Unsaved changes"]')).toBeNull()
  await act(async () => requestClose?.())
  await openDialog('Discard changes')
  expect(invoke.mock.calls.some(([command]) => command === 'close_studio')).toBe(true)
})
