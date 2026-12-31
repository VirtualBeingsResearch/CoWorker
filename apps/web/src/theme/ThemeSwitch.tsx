import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { IconButton, Select } from '@coworker/ui/primitives'
import { Monitor, Moon, Sun } from 'lucide-react'
import { THEME_STORAGE_KEY, type installWebTheme, type ThemePreference } from '@coworker/ui/theme'

type Theme = {
  preference: ThemePreference
  setPreference: (preference: ThemePreference) => void
}

const ThemeContext = createContext<Theme | null>(null)
const MODES = ['system', 'light', 'dark'] as const

type ThemeLabels = Record<ThemePreference, string> & { appearance: string }

export function ThemeProvider({
  runtime,
  children,
}: {
  runtime: ReturnType<typeof installWebTheme>
  children: ReactNode
}) {
  const [preference, setPreference] = useState(runtime.preference)

  useEffect(() => {
    const syncStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === THEME_STORAGE_KEY) setPreference(runtime.preference)
    }
    setPreference(runtime.preference)
    window.addEventListener('storage', syncStorage)
    return () => window.removeEventListener('storage', syncStorage)
  }, [runtime])

  return (
    <ThemeContext.Provider
      value={{
        preference,
        setPreference(next) {
          runtime.setPreference(next)
          setPreference(next)
        },
      }}
    >
      {children}
    </ThemeContext.Provider>
  )
}

export function ThemeSwitch({
  labels,
  className = '',
}: {
  labels: ThemeLabels
  className?: string
}) {
  const theme = useContext(ThemeContext)
  if (!theme) throw new Error('ThemeSwitch requires ThemeProvider')

  return (
    <Select
      className={className}
      aria-label={labels.appearance}
      options={MODES.map((mode) => ({ value: mode, label: labels[mode] }))}
      value={theme.preference}
      onChange={(value) => {
        const mode = MODES.find((mode) => mode === value)
        if (mode) theme.setPreference(mode)
      }}
    />
  )
}

const MODE_ICONS = { system: Monitor, light: Sun, dark: Moon } as const

/**
 * A single compact control for the Hub topbar: each press advances
 * system → light → dark, so the denser topbar keeps the preference reachable
 * without a second select box next to the language picker.
 */
export function ThemeCycleButton({
  labels,
  className = '',
}: {
  labels: ThemeLabels
  className?: string
}) {
  const theme = useContext(ThemeContext)
  if (!theme) throw new Error('ThemeCycleButton requires ThemeProvider')
  const current = theme.preference
  const Icon = MODE_ICONS[current]
  const next = MODES[(MODES.indexOf(current) + 1) % MODES.length]
  return (
    <IconButton
      size="sm"
      className={className}
      aria-label={`${labels.appearance}：${labels[current]}`}
      title={`${labels.appearance}：${labels[current]}`}
      onClick={() => theme.setPreference(next)}
    >
      <Icon size={15} />
    </IconButton>
  )
}
