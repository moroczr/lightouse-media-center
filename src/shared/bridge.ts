import { invoke, isTauri } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { addBrowserSlideBackground, loadBrowserSlideSettings, saveBrowserDefaultSlideTheme } from './browserSlideSettings'
import {
  type AudienceCue, type AudienceTextCue, type BibleCatalog, type BibleDownloadProgress, type BiblePreferences, type BibleSettings, type Book, type Cue, type Display, type Group, type BackgroundImage, type MediaEntry, type MediaFile, type PlaybackAction, type Project,
  type KioskHistoryEntry, type Reference, type SavedProject, type SlideKind, type SlideSettings, type Source, type Stage, type TextCue, type Theme, type Verse, emptyStage, hasPlayback, normalizeProject,
} from './model'
import { formatScriptureCue, readAdjacentVerses, verseLabel } from './scripture'
import { readLanguage, translate, type Message } from './messages'
import { startVerseSearchWorker, type BibleData } from './verseSearchWorker'

export const desktop = isTauri()
function dialogLabels(title: Message, filter?: Message) {
  const language = readLanguage()
  return {
    title: translate(language, title),
    filterName: filter ? translate(language, filter) : undefined,
  }
}

const fadeKey = 'lighthouse-playback-fade'
const projectKey = 'lighthouse-project-v1'
const backgroundKey = 'nemesa-kiosk-background'
const backgroundEvent = 'kiosk-background-updated'
const slideSettingsEvent = 'slide-settings-updated'
const stageEvent = 'lighthouse-stage'
const kioskHistoryEvent = 'kiosk-history-updated'
const kioskCueShownEvent = 'kiosk-cue-shown'
const channel = desktop ? null : new BroadcastChannel(stageEvent)
const browserFiles = new Map<string, { file: File; media: MediaFile }>()
const browserFolders = new Map<string, Set<string>>()
const browserUrls = new Map<string, string>()
let popup: Window | null = null
let browserStage: Stage = { ...emptyStage, fade: !desktop && localStorage.getItem(fadeKey) === 'true' }
let browserKioskHistory: KioskHistoryEntry[] = []

type VerseSearchEntry = {
  translation: string
  source: Promise<BibleData> | ReturnType<typeof startVerseSearchWorker>
  pending: number
}

let verseSearch: VerseSearchEntry | undefined

function releaseSearchEntry(entry: VerseSearchEntry) {
  if (entry.pending > 0) return
  if ('dispose' in entry.source) {
    if (verseSearch !== entry) entry.source.dispose()
  } else if (verseSearch === entry) {
    verseSearch = undefined
  }
}

function clearSearchCache(translation?: string) {
  const entry = verseSearch
  if (entry && (translation === undefined || entry.translation === translation)) {
    verseSearch = undefined
    releaseSearchEntry(entry)
  }
}

async function searchVerseText(translation: string, query: string, signal?: AbortSignal) {
  if (signal?.aborted) return []
  if (verseSearch?.translation !== translation) {
    clearSearchCache()
    verseSearch = {
      translation, source: invoke<BibleData>('bible_search_data', { translation }), pending: 0,
    }
  }

  const entry = verseSearch
  entry.pending++
  try {
    if (entry.source instanceof Promise) {
      const data = await entry.source
      if (signal?.aborted) return []
      // In-flight callers share this worker even if the cache has moved on to another translation.
      if (entry.source instanceof Promise) {
        entry.source = startVerseSearchWorker(data, () => {
          if (verseSearch === entry) clearSearchCache()
        })
      }
    }
    return await entry.source.search(query, signal)
  } finally {
    entry.pending--
    releaseSearchEntry(entry)
  }
}

