import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { buildHostTokenCss } from './dshHostTokens';
import type { DemoLang } from './text';

export type DemoTheme = 'web' | 'dsh';
export type DemoScheme = 'light' | 'dark' | 'system';
export type DemoHost = 'custom' | 'system';
export type DemoWidth = 'full' | 'page' | 'narrow';

const HOST_TOKEN_ID = 'ui-demo-host-tokens';
const darkQuery = matchMedia('(prefers-color-scheme: dark)');

type Preferences = {
  theme: DemoTheme;
  setTheme: (next: DemoTheme) => void;
  scheme: DemoScheme;
  setScheme: (next: DemoScheme) => void;
  host: DemoHost;
  setHost: (next: DemoHost) => void;
  lang: DemoLang;
  setLang: (next: DemoLang) => void;
  width: DemoWidth;
  setWidth: (next: DemoWidth) => void;
};

const PreferencesContext = createContext<Preferences | null>(null);

function readParams() {
  const params = new URLSearchParams(window.location.search);
  const theme: DemoTheme = params.get('theme') === 'dsh' ? 'dsh' : 'web';
  const raw = params.get('scheme');
  const scheme: DemoScheme =
    raw === 'light' ? 'light' : raw === 'dark' ? 'dark' : 'system';
  const host: DemoHost = params.get('host') === 'system' ? 'system' : 'custom';
  const lang: DemoLang = params.get('lang') === 'en' ? 'en' : 'zh';
  const rawWidth = params.get('width');
  const width: DemoWidth = rawWidth === 'page' ? 'page' : rawWidth === 'narrow' ? 'narrow' : 'full';
  return { theme, scheme, host, lang, width };
}

function writeParams(next: {
  theme: DemoTheme;
  scheme: DemoScheme;
  host: DemoHost;
  lang: DemoLang;
  width: DemoWidth;
}) {
  const params = new URLSearchParams(window.location.search);
  params.set('theme', next.theme);
  params.set('scheme', next.scheme);
  params.set('host', next.host);
  params.set('lang', next.lang);
  params.set('width', next.width);
  history.replaceState(null, '', `${window.location.pathname}?${params}${window.location.hash}`);
}

/** Applies the document-level theme exactly like a host app would, without touching product state. */
function useDocumentPreferences(preferences: {
  theme: DemoTheme;
  scheme: DemoScheme;
  host: DemoHost;
}) {
  const [systemDark, setSystemDark] = useState(darkQuery.matches);

  useLayoutEffect(() => {
    const root = document.documentElement;
    const resolved = preferences.scheme === 'system' ? (systemDark ? 'dark' : 'light') : preferences.scheme;
    root.dataset.cwTheme = preferences.theme;
    if (preferences.theme === 'web') root.dataset.cwColor = resolved;
    else delete root.dataset.cwColor;
    root.style.colorScheme = resolved;
    const dpr = window.devicePixelRatio;
    root.style.setProperty('--cw-hairline-width', `${dpr > 1 ? 1 / dpr : 0.5}px`);

    // The host declares its tokens on `body`, and custom properties only inherit
    // downwards: the themed element must sit at or below body or every --dsw-*
    // lookup falls back to Canvas. The demo theme is document-level, so in DSH
    // mode both html and body carry the attribute and dsh-host.css expands at
    // body, right where the host sheet lives.
    const body = document.body;
    if (preferences.theme === 'dsh') {
      body.dataset.cwTheme = 'dsh';
    } else {
      delete body.dataset.cwTheme;
    }
    // The host sheet (custom tokens) owns body colors and the host font stack,
    // mirroring how the DSH host paints its shell. The fallback mode paints with
    // the theme aliases instead, like the browser-test environment.
    const hostSheet = preferences.theme === 'dsh' && preferences.host === 'custom';
    body.toggleAttribute('data-ds-dark-theme', hostSheet && resolved === 'dark');
    if (preferences.theme === 'dsh' && !hostSheet) {
      body.style.background = 'var(--cw-alias-bg)';
      body.style.fontFamily = 'system-ui, "Segoe UI", sans-serif';
    } else {
      body.style.background = '';
      body.style.fontFamily = '';
    }

    let hostTokens = document.getElementById(HOST_TOKEN_ID);
    if (hostSheet) {
      hostTokens ??= document.createElement('style');
      hostTokens.id = HOST_TOKEN_ID;
      hostTokens.textContent = buildHostTokenCss();
      document.head.append(hostTokens);
    } else {
      hostTokens?.remove();
    }
  }, [preferences.theme, preferences.scheme, preferences.host, systemDark]);

  useEffect(() => {
    if (preferences.scheme !== 'system') return;
    const onChange = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    darkQuery.addEventListener('change', onChange);
    return () => darkQuery.removeEventListener('change', onChange);
  }, [preferences.scheme]);
}

export function PreferencesProvider({ children }: { children: ReactNode }) {
  const initial = useMemo(readParams, []);
  const [theme, setTheme] = useState(initial.theme);
  const [scheme, setScheme] = useState(initial.scheme);
  const [host, setHost] = useState(initial.host);
  const [lang, setLang] = useState(initial.lang);
  const [width, setWidth] = useState(initial.width);

  useDocumentPreferences({ theme, scheme, host });

  useEffect(() => {
    writeParams({ theme, scheme, host, lang, width });
  }, [theme, scheme, host, lang, width]);

  const value = useMemo(
    () => ({ theme, setTheme, scheme, setScheme, host, setHost, lang, setLang, width, setWidth }),
    [theme, scheme, host, lang, width],
  );
  return <PreferencesContext.Provider value={value}>{children}</PreferencesContext.Provider>;
}

export function usePreferences() {
  const value = useContext(PreferencesContext);
  if (!value) throw new Error('usePreferences requires PreferencesProvider');
  return value;
}
