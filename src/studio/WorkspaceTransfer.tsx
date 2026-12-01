import { useEffect, useMemo, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { useLanguage } from '../shared/i18n'
import { desktop, pickFolder } from '../shared/bridge'
import { translateError, type Translate } from '../shared/messages'
import { translationName, type Group, type Item, type LibraryTextSlide, type Project, type Translation } from '../shared/model'

type Mode = 'export' | 'import'
type Manifest = {
  playlists: Group[]
  sources: { id: string; folder: string; files: string[] }[]
  libraries: string[]
  slides: LibraryTextSlide[]
  bibles: Translation[]
}
type Preview = { token: number; manifest: Manifest; destination: string; warnings: string[] }
type Node = { label: string; key?: string; children?: Node[] }

function branch(nodes: Node[], name: string) {
  let match = nodes.find(node => node.children && node.label === name)
  if (!match) {
    match = { label: name, children: [] }
    nodes.push(match)
  }
  return match
}

function tree(m: Manifest, t: Translate): Node[] {
  const libraries: Node[] = []
  function folder(path: string) {
    let children = libraries
    let node: Node | undefined
    for (const segment of path.split('/')) {
      node = branch(children, segment)
      children = node.children!
    }
    return node!
  }
  for (const path of m.libraries) folder(path).key = 'library:' + path
  for (const { folder: path, slide } of m.slides) {
    const entries = slide.captionFromFirstEntry && slide.entries.length > 1 ? slide.entries.slice(1) : slide.entries
    folder(path).children!.push({
      label: slide.title, key: 'slide:' + slide.id, children: entries.map((entry, index) => ({
        label: t('Slide {number}', { number: index + 1 }) + ' · ' + entry.text.split('\n', 1)[0].slice(0, 80),
        key: 'entry:' + slide.id + ':' + entry.id,
      })),
    })
  }
  return [
    { label: t('Playlists'), children: m.playlists.map(p => ({ label: p.title, key: 'playlist:' + p.id })) },
    { label: t('Media'), children: m.sources.map(source => {
      const root: Node = { label: source.folder, key: 'folder:' + source.id, children: [] }
      for (const file of source.files) {
        const parts = file.split('/')
        let children = root.children!
        for (const part of parts.slice(0, -1)) children = branch(children, part).children!
        children.push({ label: parts.at(-1)!, key: 'media:' + source.folder + '/' + file })
      }
      return root
    }) },
    { label: t('Slides'), children: libraries },
    { label: t('Bible translations'), children: m.bibles.map(b => ({ label: translationName(b), key: 'bible:' + b.id })) },
  ]
}
function leafKeys(node: Node): string[] {
  if (node.children?.length) return node.children.flatMap(leafKeys)
  return node.key ? [node.key] : []
}
function requirements(items: Item[], required: Set<string>, bibles: Set<string>) {
  for (const item of items) {
    if (item.kind === 'playlist') requirements(item.children, required, bibles)
    else if ('path' in item) required.add('media:' + item.path)
    else if (item.kind === 'scripture' && bibles.has(item.reference.translation)) required.add('bible:' + item.reference.translation)
  }
}

function Choice({ node, selected, required, toggle }: {
  node: Node; selected: Set<string>; required: Set<string>; toggle: (keys: string[], on: boolean) => void
}) {
  const [open, setOpen] = useState(false)
  const { t } = useLanguage()
  const keys = leafKeys(node)
  const count = keys.filter(key => selected.has(key)).length
  const hasChildren = !!node.children?.length
  const locked = keys.length > 0 && keys.every(key => required.has(key))
  return <li>
    <div className="transfer-row">
      {hasChildren ? <button type="button" className="transfer-disclosure" aria-expanded={open}
        aria-label={t(open ? 'Collapse {name}' : 'Expand {name}', { name: node.label })}
        onClick={() => setOpen(!open)}>{open ? '▾' : '▸'}</button> : <span className="transfer-indent" />}
      <label className="transfer-check">
        <input type="checkbox" disabled={!keys.length || locked} checked={!!keys.length && count === keys.length}
          ref={el => { if (el) el.indeterminate = count > 0 && count < keys.length }}
          onChange={event => toggle(keys, event.target.checked)} />
        {node.label}
      </label>
    </div>
    {open && hasChildren && <ul>{node.children!.map(child => <Choice key={child.key ?? child.label}
      node={child} selected={selected} required={required} toggle={toggle} />)}</ul>}
  </li>
}

export function WorkspaceTransfer({ busy, onBusy, snapshot, onImported }: {
  busy: boolean; onBusy: (busy: boolean) => void; snapshot: () => Promise<Project>; onImported: (project: Project) => void
}) {
  const { t } = useLanguage()
  const [view, setView] = useState<{ mode: Mode; preview: Preview }>()
  const [selected, setSelected] = useState(new Set<string>())
  const [destination, setDestination] = useState('')
  const [error, setError] = useState('')
  const [done, setDone] = useState<Mode>()
  const token = view?.preview.token
  useEffect(() => () => {
    if (token !== undefined) void invoke('close_workspace_preview', { token }).catch(() => {})
  }, [token])
  const nodes = useMemo(() => view ? tree(view.preview.manifest, t) : [], [view, t])
  const required = useMemo(() => {
    const keys = new Set<string>()
    if (view) {
      const { bibles, playlists } = view.preview.manifest
      const installed = new Set(bibles.map(b => b.id))
      for (const p of playlists) if (selected.has('playlist:' + p.id)) requirements(p.children, keys, installed)
    }
    return keys
  }, [view, selected])
  const checked = new Set([...selected, ...required])

  async function run(action: () => Promise<void>) {
    onBusy(true)
    setError('')
    try { await action() }
    catch (e) { setError(translateError(t, e instanceof Error ? e.message : String(e))) }
    finally { onBusy(false) }
  }
  function start(mode: Mode) {
    void run(async () => {
      const preview = await invoke<Preview | null>('workspace_preview', {
        mode, project: await snapshot(), title: t('Import workspace'),
      })
      if (!preview) return
      setSelected(new Set())
      setDone(undefined)
      setDestination(preview.destination)
      setView({ mode, preview })
    })
  }
  function finish() {
    if (!view) return
    void run(async () => {
      const selection = new Set(checked)
      function includeContainers(node: Node) {
        const leaves = leafKeys(node)
        if (node.key && leaves.length && leaves.every(key => checked.has(key))) selection.add(node.key)
        node.children?.forEach(includeContainers)
      }
      nodes.forEach(includeContainers)
      const args = { selected: [...selection], token: view.preview.token }
      if (view.mode === 'export') {
        if (!await invoke<boolean>('workspace_export', { ...args, title: t('Export workspace') })) return
      } else {
        const result = await invoke<Project>('workspace_import', { ...args, project: await snapshot(), destination })
        onImported(result)
      }
      setDone(view.mode)
      setView(undefined)
    })
  }
  return <div className="editor transfer">
    <div className="transfer-buttons">
      <button className="button" disabled={!desktop || busy} onClick={() => start('export')}>{t('Export')}</button>
      <button className="button" disabled={!desktop || busy} onClick={() => start('import')}>{t('Import')}</button>
    </div>
    {!desktop && <p>{t('Workspace transfer is available in the desktop app.')}</p>}
    {view && <fieldset disabled={busy}>
      <legend>{t(view.mode === 'import' ? 'Import workspace' : 'Export workspace')}</legend>
      {view.preview.warnings.length > 0 && <p className="media-warning">{t('Unavailable media folders: {names}', { names: view.preview.warnings.join(', ') })}</p>}
      <ul className="transfer-tree">{nodes.map(node => <Choice key={node.label} node={node} selected={checked}
        required={required} toggle={(keys, on) => setSelected(current => {
          const next = new Set(current)
          for (const key of keys) { if (on) next.add(key); else next.delete(key) }
          return next
        })} />)}</ul>
      {required.size > 0 && <p>{t('Selected playlists include their media and installed Bible translations.')}</p>}
      {view.mode === 'import' && <>
        <div className="transfer-destination"><strong>{t('Media destination')}</strong><span>{destination}</span>
          <button className="button" onClick={() => void run(async () => {
            const folder = await pickFolder('Choose an import folder')
            if (folder) setDestination(folder.path)
          })}>{t('Choose folder')}</button></div>
        <p>{t('Import replaces matching items and files.')}</p>
      </>}
      <button className="button button-primary" disabled={!checked.size} onClick={finish}>
        {t(view.mode === 'import' ? 'Import selected' : 'Export selected')}
      </button>
    </fieldset>}
    {busy && <p role="status">{t('Working…')}</p>}
    {done && !busy && !error && <p role="status">{t(done === 'import' ? 'Workspace imported.' : 'Workspace exported.')}</p>}
    {error && <p className="media-warning" role="alert">{error}</p>}
  </div>
}