export const bible = {
  clearSearchCache,
  selectSearchTranslation: (translation: string) => {
    if (verseSearch?.translation !== translation) clearSearchCache()
  },
  search: searchVerseText,
  settings: async () => desktop ? invoke<BibleSettings>('load_bible_settings') : { databases: [], defaultId: null },
  saveSettings: (preferences: BiblePreferences) => invoke<BibleSettings>('save_bible_settings', { preferences }),
  catalog: () => invoke<BibleCatalog>('fetch_bible_catalog'),
  download: async (revision: string, id: string) => {
    const settings = await invoke<BibleSettings>('download_bible', { revision, id })
    clearSearchCache(id)
    return settings
  },
  onDownloadProgress: (callback: (progress: BibleDownloadProgress) => void) =>
    listen<BibleDownloadProgress>('bible-download-progress', event => callback(event.payload)),
  remove: async (id: string) => {
    const settings = await invoke<BibleSettings>('remove_bible', { id })
    clearSearchCache(id)
    return settings
  },
  books: (translation: string) => invoke<Book[]>('books', { translation }),
  verses: (translation: string, book: string, chapter: number) => invoke<Verse[]>('verses', { translation, book, chapter }),
}

export async function adjacentVerses({ translation, book, chapter, verse }: Reference) {
  const books = await bible.books(translation)
  const current = books.find(entry => entry.id === book)
  if (!current) throw new Error('This book is unavailable in the selected translation.')
  return readAdjacentVerses(books, { book: current, chapter, verse },
    (bookId, number) => bible.verses(translation, bookId, number))
}

export async function loadProject(): Promise<Project | null> {
  const saved: SavedProject | null = desktop
    ? await invoke('load_project')
    : JSON.parse(localStorage.getItem(projectKey) ?? 'null')
  if (saved === null) return null
  if (!Array.isArray(saved.playlists)) throw new Error('Invalid workspace format.')
  const project = normalizeProject(saved)
  if (!desktop) return project

  const booksByTranslation = new Map<string, Promise<Book[]>>()
  async function updateScriptureTitles(group: Group): Promise<Group> {
    const children = await Promise.all(group.children.map(async item => {
      if (item.kind === 'playlist') return updateScriptureTitles(item)
      if (item.kind !== 'scripture') return item
      const { translation, book, chapter, verse } = item.reference
      let request = booksByTranslation.get(translation)
      if (!request) {
        request = bible.books(translation).catch(() => [])
        booksByTranslation.set(translation, request)
      }
      const match = (await request).find(entry => entry.id === book)
      return match ? { ...item, title: verseLabel({ book: match, chapter, verse }) } : item
    }))
    return { ...group, children }
  }
  return { ...project, playlists: await Promise.all(project.playlists.map(updateScriptureTitles)) }
}

export function saveProject(project: Project, workspaceId?: number): Promise<void> {
  if (desktop) return invoke('save_project', { project, workspaceId })
  localStorage.setItem(projectKey, JSON.stringify(project))
  return Promise.resolve()
}

export async function loadKioskBackground(): Promise<BackgroundImage | null> {
  if (desktop) return invoke('load_kiosk_background')
  const saved = localStorage.getItem(backgroundKey)
  return saved ? JSON.parse(saved) : null
}

export async function listenKioskBackground(callback: (background: BackgroundImage | null) => void) {
  if (desktop) return listen<BackgroundImage | null>(backgroundEvent, event => callback(event.payload))
  const local = (event: Event) => callback((event as CustomEvent<BackgroundImage | null>).detail)
  const remote = (event: StorageEvent) => {
    if (event.key === backgroundKey) callback(event.newValue ? JSON.parse(event.newValue) : null)
  }
  window.addEventListener(backgroundEvent, local)
  window.addEventListener('storage', remote)
  return () => {
    window.removeEventListener(backgroundEvent, local)
    window.removeEventListener('storage', remote)
  }
}

async function validateBackground(url: string) {
  const image = new Image()
  image.src = url
  try { await image.decode() }
  catch { throw new Error('The selected image could not be opened.') }
  return image
}

export async function saveKioskBackground(background: BackgroundImage | null) {
  if (background) await validateBackground(background.url)
  if (desktop) return invoke<void>('save_kiosk_background', { background })
  try {
    if (background) localStorage.setItem(backgroundKey, JSON.stringify(background))
    else localStorage.removeItem(backgroundKey)
  } catch (reason) {
    if (reason instanceof DOMException && reason.name === 'QuotaExceededError') {
      throw new Error('This image is too large for the browser preview. Choose a smaller image.')
    }
    throw reason
  }
  window.dispatchEvent(new CustomEvent(backgroundEvent, { detail: background }))
}

