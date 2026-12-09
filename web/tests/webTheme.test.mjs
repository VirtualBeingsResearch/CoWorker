import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { readAdminStyles } from './helpers/readAdminStyles.mjs';
import { installWebTheme, THEME_STORAGE_KEY } from '../../packages/ui/src/theme.ts';

function mockBrowser({ dark = false, stored, storageDenied } = {}) {
  const media = new EventTarget();
  media.matches = dark;
  const events = new EventTarget();
  const root = { dataset: {}, style: { setProperty() {} } };
  const browser = Object.assign(events, {
    document: { documentElement: root },
    devicePixelRatio: 1,
    matchMedia(query) {
      assert.equal(query, '(prefers-color-scheme: dark)');
      return media;
    },
    localStorage: {
      getItem(key) {
        assert.equal(key, THEME_STORAGE_KEY);
        if (storageDenied) throw Error('Storage unavailable');
        return stored ?? null;
      },
      setItem(key, value) {
        assert.equal(key, THEME_STORAGE_KEY);
        if (storageDenied) throw Error('Storage unavailable');
        stored = value;
      },
    },
  });
  return {
    browser,
    color: () => root.dataset.cwColor,
    changeSystem(scheme) {
      media.matches = scheme === 'dark';
      media.dispatchEvent(new Event('change'));
    },
    changeStorage(key, value) {
      if (key === THEME_STORAGE_KEY || key === null) stored = value;
      browser.dispatchEvent(Object.assign(new Event('storage'), { key }));
    },
  };
}

test('appearance defaults to the current system scheme and follows later changes', () => {
  const fixture = mockBrowser({ dark: true });
  const theme = installWebTheme(fixture.browser);
  assert.equal(theme.preference, 'system');
  assert.equal(fixture.color(), 'dark');
  fixture.changeSystem('light');
  assert.equal(fixture.color(), 'light');
  theme.dispose();
  fixture.changeSystem('dark');
  assert.equal(fixture.color(), 'light');
});

test('explicit modes persist and other tabs can return to system mode', () => {
  const fixture = mockBrowser({ dark: true });
  const theme = installWebTheme(fixture.browser);
  theme.setPreference('light');
  fixture.changeSystem('dark');
  assert.equal(fixture.color(), 'light');
  const reloaded = installWebTheme(fixture.browser);
  assert.equal(reloaded.preference, 'light');
  reloaded.dispose();
  fixture.changeStorage('other.key', 'dark');
  assert.equal(theme.preference, 'light');
  fixture.changeStorage(THEME_STORAGE_KEY, 'dark');
  assert.equal(fixture.color(), 'dark');
  fixture.changeSystem('light');
  assert.equal(fixture.color(), 'dark');
  fixture.changeStorage(null, undefined);
  assert.equal(theme.preference, 'system');
  assert.equal(fixture.color(), 'light');
  theme.dispose();
});

test('explicit preferences still apply when the browser denies storage', () => {
  const fixture = mockBrowser({ storageDenied: true });
  const theme = installWebTheme(fixture.browser);
  theme.setPreference('dark');
  assert.equal(theme.preference, 'dark');
  assert.equal(fixture.color(), 'dark');
  theme.dispose();
});

const read = path => readFile(new URL(path, import.meta.url), 'utf8');
const admin = await readAdminStyles();
const [palette, status, statusCard, main, bootstrap, preferences, catalog] = await Promise.all([
  '../../packages/ui/src/styles/web.css',
  '../src/web-foundation.css',
  '../src/status/identity-card.css',
  '../src/main.tsx',
  '../index.html',
  '../src/i18n/admin.tsx',
  '../src/i18n/catalog.ts',
].map(read));

