import { useEffect, useState, type FormEvent } from 'react'
import { ArrowRightLeft, Download, Pencil, Plus, Trash2, Upload } from 'lucide-react'
import { Dialog } from './Editors'
import { invoke } from '@tauri-apps/api/core'
import { useLanguage } from '../shared/i18n'
import { translateError } from '../shared/messages'
import type { Project } from '../shared/model'

export type Workspace = { id: number; name: string }
export type WorkspaceChange = { warnings: string[] }
export type WorkspaceList = { currentId: number | null; workspaces: Workspace[] }

type Preview = { token: number; name: string; packedMedia: boolean }
type Action = { kind: 'create' | 'export' }
  | { kind: 'rename' | 'delete'; workspace: Workspace }
  | { kind: 'import'; preview: Preview }

const actionTitles = {
  create: 'New workspace',
  rename: 'Rename workspace',
  delete: 'Delete workspace',
  export: 'Export workspace',
  import: 'Import workspace',
} as const

export function WorkspaceTransfer({ list, snapshot, onChanged, beforeSwitch }: {
  list: WorkspaceList
  snapshot: () => Promise<Project>
  onChanged: (change?: WorkspaceChange) => Promise<void>
  beforeSwitch: () => Promise<boolean>
}) {
  const { t } = useLanguage()
  const [busy, setBusy] = useState(false)
  const [selectedId, setSelectedId] = useState(list.currentId)
  const [action, setAction] = useState<Action>()
  const [name, setName] = useState('')
  const [packMedia, setPackMedia] = useState(false)
  const [removeMedia, setRemoveMedia] = useState(true)
  const [mediaBytes, setMediaBytes] = useState<number>()
  const deletingId = action?.kind === 'delete' ? action.workspace.id : undefined
  useEffect(() => {
    setMediaBytes(undefined)
    if (deletingId === undefined) return
    let current = true
    void invoke<number>('workspace_delete_media_bytes', { id: deletingId }).then(bytes => {
      if (current) setMediaBytes(bytes)
    }).catch(() => {})
    return () => { current = false }
  }, [deletingId])
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const selected = list.workspaces.find(workspace => workspace.id === selectedId)
    ?? list.workspaces.find(workspace => workspace.id === list.currentId)
  const token = action?.kind === 'import' ? action.preview.token : undefined

  useEffect(() => () => {
    if (token !== undefined) void invoke('close_workspace_preview', { token }).catch(() => {})
  }, [token])

  async function run(operation: () => Promise<void>) {
    setBusy(true)
    setError('')
    setStatus('')
    try { await operation() }
    catch (reason) { setError(translateError(t, String(reason instanceof Error ? reason.message : reason))) }
    finally { setBusy(false) }
  }

  function start(next: Action, initialName = '') {
    setError('')
    setStatus('')
    setName(initialName)
    setPackMedia(false)
    setRemoveMedia(true)
    setAction(next)
  }

  async function changeSelection(command: string, args: Record<string, unknown>) {
    let result: WorkspaceChange
    try {
      result = await invoke<WorkspaceChange>(command, args)
    } catch (reason) {
      // A lost response can leave the mutation committed. Reload the selected workspace either way.
      await onChanged()
      throw reason
    }
    await onChanged(result)
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    if (!action) return
    void run(async () => {
      switch (action.kind) {
        case 'create':
          if (!await beforeSwitch()) return
          await changeSelection('create_workspace', { name })
          break
        case 'rename':
          await invoke('rename_workspace', { id: action.workspace.id, name })
          break
        case 'delete':
          if (action.workspace.id === list.currentId && !await beforeSwitch()) return
          await changeSelection('delete_workspace', { id: action.workspace.id, removeMedia })
          break
        case 'export':
          if (!await invoke<boolean>('workspace_export', {
            workspaceId: list.currentId, packMedia, project: await snapshot(), title: t('Export workspace'),
          })) return
          setStatus(t('Workspace exported.'))
          break
        case 'import':
          try {
            await invoke('workspace_import', { token: action.preview.token, name })
          } catch (reason) {
            setAction(undefined)
            throw reason
          }
          setStatus(t('Workspace imported.'))
          break
      }
      if (action.kind === 'rename' || action.kind === 'import') await onChanged()
      setAction(undefined)
    })
  }

  const needsName = action?.kind === 'create' || action?.kind === 'rename' || action?.kind === 'import'

  return <section className="sidebar-workspaces" aria-labelledby="workspaces-heading">
    <div className="sidebar-heading">
      <h2 id="workspaces-heading">{t('Workspaces')}</h2>
      <button type="button" className="icon-button" disabled={busy} title={t('New workspace')}
        aria-label={t('New workspace')} aria-haspopup="dialog" onClick={() => start({ kind: 'create' })}><Plus size={16} /></button>
    </div>
    <div className="workspace-selector">
      <select aria-labelledby="workspaces-heading" value={selected?.id ?? ''} disabled={busy}
        onChange={event => setSelectedId(Number(event.target.value))}>
        {list.workspaces.map(workspace => <option key={workspace.id} value={workspace.id}>
          {workspace.id === list.currentId ? t('{name} (current)', { name: workspace.name }) : workspace.name}
        </option>)}
      </select>
      <button type="button" className="icon-button" disabled={busy || !selected || selected.id === list.currentId}
        title={t('Switch workspace')} aria-label={t('Switch workspace')}
        onClick={() => selected && void run(async () => {
          if (!await beforeSwitch()) return
          await changeSelection('select_workspace', { id: selected.id })
        })}><ArrowRightLeft size={15} /></button>
    </div>
    <div className="workspace-actions">
      <button type="button" className="icon-button" disabled={busy || !selected} aria-haspopup="dialog"
        title={t('Rename workspace')} aria-label={t('Rename workspace')}
        onClick={() => selected && start({ kind: 'rename', workspace: selected }, selected.name)}><Pencil size={15} /></button>
      <button type="button" className="icon-button" disabled={busy || !selected} aria-haspopup="dialog"
        title={t('Delete workspace')} aria-label={t('Delete workspace')}
        onClick={() => selected && start({ kind: 'delete', workspace: selected })}><Trash2 size={15} /></button>
      <button type="button" className="icon-button" disabled={busy || !list.currentId} aria-haspopup="dialog"
        title={t('Export current workspace')} aria-label={t('Export current workspace')}
        onClick={() => start({ kind: 'export' }, list.workspaces.find(workspace => workspace.id === list.currentId)?.name)}><Upload size={15} /></button>
      <button type="button" className="icon-button" disabled={busy} aria-haspopup="dialog"
        title={t('Import workspace')} aria-label={t('Import workspace')} onClick={() => void run(async () => {
          const preview = await invoke<Preview | null>('workspace_preview', { title: t('Import workspace') })
          if (preview) start({ kind: 'import', preview }, preview.name)
        })}><Download size={15} /></button>
    </div>
    {action && <Dialog title={t(actionTitles[action.kind])} onClose={() => { if (!busy) setAction(undefined) }}>
      <form className="transfer" onSubmit={submit}>
        <fieldset disabled={busy} className="editor">
          {needsName && <label>{t('Workspace name')}
            <input required autoFocus maxLength={120} value={name} onChange={event => setName(event.target.value)} />
          </label>}
          {action.kind === 'delete' && <>
            <p>{t('Delete “{name}” and its settings?', { name: action.workspace.name })}</p>
            <label className="transfer-check">
              <input type="checkbox" checked={removeMedia} onChange={event => setRemoveMedia(event.target.checked)} />
              {t('Remove unused media files created by workspace imports')}
            </label>
            {!!mediaBytes && <p>{t('Storage to recover: {size}', {
              size: new Intl.NumberFormat(undefined, { style: 'unit', unit: 'megabyte', maximumFractionDigits: 2 }).format(mediaBytes / 1_000_000),
            })}</p>}
          </>}
          {action.kind === 'export' && <>
            <p>{name}</p>
            <label className="transfer-check">
              <input type="checkbox" checked={packMedia} onChange={event => setPackMedia(event.target.checked)} />
              {t('Pack media files with the workspace')}
            </label>
          </>}
          {action.kind === 'import' && <p>{t(action.preview.packedMedia
            ? 'Media files will be extracted into the new workspace folder.'
            : 'Media references will be kept where their files and folders exist on this computer.')}</p>}
          <div className="dialog-actions">
            <button type="submit" className="button button-primary" disabled={needsName && !name.trim()}>
              {t(action.kind === 'delete' ? 'Delete' : action.kind === 'export' ? 'Export' :
                action.kind === 'import' ? 'Import' : action.kind === 'rename' ? 'Save' : 'Create')}
            </button>
            <button type="button" className="button" onClick={() => setAction(undefined)}>{t('Cancel')}</button>
          </div>
          {busy && <p role="status">{t('Working…')}</p>}
          {error && <p className="media-warning" role="alert">{error}</p>}
        </fieldset>
      </form>
    </Dialog>}
    {busy && !action && <Dialog title={t('Workspaces')} onClose={() => {}}>
      <p role="status">{t('Working…')}</p>
    </Dialog>}
    {status && !busy && <p role="status">{status}</p>}
    {error && !action && <p className="media-warning" role="alert">{error}</p>}
  </section>
}
