import { WorkspaceTransfer, type WorkspaceChange, type WorkspaceList } from './WorkspaceTransfer'
import { invoke } from '@tauri-apps/api/core'
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import {
  AudioLines, Ban, ChevronDown, ChevronLeft, ChevronRight, CircleAlert, Columns2, FolderPlus,
  Image as ImageIcon, Keyboard, ListMusic, ListPlus,
  Monitor, MonitorOff, Paintbrush, PanelLeftClose, PanelLeftOpen, Pencil, Play, Plus, RadioTower, Save, Settings,
  Trash2, Type, Volume2, VolumeX, X,
} from 'lucide-react'
import { COMMAND_KEY } from '../shared/commandKey'
import { LanguagePicker, useLanguage } from '../shared/i18n'
import { translateError } from '../shared/messages'
import { useKioskBackground, useStage } from '../shared/presentationSubscriptions'
import { useSlideThemes } from '../shared/SlideThemes'
import {
  bible, closeKiosk, desktop, displays, isKioskOpen, listenKioskClosed, listenStudioCloseRequested, loadProject, openKiosk, pickFolder,
  controlPlayback, present, resolveCue, saveProject, setBlackout, slideSettings, updateLiveTheme,
} from '../shared/bridge'
import {
  builtInSlideDefaults, copyLibraryTextSlide, findCueAncestors, flatten, hasPlayback, mediaCue, normalizeTextSlideFolder, starterProject, textSlideCues, updateGroup,
  type AudienceCue, type AudienceScriptureCue, type Cue, type Display, type Group, type Item, type MediaFile,
  type LibraryTextSlide, type PlaybackAction, type Project, type ScriptureCue, type Source, type TextCue, type TextSlide, type Theme, welcomePreview,
} from '../shared/model'
import { formatScriptureCue, verseLabel, type PassageVerse } from '../shared/scripture'
import { ActionPanel, panelShortcut, type ActionGroup } from './ActionPanel'
import { CueList, ItemIcon } from './CueList'
import { CuePickerDialog } from './CuePickerDialog'
import { Dialog, NameEditor, TextEditor } from './Editors'
import { KioskBackgroundEditor } from './KioskBackgroundEditor'
import { KioskHistory } from './KioskHistory'
import { ScriptureEditor, type ScriptureLookup } from './ScriptureEditor'
import { MediaBrowser, type MediaFilter } from './MediaBrowser'
import { TextSlideImport } from './TextSlideImport'
import { TextSlideLibrary, type LibrarySlideSelection } from './TextSlideLibrary'
import { Preview } from './Preview'
import { SettingsDialog } from './Settings'
import { useCueDrag, type CueListPlacement, type CueListPosition, type PreviewDropTarget } from './useCueDrag'
import type { ViewMode } from './ViewModeSwitch'
import { defineTabs, TabList } from './TabList'
import { cueTabOptions, toolTabOptions, workspaceTabOptions, type SourceTab, type ToolTab, type WorkspaceTab } from './workspaceTabs'
import { WorkspaceDivider } from './WorkspaceDivider'

type Editor =
  | { kind: 'settings' }
  | { kind: 'kiosk-background' }
  | { kind: 'pick-cue'; parent: string; tab: SourceTab }
  | { kind: 'one-off'; parent: string }
  | { kind: 'playlist'; parent: string }
  | { kind: 'save-playlist' }
  | { kind: 'remove-all' }
  | { kind: 'switch-playlist'; destination: Group | null }
  | { kind: 'rename'; parent: string | null; existing: Item }
  | { kind: 'remove'; parent: string | null; item: Item }
  | { kind: 'remove-source'; source: Source }
  | { kind: 'import-slides'; folder: string }
  | { kind: 'delete-library'; folder: string }
  | { kind: 'delete-saved-slide'; item: LibraryTextSlide }

type TextPanel =
  | { kind: 'library' }
  | { kind: 'new-library' }
  | { kind: 'rename-library'; folder: string }
  | { kind: 'saved-slide'; folder: string; existing?: TextSlide }
  | { kind: 'cue'; existing: TextSlide }

type SendSource = 'playlist' | 'playlist-drop' | 'direct'
type AutomaticAdvance = { revision: number; signal: AbortSignal }

const autoPlayDelayMs = 2000
const stillCueDurationMs = 5000

const workspaceTabs = defineTabs('workspace', workspaceTabOptions)
const cueTabs = defineTabs<WorkspaceTab>('workspace', cueTabOptions)
const toolTabs = defineTabs('workspace', toolTabOptions)

function errorText(reason: unknown) {
  return reason instanceof Error ? reason.message : String(reason)
}

function playlistPath(root: Group, target: string): Group[] | undefined {
  if (root.id === target) return [root]
  for (const item of root.children) {
    if (item.kind !== 'playlist') continue
    const path = playlistPath(item, target)
    if (path) return [root, ...path]
  }
}

function moveRelative<T extends { id: string }>(items: T[], itemId: string, { anchorId, side }: CueListPlacement) {
  const from = items.findIndex(item => item.id === itemId)
  const anchor = items.findIndex(item => item.id === anchorId)
  if (from < 0 || anchor < 0 || from === anchor) return items
  const to = anchor + (side === 'after' ? 1 : 0) - (from < anchor ? 1 : 0)
  if (from === to) return items
  const reordered = [...items]
  const [moved] = reordered.splice(from, 1)
  reordered.splice(to, 0, moved)
  return reordered
}

function isInSlideLibrary(path: string, library: string) {
  return path === library || path.startsWith(`${library}/`)
}

function useResolvedCue(item: Exclude<Cue, TextCue> | undefined) {
  const [resolved, setResolved] = useState<{ item: Exclude<Cue, TextCue>; cue: AudienceCue | null; error: string }>()

  useEffect(() => {
    if (!item) return
    let current = true
    void resolveCue(item).then(cue => {
      if (current) setResolved({ item, cue, error: '' })
    }).catch(reason => {
      if (current) setResolved({ item, cue: null, error: errorText(reason) })
    })
    return () => { current = false }
  }, [item])

  return resolved?.item === item ? resolved : undefined
}

type WorkspaceLoad =
  | { status: 'loading' }
  | { status: 'failed'; message: string }
  | { status: 'setup' }
  | { status: 'ready'; saved: Project | null; list?: WorkspaceList }

export default function Studio() {
  const { t } = useLanguage()
  const [workspace, setWorkspace] = useState<WorkspaceLoad>({ status: 'loading' })
  const [name, setName] = useState('')
  const [setupError, setSetupError] = useState('')
  const [workspaceWarning, setWorkspaceWarning] = useState('')
  const [creating, setCreating] = useState(false)
  const [closeRequests, setCloseRequests] = useState(0)
  const studioCloseRequested = useEffectEvent(() => {
    if (workspace.status === 'ready') setCloseRequests(count => count + 1)
    else if (!creating) void invoke('close_studio')
  })
  useEffect(() => {
    if (!desktop) return
    let active = true
    let cleanup: (() => void) | undefined
    void listenStudioCloseRequested(() => {
      if (active) studioCloseRequested()
    }).then(unlisten => {
      if (active) {
        cleanup = unlisten
        return invoke('enable_studio_close_guard')
      }
      unlisten()
    }).catch(reason => console.error('Could not register Studio close handler.', reason))
    return () => { active = false; cleanup?.() }
  }, [])

  const loading = workspace.status === 'loading'

  async function load(previousId?: number | null): Promise<WorkspaceLoad> {
    const list = desktop ? await invoke<WorkspaceList>('list_workspaces') : undefined
    if (list && list.currentId === null) return { status: 'setup' }
    if (workspace.status === 'ready' && list?.currentId === previousId) {
      return { ...workspace, list }
    }
    return { status: 'ready', saved: await loadProject(), list }
  }

  useEffect(() => {
    if (!loading) return
    let active = true
    void load().then(next => {
      if (active) setWorkspace(next)
    }).catch(reason => {
      if (active) setWorkspace({ status: 'failed', message: errorText(reason) })
    })
    return () => { active = false }
  }, [loading])

  async function create() {
    setCreating(true)
    setSetupError('')
    try {
      const change = await invoke<WorkspaceChange>('create_workspace', { name })
      setWorkspaceWarning(change?.warnings.join(' · ') ?? '')
      setName('')
      setWorkspace({ status: 'loading' })
    } catch (reason) {
      setSetupError(errorText(reason))
      try {
        const next = await load()
        if (next.status === 'ready') {
          setWorkspaceWarning(errorText(reason))
          setWorkspace(next)
        }
      } catch {
        // The current selection remains unknown. The setup form keeps the original error visible.
      }
    } finally {
      setCreating(false)
    }
  }

  if (workspace.status === 'ready') {
    return <StudioWorkspace key={workspace.list?.currentId ?? 'browser'} saved={workspace.saved}
      closeRequests={closeRequests} workspaceWarning={workspaceWarning} workspaces={workspace.list} onWorkspacesChanged={async change => {
        try {
          const next = await load(workspace.list?.currentId)
          setWorkspaceWarning(change?.warnings.join(' · ') ?? '')
          if (next.status === 'ready' && next.list?.currentId !== workspace.list?.currentId) bible.clearSearchCache()
          setWorkspace(next)
        } catch (reason) {
          setWorkspace({ status: 'failed', message: errorText(reason) })
        }
      }} />
  }

  return (
    <main className="workspace-startup">
      {workspace.status === 'failed' ? <>
        <p role="alert">{t('Could not open the workspace: {detail}', { detail: translateError(t, workspace.message) })}</p>
        <button type="button" className="button" onClick={() => setWorkspace({ status: 'loading' })}>{t('Retry')}</button>
      </> : workspace.status === 'setup' ? <form className="editor workspace-setup" onSubmit={event => {
        event.preventDefault()
        if (!creating && name.trim()) void create()
      }}>
        <h1>{t('Set up your workspace')}</h1>
        <LanguagePicker disabled={creating} />
        <label>{t('Workspace name')}
          <input required autoFocus maxLength={120} disabled={creating} value={name} onChange={event => setName(event.target.value)} />
        </label>
        <button type="submit" className="button button-primary" disabled={creating || !name.trim()}>{t('Create')}</button>
        {setupError && <p role="alert">{translateError(t, setupError)}</p>}
      </form> : <p role="status">{t('Loading workspace…')}</p>}
    </main>
  )
}