function luminance(hex) {
  const digits = hex.slice(1);
  const channels = digits.length === 3 ? [...digits].map(digit => digit + digit) : digits.match(/../g);
  const linear = channels.map(channel => {
    const value = Number.parseInt(channel, 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
}

function contrast(first, second) {
  const [dark, light] = [luminance(first), luminance(second)].sort((a, b) => a - b);
  return (light + 0.05) / (dark + 0.05);
}

test('normal text meets the 4.5:1 contrast target on shared Web surfaces', () => {
  const modes = [...palette.matchAll(/color-scheme: (light|dark);([^}]+)/g)].map(match => match.slice(1));
  assert.deepEqual(modes.map(([mode]) => mode), ['light', 'dark']);
  for (const [mode, body] of modes) {
    const colors = Object.fromEntries([...body.matchAll(/--cw-palette-([\w-]+): (#[\da-f]+);/gi)].map(match => match.slice(1)));
    for (const surface of ['bg', 'panel', 'overlay', 'field', 'selected']) {
      for (const foreground of ['text', 'muted']) {
        const actual = contrast(colors[foreground], colors[surface]);
        assert.ok(actual >= 4.5, `${mode} ${foreground}/${surface}: ${actual.toFixed(2)}`);
      }
    }
    for (const [foreground, surface] of [['on-accent', 'accent'], ['danger', 'panel']]) {
      const actual = contrast(colors[foreground], colors[surface]);
      assert.ok(actual >= 4.5, `${mode} ${foreground}/${surface}: ${actual.toFixed(2)}`);
    }
  }
});

test('status back palette keeps readable contrast in light and dark themes', () => {
  const declarations = Object.fromEntries(
    [...statusCard.matchAll(/--status-([\w-]+): light-dark\((#[\da-f]+), (#[\da-f]+)\);/gi)]
      .map(([, name, light, dark]) => [name, [light, dark]]),
  );
  assert.deepEqual(Object.keys(declarations).sort(), [
    'accent',
    'canvas',
    'ink',
    'line',
    'muted',
    'scope-bubble',
    'scope-long-term',
    'scope-mem0',
    'scope-subconscious',
    'scope-summary',
    'scope-vision',
    'surface',
  ]);
  for (const [mode, index] of [['light', 0], ['dark', 1]]) {
    const color = name => declarations[name][index];
    for (const surface of ['canvas', 'surface']) {
      for (const foreground of ['ink', 'muted']) {
        const actual = contrast(color(foreground), color(surface));
        assert.ok(actual >= 4.5, `${mode} status ${foreground}/${surface}: ${actual.toFixed(2)}`);
      }
    }
    const accentContrast = contrast(color('accent'), color('surface'));
    assert.ok(accentContrast >= 4.5, `${mode} status accent/surface: ${accentContrast.toFixed(2)}`);
  }
});

test('Web mounts and localizes the appearance control using the first-paint theme key', () => {
  assert.ok(bootstrap.includes(`localStorage.getItem('${THEME_STORAGE_KEY}')`));
  assert.match(main, /<ThemeProvider runtime=\{webTheme\}>\s*<Root\s*\/>/);
  assert.match(preferences, /<ThemeSwitch labels=/);
  assert.match(preferences, /<AppearanceSwitch\s*\/>/);
  for (const [phrase, translation] of [['界面外观', 'Appearance'], ['跟随系统', 'System'], ['浅色', 'Light'], ['深色', 'Dark']]) {
    assert.ok(preferences.includes(`t('${phrase}')`));
    assert.ok(catalog.includes(`'${phrase}': '${translation}'`));
  }
  for (const [property, alias] of [['bg', 'bg'], ['surface', 'panel'], ['fg', 'text'], ['field', 'field'], ['muted', 'muted']]) {
    assert.ok(status.includes(`--${property}: var(--cw-alias-${alias});`));
  }
  for (const [property, alias] of [['paper', 'bg'], ['surface', 'panel'], ['ink', 'text'], ['field', 'field'], ['muted', 'muted']]) {
    assert.ok(admin.includes(`--admin-${property}: var(--cw-alias-${alias});`));
  }
});
