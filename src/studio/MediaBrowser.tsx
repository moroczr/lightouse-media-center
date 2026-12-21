import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronRight, CircleAlert, Folder, FolderOpen, FolderPlus, Search, Trash2 } from 'lucide-react'
import { useLanguage } from '../shared/i18n'
import { translateError, type Message } from '../shared/messages'
import { desktop, listMedia, pickMedia } from '../shared/bridge'
import type { MediaEntry, MediaFile, Source } from '../shared/model'
import { ItemIcon } from './CueList'
import { AddToPlaylistButton } from './Editors'
import { ResultBrowser, useResultBrowser, type BrowserItem } from './ResultBrowser'
import { ViewModeSwitch, type ViewMode } from './ViewModeSwitch'
import type { CueDragStart } from './useCueDrag'

export type MediaFilter = 'all' | MediaFile['kind']
type CatalogFile = MediaFile & { folder: string; location: string }
type CatalogFolder = { kind: 'folder'; source: Source; folder: string; name: string }
type LibraryCatalog = {
  source: Source
  folders: Set<string>
  foldersByKind: Map<MediaFile['kind'], Set<string>>
  files: CatalogFile[]
}
type MediaLocation = { kind: 'source'; id: string; folder: string } | { kind: 'file'; file: MediaFile }

const filters: { value: MediaFilter; label: Message }[] = [
  { value: 'all', label: 'All media' },
  { value: 'video', label: 'Movies' },
  { value: 'audio', label: 'Audio' },
  { value: 'image', label: 'Images' },
]

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

function parentFolder(path: string) {
  return path.slice(0, Math.max(0, path.lastIndexOf('/')))
}

function folderLabel(source: Source, folder: string) {
  return folder ? `${source.name} / ${folder.replaceAll('/', ' / ')}` : source.name
}

function folderRow(source: Source, folder: string): CatalogFolder {
  return { kind: 'folder', source, folder, name: folder ? folder.slice(folder.lastIndexOf('/') + 1) : source.name }
}

function rowKey(item: CatalogFile | CatalogFolder) {
  return item.kind === 'folder' ? JSON.stringify([item.source.id, item.folder]) : item.path
}

function addFolderPath(folders: Set<string>, folder: string) {
  for (let path = folder; path && !folders.has(path); path = parentFolder(path)) {
    folders.add(path)
  }
}

function buildCatalog(source: Source, entries: MediaEntry[]): LibraryCatalog {
  const folders = new Set<string>()
  const foldersByKind = new Map<MediaFile['kind'], Set<string>>()
  const files: CatalogFile[] = []
  for (const entry of entries) {
    const folder = entry.kind === 'folder' ? entry.relativePath : parentFolder(entry.relativePath ?? entry.name)
    addFolderPath(folders, folder)
    if (entry.kind === 'folder') continue

    let matchingFolders = foldersByKind.get(entry.kind)
    if (!matchingFolders) {
      matchingFolders = new Set()
      foldersByKind.set(entry.kind, matchingFolders)
    }
    addFolderPath(matchingFolders, folder)
    files.push({ ...entry, folder, location: folderLabel(source, folder) })
  }
  return { source, folders, foldersByKind, files }
}

