import { BookOpen, History, LibraryBig, ListMusic, Type } from 'lucide-react'
import { COMMAND_KEY } from '../shared/commandKey'

const altLabel = COMMAND_KEY.pressed === 'metaKey' ? 'Option' : 'Alt'

function shortcuts(digit: string, letter?: string) {
  return {
    digit, letter,
    keyShortcut: letter ? `${COMMAND_KEY.aria}+${letter} Alt+${digit}` : `Alt+${digit}`,
    shortcut: letter ? `${COMMAND_KEY.label}+${letter} · ${altLabel}+${digit}` : `${altLabel}+${digit}`,
  }
}

export const cueTabOptions = [
  { id: 'cues', label: 'Cue List', icon: ListMusic, dropTarget: 'playlist', ...shortcuts('1') },
] as const

export const sourceTabOptions = [
  { id: 'media', label: 'Media', icon: LibraryBig, ...shortcuts('2', 'M') },
  { id: 'scripture', label: 'Bible lookup', icon: BookOpen, ...shortcuts('3', 'B') },
  { id: 'text', label: 'Slides', icon: Type, ...shortcuts('4', 'T') },
] as const

export const toolTabOptions = [
  ...sourceTabOptions,
  { id: 'history', label: 'Kiosk history', icon: History, letter: 'K',
    keyShortcut: `${COMMAND_KEY.aria}+K`, shortcut: `${COMMAND_KEY.label}+K` },
] as const

export const workspaceTabOptions = [...cueTabOptions, ...toolTabOptions] as const
export type SourceTab = (typeof sourceTabOptions)[number]['id']
export type ToolTab = (typeof toolTabOptions)[number]['id']
export type WorkspaceTab = (typeof workspaceTabOptions)[number]['id']
