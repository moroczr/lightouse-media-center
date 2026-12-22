import { useEffect, useRef, useState, type ComponentPropsWithoutRef, type ReactNode } from 'react'
import { ArrowDown, ArrowLeft, ArrowUp, Folder, Plus, RadioTower, Trash2, X } from 'lucide-react'
import { COMMAND_KEY } from '../shared/commandKey'
import { useLanguage } from '../shared/i18n'
import { translateError } from '../shared/messages'
import { kindNames, textCueTitle, type TextEntry, type TextSlide } from '../shared/model'

export function Dialog({ title, children, onClose, className = '' }: {
  title: string; children: ReactNode; onClose: () => void; className?: string;
}) {
  const { t } = useLanguage()
  const ref = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    const element = ref.current
    element?.showModal()
    return () => element?.close()
  }, [])

  return (
    <dialog
      className={`dialog ${className}`}
      ref={ref}
      aria-label={title}
      onCancel={event => { event.preventDefault(); onClose() }}
      onClick={event => { if (event.target === event.currentTarget) onClose() }}
    >
      <div className="dialog-body">
        <header className="dialog-header">
          <h2>{title}</h2>
          <button type="button" className="icon-button" aria-label={t('Close dialog')} onClick={onClose}><X size={19} /></button>
        </header>
        {children}
      </div>
    </dialog>
  )
}

export function EditorForm({ children, actions, className = '', ...props }: ComponentPropsWithoutRef<'form'> & {
  actions: ReactNode
}) {
  return (
    <form {...props} className={`editor-form ${className}`}>
      <div className="editor editor-content">{children}</div>
      {actions}
    </form>
  )
}

export function AddToPlaylistButton({ disabled, type = 'button', onClick, showShortcut = true }: {
  disabled: boolean
  type?: 'button' | 'submit'
  onClick?: () => void
  showShortcut?: boolean
}) {
  const { t } = useLanguage()
  return (
    <button type={type} className="button button-primary" disabled={disabled} onClick={onClick}
      aria-keyshortcuts={showShortcut ? 'Enter' : undefined}>
      <Plus size={17} aria-hidden="true" /> {t('Add to playlist')}
      {showShortcut && <kbd className="cue-shortcut" aria-hidden="true">↵</kbd>}
    </button>
  )
}

export function SendToKioskButton({ name, disabled, onClick }: {
  name: string
  disabled: boolean
  onClick: () => void
}) {
  const { t } = useLanguage()
  const label = t('Send {name} to Kiosk', { name })
  return (
    <button type="button" className="icon-button result-send" disabled={disabled}
      title={label} aria-label={label} aria-keyshortcuts={`${COMMAND_KEY.aria}+Enter`} onClick={onClick}>
      <RadioTower size={15} aria-hidden="true" />
    </button>
  )
}

export function EditorActions({ editing, valid, showShortcuts }: {
  editing?: boolean
  valid: boolean
  showShortcuts?: boolean
}) {
  const { t } = useLanguage()
  return (
    <div className="dialog-actions">
      {editing ? (
        <button className="button button-primary" disabled={!valid} type="submit"
          aria-keyshortcuts={showShortcuts ? 'Enter' : undefined}>
          {t('Save changes')}
          {showShortcuts && <kbd className="cue-shortcut" aria-hidden="true">↵</kbd>}
        </button>
      ) : <AddToPlaylistButton disabled={!valid} type="submit" showShortcut={!!showShortcuts} />}
    </div>
  )
}

