import { createRoot } from 'react-dom/client'
import '@fontsource-variable/manrope'
import { desktop } from './shared/bridge'
import { AppUpdatePrompt } from './studio/AppUpdatePrompt'
import Kiosk from './kiosk/Kiosk'
import Studio from './studio/Studio'
import { LanguageProvider } from './shared/i18n'
import { SlideThemesProvider } from './shared/SlideThemes'
import './styles.css'

document.addEventListener('contextmenu', event => event.preventDefault(), { capture: true })

const root = createRoot(document.getElementById('root')!)
root.render(
  <LanguageProvider>
    <SlideThemesProvider>
      {location.hash.startsWith('#kiosk') ? <Kiosk /> : <>
        <Studio />
        {desktop && <AppUpdatePrompt />}
      </>}
    </SlideThemesProvider>
  </LanguageProvider>,
)