function publishBrowserStage(next: Stage) {
  browserStage = next
  channel?.postMessage({ type: 'stage', stage: next })
  window.dispatchEvent(new CustomEvent<Stage>(stageEvent, { detail: next }))
}

export async function listenStage(callback: (stage: Stage) => void) {
  if (desktop) return listen<Stage>('stage-updated', event => callback(event.payload))
  const local = (event: Event) => callback((event as CustomEvent<Stage>).detail)
  const remote = (event: MessageEvent) => {
    if (event.data?.type === 'stage') {
      browserStage = event.data.stage
      callback(browserStage)
    }
    if (location.hash.startsWith('#kiosk')) return
    if (event.data?.type === 'ready') {
      channel?.postMessage({ type: 'stage', stage: browserStage })
    }
    if (event.data?.type === 'image-error') applyBrowserImageError(event.data.revision)
    if (event.data?.type === 'stage-acknowledged') applyBrowserAcknowledgement(event.data.revision)
    if (event.data?.type === 'report') {
      const { revision, playbackRevision, report } = event.data
      if (browserStage.revision !== revision || browserStage.playbackRevision !== playbackRevision || !hasPlayback(browserStage.cue)) return
      publishBrowserStage({
        ...browserStage,
        position: report.position,
        duration: report.duration,
        ended: browserStage.ended || (browserStage.playing && report.ended && !report.error),
        playing: browserStage.playing && !report.ended && !report.error,
        error: report.error ?? browserStage.error,
      })
    }
  }
  window.addEventListener(stageEvent, local)
  channel?.addEventListener('message', remote)
  if (location.hash.startsWith('#kiosk')) channel?.postMessage({ type: 'ready' })
  return () => {
    window.removeEventListener(stageEvent, local)
    channel?.removeEventListener('message', remote)
  }
}

export function getStage(): Promise<Stage> {
  return desktop ? invoke('get_stage') : Promise.resolve(browserStage)
}

function applyBrowserAcknowledgement(revision: number) {
  if (browserStage.revision === revision && browserStage.kioskRevision !== revision) {
    publishBrowserStage({ ...browserStage, kioskRevision: revision })
  }
}

export async function acknowledgeKioskStage(revision: number) {
  if (desktop) return invoke<void>('acknowledge_kiosk_stage', { revision })
  if (location.hash.startsWith('#kiosk')) channel?.postMessage({ type: 'stage-acknowledged', revision })
  else applyBrowserAcknowledgement(revision)
}

export async function recordKioskCue(cue: AudienceCue) {
  // Media and Bible lookup create new cue IDs each time an item is sent.
  const itemKey = cue.kind === 'scripture'
    ? [cue.reference.translation, cue.reference.book, cue.reference.chapter, cue.reference.verse]
    : 'url' in cue ? cue.url : cue.id
  const entry: KioskHistoryEntry = { id: JSON.stringify([cue.kind, itemKey]), cue, shownAt: Date.now() }
  if (desktop) return invoke<void>('record_kiosk_cue', { entry })
  channel?.postMessage({ type: kioskCueShownEvent, entry })
  window.dispatchEvent(new CustomEvent(kioskCueShownEvent, { detail: entry }))
}

export async function getKioskHistory(): Promise<KioskHistoryEntry[]> {
  return desktop ? invoke('get_kiosk_history') : browserKioskHistory
}

export function mergeKioskHistory(history: KioskHistoryEntry[], updates: KioskHistoryEntry[]) {
  const merged = new Map(updates.map(entry => [entry.id, entry]))
  for (const entry of history) {
    const update = merged.get(entry.id)
    if (!update || update.shownAt < entry.shownAt) merged.set(entry.id, entry)
  }
  return [...merged.values()].sort((a, b) => b.shownAt - a.shownAt)
}