function preferredDisplay(displays: Display[], savedId: string | null) {
  const exact = displays.find(display => display.id === savedId)
  if (exact || !savedId) return exact

  // Native monitor IDs end in :x:y. A uniquely named monitor can move between launches.
  const monitorName = (id: string) => /^(.*):-?\d+:-?\d+$/.exec(id)?.[1]
  const name = monitorName(savedId)
  if (!name) return undefined
  const matches = displays.filter(display => monitorName(display.id) === name)
  return matches.length === 1 ? matches[0] : undefined
}

function emptyPlaylist(): Group {
  return { id: crypto.randomUUID(), kind: 'playlist', title: '', children: [] }
}

function StudioWorkspace({ saved, workspaces, closeRequests, workspaceWarning, onWorkspacesChanged }: {
  saved: Project | null; workspaces?: WorkspaceList; closeRequests: number; workspaceWarning: string; onWorkspacesChanged: (change?: WorkspaceChange) => Promise<void>
}) {
  const { t } = useLanguage()
  const workspaceId = workspaces?.currentId ?? undefined
  const [project, setProject] = useState<Project>(saved ?? starterProject)
  const [saveError, setSaveError] = useState('')
  const lastWrite = useRef(project)
  const [persisted, setPersisted] = useState(project)
  const [active, updatePlaylist] = useState<Group>(emptyPlaylist)
  const original = persisted.playlists.find(list => list.id === active.id)
  const dirty = useMemo(() => original
    ? active !== original && JSON.stringify(active) !== JSON.stringify(original)
    : active.children.length > 0, [active, original])
  const [savingPlaylist, setSavingPlaylist] = useState(false)
  const [autoPlay, setAutoPlay] = useState(false)
  const [listPlayback, setListPlayback] = useState<{ playlistId: string; revision: number }>()
  const [cueId, setCueId] = useState<string | null>(null)
  const [displayList, setDisplayList] = useState<Display[]>([])
  const [kiosk, setKiosk] = useState(false)
  const [displayBusy, setDisplayBusy] = useState(false)
  const [expanded, setExpanded] = useState(() => new Set(['worship']))
  const { stage, error: stageSyncError } = useStage()
  const kioskReady = kiosk && !stageSyncError && stage.kioskRevision === stage.revision
  const kioskStatus = kioskReady ? 'Kiosk connected' : kiosk ? 'Syncing Kiosk…' : 'Kiosk on standby'
  const [liveTextCues, setLiveTextCues] = useState<TextCue[]>([])
  const { settings: themeSettings, error: themeError, reload: reloadThemes } = useSlideThemes()
  const [savingTextTheme, setSavingTextTheme] = useState(false)
  const textTheme = themeSettings?.defaultThemes.text ?? builtInSlideDefaults.text
  const { background, error: backgroundError } = useKioskBackground()
  const workspace = useRef<HTMLDivElement>(null)
  const [panelOpen, setPanelOpen] = useState(false)
  const [editor, setEditor] = useState<Editor | null>(null)
  const [tab, setTab] = useState<WorkspaceTab>('cues')
  const cuePanel = useRef<HTMLElement>(null)
  const [cueFocusRequest, setCueFocusRequest] = useState(0)
  const [toolTab, setToolTab] = useState<ToolTab>('media')
  const [splitView, setSplitView] = useState(false)
  const [cuePaneWidth, setCuePaneWidth] = useState(42)
  const visibleTool = splitView ? toolTab : tab
  const [mediaSelection, setMediaSelection] = useState<MediaFile>()
  const scriptureLookup = useRef<ScriptureLookup>(null)
  const [versePreview, setVersePreview] = useState<AudienceScriptureCue>()
  const [slideSelection, setSlideSelection] = useState<LibrarySlideSelection>()
  const [destinations, setDestinations] = useState<Partial<Record<SourceTab, string>>>({})
  const [scriptureEdit, setScriptureEdit] = useState<ScriptureCue>()
  const [bibleSettingsRevision, setBibleSettingsRevision] = useState(0)
  const [textPanel, setTextPanel] = useState<TextPanel>({ kind: 'library' })
  const [libraryLocation, setLibraryLocation] = useState<{ revision: number; folder?: string; selectedId?: string }>({ revision: 0 })
  const [mediaFilter, setMediaFilter] = useState<MediaFilter>('all')
  const [scriptureView, setScriptureView] = useState<ViewMode>('list')
  const [mediaView, setMediaView] = useState<ViewMode>('list')
  const [textLibraryView, setTextLibraryView] = useState<ViewMode>('list')
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null)
  const [transmitting, setTransmitting] = useState(false)
  const transmittingRef = useRef(false)
  const pendingSend = useRef<AbortController | null>(null)
  useLayoutEffect(() => () => pendingSend.current?.abort(), [])
  const saves = useRef(Promise.resolve(true))
  const [slideDirty, setSlideDirty] = useState(false)
  const [oneOffDirty, setOneOffDirty] = useState(false)
  const textDirty = slideDirty || oneOffDirty
  const [leavePrompt, setLeavePrompt] = useState<{ resolve: (leave: boolean) => void }>()
  const leavePending = useRef(false)
  const [leaveSaving, setLeaveSaving] = useState(false)
  const [leaveTitle, setLeaveTitle] = useState('')
  const handledCloseRequests = useRef(closeRequests)
  const pendingWrite = useRef(0)
  useEffect(() => {
    if (desktop) return
    function warn(event: BeforeUnloadEvent) {
      if (!dirty && !textDirty && !saveError && !pendingWrite.current) return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty, textDirty, saveError])
  const displayInUse = useRef<string | null>(null)
  const displayOperation = useRef(0)
  const drag = useCueDrag(dropCue, moveItem)
  const draggedItem = drag.preview?.item
  const canDropIntoPlaylist = draggedItem && 'add' in draggedItem && draggedItem.add

  const currentCueId = stage.cue?.id
  const liveTextIndex = stage.cue?.kind === 'text' ? liveTextCues.findIndex(cue => cue.id === currentCueId) : -1
  const sequence = useMemo(() => flatten(active.children), [active])
  const index = sequence.findIndex(item => item.id === cueId)
  const queued = sequence[index]
  const mediaPreview = useMemo(() => mediaSelection && mediaCue(mediaSelection), [mediaSelection])
  const slidePreview = useMemo(() => slideSelection && textSlideCues(slideSelection.item.slide)[slideSelection.index], [slideSelection])
  const browserPreview = tab === 'media' ? mediaPreview
    : tab === 'scripture' && !scriptureEdit ? versePreview
    : tab === 'text' && textPanel.kind === 'library' ? slidePreview : undefined
  const resolvedQueue = useResolvedCue(queued?.kind === 'text' ? undefined : queued)
  const resolvedMedia = useResolvedCue(visibleTool === 'media' ? mediaPreview : undefined)
  const resolved = browserPreview ? resolvedMedia : resolvedQueue
  const upcoming = browserPreview ?? queued
  const next = upcoming?.kind === 'text' ? { ...upcoming, theme: textTheme }
    : browserPreview?.kind === 'scripture' ? browserPreview : resolved?.cue ?? null
  const savedDisplay = preferredDisplay(displayList, project.displayId)
  const display = savedDisplay ?? displayList.find(item => !item.studio) ?? displayList[0]
  const firstCue = sequence[0]
  const standby = !kiosk && stage.revision === 0 && !stage.cue && !desktop
    && active.id === 'sunday' && queued?.id !== welcomePreview.id
    && firstCue?.kind === 'text' && firstCue.id === welcomePreview.id ? { ...firstCue, theme: textTheme } : null

  const scriptureTarget = toolDestination('scripture')
  const textTarget = toolDestination('text')

  function toolDestination(tool: SourceTab) {
    const parent = destinations[tool]
    return parent && parent !== active.id ? playlistPath(active, parent)?.at(-1) ?? active : active
  }

  function selectTab(nextTab: WorkspaceTab) {
    setTab(nextTab)
    if (nextTab === 'cues') setCueFocusRequest(current => current + 1)
    else setToolTab(nextTab)
  }

  function activateTab(nextTab: WorkspaceTab, focusInput = false) {
    selectTab(nextTab)
    if (!focusInput) {
      workspaceTabs.focus(nextTab)
      return
    }
    // The combined tab group focuses new tools on commit.
    if (splitView || nextTab === tab) window.requestAnimationFrame(() => workspaceTabs.focusInput(nextTab))
  }

  function toolPanelProps(id: ToolTab) {
    function focusTool() {
      if (splitView) setTab(id)
    }
    return {
      ...workspaceTabs.panelProps(id, visibleTool), tabIndex: 0,
      onFocusCapture: focusTool, onPointerDownCapture: focusTool,
    }
  }

  function showCueList() {
    setDestinations({})
    setScriptureEdit(undefined)
    if (textPanel.kind === 'cue') setTextPanel({ kind: 'library' })
    selectTab('cues')
  }

  function showLibrary(folder?: string, selectedId?: string) {
    setLibraryLocation(current => ({ revision: current.revision + 1, folder, selectedId }))
    setTextPanel({ kind: 'library' })
  }

  function tell(text: string, error = false) {
    setNotice({ text, error })
  }

  // Settings and playlists share one storage record. Merge each write with the
  // last successful playlist snapshot so an unrelated setting cannot save a draft.
  function writeWorkspace(settings: Project, changeLists?: (lists: Group[]) => Group[]) {
    pendingWrite.current++
    const write = saves.current.then(async () => {
      const lists = lastWrite.current.playlists
      const next = { ...settings, playlists: changeLists ? changeLists(lists) : lists }
      await saveProject(next, workspaceId)
      lastWrite.current = next
      setPersisted(next)
      setSaveError('')
      return true
    }).catch(reason => {
      setSaveError(`Could not save changes: ${errorText(reason)}`)
      return false
    }).finally(() => { pendingWrite.current-- })
    saves.current = write
    return write
  }

  async function beforeLeave() {
    if (leavePending.current) return false
    leavePending.current = true
    try {
      const saved = await saves.current
      const persistedList = lastWrite.current.playlists.find(list => list.id === active.id)
      const unsavedPlaylist = persistedList ? JSON.stringify(persistedList) !== JSON.stringify(active) : !!active.children.length
      if (saved && !unsavedPlaylist && !textDirty) return true
      setLeaveTitle(active.title)
      return await new Promise<boolean>(resolve => setLeavePrompt({ resolve }))
    } finally {
      leavePending.current = false
    }
  }

  function finishLeave(leave: boolean) {
    leavePrompt?.resolve(leave)
    setLeavePrompt(undefined)
  }

  const requestClose = useEffectEvent(async () => {
    if (!await beforeLeave()) return
    try { await invoke('close_studio') }
    catch (reason) { tell(errorText(reason), true) }
  })
  useEffect(() => {
    if (closeRequests === handledCloseRequests.current) return
    handledCloseRequests.current = closeRequests
    void requestClose()
  }, [closeRequests])

  useEffect(() => {
    const panel = cuePanel.current
    if (tab !== 'cues' || !panel) return
    const focused = document.activeElement
    if (focused !== panel && panel.contains(focused)) return

    const target = panel.querySelector<HTMLElement>('.cue-row--next > .cue-select')
      ?? panel.querySelector<HTMLElement>('.cue-select')
      ?? panel
    target.focus()
  }, [tab, cueFocusRequest])

  useEffect(() => {
    if (project !== lastWrite.current && project !== (saved ?? starterProject)) void writeWorkspace(project)
  }, [project, saved])

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(null), notice.error ? 7200 : 3500)
    return () => window.clearTimeout(timer)
  }, [notice])

  useEffect(() => {
    if (!kiosk || !currentCueId) return
    const ancestors = findCueAncestors(active.children, currentCueId)
    if (!ancestors?.length) return

    setExpanded(current => ancestors.every(id => current.has(id))
      ? current
      : new Set([...current, ...ancestors]))
  }, [active, currentCueId, kiosk, stage.revision])

  useEffect(() => {
    const cue = stage.cue
    if ((!themeSettings && !themeError) || cue?.kind !== 'text' || cue.theme === textTheme) return
    void updateLiveTheme(stage.revision, textTheme, workspaceId).catch(reason => {
      setNotice({ text: errorText(reason), error: true })
    })
  }, [stage.cue, stage.revision, textTheme, themeSettings, themeError])

  const updatePolledDisplays = useEffectEvent((available: Display[], showing?: boolean) => {
    if (available.length !== displayList.length || available.some((item, index) => {
      const current = displayList[index]
      return item.id !== current.id || item.name !== current.name || item.studio !== current.studio
        || item.width !== current.width || item.height !== current.height
    })) {
      setDisplayList(available)
    }
    if (showing !== undefined && showing !== kiosk) setKiosk(showing)
  })

  useEffect(() => {
    let active = true
    let pending = false
    let cleanup: (() => void) | undefined
    void listenKioskClosed(() => {
      if (!active) return
      displayInUse.current = null
      setKiosk(false)
    }).then(unlisten => {
      if (active) cleanup = unlisten
      else unlisten()
    }).catch(reason => { if (active) tell(errorText(reason), true) })

    async function pollDisplays() {
      if (pending) return
      pending = true
      const operation = displayOperation.current
      try {
        const [available, showing] = await Promise.all([displays(), isKioskOpen()])
        if (!active || operation !== displayOperation.current || operation % 2 !== 0) return
        const target = displayInUse.current
        const disconnected = target !== null && !available.some(item => item.id === target)
        updatePolledDisplays(available, disconnected ? undefined : showing)
        if (disconnected) {
          displayInUse.current = null
          await closeKiosk()
          if (!active) return
          setKiosk(false)
          tell('Kiosk display disconnected. Choose a display to reopen it.', true)
        } else if (!showing) {
          displayInUse.current = null
        }
      } catch (reason) {
        if (active) tell(errorText(reason), true)
      } finally {
        pending = false
      }
    }
    void pollDisplays()
    const timer = window.setInterval(() => void pollDisplays(), 5_000)
    return () => { active = false; window.clearInterval(timer); cleanup?.() }
  }, [])

  function openPlaylist(destination: Group | null) {
    const root = destination ?? emptyPlaylist()
    setListPlayback(undefined)
    updatePlaylist(root)
    setCueId(flatten(root.children)[0]?.id ?? null)
    showCueList()
    setEditor(null)
  }

  function selectPlaylist(destination: Group | null) {
    if (destination?.id === active.id) selectTab('cues')
    else if (dirty) setEditor({ kind: 'switch-playlist', destination })
    else openPlaylist(destination)
  }

  async function savePlaylist(title: string) {
    const snapshot = { ...active, title }
    setEditor(null)
    setSavingPlaylist(true)
    const written = await writeWorkspace(project, lists => original
      ? lists.map(list => list.id === snapshot.id ? snapshot : list)
      : [...lists, snapshot])
    if (written) updatePlaylist(current => current === active ? snapshot : { ...current, title })
    setSavingPlaylist(false)
    return written
  }

  function cueItem(id: string | undefined, branchId?: string) {
    if (branchId) setExpanded(current => new Set(current).add(branchId))
    if (id) {
      setCueId(id)
      if (splitView) setTab('cues')
    } else tell('This playlist group is empty.')
  }

  function nudge(direction: -1 | 1) {
    const candidate = sequence[(index < 0 ? sequence.length : index) + direction]
    if (candidate) {
      setCueId(candidate.id)
      if (browserPreview) activateTab('cues')
    }
  }

  function send(item: Cue, source: SendSource, textCues?: TextCue[], automatic?: AutomaticAdvance) {
    return transmit(() => resolveCue(item.kind === 'text' ? { ...item, theme: textTheme } : item), source, textCues, automatic)
  }

  async function transmit(loadCue: () => AudienceCue | Promise<AudienceCue>, source: SendSource, textCues: TextCue[] = [],
    automatic?: AutomaticAdvance) {
    if (transmittingRef.current) return false
    const expectedRevision = automatic?.revision ?? stage.revision
    const controller = new AbortController()
    pendingSend.current = controller
    const cancelled = () => controller.signal.aborted || automatic?.signal.aborted
    transmittingRef.current = true
    setTransmitting(true)
    try {
      const cue = await loadCue()
      if (cancelled()) return false
      const shown = await present(cue, expectedRevision, workspaceId)
      if (controller.signal.aborted || shown.revision !== expectedRevision + 1 || shown.cue?.id !== cue.id) return false
      setListPlayback(source === 'direct' ? undefined : { playlistId: active.id, revision: shown.revision })
      setLiveTextCues(textCues)
      if (source === 'playlist') {
        const currentIndex = sequence.findIndex(candidate => candidate.id === cue.id)
        setCueId(current => automatic || current === cue.id ? sequence[currentIndex + 1]?.id ?? null : current)
      }
      if (!kiosk) tell('Cue staged. Launch Kiosk to present it.')
      return true
    } catch (reason) {
      if (cancelled()) return false
      if (automatic) setAutoPlay(false)
      tell(errorText(reason), true)
      return false
    } finally {
      pendingSend.current = null
      transmittingRef.current = false
      if (!controller.signal.aborted) setTransmitting(false)
    }
  }

  const replay = useRef<(cue: AudienceCue) => void>(() => {})
  useLayoutEffect(() => {
    replay.current = cue => void transmit(() => cue, 'direct')
  })
  const replayHistoryCue = useCallback((cue: AudienceCue) => replay.current(cue), [])

  const liveIndex = sequence.findIndex(item => item.id === currentCueId)
  const following = liveIndex >= 0 ? sequence[liveIndex + 1] : undefined
  const canAutoPlay = autoPlay && kiosk && !stage.error && listPlayback?.playlistId === active.id
    && listPlayback.revision === stage.revision
  const timedMedia = hasPlayback(stage.cue)
  const advanceAutomatically = useEffectEvent((item: Cue, revision: number, signal: AbortSignal) => {
    void send(item, 'playlist', [], { revision, signal })
  })

  useEffect(() => {
    if (!canAutoPlay || !following || (timedMedia && !stage.ended)) return
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      advanceAutomatically(following, stage.revision, controller.signal)
    }, autoPlayDelayMs + (timedMedia ? 0 : stillCueDurationMs))
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [canAutoPlay, following, timedMedia, stage.ended, stage.revision])

  async function changeTextTheme(theme: Theme) {
    if (theme === textTheme || savingTextTheme) return
    setSavingTextTheme(true)
    try {
      await slideSettings.saveDefault('text', theme)
      await reloadThemes()
    } catch (reason) {
      tell(errorText(reason), true)
    } finally {
      setSavingTextTheme(false)
    }
  }

  function sendLibrarySlide({ item, index }: LibrarySlideSelection) {
    const cues = textSlideCues(item.slide)
    if (cues[index]) void send(cues[index], 'direct', cues)
  }

  function showAdjacentTextSlide(direction: -1 | 1) {
    if (liveTextIndex < 0 || transmittingRef.current) return
    const cue = liveTextCues[liveTextIndex + direction]
    if (cue) void updateStage(present({ ...cue, theme: textTheme }, stage.revision, workspaceId))
  }

  function goLive() {
    if (!upcoming || !next) return
    if (browserPreview?.kind === 'scripture') {
      scriptureLookup.current?.presentSelection()
      return
    }
    if (browserPreview?.kind === 'text' && slideSelection) {
      sendLibrarySlide(slideSelection)
      return
    }
    void send(upcoming, browserPreview ? 'direct' : 'playlist')
  }

  function takeCue(id: string) {
    const cue = sequence.find(item => item.id === id)
    if (cue) void send(cue, 'playlist')
  }

  function dropCue(id: string, destination: PreviewDropTarget) {
    const cue = sequence.find(item => item.id === id)
    if (!cue) return
    if (destination === 'live') void send(cue, 'playlist-drop')
    else cueItem(cue.id)
  }

  function showAdjacentVerse(verse: PassageVerse) {
    const cue = stage.cue
    if (cue?.kind !== 'scripture' || transmittingRef.current) return
    const updated = formatScriptureCue({
      ...cue,
      title: verseLabel(verse),
      reference: { translation: cue.reference.translation, book: verse.book.id, chapter: verse.chapter, verse: verse.verse },
    }, verse)
    void updateStage(present(updated, stage.revision, workspaceId))
  }

  async function toggleKiosk() {
    displayOperation.current++
    setDisplayBusy(true)
    try {
      if (kiosk) {
        await closeKiosk()
        displayInUse.current = null
        setKiosk(false)
      } else if (display) {
        await openKiosk(display.id)
        if (!project.displayId || (savedDisplay && project.displayId !== display.id)) {
          setProject(current => ({ ...current, displayId: display.id }))
        }
        displayInUse.current = display.id
        setKiosk(true)
      }
    } catch (reason) {
      tell(errorText(reason), true)
    } finally {
      displayOperation.current++
      setDisplayBusy(false)
    }
  }

  async function updateStage(action: ReturnType<typeof present>) {
    try { return await action }
    catch (reason) { tell(errorText(reason), true) }
  }

  function toggleBlackout() {
    void updateStage(setBlackout(!stage.blackout))
  }

  useEffect(() => {
    function switchTab(event: KeyboardEvent, id: WorkspaceTab) {
      if (editor?.kind === 'pick-cue') {
        if (id === 'cues' || id === 'history') return
        if (!event.repeat) setEditor({ ...editor, tab: id })
      } else {
        if (panelOpen || editor || document.querySelector('dialog[open]')) return
        if (!event.repeat) activateTab(id, id !== 'cues')
      }
      event.preventDefault()
    }

    // Option can produce a symbol (including @ in Bible search). Match the
    // physical number row before focused controls interpret that character.
    function numberShortcut(event: KeyboardEvent) {
      if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing || event.defaultPrevented) return
      const digit = event.code ? /^Digit([1-4])$/.exec(event.code)?.[1] : event.key
      const tab = workspaceTabOptions.find(option => 'digit' in option && option.digit === digit)
      if (!tab) return
      switchTab(event, tab.id)
      if (event.defaultPrevented) event.stopPropagation()
    }

    function shortcuts(event: KeyboardEvent) {
      if (event.altKey || event[COMMAND_KEY.other] || event.isComposing || event.defaultPrevented) return
      const target = event.target
      const dialogOpen = panelOpen || editor || document.querySelector('dialog[open]')
      if (event[COMMAND_KEY.pressed] && event.shiftKey && event.key.toUpperCase() === 'P') {
        event.preventDefault()
        if (!event.repeat && (panelOpen || (!dialogOpen && !drag.preview))) setPanelOpen(!panelOpen)
        return
      }
      if (event[COMMAND_KEY.pressed] && !event.shiftKey && event.key === 'Enter' && tab === 'cues' && !dialogOpen && queued) {
        event.preventDefault()
        if (!event.repeat) goLive()
        return
      }
      if (event.repeat) return
      if (event[COMMAND_KEY.pressed]) {
        const shortcut = `${event.shiftKey ? 'Shift+' : ''}${event.key.toUpperCase()}`
        if (shortcut === 'Shift+B') {
          event.preventDefault()
          toggleBlackout()
          return
        }
        const tool = toolTabOptions.find(option => option.letter === shortcut)
        if (tool) switchTab(event, tool.id)
        return
      }
      if (dialogOpen || (target instanceof HTMLElement && target.closest('input, textarea, select, button, summary, [contenteditable]'))) return
      if (tab === 'cues') {
        if (event.key === 'ArrowUp' && (index > 0 || index < 0)) { event.preventDefault(); nudge(-1) }
        if (event.key === 'ArrowDown') { event.preventDefault(); nudge(1) }
        if (event.key === 'Enter' && queued && next) { event.preventDefault(); goLive() }
      }
    }

    window.addEventListener('keydown', numberShortcut, true)
    window.addEventListener('keydown', shortcuts)
    return () => {
      window.removeEventListener('keydown', numberShortcut, true)
      window.removeEventListener('keydown', shortcuts)
    }
  })

  function addItem(parent: string, item: Item) {
    const path = playlistPath(active, parent)
    if (!path) {
      tell('The destination playlist is unavailable.', true)
      return
    }
    updatePlaylist(root => updateGroup(root, parent, group => ({ ...group, children: [...group.children, item] })))
    if (parent !== active.id || item.kind === 'text') {
      setExpanded(current => new Set([...current, ...path.slice(1).map(group => group.id), ...(item.kind === 'text' ? [item.id] : [])]))
    }
    if (item.kind !== 'playlist') setCueId(flatten([item])[0]?.id ?? null)
    return true
  }

  function addWorkspaceItem(parent: string, item: Item) {
    if (!addItem(parent, item)) return false
    tell(t('Added “{name}” to playlist.', { name: item.title }))
    return true
  }

  function openCuePicker(parent: string) {
    setEditor({ kind: 'pick-cue', parent, tab: 'media' })
  }

  function addPickedCue(parent: string, item: Item) {
    if (addWorkspaceItem(parent, item)) setEditor(null)
  }

  function finishCueEdit(tool: 'text' | 'scripture') {
    if (tool === 'text') setTextPanel({ kind: 'library' })
    else setScriptureEdit(undefined)
    setDestinations(current => ({ ...current, [tool]: undefined }))
    activateTab('cues')
  }

  function saveItem(parent: string, item: TextSlide | ScriptureCue, existing: TextSlide | ScriptureCue) {
    updatePlaylist(root => updateGroup(root, parent, group => ({
      ...group, children: group.children.map(child => child.id === item.id ? item : child),
    })))
    if (item.kind === 'text' && existing.kind === 'text') {
      setExpanded(current => new Set(current).add(item.id))
      const oldIndex = textSlideCues(existing).findIndex(cue => cue.id === cueId)
      const cues = textSlideCues(item)
      if (oldIndex >= 0 && !cues.some(cue => cue.id === cueId)) {
        setCueId(cues[Math.min(oldIndex, cues.length - 1)]?.id ?? null)
      }
    }

    const shown = stage.cue
    if (item.kind === 'scripture' && existing.kind === 'scripture' && shown?.kind === 'scripture'
      && shown.id === item.id && item.theme !== existing.theme) {
      void updateStage(updateLiveTheme(stage.revision, item.theme, workspaceId))
    }
    finishCueEdit(item.kind)
  }

  function createSlideLibrary(name: string) {
    const folder = normalizeTextSlideFolder(name)
    if (!folder) return t('Enter a library name.')
    if (project.slideLibraries.some(path => path.toLocaleLowerCase() === folder.toLocaleLowerCase())) {
      return t('A slide library with this name already exists.')
    }
    setProject(current => ({ ...current, slideLibraries: [...current.slideLibraries, folder] }))
    showLibrary(folder)
  }

  function renameSlideLibrary(folder: string, name: string) {
    const leaf = normalizeTextSlideFolder(name)
    if (!leaf) return t('Enter a library name.')
    if (name.includes('/')) return t('Enter a name without a slash.')

    const renamed = folder.slice(0, folder.lastIndexOf('/') + 1) + leaf
    const target = renamed.toLocaleLowerCase()
    if (project.slideLibraries.some(path => !isInSlideLibrary(path, folder) && isInSlideLibrary(path.toLocaleLowerCase(), target))) {
      return t('A slide library with this name already exists.')
    }

    if (renamed !== folder) {
      const renamePath = (path: string) => renamed + path.slice(folder.length)
      setProject(current => ({
        ...current,
        slideLibraries: current.slideLibraries.map(path => isInSlideLibrary(path, folder) ? renamePath(path) : path),
        textLibrary: current.textLibrary.map(item => isInSlideLibrary(item.folder, folder)
          ? { ...item, folder: renamePath(item.folder) } : item),
      }))
    }
    setTextPanel({ kind: 'library' })
    activateTab('text', true)
  }

  function deleteSavedContent(removal: Extract<Editor, { kind: 'delete-library' | 'delete-saved-slide' }>) {
    if (removal.kind === 'delete-library') {
      setProject(current => ({
        ...current,
        slideLibraries: current.slideLibraries.filter(path => !isInSlideLibrary(path, removal.folder)),
        textLibrary: current.textLibrary.filter(item => !isInSlideLibrary(item.folder, removal.folder)),
      }))
    } else {
      setProject(current => ({
        ...current, textLibrary: current.textLibrary.filter(item => item.slide.id !== removal.item.slide.id),
      }))
    }
    setEditor(null)
    activateTab('text', true)
  }

  function saveLibraryTextSlide(slide: TextSlide, folder: string) {
    if (!project.slideLibraries.includes(folder)) return t('This slide library is unavailable.')
    setProject(current => ({
      ...current,
      textLibrary: [...current.textLibrary.filter(item => item.slide.id !== slide.id), { folder, slide }],
    }))
    showLibrary(folder, slide.id)
  }

  async function addSource() {
    const source = await pickFolder()
    if (!source) return false
    setProject(current => current.sources.some(item => item.path === source.path)
      ? current
      : { ...current, sources: [...current.sources, source] })
    return true
  }

  function removeSource(id: string) {
    setProject(current => ({ ...current, sources: current.sources.filter(source => source.id !== id) }))
    setEditor(null)
  }

  function editItem(item: Item, parent: string) {
    if (item.kind === 'text' || item.kind === 'scripture') {
      setDestinations(current => ({ ...current, [item.kind]: parent }))
      if (item.kind === 'text') setTextPanel({ kind: 'cue', existing: item })
      else setScriptureEdit(item)
      activateTab(item.kind, true)
    } else setEditor({ kind: 'rename', parent, existing: item })
  }

  function moveItem({ playlistId, itemId, slideId }: CueListPosition, placement: CueListPlacement) {
    updatePlaylist(root => updateGroup(root, playlistId, group => {
      if (slideId === undefined) {
        const children = moveRelative(group.children, itemId, placement)
        return children === group.children ? group : { ...group, children }
      }

      return {
        ...group,
        children: group.children.map(item => {
          if (item.kind !== 'text' || item.id !== slideId) return item
          const entries = moveRelative(item.entries, itemId, placement)
          return entries === item.entries ? item : { ...item, entries }
        }),
      }
    }))
  }

  async function removeItem(item: Item, parent: string | null) {
    if (!parent) {
      setEditor(null)
      setSavingPlaylist(true)
      const written = await writeWorkspace(project, lists => lists.filter(list => list.id !== item.id))
      if (written && item.id === active.id) openPlaylist(null)
      setSavingPlaylist(false)
      return
    } else {
      const removedSelected = flatten([item]).some(cue => cue.id === cueId)
      const withoutItem = (root: Group) => updateGroup(root, parent, group => ({
        ...group, children: group.children.filter(child => child.id !== item.id),
      }))
      const updated = withoutItem(active)
      const containsCue = (destination: Group, id: string) =>
        playlistPath(updated, destination.id)?.at(-1)?.children.some(child => child.id === id)
      if (scriptureEdit && !containsCue(scriptureTarget, scriptureEdit.id)) setScriptureEdit(undefined)
      if (textPanel.kind === 'cue' && !containsCue(textTarget, textPanel.existing.id)) {
        setTextPanel({ kind: 'library' })
      }
      updatePlaylist(withoutItem)
      if (removedSelected) setCueId(flatten(updated.children)[index]?.id ?? null)
    }
    setEditor(null)
  }

  function addPlaylist(name: string, parent: string) {
    const group: Group = { id: crypto.randomUUID(), kind: 'playlist', title: name, children: [] }
    if (addItem(parent, group)) setEditor(null)
  }

  function rename(item: Item, parent: string | null, title: string) {
    if (parent) {
      updatePlaylist(root => updateGroup(root, parent, group => ({
        ...group, children: group.children.map(child => child.id === item.id ? { ...child, title } : child),
      })))
    } else updatePlaylist(root => ({ ...root, title }))
    setEditor(null)
  }

  const title = editor?.kind === 'playlist' ? t('New nested playlist')
    : editor?.kind === 'save-playlist' ? t('Save playlist')
    : editor?.kind === 'switch-playlist' ? t('Discard changes?')
    : editor?.kind === 'remove-all' ? t('Remove all cues?')
    : editor?.kind === 'rename' ? t(editor.existing.kind === 'playlist' ? 'Rename playlist' : 'Rename cue')
    : editor?.kind === 'kiosk-background' ? t('Kiosk background')
    : editor?.kind === 'remove' || editor?.kind === 'remove-source' ? t('Remove from workspace')
    : editor?.kind === 'import-slides' ? t('Import text file')
    : editor?.kind === 'delete-library' ? t('Delete library')
    : editor?.kind === 'delete-saved-slide' ? t('Delete saved slide')
    : t('New one-off text slide')

  const sidebarAction = sidebarOpen ? t('Collapse sidebar') : t('Expand sidebar')
  const savingLibrary = !saveError && (persisted.textLibrary !== project.textLibrary
    || persisted.slideLibraries !== project.slideLibraries)

  function changeSplitView(enabled: boolean) {
    setSplitView(enabled)
    setTab('cues')
  }

  function actionGroups(): ActionGroup[] {
    const command = COMMAND_KEY.label
    const playback = (action: PlaybackAction) => void updateStage(controlPlayback(stage.revision, action))
    const groups: ActionGroup[] = [
      { title: t('Cue controls'), actions: [
        { label: t('Go live'), icon: RadioTower, shortcut: `${command}+Enter`, keywords: 'play send kiosk',
          disabled: !upcoming || !next || transmitting, run: goLive },
        { label: t('Add cue'), icon: Plus, keywords: 'add item to cue list playlist', disabled: savingPlaylist, run: () => openCuePicker(active.id) },
        { label: t('Previous'), icon: ChevronLeft, disabled: index === 0 || !sequence.length, run: () => nudge(-1) },
        { label: t('Next'), icon: ChevronRight, disabled: index < 0 || index >= sequence.length - 1, run: () => nudge(1) },
        { label: t('Auto play'), icon: Play, checked: autoPlay, run: () => setAutoPlay(!autoPlay) },
        { label: t('Blackout'), icon: Ban, shortcut: `${command}+Shift+B`, checked: stage.blackout, run: toggleBlackout },
      ] },
      { title: t('Presentation workspace'), actions: [
        { label: t('Split view'), icon: Columns2, checked: splitView, run: () => changeSplitView(!splitView) },
        { label: sidebarAction, icon: sidebarOpen ? PanelLeftClose : PanelLeftOpen,
          keywords: sidebarOpen ? 'shrink left pane' : 'expand left pane', run: () => setSidebarOpen(!sidebarOpen) },
        ...workspaceTabOptions.map(({ id, icon, label, shortcut }) => ({
          label: t(label), icon, shortcut, run: () => activateTab(id, id !== 'cues'),
        })),
        { label: t('Settings'), icon: Settings, run: () => setEditor({ kind: 'settings' }) },
      ] },
      { title: t('Playlist actions'), actions: [
        { label: t('Save playlist'), icon: Save, disabled: !dirty || savingPlaylist, run: () => setEditor({ kind: 'save-playlist' }) },
        { label: t('New playlist'), icon: ListPlus, disabled: savingPlaylist || (!original && !dirty), run: () => selectPlaylist(null) },
        { label: t('Rename playlist'), icon: Pencil, disabled: !original || savingPlaylist,
          run: () => setEditor({ kind: 'rename', parent: null, existing: active }) },
        { label: t('New nested playlist'), icon: FolderPlus, disabled: savingPlaylist, run: () => setEditor({ kind: 'playlist', parent: active.id }) },
        { label: t('One-off text slide'), icon: Type, disabled: savingPlaylist, run: () => setEditor({ kind: 'one-off', parent: active.id }) },
        { label: t('Remove all cues'), icon: Paintbrush, disabled: !active.children.length || savingPlaylist, run: () => setEditor({ kind: 'remove-all' }) },
      ] },
      { title: t('Kiosk controls'), actions: [
        { label: t(kiosk ? 'Close Kiosk' : 'Launch Kiosk'), icon: kiosk ? MonitorOff : Monitor,
          disabled: !display || displayBusy, run: () => void toggleKiosk() },
        { label: t('Kiosk background'), icon: ImageIcon, run: () => setEditor({ kind: 'kiosk-background' }) },
        { label: t(stage.muted ? 'Unmute Kiosk audio' : 'Mute Kiosk audio'), icon: stage.muted ? Volume2 : VolumeX,
          run: () => playback({ kind: 'mute', muted: !stage.muted }) },
        { label: t('Fade'), icon: AudioLines, checked: stage.fade, run: () => playback({ kind: 'fade', enabled: !stage.fade }) },
      ] },
    ]
    if (persisted.playlists.length) groups.push({ title: t('Playlists'), actions: persisted.playlists.map(list => ({
      label: list.title, icon: ListMusic, keywords: 'open playlist', disabled: savingPlaylist, run: () => selectPlaylist(list),
    })) })
    return groups
  }

  return (
    <div className={`studio-shell${drag.preview ? ' studio-shell--dragging' : ''}`}
      data-playlist-drop={canDropIntoPlaylist ? drag.preview?.target ?? 'ready' : undefined} {...drag.handlers}>
      <div className="workspace" ref={workspace}>
        <aside className={`sidebar${sidebarOpen ? '' : ' sidebar--collapsed'}`}>
          <div className="sidebar-kiosk" role="group" aria-label={t('Kiosk controls')}>
            <div className="sidebar-kiosk-heading">
              <div className="sidebar-kiosk-status" title={t(kioskStatus)}>
                <span className={`engine-light${kioskReady ? ' engine-light--active' : ''}`} aria-hidden="true" />
                <span>{kiosk ? t('Kiosk connected') : t('Kiosk on standby')}</span>
              </div>
              <button type="button" className="icon-button" aria-label={sidebarAction} title={sidebarAction}
                aria-controls="studio-sidebar-content" aria-expanded={sidebarOpen} onClick={() => setSidebarOpen(open => !open)}>
                {sidebarOpen ? <PanelLeftClose size={17} aria-hidden="true" /> : <PanelLeftOpen size={17} aria-hidden="true" />}
              </button>
            </div>
            <div className="display-select" title={t('Kiosk display')}>
              <Monitor size={16} aria-hidden="true" />
              <select aria-label={t('Kiosk display')} title={display ? `${display.width} × ${display.height}` : t('Audience display')} value={display?.id ?? ''} disabled={kiosk || displayBusy} onChange={event => {
                const displayId = event.target.value
                setProject(current => ({ ...current, displayId }))
              }}>
                {!displayList.length && <option value="">{t('No displays')}</option>}
                {displayList.map((monitor, i) => <option value={monitor.id} key={monitor.id}>
                  {desktop ? t(monitor.studio ? 'Display {number} · {name} (Studio)' : 'Display {number} · {name}', {
                    number: i + 1, name: monitor.name === 'Unnamed display' ? t('Unnamed display') : monitor.name,
                  }) : t('Display 1 · Preview')}
                </option>)}
              </select>
              <ChevronDown className="display-chevron" size={13} aria-hidden="true" />
            </div>
            <button type="button" className={`button kiosk-button${kiosk ? ' kiosk-button--open' : ''}`}
              aria-label={t(kiosk ? 'Close Kiosk' : 'Launch Kiosk')} title={t(kiosk ? 'Close Kiosk' : 'Launch Kiosk')}
              onClick={() => void toggleKiosk()} disabled={!display || displayBusy}>
              {kiosk ? <MonitorOff size={16} aria-hidden="true" /> : <Play size={15} aria-hidden="true" />}
              <span>{t(kiosk ? 'Close Kiosk' : 'Launch Kiosk')}</span>
            </button>
          </div>
          <div id="studio-sidebar-content" className="sidebar-content" hidden={!sidebarOpen}>
            {workspaces && <WorkspaceTransfer list={workspaces} onChanged={onWorkspacesChanged}
              snapshot={async () => {
                if (!await saves.current) throw new Error('Could not save changes before workspace transfer.')
                return lastWrite.current
              }}
              beforeSwitch={beforeLeave} />}
            <section aria-labelledby="playlists-heading">
              <div className="sidebar-heading">
                <h2 id="playlists-heading">{t('Playlists')}</h2>
              </div>
              {persisted.playlists.map(list => (
                <div className="playlist-row" key={list.id}>
                  <button type="button" className={`sidebar-item playlist-link${active.id === list.id ? ' sidebar-item--active' : ''}`}
                    title={list.title} disabled={savingPlaylist} onClick={() => selectPlaylist(list)} aria-current={active.id === list.id ? 'true' : undefined}>
                    <span>{list.title}</span><span className="playlist-count">{flatten(list.children).length}</span>
                  </button>
                  <button type="button" className="icon-button playlist-remove" title={t('Remove playlist {name}', { name: list.title })}
                    aria-label={t('Remove playlist {name}', { name: list.title })} disabled={savingPlaylist}
                    onClick={() => setEditor({ kind: 'remove', parent: null, item: list })}><Trash2 size={14} aria-hidden="true" /></button>
                </div>
              ))}
            </section>
          </div>
          <div className="sidebar-utilities">
            <button type="button" className="button button-quiet settings-button" aria-label={t('Settings')} title={t('Settings')} aria-haspopup="dialog"
              onClick={() => setEditor({ kind: 'settings' })}><Settings size={17} aria-hidden="true" /><span>{t('Settings')}</span></button>
            <button type="button" className="icon-button" aria-label={t('Action panel')} title={`${t('Action panel')} (${panelShortcut})`}
              aria-keyshortcuts={`${COMMAND_KEY.aria}+Shift+P`} aria-haspopup="dialog" onClick={() => setPanelOpen(true)}>
              <Keyboard size={17} aria-hidden="true" />
            </button>
            <button type="button" className="icon-button" aria-label={t('Kiosk background')} title={t('Kiosk background')} aria-haspopup="dialog"
              onClick={() => setEditor({ kind: 'kiosk-background' })}><ImageIcon size={17} aria-hidden="true" /></button>
          </div>
        </aside>

        <main className="main">
          <div className="main-inner">
            <Preview
              stage={stage} standby={standby} background={background?.url} next={next}
              nextError={resolved?.error ?? ''}
              kiosk={kiosk} busy={transmitting}
              dropTarget={drag.preview?.target ?? null} browserDrag={!!drag.preview && !('cueId' in drag.preview.item)}
              onBlackout={toggleBlackout}
              onNavigateVerse={showAdjacentVerse}
              textNavigation={liveTextIndex >= 0 && liveTextCues.length > 1 ? {
                index: liveTextIndex, total: liveTextCues.length, onMove: showAdjacentTextSlide,
              } : undefined}
              onPlayback={action => updateStage(controlPlayback(stage.revision, action))}
            />

            {[
              workspaceWarning && t('Workspace changed with a warning: {detail}', { detail: workspaceWarning }),
              translateError(t, saveError || stage.error || ''),
              stageSyncError && t('Could not sync live output: {detail}', { detail: translateError(t, stageSyncError) }),
            ].map((problem, index) => problem && (
              <div key={index} className="problem" role="alert"><CircleAlert size={17} /> {problem}</div>
            ))}

            <div className={`cue-workspace${splitView ? ' cue-workspace--split' : ''}`}
              style={splitView ? { '--cue-pane-width': `${cuePaneWidth}%` } as CSSProperties : undefined}>
              <div className="workspace-bar">
                <div className="workspace-bar-inner">
                  <TabList tabs={splitView ? cueTabs : workspaceTabs} selected={splitView ? 'cues' : tab}
                    onChange={selectTab} label={splitView ? 'Cue List' : 'Presentation workspace'} workspace focusSearch={!splitView} />
                  <div className="workspace-browser-bar">
                    {splitView && <TabList tabs={toolTabs} selected={toolTab} onChange={id => activateTab(id, true)}
                      label="Browse cues" workspace />}
                    <div className="cue-navigation" role="group" aria-label={t('Cue controls')}>
                      <button type="button" className="button" aria-label={t('Previous')}
                        disabled={index === 0 || !sequence.length} onClick={() => nudge(-1)}
                        title={t('Cue previous item (↑)')}><ChevronLeft size={17} aria-hidden="true" /><span>{t('Previous')}</span></button>
                      <button type="button" className="button" aria-label={t('Next')}
                        disabled={index < 0 || index >= sequence.length - 1} onClick={() => nudge(1)}
                        title={t('Cue next item (↓)')}><span>{t('Next')}</span><ChevronRight size={17} aria-hidden="true" /></button>
                      <button type="button" className="button button-primary" aria-label={t('Go live')}
                        disabled={!upcoming || !next || transmitting} onClick={goLive}
                        aria-keyshortcuts={tab === 'cues' ? `Enter ${COMMAND_KEY.aria}+Enter` : undefined}
                        title={tab === 'cues'
                          ? t('Send the queued item to Kiosk (Enter or {shortcut})', { shortcut: `${COMMAND_KEY.label}+Enter` })
                          : t(browserPreview ? 'Send the previewed item to Kiosk' : 'Send the queued item to Kiosk (Enter)')}><RadioTower size={17} aria-hidden="true" /><span>{t('Go live')}</span></button>
                    </div>
                  </div>
                </div>
              </div>
              <section {...workspaceTabs.panelProps('cues', splitView ? 'cues' : tab)} ref={cuePanel} className="cue-panel" tabIndex={0}
                data-cue-drop-target="playlist" onFocus={splitView ? () => setTab('cues') : undefined}>
                <div className="cue-toolbar">
                  <div className="cue-toolbar-name">
                    <strong title={active.title}>{active.title || t('Untitled playlist')}</strong>
                    {dirty && <span>{t('Unsaved changes')}</span>}
                    {original && <button className="icon-button" aria-label={t('Rename playlist')} title={t('Rename playlist')}
                      disabled={savingPlaylist} onClick={() => setEditor({ kind: 'rename', parent: null, existing: active })}><Pencil size={14} /></button>}
                  </div>
                  <div className="cue-toolbar-actions">
                    <label className="cue-toolbar-toggle">
                      <input type="checkbox" checked={autoPlay} onChange={event => setAutoPlay(event.target.checked)} />
                      {t('Auto play')}
                    </label>
                    <label className="cue-toolbar-toggle">
                      <input type="checkbox" checked={splitView} onChange={event => changeSplitView(event.target.checked)} />
                      {t('Split view')}
                    </label>
                    {original && <button className="icon-button" aria-label={t('New playlist')} title={t('New playlist')}
                      disabled={savingPlaylist} onClick={() => selectPlaylist(null)}><ListPlus size={16} /></button>}
                    <button type="button" className="icon-button" aria-label={t('Remove all')} title={t('Remove all')}
                      disabled={!active.children.length || savingPlaylist} onClick={() => setEditor({ kind: 'remove-all' })}>
                      <Paintbrush size={16} aria-hidden="true" />
                    </button>
                    <button type="button" className="icon-button" aria-label={t('Save')} title={t('Save')}
                      disabled={!dirty || savingPlaylist} onClick={() => setEditor({ kind: 'save-playlist' })}>
                      <Save size={16} aria-hidden="true" />
                    </button>
                    <button type="button" className="icon-button" aria-label={t('Add cue')} title={t('Add cue')}
                      aria-haspopup="dialog" disabled={savingPlaylist} onClick={() => openCuePicker(active.id)}>
                      <Plus size={16} aria-hidden="true" />
                    </button>
                  </div>
                </div>
                <div className="cue-scroll">
                  <CueList root={active} selectedId={cueId} expanded={expanded}
                    current={stage.cue ? {
                      id: stage.cue.id,
                      status: stage.blackout ? 'Blackout' : kiosk ? 'Live' : 'Staged',
                    } : null}
                    onToggle={id => setExpanded(current => {
                      const next = new Set(current)
                      if (next.has(id)) next.delete(id)
                      else next.add(id)
                      return next
                    })}
                    onCue={cueItem} onGoLive={takeCue} onCuePointerDown={drag.start} onEdit={editItem} onMove={moveItem}
                    onAdd={openCuePicker} placement={drag.preview?.placement}
                    onRemove={(item, parent) => setEditor({ kind: 'remove', parent, item })}
                  />
                </div>
              </section>

              {splitView && <WorkspaceDivider width={cuePaneWidth} onResize={setCuePaneWidth} controls={workspaceTabs.panelId('cues')} />}

              <section {...toolPanelProps('media')} className="tool-panel library-panel">
                <MediaBrowser active={visibleTool === 'media'} sources={project.sources} filter={mediaFilter} onFilterChange={setMediaFilter}
                  view={mediaView} onViewChange={setMediaView} onAddFolder={addSource} busy={transmitting}
                  onRemoveFolder={source => setEditor({ kind: 'remove-source', source })}
                  onAdd={file => addWorkspaceItem(active.id, mediaCue(file))}
                  onPreview={setMediaSelection} onLive={file => void send(mediaCue(file), 'direct')}
                  onCuePointerDown={drag.start} />
              </section>

              <section {...toolPanelProps('scripture')} className="tool-panel scripture-panel">
                {scriptureEdit && (
                  <>
                    <div className="workspace-context">
                      <h2>{t('Edit scripture cue')}</h2>
                      <button type="button" className="button" onClick={() => finishCueEdit('scripture')}>{t('Cancel')}</button>
                    </div>
                    <ScriptureEditor key={scriptureEdit.id} existing={scriptureEdit}
                      active={visibleTool === 'scripture'} settingsRevision={bibleSettingsRevision} busy={transmitting}
                      view={scriptureView} onViewChange={setScriptureView}
                      onSave={cue => saveItem(scriptureTarget.id, cue, scriptureEdit)} />
                  </>
                )}
                <div className="scripture-lookup" hidden={!!scriptureEdit}>
                  <ScriptureEditor ref={scriptureLookup} active={visibleTool === 'scripture' && !scriptureEdit} settingsRevision={bibleSettingsRevision} busy={transmitting}
                    view={scriptureView} onViewChange={setScriptureView}
                    onAdd={cue => addWorkspaceItem(active.id, cue)}
                    onPreview={setVersePreview} onLive={cue => send(cue, 'direct')}
                    onCuePointerDown={drag.start} />
                </div>
              </section>

              <section {...toolPanelProps('text')} className={textPanel.kind === 'library' ? 'tool-panel library-panel' : 'tool-panel'}>
                <div className="slides-lookup" hidden={textPanel.kind !== 'library'}>
                  <TextSlideLibrary active={visibleTool === 'text' && textPanel.kind === 'library'}
                    items={project.textLibrary} libraries={project.slideLibraries}
                    key={libraryLocation.revision} selectedId={libraryLocation.selectedId} initialFolder={libraryLocation.folder}
                    theme={textTheme} view={textLibraryView} onViewChange={setTextLibraryView} busy={transmitting}
                    saving={savingLibrary} error={saveError}
                    actions={{
                      kind: 'browse',
                      backgroundBusy: savingTextTheme || (!themeSettings && !themeError),
                      onBackgroundChange: theme => void changeTextTheme(theme),
                      onCreateLibrary: () => setTextPanel({ kind: 'new-library' }),
                      onImport: folder => setEditor({ kind: 'import-slides', folder }),
                      onCreate: folder => setTextPanel({ kind: 'saved-slide', folder }),
                      onRenameLibrary: folder => setTextPanel({ kind: 'rename-library', folder }),
                      onDeleteLibrary: folder => setEditor({ kind: 'delete-library', folder }),
                      onAdd: (item, cueId) => addWorkspaceItem(active.id, copyLibraryTextSlide(item, cueId)),
                      onEdit: item => setTextPanel({ kind: 'saved-slide', folder: item.folder, existing: item.slide }),
                      onDelete: item => setEditor({ kind: 'delete-saved-slide', item }),
                      onPreview: setSlideSelection,
                      onCuePointerDown: drag.start,
                      onLive: sendLibrarySlide,
                    }} />
                </div>
                {(textPanel.kind === 'new-library' || textPanel.kind === 'rename-library') && (
                  <>
                    <div className="workspace-context">
                      <h2>{t(textPanel.kind === 'rename-library' ? 'Rename slide library' : 'New slide library')}</h2>
                      <button type="button" className="button" onClick={() => setTextPanel({ kind: 'library' })}>{t('Cancel')}</button>
                    </div>
                    {textPanel.kind === 'rename-library' ? (
                      <NameEditor label={t('Library name')} action={t('Save changes')}
                        initialValue={textPanel.folder.split('/').at(-1)} onSave={name => renameSlideLibrary(textPanel.folder, name)} />
                    ) : <NameEditor label={t('Library name')} action={t('Create library')} onSave={createSlideLibrary} />}
                  </>
                )}
                {textPanel.kind === 'cue' && (
                  <>
                    <div className="workspace-context">
                      <h2>{t('Edit text slide')}</h2>
                      <button type="button" className="button" onClick={() => finishCueEdit('text')}>{t('Cancel')}</button>
                    </div>
                    <TextEditor onDirtyChange={setSlideDirty} key={textPanel.existing.id} existing={textPanel.existing} busy={transmitting}
                      onSave={slide => saveItem(textTarget.id, slide, textPanel.existing)} />
                  </>
                )}
                {textPanel.kind === 'saved-slide' && (
                  <>
                    <div className="workspace-context">
                      <h2>{t(textPanel.existing ? 'Edit saved text slide' : 'New text slide')}</h2>
                    </div>
                    <TextEditor onDirtyChange={setSlideDirty} existing={textPanel.existing} library={{
                      folder: textPanel.folder,
                      onBack: () => setTextPanel({ kind: 'library' }),
                      onSave: slide => saveLibraryTextSlide(slide, textPanel.folder),
                    }} />
                  </>
                )}
              </section>
              <section {...toolPanelProps('history')} className="tool-panel library-panel">
                <KioskHistory active={visibleTool === 'history'} busy={transmitting} onReplay={replayHistoryCue} />
              </section>
            </div>
          </div>
        </main>
      </div>

      {drag.preview && (
        <div ref={drag.previewRef} className="cue-drag-preview" aria-hidden="true">
          <ItemIcon kind={drag.preview.item.kind} />
          <span className="cue-title">{drag.preview.item.title}</span>
        </div>
      )}

      {notice && <div className={`toast${notice.error ? ' toast--error' : ''}`} role={notice.error ? 'alert' : 'status'}>
        {notice.error ? <CircleAlert size={17} /> : <Monitor size={17} />}<span>{translateError(t, notice.text)}</span>
        <button className="icon-button" aria-label={t('Dismiss message')} onClick={() => setNotice(null)}><X size={16} /></button>
      </div>}

      {panelOpen && <ActionPanel workspace={workspace} groups={actionGroups()} onClose={() => setPanelOpen(false)} />}
      {editor?.kind === 'settings' && <SettingsDialog onClose={() => setEditor(null)}
        onBibleChange={() => setBibleSettingsRevision(revision => revision + 1)} />}
      {editor?.kind === 'pick-cue' && (
        <CuePickerDialog tab={editor.tab} onTabChange={tab => setEditor({ ...editor, tab })}
          destination={playlistPath(active, editor.parent)?.at(-1)?.title} project={project}
          settingsRevision={bibleSettingsRevision} busy={transmitting} textTheme={textTheme}
          onAdd={item => addPickedCue(editor.parent, item)}
          onCreateText={() => setEditor({ kind: 'one-off', parent: editor.parent })}
          onCreatePlaylist={() => setEditor({ kind: 'playlist', parent: editor.parent })} onClose={() => setEditor(null)} />
      )}
      {editor && editor.kind !== 'settings' && editor.kind !== 'pick-cue' && <Dialog key={editor.kind} title={title} onClose={() => setEditor(null)}>
        {editor.kind === 'save-playlist' && (original ? <div className="editor">
          <p>{t('Save changes to “{name}”?', { name: original.title })}</p>
          <div className="dialog-actions">
            <button className="button" onClick={() => setEditor(null)}>{t('Cancel')}</button>
            <button className="button button-primary" onClick={() => void savePlaylist(active.title)}>{t('Save changes')}</button>
          </div>
        </div> : <NameEditor label={t('Playlist name')} action={t('Save playlist')} onSave={name => void savePlaylist(name)} />)}
        {(editor.kind === 'remove-all' || editor.kind === 'switch-playlist') && <div className="editor">
          <p>{t(editor.kind === 'remove-all' ? 'Remove every cue from this list?' : 'Discard the unsaved changes to this cue list?')}</p>
          <div className="dialog-actions">
            <button className="button" onClick={() => setEditor(null)}>{t('Cancel')}</button>
            <button className="button button-danger" onClick={() => {
              if (editor.kind === 'switch-playlist') openPlaylist(editor.destination)
              else {
                updatePlaylist(root => ({ ...root, children: [] }))
                setCueId(null)
                showCueList()
                setEditor(null)
              }
            }}>{t(editor.kind === 'remove-all' ? 'Remove all cues' : 'Discard changes')}</button>
          </div>
        </div>}
        {editor.kind === 'import-slides' && <TextSlideImport folder={editor.folder} onCancel={() => setEditor(null)}
          onSave={slide => {
            const error = saveLibraryTextSlide(slide, editor.folder)
            if (!error) setEditor(null)
            return error
          }} />}
        {editor.kind === 'one-off' && <TextEditor onDirtyChange={setOneOffDirty} busy={transmitting} onSave={slide => addPickedCue(editor.parent, slide)} />}
        {editor.kind === 'playlist' && <NameEditor label={t('Playlist name')} action={t('Create playlist')} onSave={name => addPlaylist(name, editor.parent)} />}
        {editor.kind === 'rename' && <NameEditor label={t('Name')} action={t('Save changes')} initialValue={editor.existing.title} onSave={name => rename(editor.existing, editor.parent, name)} />}
        {editor.kind === 'kiosk-background' && <KioskBackgroundEditor background={background} loadError={backgroundError} />}
        {(editor.kind === 'delete-library' || editor.kind === 'delete-saved-slide') && <div className="editor">
          <p>{editor.kind === 'delete-library'
            ? t('Delete “{name}” and all its saved slides and sublibraries?', { name: editor.folder.split('/').at(-1) ?? editor.folder })
            : t('Delete saved slide “{name}”?', { name: editor.item.slide.title })}</p>
          <div className="dialog-actions">
            <button type="button" className="button" onClick={() => setEditor(null)}>{t('Cancel')}</button>
            <button type="button" className="button button-danger" onClick={() => deleteSavedContent(editor)}>{t('Delete')}</button>
          </div>
        </div>}
        {(editor.kind === 'remove' || editor.kind === 'remove-source') && <div className="editor">
          <p>{editor.kind === 'remove-source' ? t('Remove “{name}”?', { name: editor.source.name })
            : t(editor.item.kind === 'text' ? 'Remove “{name}” and its slides?'
              : editor.item.kind === 'playlist' && editor.item.children.length ? 'Remove “{name}” and its cues?'
              : 'Remove “{name}”?', { name: editor.item.title })}</p>
          <div className="dialog-actions">
            <button className="button" onClick={() => setEditor(null)}>{t('Cancel')}</button>
            <button className="button button-danger" onClick={() => {
              if (editor.kind === 'remove-source') removeSource(editor.source.id)
              else void removeItem(editor.item, editor.parent)
            }}>{t('Remove')}</button>
          </div>
        </div>}
      </Dialog>}
      {leavePrompt && <Dialog title={t('Unsaved changes')} onClose={() => { if (!leaveSaving) finishLeave(false) }}>
        <form className="editor" onSubmit={event => {
          event.preventDefault()
          if (!dirty || textDirty || !leaveTitle.trim() || leaveSaving) return
          setLeaveSaving(true)
          void savePlaylist(leaveTitle.trim()).then(saved => {
            if (saved) finishLeave(true)
          }).finally(() => setLeaveSaving(false))
        }}>
          <p>{t(textDirty ? 'Return to the slide editor to save, or discard your unsaved changes.'
            : dirty ? 'Save your playlist before leaving?' : 'Some changes could not be saved.')}</p>
          {!textDirty && !original && <label>{t('Playlist name')}
            <input maxLength={100} value={leaveTitle} onChange={event => setLeaveTitle(event.target.value)} />
          </label>}
          {saveError && <p role="alert">{translateError(t, saveError)}</p>}
          <div className="dialog-actions">
            <button type="button" className="button" disabled={leaveSaving} onClick={() => finishLeave(false)}>{t('Keep editing')}</button>
            <button type="button" className="button button-danger" disabled={leaveSaving} onClick={() => finishLeave(true)}>{t('Discard changes')}</button>
            {dirty && !textDirty && <button type="submit" className="button button-primary" disabled={leaveSaving || !leaveTitle.trim()}>{t('Save playlist')}</button>}
          </div>
        </form>
      </Dialog>}
    </div>
  )
}
