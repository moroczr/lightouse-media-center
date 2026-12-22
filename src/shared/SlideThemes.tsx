import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { slideSettings } from './bridge'
import { useLanguage } from './i18n'
import { builtInThemes, isBuiltInTheme, type SlideSettings, type Theme } from './model'

interface SlideThemesState {
  settings?: SlideSettings
  error: string
  reload: () => Promise<void>
}

const SlideThemesContext = createContext<SlideThemesState | null>(null)

export function SlideThemesProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<Omit<SlideThemesState, 'reload'>>({ error: '' })
  const request = useRef(0)

  const reload = useCallback(async () => {
    const id = ++request.current
    try {
      const settings = await slideSettings.load()
      if (id === request.current) setState({ settings, error: '' })
    } catch (reason) {
      if (id === request.current) setState(previous => ({
        ...previous, error: reason instanceof Error ? reason.message : String(reason),
      }))
    }
  }, [])

  useEffect(() => {
    let active = true
    let cleanup: (() => void) | undefined

    void slideSettings.listen(() => { if (active) void reload() }).then(unlisten => {
      if (!active) {
        unlisten()
        return
      }
      cleanup = unlisten
      void reload()
    }).catch(() => { if (active) void reload() })

    return () => {
      active = false
      request.current++
      cleanup?.()
    }
  }, [reload])

  return <SlideThemesContext.Provider value={{ ...state, reload }}>{children}</SlideThemesContext.Provider>
}

export function useSlideThemes() {
  const value = useContext(SlideThemesContext)
  if (!value) throw new Error('SlideThemesProvider is missing')
  return value
}

const imageCache = new Map<string, Promise<string>>()

function getThemeImage(theme: Theme, workspaceId: number, thumbnail: boolean, key: string) {
  const previous = imageCache.get(key)
  if (previous) {
    imageCache.delete(key)
    imageCache.set(key, previous)
    return previous
  }
  const image = slideSettings.image(theme, workspaceId, thumbnail)
  imageCache.set(key, image)
  while (imageCache.size > 6) imageCache.delete(imageCache.keys().next().value!)
  void image.catch(() => { if (imageCache.get(key) === image) imageCache.delete(key) })
  return image
}

export function ThemeImage({ theme, thumbnail = false }: { theme: Theme; thumbnail?: boolean }) {
  const { settings } = useSlideThemes()
  const image = settings?.backgrounds.find(option => option.id === theme)
  const workspaceId = settings?.workspaceId
  const key = image && workspaceId != null ? `${workspaceId}/${theme}/${thumbnail}` : undefined
  const element = useRef<HTMLImageElement>(null)
  const [loaded, setLoaded] = useState<{ key: string; url: string }>()
  const url = image?.url ?? (loaded?.key === key ? loaded?.url : undefined)

  useEffect(() => {
    if (!key || workspaceId == null || image?.url || !element.current) return
    let current = true
    let observer: IntersectionObserver | undefined
    const load = () => {
      observer?.disconnect()
      void getThemeImage(theme, workspaceId, thumbnail, key).then(url => {
        if (current) setLoaded({ key, url })
      }).catch(reason => console.error('Could not load a slide background.', reason))
    }
    if (thumbnail && typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) load()
      })
      observer.observe(element.current)
    } else load()
    return () => { current = false; observer?.disconnect() }
  }, [theme, key, workspaceId, thumbnail, image?.url])

  return image ? <img ref={element} src={url} alt="" /> : null
}

export function ThemeSwatch({ theme }: { theme: Theme }) {
  return (
    <span className={`theme-swatch slide--${isBuiltInTheme(theme) ? theme : 'plain'}`} aria-hidden="true">
      {!isBuiltInTheme(theme) && <ThemeImage theme={theme} thumbnail />}
    </span>
  )
}

export function ThemePreview({ theme }: { theme: Theme }) {
  const { t } = useLanguage()
  const { settings } = useSlideThemes()
  const builtIn = builtInThemes.find(option => option.id === theme)
  const image = settings?.backgrounds.find(option => option.id === theme)
  const name = builtIn ? t(builtIn.label) : image?.name
  if (!name) return null

  return (
    <figure className="theme-preview" aria-label={t('{name} background preview', { name })}>
      <div className={`theme-preview-image slide--${builtIn?.id ?? 'plain'}`}>
        {image && <ThemeImage theme={theme} thumbnail />}
      </div>
      <figcaption>{name}</figcaption>
    </figure>
  )
}