export async function listenKioskHistory(callback: (entries: KioskHistoryEntry[]) => void) {
  if (desktop) return listen<KioskHistoryEntry>(kioskHistoryEvent, event => callback([event.payload]))
  function record(entry: KioskHistoryEntry) {
    browserKioskHistory = mergeKioskHistory(browserKioskHistory, [entry])
    callback([entry])
  }
  const local = (event: Event) => record((event as CustomEvent<KioskHistoryEntry>).detail)
  const remote = (event: MessageEvent) => {
    if (event.data?.type === kioskCueShownEvent) record(event.data.entry)
  }
  window.addEventListener(kioskCueShownEvent, local)
  channel?.addEventListener('message', remote)
  return () => {
    window.removeEventListener(kioskCueShownEvent, local)
    channel?.removeEventListener('message', remote)
  }
}

export function present(cue: AudienceCue | null, expectedRevision?: number, workspaceId?: number): Promise<Stage> {
  if (desktop) return invoke('present', { cue, expectedRevision, workspaceId })
  if (expectedRevision !== undefined && browserStage.revision !== expectedRevision) return Promise.resolve(browserStage)
  const next = {
    ...emptyStage,
    cue,
    blackout: browserStage.blackout,
    volume: browserStage.volume,
    muted: browserStage.muted,
    fade: browserStage.fade,
    revision: browserStage.revision + 1,
    playing: hasPlayback(cue),
  }
  publishBrowserStage(next)
  return Promise.resolve(next)
}

export async function updateLiveTheme(revision: number, theme: Theme, workspaceId?: number) {
  if (desktop) return invoke<Stage>('update_live_theme', { revision, theme, workspaceId })
  const cue = browserStage.cue
  if (browserStage.revision !== revision || (cue?.kind !== 'text' && cue?.kind !== 'scripture')) return browserStage
  const next = { ...browserStage, cue: { ...cue, theme } }
  publishBrowserStage(next)
  return next
}

export async function setBlackout(blackout: boolean) {
  if (desktop) return invoke<Stage>('set_blackout', { blackout })
  const next = { ...browserStage, blackout }
  publishBrowserStage(next)
  return next
}

export async function controlPlayback(revision: number, action: PlaybackAction) {
  if (desktop) return invoke<Stage>('control_playback', { revision, action })
  const changesOutput = action.kind === 'volume' || action.kind === 'mute' || action.kind === 'fade'
  if (!changesOutput && (browserStage.revision !== revision || !hasPlayback(browserStage.cue))) return browserStage
  if ((action.kind === 'seek' || action.kind === 'skip') && browserStage.duration <= 0) return browserStage
  const next = { ...browserStage }
  let position: number | undefined
  switch (action.kind) {
    case 'play':
      next.playing = true
      next.error = null
      if (next.duration > 0 && next.position >= next.duration) position = 0
      break
    case 'stop':
      next.playing = false
      position = 0
      break
    case 'pause':
      next.playing = false
      break
    case 'seek':
      position = action.position
      break
    case 'skip':
      position = next.position + action.seconds
      break
    case 'volume':
      next.volume = Math.max(0, Math.min(action.volume, 1))
      break
    case 'mute':
      next.muted = action.muted
      break
    case 'fade':
      localStorage.setItem(fadeKey, String(action.enabled))
      next.fade = action.enabled
      break
  }
  if (!changesOutput) {
    next.ended = false
    next.playbackRevision++
  }
  if (position !== undefined) {
    next.position = Math.max(0, Math.min(position, next.duration))
    next.seek = { revision: next.playbackRevision, position: next.position }
  }
  publishBrowserStage(next)
  return next
}

export interface PlaybackReport {
  position: number
  duration: number
  ended: boolean
  error: string | null
}

export async function reportPlayback(revision: number, playbackRevision: number, report: PlaybackReport) {
  if (desktop) return invoke<void>('report_playback', { revision, playbackRevision, report })
  channel?.postMessage({ type: 'report', revision, playbackRevision, report })
}

function applyBrowserImageError(revision: number) {
  if (browserStage.revision === revision && browserStage.cue?.kind === 'image') {
    publishBrowserStage({ ...browserStage, error: 'The image could not be displayed on Kiosk.' })
  }
}

