import { memo, useMemo, useState } from 'react'
import { useLanguage } from '../shared/i18n'
import { kindNames, type AudienceCue } from '../shared/model'
import { useKioskHistory } from '../shared/presentationSubscriptions'
import { ItemIcon } from './CueList'
import { ResultBrowser, ResultSearchBox, useResultBrowser } from './ResultBrowser'

export const KioskHistory = memo(function KioskHistory({ active, busy, onReplay }: {
  active: boolean
  busy: boolean
  onReplay: (cue: AudienceCue) => void
}) {
  const { language, t } = useLanguage()
  const { value: entries, error } = useKioskHistory()
  const [query, setQuery] = useState('')
  const [selection, setSelection] = useState<string>()
  const search = query.trim().toLocaleLowerCase(language)
  const timeFormat = useMemo(() => new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'medium' }), [language])
  const shown = useMemo(() => active ? entries.filter(({ cue }) => {
    const text = 'text' in cue ? [cue.caption, cue.text] : []
    return [cue.title, t(kindNames[cue.kind]), ...text].join(' ').toLocaleLowerCase(language).includes(search)
  }) : [], [active, entries, language, search, t])
  const browser = useResultBrowser({
    active, disabled: busy, grid: false,
    selectedIndex: shown.findIndex(({ id }) => id === selection),
    items: shown.map(({ id, cue, shownAt }) => ({
      key: id, label: cue.title, title: cue.title, description: t(kindNames[cue.kind]), kind: cue.kind,
      icon: <ItemIcon kind={cue.kind} />,
      badge: <time dateTime={new Date(shownAt).toISOString()}>{timeFormat.format(shownAt)}</time>,
      select: () => setSelection(id),
      live: () => onReplay(cue),
    })),
  })

  return (
    <div className="editor kiosk-history" onKeyDown={browser.onKeyDown}>
      <div className="media-toolbar">
        <ResultSearchBox browser={browser} label={t('Search Kiosk history')} value={query} onChange={setQuery} />
      </div>
      {active && <div className="media-results">
        {error ? <p className="media-warning" role="alert">{t('Could not load Kiosk history.')}</p>
          : shown.length ? <ResultBrowser browser={browser} label={t('Kiosk history')} />
          : <p className="media-empty" role="status">{t(search ? 'No matches found.' : 'No items have been shown on Kiosk yet.')}</p>}
      </div>}
    </div>
  )
})
