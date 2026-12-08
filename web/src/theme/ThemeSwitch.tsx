import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { Select } from '@coworker/ui/primitives';
import { THEME_STORAGE_KEY, type installWebTheme, type ThemePreference } from '@coworker/ui/theme';

type Theme = {
  preference: ThemePreference;
  setPreference: (preference: ThemePreference) => void;
};

const ThemeContext = createContext<Theme | null>(null);
const MODES = ['system', 'light', 'dark'] as const;

type ThemeLabels = Record<ThemePreference, string> & { appearance: string };

export function ThemeProvider({ runtime, children }: {
  runtime: ReturnType<typeof installWebTheme>;
  children: ReactNode;
}) {
  const [preference, setPreference] = useState(runtime.preference);

  useEffect(() => {
    const syncStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === THEME_STORAGE_KEY) setPreference(runtime.preference);
    };
    setPreference(runtime.preference);
    window.addEventListener('storage', syncStorage);
    return () => window.removeEventListener('storage', syncStorage);
  }, [runtime]);

  return (
    <ThemeContext.Provider value={{
      preference,
      setPreference(next) {
        runtime.setPreference(next);
        setPreference(next);
      },
    }}>
      {children}
    </ThemeContext.Provider>
  );
}

export function ThemeSwitch({ labels }: { labels: ThemeLabels }) {
  const theme = useContext(ThemeContext);
  if (!theme) throw new Error('ThemeSwitch requires ThemeProvider');

  return (
    <Select
      className="web-theme-switch"
      aria-label={labels.appearance}
      options={MODES.map(mode => ({ value: mode, label: labels[mode] }))}
      value={theme.preference}
      onChange={value => {
        const mode = MODES.find(mode => mode === value);
        if (mode) theme.setPreference(mode);
      }}
    />
  );
}