export async function reportImageError(revision: number) {
  if (desktop) return invoke<void>('report_image_error', { revision })
  if (location.hash.startsWith('#kiosk')) channel?.postMessage({ type: 'image-error', revision })
  else applyBrowserImageError(revision)
}

export async function displays(): Promise<Display[]> {
  if (desktop) return invoke('list_displays')
  return [{ id: 'browser', name: 'Browser window', width: screen.width, height: screen.height, studio: false }]
}

export async function isKioskOpen() {
  return desktop ? invoke<boolean>('kiosk_open') : !!popup && !popup.closed
}

export async function listenStudioCloseRequested(callback: () => void) {
  return listen('studio-close-requested', callback)
}

export async function listenKioskClosed(callback: () => void) {
  return desktop ? listen('kiosk-closed', callback) : () => {}
}

export async function openKiosk(displayId: string) {
  if (desktop) return invoke<void>('open_kiosk', { displayId })
  if (browserStage.kioskRevision != null) publishBrowserStage({ ...browserStage, kioskRevision: null })
  popup = window.open('/#kiosk', 'lighthouse-kiosk', 'popup,width=1000,height=580')
  if (!popup) throw new Error('Allow pop-ups to open the preview Kiosk.')
  popup.focus()
}

export async function closeKiosk() {
  if (desktop) return invoke<void>('close_kiosk')
  popup?.close()
  popup = null
}

function fileInput(accept: string, folder = false): Promise<File[]> {
  return new Promise(resolve => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = accept
    input.webkitdirectory = folder
    input.hidden = true
    const finish = () => {
      resolve(Array.from(input.files ?? []))
      input.remove()
    }
    input.onchange = finish
    input.oncancel = finish
    document.body.append(input)
    input.click()
  })
}

export function pickKioskBackground() {
  return pickBackground('Choose the Kiosk background')
}

async function pickBackground(title: Message): Promise<BackgroundImage | null> {
  if (desktop) return invoke('pick_kiosk_background', dialogLabels(title, 'Images'))
  const [file] = await fileInput('image/png,image/jpeg,image/webp')
  if (!file) return null
  if (file.size > 10 * 1024 * 1024) throw new Error('Choose an image smaller than 10 MB.')
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
    throw new Error('Choose a PNG, JPEG, or WebP image.')
  }
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error('The selected image could not be read.'))
    reader.readAsDataURL(file)
  })
  return { name: file.name, url }
}

function makeBackgroundThumbnail(image: HTMLImageElement) {
  const scale = Math.min(1, 200 / Math.max(image.naturalWidth, image.naturalHeight))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
  const context = canvas.getContext('2d')
  if (!context) return undefined
  context.drawImage(image, 0, 0, canvas.width, canvas.height)
  return canvas.toDataURL('image/webp', 0.8)
}

export const slideSettings = {
  load: () => desktop ? invoke<SlideSettings>('load_slide_settings') : loadBrowserSlideSettings(),
  image: (id: Theme, workspaceId: number, thumbnail: boolean) =>
    invoke<string>('load_slide_background', { id, workspaceId, thumbnail }),
  saveDefault: async (kind: SlideKind, theme: Theme | null) => {
    if (desktop) await invoke<void>('save_default_slide_theme', { kind, theme })
    else {
      saveBrowserDefaultSlideTheme(kind, theme)
      channel?.postMessage({ type: slideSettingsEvent })
    }
  },
  importBackground: async () => {
    const background = await pickBackground('Choose a slide background')
    if (!background) return false
    const image = await validateBackground(background.url)
    if (desktop) {
      const thumbnail = makeBackgroundThumbnail(image)
      await invoke<void>('add_slide_background', { background, thumbnail })
    }
    else {
      await addBrowserSlideBackground(background)
      channel?.postMessage({ type: slideSettingsEvent })
    }
    return true
  },
  listen: async (onUpdate: () => void) => {
    if (desktop) return listen(slideSettingsEvent, onUpdate)
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === slideSettingsEvent) onUpdate()
    }
    channel?.addEventListener('message', onMessage)
    return () => channel?.removeEventListener('message', onMessage)
  },
}

