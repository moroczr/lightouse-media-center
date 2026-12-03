// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { check, Update } from '@tauri-apps/plugin-updater'
import { relaunch } from '@tauri-apps/plugin-process'
import { LanguageProvider } from '../src/shared/i18n'
import { AppUpdatePrompt } from '../src/studio/AppUpdatePrompt'

vi.mock(import('@tauri-apps/api/core'), async load => ({ ...await load(), invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))
vi.mock(import('@tauri-apps/plugin-updater'), async load => ({ ...await load(), check: vi.fn() }))
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch: vi.fn() }))

let root: Root
let container: HTMLDivElement
let release: Update

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  HTMLDialogElement.prototype.showModal ??= function () { this.open = true }
  HTMLDialogElement.prototype.close ??= function () { this.open = false }
  container = document.createElement('div')
  root = createRoot(container)
  vi.mocked(listen).mockResolvedValue(() => {})
  release = new Update({ rid: 1, version: '0.2.0', currentVersion: '0.1.0', rawJson: {} })
  vi.spyOn(release, 'close').mockResolvedValue()
  vi.spyOn(release, 'downloadAndInstall').mockResolvedValue()
  vi.mocked(check).mockResolvedValue(release)
})

afterEach(async () => {
  await act(async () => root.unmount())
  localStorage.clear()
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

async function open() {
  await act(async () => root.render(<LanguageProvider><AppUpdatePrompt /></LanguageProvider>))
}

async function click(label: string) {
  const button = Array.from(container.querySelectorAll('button')).find(item => item.textContent === label)
  expect(button).toBeDefined()
  await act(async () => button!.click())
}

it('shows both versions and releases the update when the user keeps the current version', async () => {
  await open()
  expect(container.textContent).toContain('Lighthouse 0.2.0 is available. You are running 0.1.0.')
  await click('Skip this version')
  expect(container.querySelector('dialog')).toBeNull()
  expect(release.close).toHaveBeenCalledOnce()
  expect(release.downloadAndInstall).not.toHaveBeenCalled()
  expect(relaunch).not.toHaveBeenCalled()
})

it('leaves Studio usable when there is no newer version or GitHub cannot be reached', async () => {
  vi.mocked(check).mockResolvedValueOnce(null)
  await open()
  expect(container.querySelector('dialog')).toBeNull()
  await act(async () => root.render(null))
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.mocked(check).mockRejectedValueOnce(new Error('offline'))
  await open()
  expect(container.querySelector('dialog')).toBeNull()
  expect(release.downloadAndInstall).not.toHaveBeenCalled()
})

it('relaunches only after installation succeeds and allows retry after a failed download', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.mocked(release.downloadAndInstall).mockRejectedValueOnce(new Error('download failed'))
  await open()
  await click('Install and restart')
  expect(container.querySelector('[role=alert]')?.textContent).toContain('Could not install')
  expect(relaunch).not.toHaveBeenCalled()
  await click('Install and restart')
  expect(release.downloadAndInstall).toHaveBeenCalledTimes(2)
  expect(relaunch).toHaveBeenCalledOnce()
})

it('retries just the restart if installation already succeeded', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.mocked(relaunch).mockRejectedValueOnce(new Error('restart failed'))
  await open()
  await click('Install and restart')
  expect(container.querySelector('[role=alert]')?.textContent).toContain('Update installed')
  await click('Restart Studio')
  expect(release.downloadAndInstall).toHaveBeenCalledOnce()
  expect(relaunch).toHaveBeenCalledTimes(2)
})

async function restartStudio() {
  await act(async () => root.render(null))
  await open()
}

async function selectUpdateMenu() {
  expect(invoke).toHaveBeenCalledWith('enable_update_menu', { label: 'Check for Updates…' })
  const listener = vi.mocked(listen).mock.calls.at(-1)!
  expect(listener[0]).toBe('check-for-updates')
  await act(async () => listener[1]({ event: 'check-for-updates', id: 1, payload: null }))
}

it('remembers a skipped release across launches until a numerically newer release appears', async () => {
  release.version = '0.2.9'
  await open()
  await click('Skip this version')
  await restartStudio()
  expect(container.querySelector('dialog')).toBeNull()
  release.version = '0.2.8'
  await restartStudio()
  expect(container.querySelector('dialog')).toBeNull()
  await selectUpdateMenu()
  await click('Skip this version')
  release.version = '0.2.9'
  await restartStudio()
  expect(container.querySelector('dialog')).toBeNull()
  release.version = '0.2.10'
  await restartStudio()
  expect(container.textContent).toContain('Lighthouse 0.2.10 is available')
})

it('allows a previously skipped release to be installed from the menu', async () => {
  await open()
  await click('Skip this version')
  await restartStudio()
  expect(container.querySelector('dialog')).toBeNull()
  await selectUpdateMenu()
  expect(container.textContent).toContain('Lighthouse 0.2.0 is available')
  await click('Install and restart')
  expect(release.downloadAndInstall).toHaveBeenCalledOnce()
  expect(relaunch).toHaveBeenCalledOnce()
})

it.each([true, false])('distinguishes a missing release manifest from other server errors (%s)', async missing => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.mocked(check).mockResolvedValue(null)
  await open()
  vi.mocked(check).mockRejectedValueOnce('Could not fetch a valid release JSON from the remote')
  vi.mocked(invoke).mockResolvedValueOnce(missing)
  await selectUpdateMenu()
  expect(invoke).toHaveBeenCalledWith('update_manifest_missing')
  const result = container.querySelector(missing ? '[role=status]' : '[role=alert]')
  expect(result?.textContent).toBe(missing
    ? 'No update is available yet.'
    : 'Could not check for updates. Try again.')
})

it('reports manual check failures and lets the user retry to get the current status', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.mocked(check).mockResolvedValue(null)
  await open()
  vi.mocked(check).mockRejectedValueOnce(new Error('offline'))
  await selectUpdateMenu()
  expect(container.querySelector('[role=alert]')?.textContent).toContain('Could not check for updates')
  await click('Retry')
  expect(container.querySelector('[role=status]')?.textContent).toBe('Lighthouse is up to date.')
})

it('disposes late results when a manual check is dismissed or supersedes startup', async () => {
  let finishStartup!: (available: Update) => void
  let finishManual!: (available: Update) => void
  vi.mocked(check)
    .mockReturnValueOnce(new Promise(resolve => { finishStartup = resolve }))
    .mockReturnValueOnce(new Promise(resolve => { finishManual = resolve }))
  await open()
  await selectUpdateMenu()
  expect(container.textContent).toContain('Checking for updates…')
  await act(async () => finishStartup(release))
  expect(container.textContent).toContain('Checking for updates…')
  await click('Close dialog')
  await act(async () => finishManual(release))
  expect(container.querySelector('dialog')).toBeNull()
  expect(release.close).toHaveBeenCalledTimes(2)
})