export function TextEditor({ existing, onSave, library, onDirtyChange, busy = false }: {
  existing?: TextSlide
  busy?: boolean
  onSave?: (slide: TextSlide) => void
  onDirtyChange?: (dirty: boolean) => void
  library?: {
    folder: string
    onSave: (slide: TextSlide) => string | undefined
    onBack: () => void
  }
}) {
  const { t } = useLanguage()
  const [id] = useState(() => existing?.id ?? crypto.randomUUID())
  const [caption, setCaption] = useState(existing?.captionFromFirstEntry ? '' : existing?.title ?? '')
  const [libraryError, setLibraryError] = useState('')
  const [entries, setEntries] = useState<TextEntry[]>(() => existing?.entries ?? [{ id: crypto.randomUUID(), text: '' }])
  const entryToFocus = useRef<string | null>(null)

  const dirty = caption !== (existing?.captionFromFirstEntry ? '' : existing?.title ?? '')
    || (existing ? entries !== existing.entries : entries.length > 1 || !!entries[0]?.text)
  useEffect(() => { onDirtyChange?.(dirty) }, [dirty, onDirtyChange])
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange])

  const explicitCaption = caption.trim()
  const captionFromFirstEntry = !explicitCaption
  const slide: TextSlide = {
    id,
    kind: 'text',
    title: explicitCaption || textCueTitle(entries[0]?.text ?? '') || t(kindNames.text),
    entries: entries.map(entry => ({ ...entry, text: entry.text.trim() })),
    showCaption: existing?.showCaption === false && explicitCaption === existing.title.trim() ? false : undefined,
    captionFromFirstEntry: captionFromFirstEntry || undefined,
  }
  const valid = !busy && slide.entries.length > 0 && slide.entries.every(entry => !!entry.text)

  function saveToLibrary() {
    if (library && valid) setLibraryError(library.onSave(slide) ?? '')
  }

  function addEntry() {
    const id = crypto.randomUUID()
    entryToFocus.current = id
    setEntries(current => [...current, { id, text: '' }])
  }

  function moveEntry(index: number, direction: -1 | 1) {
    setEntries(current => {
      const destination = index + direction
      if (destination < 0 || destination >= current.length) return current
      const reordered = [...current]
      reordered[index] = current[destination]
      reordered[destination] = current[index]
      return reordered
    })
  }

  return (
    <EditorForm onSubmit={event => {
      event.preventDefault()
      if (onSave && valid) onSave(slide)
      else if (!onSave) saveToLibrary()
    }} actions={
      <div className="dialog-actions">
        {onSave && !existing ? <AddToPlaylistButton disabled={!valid} type="submit" /> : (
          <button type="submit" className="button button-primary" disabled={!valid} aria-keyshortcuts="Enter">
            {onSave ? t('Save changes') : t('Save to library')}
            <kbd className="cue-shortcut" aria-hidden="true">↵</kbd>
          </button>
        )}
      </div>
    }>
      {library && (
        <div className="text-library-context">
          <button type="button" className="button button-quiet" onClick={library.onBack}>
            <ArrowLeft size={16} aria-hidden="true" /> {t('Back to library')}
          </button>
          <span><Folder size={15} aria-hidden="true" /> {library.folder}</span>
        </div>
      )}
      <label>
        {t('Caption (optional)')}
        <input autoFocus value={caption} maxLength={100} placeholder={t('Uses the first text entry if blank')}
          onChange={event => setCaption(event.target.value)} />
      </label>
      {libraryError && <p className="media-warning" role="alert">{translateError(t, libraryError)}</p>}
      <ol className="text-entries">
        {entries.map((entry, index) => {
          const label = captionFromFirstEntry && index === 0
            ? t('Caption text') : t('Slide {number}', { number: captionFromFirstEntry ? index : index + 1 })
          return (
            <li className="text-entry" key={entry.id}>
              <div className="text-entry-header">
                <label htmlFor={`text-entry-${entry.id}`}>{label}</label>
                <div className="text-entry-actions">
                  <button type="button" className="icon-button" aria-label={t('Move {label} up', { label: label.toLowerCase() })} title={t('Move up')} disabled={index === 0} onClick={() => moveEntry(index, -1)}><ArrowUp size={15} /></button>
                  <button type="button" className="icon-button" aria-label={t('Move {label} down', { label: label.toLowerCase() })} title={t('Move down')} disabled={index === entries.length - 1} onClick={() => moveEntry(index, 1)}><ArrowDown size={15} /></button>
                  <button type="button" className="icon-button" aria-label={t('Remove {label}', { label: label.toLowerCase() })} title={t('Remove text entry')} disabled={entries.length === 1} onClick={() => setEntries(current => current.filter(item => item.id !== entry.id))}><Trash2 size={15} /></button>
                </div>
              </div>
              <textarea id={`text-entry-${entry.id}`} rows={3} required maxLength={1600} value={entry.text}
                ref={element => {
                  if (element && entryToFocus.current === entry.id) {
                    entryToFocus.current = null
                    element.focus()
                  }
                }}
                onChange={event => {
                  const text = event.target.value
                  setEntries(current => current.map(item => item.id === entry.id ? { ...item, text } : item))
                }}
              />
            </li>
          )
        })}
      </ol>
      <button type="button" className="button text-entry-add" onClick={addEntry}><Plus size={16} /> {t('Add text entry')}</button>
    </EditorForm>
  )
}

export function NameEditor({ initialValue = '', onSave, action, label }: {
  initialValue?: string;
  onSave: (name: string) => string | void;
  action: string;
  label: string;
}) {
  const { t } = useLanguage()
  const [value, setValue] = useState(initialValue)
  const [error, setError] = useState('')
  return (
    <form className="editor" onSubmit={event => {
      event.preventDefault()
      const name = value.trim()
      if (name) setError(onSave(name) || '')
    }}>
      <label>
        {label}
        <input value={value} maxLength={100} ref={element => { if (element) element.autofocus = true }}
          onChange={event => { setValue(event.target.value); setError('') }} />
      </label>
      {error && <p className="media-warning" role="alert">{translateError(t, error)}</p>}
      <div className="dialog-actions"><button className="button button-primary" disabled={!value.trim()}>{action}</button></div>
    </form>
  )
}
