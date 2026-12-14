// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { bible } from '../src/shared/bridge'
import { LanguageProvider } from '../src/shared/i18n'
import type { CatalogEdition } from '../src/shared/model'
import { BibleDownloads } from '../src/studio/BibleDownloads'

vi.mock('../src/shared/bridge', () => ({
  bible: { catalog: vi.fn(), onDownloadProgress: vi.fn(), download: vi.fn() },
}))

it('shows catalog provenance before download and handles entries with partial or missing source data', async () => {
  const legacy: CatalogEdition = {
    id: 'legacy',
    name: 'Régebbi kiadás',
    language: 'hu',
    collection: 'New Testament',
    source: 'https://example.org/legacy',
    books: 27,
    verses: 7937,
    bytes: 4096,
  }
  vi.mocked(bible.catalog).mockResolvedValue({
    revision: 'catalog-commit',
    translations: [
      legacy,
      {
        ...legacy,
        id: 'vizsoly',
        name: 'Vizsolyi Biblia',
        source: 'https://github.com/nytud/parallelbible',
        provenance: {
          sourceFile: 'Karoli_b.tsv',
          sourceCommit: 'source-commit',
          sourceDescription: 'Párhuzamos Bibliakorpusz',
          changesDescription: 'TSV-import SQLite-ba.',
          license: 'CC BY-SA 4.0',
          licenseUrl: 'https://creativecommons.org/licenses/by-sa/4.0/',
        },
      },
      { ...legacy, id: 'unknown', source: null },
    ],
  })
  vi.mocked(bible.onDownloadProgress).mockResolvedValue(() => {})
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  localStorage.setItem('lighthouse-language', 'hu')
  const container = document.createElement('div')
  const root = createRoot(container)

  try {
    await act(async () => root.render(
      <LanguageProvider>
        <BibleDownloads settings={{ databases: [], defaultId: null }} busy={false}
          onBusyChange={vi.fn()} onChange={vi.fn()} />
      </LanguageProvider>,
    ))

    const [oldRow, detailedRow, unknownRow] = container.querySelectorAll('li')
    expect(oldRow.querySelector('.translation-source-address')?.textContent).toContain(legacy.source)
    expect(oldRow.querySelector('summary')).toBeNull()
    expect(unknownRow.querySelector('.translation-source')).toBeNull()

    const details = detailedRow.querySelector('details')!
    const summary = details.querySelector('summary')!
    expect(summary.textContent).toBe('Forrásadatok')
    summary.click()
    expect(details.open).toBe(true)
    expect(details.textContent).toContain('Párhuzamos Bibliakorpusz')
    expect(details.textContent).toContain('Karoli_b.tsv')
    expect(details.textContent).toContain('source-commit')
    expect(details.textContent).toContain('TSV-import SQLite-ba.')
    expect(details.textContent).toContain('CC BY-SA 4.0')
    expect(details.textContent).toContain('https://creativecommons.org/licenses/by-sa/4.0/')
    expect(bible.download).not.toHaveBeenCalled()
  } finally {
    await act(async () => root.unmount())
    localStorage.removeItem('lighthouse-language')
    vi.unstubAllGlobals()
  }
})
