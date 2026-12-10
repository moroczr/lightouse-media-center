import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { BookOpen, Keyboard, LibraryBig, ListMusic, Monitor, Music, Search, Settings, Type, type LucideIcon } from 'lucide-react'
import { COMMAND_KEY } from '../shared/commandKey'
import { useLanguage } from '../shared/i18n'
import type { Translate } from '../shared/messages'
import { Dialog } from './Editors'

export const panelShortcut = `${COMMAND_KEY.label}+Shift+P`

export interface PanelAction {
  label: string
  icon: LucideIcon
  run: () => void
  shortcut?: string
  keywords?: string
  disabled?: boolean
  checked?: boolean
}

export interface ActionGroup {
  title: string
  actions: PanelAction[]
}

// Local actions belong to the active browser, row or transport. Reuse the mounted
// controls so their selection, disabled state and confirmation flows stay intact.
function contextualActions(workspace: HTMLElement, t: Translate): ActionGroup[] {
  const groups: ActionGroup[] = []
  function collect(title: string, icon: LucideIcon, selector: string) {
    const actions: PanelAction[] = []
    for (const button of workspace.querySelectorAll<HTMLButtonElement>(selector)) {
      if (button.closest('[hidden]')) continue
      const shortcut = button.getAttribute('aria-keyshortcuts') ?? undefined
      const label = button.getAttribute('aria-label') ?? (shortcut ? button.firstChild : button)?.textContent?.trim()
      if (!label) continue
      const pressed = button.getAttribute('aria-pressed')
      actions.push({
        label, icon, shortcut, disabled: button.disabled, checked: pressed === null ? undefined : pressed === 'true',
        run: () => { if (button.isConnected) button.click() },
      })
    }
    if (actions.length) groups.push({ title, actions })
  }
  collect(t('Cue List'), ListMusic, '.cue-row--next button:not(.cue-select)')
  collect(t('Browse cues'), LibraryBig, '[data-result-button][data-selected] ~ .result-actions button:not(.result-send)')
  collect(t('Media'), Music, '.media-tools button, .media-browser .media-segment button')
  collect(t('Bible lookup'), BookOpen, '.scripture-clear, .scripture-modes button, .scripture-editor-form .media-segment button, .verse-browser-header button')
  collect(t('Slides'), Type, '.text-library-toolbar button, .text-library-controls .media-segment button')
  collect(t('Media playback'), Monitor, '.live-transport button')
  collect(t('Workspaces'), Settings, '.sidebar-workspaces button')
  return groups
}

function shortcutGroups(t: Translate, groups: ActionGroup[]) {
  const reorder = COMMAND_KEY.label === '⌘' ? '⌘+↑ / ↓ · Ctrl+↑ / ↓' : 'Ctrl+↑ / ↓'
  return [
    { title: t('Presentation workspace'), rows: [
      [t('Action panel'), panelShortcut],
      ...groups.flatMap(group => group.actions.flatMap(action => action.shortcut ? [[action.label, action.shortcut]] : [])),
      [t('Switch tabs'), '← / →'],
      [t('First or last tab'), 'Home / End'],
      [t('Resize Cue List at the divider'), '← / → · Home / End'],
      [t('Close dialog or menu'), 'Esc'],
      [t('Cancel drag'), 'Esc'],
      [t('Close Kiosk from its window'), 'Esc'],
    ] },
    { title: t('Cue List'), rows: [
      [t('Select previous or next cue'), '↑ / ↓'],
      [t('Move selected cue up or down'), reorder],
      [t('Move by one screen'), 'Page Up / Page Down'],
      [t('First or last row'), 'Home / End'],
      [t('Go live when no control has focus'), 'Enter'],
    ] },
    { title: t('Browse cues'), rows: [
      [t('Enter or navigate results'), '↑ / ↓ · Page Up / Page Down'],
      [t('First or last row'), 'Home / End'],
      [t('Move across a grid'), '← / →'],
      [t('Open a folder, book, chapter or slide set'), 'Enter'],
      [t('Add a selected cue or submit a form'), 'Enter'],
      [t('Browse backgrounds'), '↑ / ↓ · Home / End'],
      [t('Find a background by initial'), t('Letter')],
      [t('Choose a background'), 'Enter / Space'],
      [t('Close the background picker'), 'Esc'],
    ] },
    { title: t('Bible lookup'), rows: [
      [t('Start a reference search'), '@'], [t('Start a verse text search'), '/'],
      [t('Navigate suggestions'), '↑ / ↓'],
      [t('Accept suggestion'), 'Enter'],
      [t('Dismiss suggestions'), 'Esc'],
      [t('Remove a reference segment'), 'Backspace / Delete'],
    ] },
    { title: t('Action panel'), rows: [
      [t('Navigate actions'), '↑ / ↓'], [t('Run action'), 'Enter'], [t('Close dialog'), 'Esc'],
    ] },
  ]
}

function normalize(value: string) {
  return value.toLocaleLowerCase().normalize('NFD').replace(/\p{M}/gu, '')
    .replace(/⌘|command/g, 'cmd').replace(/control/g, 'ctrl').replace(/⌥|option/g, 'alt').replace(/\s*\+\s*/g, ' ')
}

