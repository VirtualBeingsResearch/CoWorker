export type ThemePreference = 'light' | 'dark' | 'system'

export const THEME_STORAGE_KEY = 'coworker.theme'

export function readTheme(window: Window): ThemePreference {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY)
    if (saved === 'light' || saved === 'dark') return saved
  } catch {
    // Embedded browsers may disallow storage.
  }
  return 'system'
}

export function installWebTheme(window: Window) {
  const root = window.document.documentElement
  const media = window.matchMedia('(prefers-color-scheme: dark)')
  let preference = readTheme(window)
  function apply() {
    const color = preference === 'system' ? (media.matches ? 'dark' : 'light') : preference
    root.dataset.cwTheme = 'web'
    root.dataset.cwColor = color
    const dpr = window.devicePixelRatio
    root.style.setProperty('--cw-hairline-width', `${dpr > 1 ? 1 / dpr : 0.5}px`)
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === THEME_STORAGE_KEY) {
      preference = readTheme(window)
      apply()
    }
  }
  apply()
  media.addEventListener('change', apply)
  window.addEventListener('resize', apply)
  window.addEventListener('storage', onStorage)
  return {
    get preference() {
      return preference
    },
    setPreference(next: ThemePreference) {
      preference = next
      try {
        window.localStorage.setItem(THEME_STORAGE_KEY, next)
      } catch {
        // The selected mode still applies to the document.
      }
      apply()
    },
    dispose() {
      media.removeEventListener('change', apply)
      window.removeEventListener('resize', apply)
      window.removeEventListener('storage', onStorage)
    },
  }
}