export function MediaBrowser({ sources, filter, onFilterChange, view, onViewChange, onAddFolder, onRemoveFolder, active = true, busy, onSave, onAdd, onPreview, onLive, onCuePointerDown }: {
  sources: Source[];
  filter: MediaFilter;
  onFilterChange: (filter: MediaFilter) => void;
  view: ViewMode;
  onViewChange: (view: ViewMode) => void;
  onAddFolder?: () => Promise<boolean>;
  onRemoveFolder?: (source: Source) => void;
  active?: boolean;
  busy: boolean;
  onSave?: (file: MediaFile) => void;
  onAdd?: (file: MediaFile) => void;
  onPreview?: (file: MediaFile | undefined) => void;
  onLive?: (file: MediaFile) => void;
  onCuePointerDown?: CueDragStart;
}) {
  const { t } = useLanguage()
  const grid = view === 'grid'
  const [query, setQuery] = useState('')
  const [selectionKey, setSelectionKey] = useState<string>()
  const [location, setLocation] = useState<MediaLocation>()
  const [picking, setPicking] = useState(false)
  const [pickerError, setPickerError] = useState('')
  const searchInput = useRef<HTMLInputElement>(null)
  const [catalog, setCatalog] = useState<{ sources: Source[]; libraries: LibraryCatalog[]; unavailable: string[] }>()
  const source = location?.kind === 'source' ? sources.find(source => source.id === location.id) : undefined
  const folder = location?.kind === 'source' && source ? location.folder : ''
  const openedFile = location?.kind === 'file' ? location.file : undefined
  const atRoot = !source && !openedFile
  const scanAllSources = atRoot && (!!query.trim() || filter !== 'all')
  const scanSources = useMemo(() => {
    if (source) return [source]
    return scanAllSources ? sources : []
  }, [source, scanAllSources, sources])

  useEffect(() => {
    if (location?.kind === 'source' && !source) {
      setLocation(undefined)
      setSelectionKey(undefined)
      setQuery('')
    }
  }, [location, source])

  useEffect(() => {
    if (!scanSources.length) return
    let active = true
    void Promise.allSettled(scanSources.map(source => listMedia(source))).then(results => {
      if (!active) return
      const libraries: LibraryCatalog[] = []
      const unavailable: string[] = []
      results.forEach((result, index) => {
        const source = scanSources[index]
        if (result.status === 'fulfilled') libraries.push(buildCatalog(source, result.value))
        else unavailable.push(source.name)
      })
      setCatalog({ sources: scanSources, libraries, unavailable })
    })
    return () => { active = false }
  }, [scanSources])

  const current = catalog?.sources === scanSources ? catalog : undefined
  const loading = scanSources.length > 0 && !current
  const shown = useMemo(() => {
    const search = query.trim().toLocaleLowerCase()
    const matches = (value: string) => value.toLocaleLowerCase().includes(search)
    const inScope = (path: string) => search
      ? !folder || path === folder || path.startsWith(`${folder}/`)
      : path === folder
    const libraries = current?.libraries ?? []
    const matchingSources = filter === 'all' ? undefined : new Set(
      libraries.filter(library => library.foldersByKind.has(filter)).map(library => library.source.id),
    )
    const folders = atRoot
      ? sources.filter(source => (!matchingSources || matchingSources.has(source.id))
        && (matches(source.name) || (desktop && matches(source.path)))).map(source => folderRow(source, ''))
      : []
    const files = new Map<string, CatalogFile>()

    function addFile(file: CatalogFile) {
      if ((filter === 'all' || filter === file.kind) && (matches(file.name) || matches(file.location))
        && !files.has(file.path)) files.set(file.path, file)
    }

    for (const library of libraries) {
      if (atRoot && !search) continue
      const paths = filter === 'all' ? library.folders : library.foldersByKind.get(filter) ?? []
      for (const path of paths) {
        if (path === folder || !inScope(search ? path : parentFolder(path))) continue
        const row = folderRow(library.source, path)
        if (matches(row.name)) folders.push(row)
      }
      for (const file of library.files) {
        if (inScope(file.folder)) addFile(file)
      }
    }
    if (openedFile) addFile({ ...openedFile, folder: '', location: t('Opened file') })

    folders.sort((a, b) => collator.compare(a.name, b.name)
      || collator.compare(folderLabel(a.source, a.folder), folderLabel(b.source, b.folder))
      || collator.compare(a.source.path, b.source.path))
    return [...folders, ...[...files.values()].sort((a, b) =>
      collator.compare(a.name, b.name) || collator.compare(a.location, b.location))]
  }, [atRoot, current, filter, folder, openedFile, query, sources, t])
  const selectedIndex = shown.findIndex(item => rowKey(item) === selectionKey)
  const selection = shown[selectedIndex]
  const selected = selection?.kind === 'folder' ? undefined : selection
  const canAct = !!selected && !busy && !picking

  useEffect(() => {
    onPreview?.(selected)
  }, [onPreview, selected])

  function act(action: (file: MediaFile) => void) {
    if (canAct) action(selected)
  }

  const browser = useResultBrowser({
    selectedIndex, grid, loading, active, disabled: busy || picking,
    items: shown.map((item): BrowserItem => {
      const key = rowKey(item)
      const common = { key, label: item.name, select: () => setSelectionKey(key) }
      if (item.kind === 'folder') {
        const removeLabel = t('Remove source {name}', { name: item.name })
        const label = folderLabel(item.source, item.folder)
        return {
          ...common,
          title: !item.folder && desktop ? item.source.path : item.name,
          description: item.folder ? (query.trim() ? label : t('Folder')) : desktop ? item.source.path : t('Folder'),
          icon: <span className="item-icon media-folder-icon"><Folder size={grid ? 30 : 18} aria-hidden="true" /></span>,
          open: () => openLocation({ kind: 'source', id: item.source.id, folder: item.folder }),
          openOnClick: !!item.folder,
          actions: !item.folder && onRemoveFolder && (
            <button type="button" className="icon-button media-source-remove" disabled={busy || picking}
              title={removeLabel} aria-label={removeLabel} aria-haspopup="dialog" onClick={() => onRemoveFolder(item.source)}>
              <Trash2 size={15} aria-hidden="true" />
            </button>
          ),
        }
      }
      return {
        ...common, title: item.path, description: item.location, kind: item.kind,
        icon: <ItemIcon kind={item.kind} size={grid ? 28 : 16} />,
        badge: item.kind === 'audio' ? t('Audio') : undefined,
        add: onAdd && (() => onAdd(item)),
        pick: onSave && (() => onSave(item)), live: onLive && (() => onLive(item)),
      }
    }),
  })

  function openLocation(next?: MediaLocation) {
    browser.cancelPendingFocus()
    setLocation(next)
    setSelectionKey(next?.kind === 'file' ? next.file.path : undefined)
    setQuery('')
    searchInput.current?.focus({ preventScroll: true })
  }

  async function pick(action: 'file' | 'folder') {
    setPickerError('')
    setPicking(true)
    try {
      if (action === 'folder') {
        if (await onAddFolder?.()) openLocation()
      } else {
        const file = await pickMedia(filter === 'all' ? undefined : filter)
        if (file) openLocation({ kind: 'file', file })
      }
    } catch (reason) {
      setPickerError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setPicking(false)
    }
  }

  return (
    <div className="editor media-browser" onKeyDown={browser.onKeyDown}>
      <div className="media-toolbar">
        <label className="search-box">
          <Search size={17} aria-hidden="true" />
          <input type="search" ref={input => {
            searchInput.current = input
            if (input) input.autofocus = true
          }} aria-label={t('Search media')} value={query}
            placeholder={t(atRoot ? 'Search all libraries' : source ? 'Search this folder' : 'Search files and folders')}
            onKeyDown={browser.onSearchKeyDown} onBlur={browser.cancelPendingFocus}
            onChange={event => { browser.cancelPendingFocus(); setQuery(event.target.value) }} />
        </label>
        {onAddFolder && <div className="media-tools">
          <button type="button" className="icon-button" aria-label={t('Open file')} title={t('Open file')}
            disabled={picking} onClick={() => void pick('file')}>
            <FolderOpen size={16} aria-hidden="true" />
          </button>
          <button type="button" className="icon-button" aria-label={t('Add folder')} title={t('Add folder')}
            disabled={picking} onClick={() => void pick('folder')}>
            <FolderPlus size={16} aria-hidden="true" />
          </button>
        </div>}
      </div>

      <div className="media-options">
        <nav className="media-path" aria-label={t('Media sources')}>
          {atRoot ? <span aria-current="location">{t('Media sources')}</span> : <>
            <button type="button" className="button button-quiet" onClick={() => openLocation()}>{t('Media sources')}</button>
            <ChevronRight size={14} aria-hidden="true" />
            {source ? (
              [source.name, ...(folder ? folder.split('/') : [])].map((name, index, parts) => {
                const path = parts.slice(1, index + 1).join('/')
                return (
                  <Fragment key={path}>
                    {index > 0 && <ChevronRight size={14} aria-hidden="true" />}
                    {path === folder ? <span aria-current="location" title={name}>{name}</span> : (
                      <button type="button" className="button button-quiet" title={name}
                        onClick={() => openLocation({ kind: 'source', id: source.id, folder: path })}>{name}</button>
                    )}
                  </Fragment>
                )
              })
            ) : <span aria-current="location">{t('Opened file')}</span>}
          </>}
        </nav>
        <div className="media-segment" role="group" aria-label={t('Media type')}>
          {filters.map(option => (
            <button key={option.value} className="button" aria-pressed={filter === option.value}
              onClick={() => onFilterChange(option.value)}>{t(option.label)}</button>
          ))}
        </div>
        <ViewModeSwitch view={view} onChange={onViewChange} label="Media view" gridLabel="Tile view" />
      </div>

      {pickerError && <p className="media-warning" role="alert"><CircleAlert size={15} />{translateError(t, pickerError)}</p>}
      {!!current?.unavailable.length && (
        <p className="media-warning" role="status"><CircleAlert size={15} />{t('Couldn’t scan {folders}.', { folders: current.unavailable.join(', ') })}</p>
      )}

      <div className="media-results" role="region" aria-label={t('Media results')} aria-busy={loading}>
        {shown.length ? (
          <ResultBrowser browser={browser} onCuePointerDown={onCuePointerDown} />
        ) : (
          <p className="media-empty" role="status">{loading ? t('Scanning media folders…')
            : atRoot && !sources.length ? t(onAddFolder ? 'Add a folder to browse your media, or open a file.' : 'No media sources added.')
            : query.trim() || filter !== 'all' ? t('No media matches your search or filter.')
            : t(source ? 'No supported media files in this folder.' : 'No media found in your source folders.')}</p>
        )}
      </div>

      {onSave && <div className="media-footer">
        <p className="media-selection" role="status" title={selected?.name}>
          {selected ? selected.name : loading ? '' : t(shown.length === 1 ? '{count} item' : '{count} items', { count: shown.length })}
        </p>
        <div className="dialog-actions">
          <AddToPlaylistButton disabled={!canAct} onClick={() => act(onSave)} />
        </div>
      </div>}
    </div>
  )
}
