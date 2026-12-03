import { useEffect, useRef, useState, type RefObject } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { relaunch } from '@tauri-apps/plugin-process'
import { check, type Update } from '@tauri-apps/plugin-updater'
import { useLanguage } from '../shared/i18n'
import { Dialog } from './Editors'

const skippedVersionKey = 'lighthouse-skipped-update'

// The release workflow publishes stable major.minor.patch tags.
function newerThanSkipped(version: string) {
  const skipped = localStorage.getItem(skippedVersionKey)
  return !skipped || version.localeCompare(skipped, 'en', { numeric: true }) > 0
}

export function AppUpdatePrompt() {
  const { t } = useLanguage()
  const [attempt, setAttempt] = useState<number | null>(0)
  function checkManually() { setAttempt(last => (last ?? 0) + 1) }
  const inFlight = useRef(false)
  const label = t('Check for Updates…')

  useEffect(() => {
    let active = true
    const subscription = listen('check-for-updates', () => {
      if (active && !inFlight.current) checkManually()
    })
    void subscription.then(() => {
      if (active) return invoke('enable_update_menu', { label })
    }).catch(error => console.warn('Could not enable the update menu.', error))
    return () => {
      active = false
      void subscription.then(unlisten => unlisten()).catch(error => console.warn('Could not remove the update listener.', error))
    }
  }, [label])

  return attempt === null ? null : <UpdateCheck key={attempt} manual={attempt > 0}
    inFlight={inFlight} retry={checkManually} onClose={() => setAttempt(null)} />
}

type CheckStatus = 'checking' | 'current' | 'unpublished' | 'error'

function UpdateCheck({ manual, inFlight, retry, onClose }: {
  manual: boolean; inFlight: RefObject<boolean>; retry: () => void; onClose: () => void
}) {
  const { t } = useLanguage()
  const [update, setUpdate] = useState<Update | null>(null)
  const [status, setStatus] = useState<CheckStatus>('checking')
  const [busy, setBusy] = useState(false)
  const [installed, setInstalled] = useState(false)
  const [failed, setFailed] = useState(false)
  const [skipFailed, setSkipFailed] = useState(false)

  useEffect(() => {
    let active = true
    let release: Update | null = null
    void check({ timeout: 10000 }).then(async available => {
      if (!active) {
        await available?.close()
        return
      }
      release = available
      if (!available) setStatus('current')
      else if (manual || newerThanSkipped(available.version)) setUpdate(available)
      else {
        release = null
        await available.close()
      }
    }).catch(async error => {
      if (!active) return
      // Tauri returns this error for HTTP failures without preserving the status.
      if (manual && error === 'Could not fetch a valid release JSON from the remote') {
        const missing = await invoke<boolean>('update_manifest_missing').catch(() => false)
        if (!active) return
        if (missing) {
          setStatus('unpublished')
          return
        }
      }
      setStatus('error')
      console.warn('Could not check for a Lighthouse update.', error)
    })
    return () => {
      active = false
      void release?.close().catch(error => console.warn('Could not release the update handle.', error))
    }
  }, [manual])

  function dismiss() {
    if (!inFlight.current) onClose()
  }

  function skip(version: string) {
    try {
      if (newerThanSkipped(version)) localStorage.setItem(skippedVersionKey, version)
      dismiss()
    } catch {
      setSkipFailed(true)
    }
  }

  async function install(release: Update) {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setFailed(false)
    try {
      if (!installed) {
        await release.downloadAndInstall(undefined, { timeout: 300000 })
        setInstalled(true)
      }
      await relaunch()
    } catch (error) {
      console.warn('Could not finish the Lighthouse update.', error)
      setFailed(true)
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  if (!update) {
    if (!manual) return null
    return <Dialog title={t('Check for Updates…')} onClose={dismiss}>
      <div className="editor">
        {status === 'checking' && <p role="status">{t('Checking for updates…')}</p>}
        {status === 'current' && <p role="status">{t('Lighthouse is up to date.')}</p>}
        {status === 'unpublished' && <p role="status">{t('No update is available yet.')}</p>}
        {status === 'error' && <p role="alert">{t('Could not check for updates. Try again.')}</p>}
        <div className="dialog-actions">
          <button type="button" className="button" onClick={dismiss}>{t('Close dialog')}</button>
          {status === 'error' && <button type="button" className="button button-primary" onClick={retry}>{t('Retry')}</button>}
        </div>
      </div>
    </Dialog>
  }

  return (
    <Dialog title={t('Update available')} onClose={dismiss}>
      <div className="editor">
        <p>{t('Lighthouse {version} is available. You are running {current}.', {
          version: update.version, current: update.currentVersion,
        })}</p>
        <p>{t('Installing will restart Studio and close Kiosk. Save your work before updating.')}</p>
        {busy && <p role="status">{t(installed ? 'Restarting Studio…' : 'Downloading and installing the update…')}</p>}
        {failed && <p role="alert" className="settings-error">{t(installed
          ? 'Update installed. Restart Studio to finish.'
          : 'Could not install the update. You can try again or keep this version.')}</p>}
        {skipFailed && <p role="alert">{t('Could not save your skipped version.')}</p>}
        <div className="dialog-actions">
          <button type="button" className="button" disabled={busy} onClick={() => installed ? dismiss() : skip(update.version)}>
            {t(installed ? 'Close dialog' : 'Skip this version')}
          </button>
          <button type="button" className="button button-primary" disabled={busy} onClick={() => void install(update)}>
            {t(installed ? 'Restart Studio' : 'Install and restart')}
          </button>
        </div>
      </div>
    </Dialog>
  )
}