const extensions = {
  video: ['.mp4', '.m4v', '.mov', '.webm', '.ogv'],
  audio: ['.mp3', '.m4a', '.aac', '.wav', '.ogg', '.oga', '.flac', '.opus'],
  image: ['.png', '.jpg', '.jpeg', '.webp'],
} satisfies Record<MediaFile['kind'], string[]>
const mediaKinds = Object.keys(extensions) as MediaFile['kind'][]

function registerFile(file: File, scope: string): MediaFile | null {
  const extension = file.name.slice(file.name.lastIndexOf('.')).toLowerCase()
  const kind = mediaKinds.find(kind => extensions[kind].includes(extension))
  if (!kind) return null
  const pickedPath = file.webkitRelativePath
  const path = `${scope}/${pickedPath || file.name}`
  const relativePath = pickedPath ? pickedPath.slice(pickedPath.indexOf('/') + 1) : undefined
  const media = { name: file.name, kind, path, relativePath }
  browserFiles.set(path, { file, media })
  return media
}

export async function pickMedia(kind?: MediaFile['kind']) {
  if (desktop) {
    const labels = { audio: 'Audio', video: 'Video', image: 'Images' } as const
    const filter = kind ? labels[kind] : 'All media'
    return invoke<MediaFile | null>('pick_media', { kind, ...dialogLabels('Open a media file', filter) })
  }
  const accept = (kind ? extensions[kind] : Object.values(extensions).flat()).join(',')
  const [file] = await fileInput(accept)
  const item = file ? registerFile(file, crypto.randomUUID()) : null
  if (file && (!item || (kind && item.kind !== kind))) throw new Error('Choose a supported file of the selected media type.')
  return item
}

export async function pickFolder(title: Message = 'Add a media source') {
  if (desktop) return invoke<Source | null>('pick_folder', dialogLabels(title))
  const files = await fileInput('', true)
  if (!files.length) return null
  const name = files[0].webkitRelativePath.split('/')[0]
  const id = crypto.randomUUID()
  const folders = new Set<string>()
  for (const file of files) {
    const parent = file.webkitRelativePath.split('/').slice(1, -1).join('/')
    if (parent) folders.add(parent)
    registerFile(file, id)
  }
  browserFolders.set(id, folders)
  return { id, name, path: id }
}

export async function listMedia(source: Source, scope: { folder: string; recursive: boolean }): Promise<MediaEntry[]> {
  if (desktop) return invoke<MediaEntry[]>('list_media', { path: source.path, ...scope })
  const folders = Array.from(browserFolders.get(source.path) ?? [], relativePath => ({
    kind: 'folder' as const, relativePath,
  }))
  const files = Array.from(browserFiles.values(), entry => entry.media)
    .filter(file => file.path.startsWith(`${source.path}/`))
  return [...folders, ...files]
}

async function mediaUrl(path: string) {
  if (desktop) return invoke<string>('authorize_media', { path })
  const file = browserFiles.get(path)?.file
  if (!file) throw new Error('Select the media file again in this browser session.')
  let url = browserUrls.get(path)
  if (!url) {
    url = URL.createObjectURL(file)
    browserUrls.set(path, url)
  }
  return url
}

export async function resolveCue(cue: Exclude<Cue, TextCue> | AudienceTextCue): Promise<AudienceCue> {
  const base = { id: cue.id, title: cue.title, kind: cue.kind }
  if (cue.kind === 'text') return cue
  if (cue.kind === 'scripture') {
    const { translation, book, chapter, verse } = cue.reference
    const [books, chapterVerses] = await Promise.all([
      bible.books(translation),
      bible.verses(translation, book, chapter),
    ])
    const matchedBook = books.find(entry => entry.id === book)
    const matchedVerse = chapterVerses.find(row => row.verse === verse)
    if (!matchedBook || !matchedVerse?.text) throw new Error('This verse is unavailable in the selected translation.')
    return formatScriptureCue(cue, { ...matchedVerse, book: matchedBook, chapter })
  }
  return { ...base, kind: cue.kind, url: await mediaUrl(cue.path) }
}
