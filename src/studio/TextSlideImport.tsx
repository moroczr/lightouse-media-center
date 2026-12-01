import { useState } from 'react'
import { useLanguage } from '../shared/i18n'
import type { Message } from '../shared/messages'
import type { TextSlide } from '../shared/model'

function splitSlides(text: string) {
  return text.replace(/\r\n?/g, '\n')
    .split(/\/\/[^\S\n]*(?:\n|$)/)
    .map(slide => slide.trim())
    .filter(Boolean)
}

export function TextSlideImport({ folder, onSave, onCancel }: {
  folder: string
  onSave: (slide: TextSlide) => string | undefined
  onCancel: () => void
}) {
  const { t } = useLanguage()
  const [name, setName] = useState('')
  const [slides, setSlides] = useState<string[]>([])
  const [fileError, setFileError] = useState<Message>()
  const [saveError, setSaveError] = useState('')

  async function readFile(input: HTMLInputElement) {
    const file = input.files?.[0]
    setName(file?.name.replace(/\.txt$/i, '') ?? '')
    setSlides([])
    setFileError(undefined)
    setSaveError('')
    if (!file) return
    try {
      const bytes = await file.arrayBuffer()
      if (input.files?.[0] !== file) return
      const parsed = splitSlides(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      setSlides(parsed)
      if (!parsed.length) setFileError('The file contains no slide text.')
    } catch {
      if (input.files?.[0] === file) setFileError('Could not read this file as UTF-8 text.')
    }
  }

  const title = name.trim()
  return (
    <form className="editor" onSubmit={event => {
      event.preventDefault()
      if (!title || !slides.length) return
      const error = onSave({
        id: crypto.randomUUID(), kind: 'text', title, showCaption: false,
        entries: slides.map(text => ({ id: crypto.randomUUID(), text })),
      })
      if (error) setSaveError(error)
    }}>
      <p className="cue-picker-destination">{t('Library')}: {folder}</p>
      <label>
        {t('Text file')}
        <input type="file" accept=".txt,text/plain" aria-describedby="slide-import-format"
          onChange={event => void readFile(event.currentTarget)} />
      </label>
      <p id="slide-import-format">{t('End a line with // or put // on its own line to start a new slide.')}</p>
      <label>
        {t('Presentation name')}
        <input value={name} required onChange={event => setName(event.target.value)} />
      </label>
      {slides.length > 0 && <ol className="text-entries slide-import-preview">
        {slides.map((text, index) => (
          <li className="text-entry" key={index}>
            <strong>{t('Slide {number}', { number: index + 1 })}</strong>
            <div>{text}</div>
          </li>
        ))}
      </ol>}
      {(fileError || saveError) && <p className="media-warning" role="alert">{fileError ? t(fileError) : saveError}</p>}
      <div className="dialog-actions">
        <button type="button" className="button" onClick={onCancel}>{t('Cancel')}</button>
        <button type="submit" className="button button-primary" disabled={!title || !slides.length}>
          {slides.length ? t(slides.length === 1 ? 'Import {count} slide' : 'Import {count} slides', { count: slides.length }) : t('Import')}
        </button>
      </div>
    </form>
  )
}
