export const COMMAND_KEY = /^Mac/i.test(globalThis.navigator?.platform ?? '')
  ? { pressed: 'metaKey', other: 'ctrlKey', aria: 'Meta', label: '⌘' } as const
  : { pressed: 'ctrlKey', other: 'metaKey', aria: 'Control', label: 'Ctrl' } as const