export function ActionPanel({ groups, workspace, onClose }: {
  groups: ActionGroup[]; workspace: RefObject<HTMLDivElement | null>; onClose: () => void
}) {
  const { t } = useLanguage()
  const [query, setQuery] = useState('')
  const [showKeys, setShowKeys] = useState(false)
  const [selection, setSelection] = useState(0)
  const search = useRef<HTMLInputElement>(null)
  const results = useRef<HTMLDivElement>(null)
  const id = useId()
  const [local, setLocal] = useState<ActionGroup[]>([])
  useLayoutEffect(() => {
    if (workspace.current) setLocal(contextualActions(workspace.current, t))
  }, [workspace, t, groups])

  const filter = normalize(query).trim().replace(/\s+/g, ' ')
  const terms = filter.split(' ')
  function matches(value: string) {
    const normalized = normalize(value)
    if (/^(cmd|ctrl|alt) /.test(filter)) return normalized.includes(filter)
    return terms.every(term => normalized.includes(term))
  }
  const actions = [...groups, ...local].flatMap(group => group.actions
    .filter(action => matches([action.label, action.keywords, action.shortcut, group.title].join(' ')))
    .map(action => ({ ...action, group: group.title })))
  const selected = Math.min(selection, actions.length - 1)
  const shortcuts = showKeys ? shortcutGroups(t, groups).map(group => ({
    ...group, rows: group.rows.filter(row => matches([group.title, ...row].join(' '))),
  })).filter(group => group.rows.length) : []

  useEffect(() => { search.current?.focus() }, [showKeys])
  useEffect(() => {
    if (results.current) results.current.scrollTop = 0
  }, [query, showKeys])
  useEffect(() => {
    if (!showKeys) document.getElementById(`${id}-${selected}`)?.scrollIntoView?.({ block: 'nearest' })
  }, [id, selected, showKeys])

  function close() {
    // Release the native modal before an action focuses a tab or opens another dialog.
    search.current?.closest('dialog')?.close()
    onClose()
  }

  function run(action?: PanelAction) {
    if (!action || action.disabled) return
    close()
    action.run()
  }

  function keyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    if (event.key === 'Escape') {
      event.preventDefault()
      close()
    } else if (!showKeys && event.key === 'Enter') {
      event.preventDefault()
      if (!event.repeat) run(actions[selected])
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault()
      const step = event.key === 'ArrowUp' ? -1 : 1
      if (showKeys) results.current?.scrollBy?.(0, step * 40)
      else if (actions.length) setSelection((selected + step + actions.length) % actions.length)
    }
  }

  return (
    <Dialog title={t('Action panel')} className="action-panel" onClose={close}>
      <div className="action-search">
        <Search size={18} aria-hidden="true" />
        <input ref={search} type="text" autoComplete="off" spellCheck={false}
          role={showKeys ? 'searchbox' : 'combobox'} aria-expanded={showKeys ? undefined : true}
          aria-controls={id} aria-autocomplete={showKeys ? undefined : 'list'}
          aria-activedescendant={!showKeys && selected >= 0 ? `${id}-${selected}` : undefined}
          aria-label={t(showKeys ? 'Search shortcuts' : 'Search actions')}
          placeholder={t(showKeys ? 'Search shortcuts' : 'Search actions')}
          value={query} onChange={event => { setQuery(event.target.value); setSelection(0) }} onKeyDown={keyDown} />
        <button type="button" className="button button-quiet" aria-pressed={showKeys}
          onClick={() => { setShowKeys(!showKeys); setQuery(''); setSelection(0) }}>
          <Keyboard size={16} aria-hidden="true" />{t(showKeys ? 'Actions' : 'Shortcuts')}
        </button>
      </div>
      <div className="action-results" id={id} ref={results} role={showKeys ? 'region' : 'listbox'}
        aria-label={t(showKeys ? 'Shortcuts' : 'Actions')}>
        {showKeys ? shortcuts.map(group => (
          <section key={group.title}>
            <h3>{group.title}</h3>
            {group.rows.map(([label, keys]) => (
              <div key={label} className="action-keys"><span>{label}</span><kbd>{keys}</kbd></div>
            ))}
          </section>
        )) : actions.map((action, index) => (
          <div role="presentation" key={`${action.group}-${action.label}-${index}`}>
            {action.group !== actions[index - 1]?.group && <h3 role="presentation">{action.group}</h3>}
            <button type="button" role="option" id={`${id}-${index}`} tabIndex={-1} aria-selected={selected === index}
              aria-disabled={!!action.disabled} onMouseDown={event => event.preventDefault()} onClick={() => run(action)}>
              <action.icon size={17} aria-hidden="true" />
              <span>{action.label}</span>
              {action.checked !== undefined && <small data-checked={action.checked}>{t(action.checked ? 'On' : 'Off')}</small>}
              {action.shortcut && <kbd>{action.shortcut}</kbd>}
            </button>
          </div>
        ))}
        {!(showKeys ? shortcuts : actions).length && <p role="status">{t('No matches found.')}</p>}
      </div>
      <footer>
        <span><kbd>↑ ↓</kbd>{t(showKeys ? 'Scroll' : 'Navigate actions')}</span>
        {!showKeys && <span><kbd>Enter</kbd>{t('Run action')}</span>}
        <span><kbd>Esc</kbd>{t('Close dialog')}</span>
      </footer>
    </Dialog>
  )
}
