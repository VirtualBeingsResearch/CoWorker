import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { readAdminStyles } from './helpers/readAdminStyles.mjs'
import { installWebTheme, THEME_STORAGE_KEY } from '../../../packages/ui/src/theme.ts'
import { hasCoreKey, lookupCoreValue } from './helpers/i18nTestCatalog.mjs'

function mockBrowser({ dark = false, stored, storageDenied } = {}) {
  const media = new EventTarget()
  media.matches = dark
  const events = new EventTarget()
  const root = { dataset: {}, style: { setProperty() {} } }
  const browser = Object.assign(events, {
    document: { documentElement: root },
    devicePixelRatio: 1,
    matchMedia(query) {
      assert.equal(query, '(prefers-color-scheme: dark)')
      return media
    },
    localStorage: {
      getItem(key) {
        assert.equal(key, THEME_STORAGE_KEY)
        if (storageDenied) throw Error('Storage unavailable')
        return stored ?? null
      },
      setItem(key, value) {
        assert.equal(key, THEME_STORAGE_KEY)
        if (storageDenied) throw Error('Storage unavailable')
        stored = value
      },
    },
  })
  return {
    browser,
    color: () => root.dataset.cwColor,
    changeSystem(scheme) {
      media.matches = scheme === 'dark'
      media.dispatchEvent(new Event('change'))
    },
    changeStorage(key, value) {
      if (key === THEME_STORAGE_KEY || key === null) stored = value
      browser.dispatchEvent(Object.assign(new Event('storage'), { key }))
    },
  }
}

test('appearance defaults to the current system scheme and follows later changes', () => {
  const fixture = mockBrowser({ dark: true })
  const theme = installWebTheme(fixture.browser)
  assert.equal(theme.preference, 'system')
  assert.equal(fixture.color(), 'dark')
  fixture.changeSystem('light')
  assert.equal(fixture.color(), 'light')
  theme.dispose()
  fixture.changeSystem('dark')
  assert.equal(fixture.color(), 'light')
})

test('explicit modes persist and other tabs can return to system mode', () => {
  const fixture = mockBrowser({ dark: true })
  const theme = installWebTheme(fixture.browser)
  theme.setPreference('light')
  fixture.changeSystem('dark')
  assert.equal(fixture.color(), 'light')
  const reloaded = installWebTheme(fixture.browser)
  assert.equal(reloaded.preference, 'light')
  reloaded.dispose()
  fixture.changeStorage('other.key', 'dark')
  assert.equal(theme.preference, 'light')
  fixture.changeStorage(THEME_STORAGE_KEY, 'dark')
  assert.equal(fixture.color(), 'dark')
  fixture.changeSystem('light')
  assert.equal(fixture.color(), 'dark')
  fixture.changeStorage(null, undefined)
  assert.equal(theme.preference, 'system')
  assert.equal(fixture.color(), 'light')
  theme.dispose()
})

test('explicit preferences still apply when the browser denies storage', () => {
  const fixture = mockBrowser({ storageDenied: true })
  const theme = installWebTheme(fixture.browser)
  theme.setPreference('dark')
  assert.equal(theme.preference, 'dark')
  assert.equal(fixture.color(), 'dark')
  theme.dispose()
})

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8')
const admin = await readAdminStyles()
const [
  palette,
  status,
  statusCard,
  main,
  bootstrap,
  preferences,
  errorCard,
  errorTopbar,
  notFound,
  appError,
] = await Promise.all(
  [
    '../../../packages/ui/src/styles/web.css',
    '../../../packages/ui/src/styles/web-foundation.css',
    '../src/status/StatusApp.module.css',
    '../src/main.tsx',
    '../index.html',
    '../src/i18n/admin.tsx',
    '../src/shell/ErrorStateCard.module.css',
    '../src/shell/ErrorTopbar.module.css',
    '../src/shell/NotFoundPage.module.css',
    '../src/shell/AppErrorBoundary.module.css',
  ].map(read),
)

function luminance(hex) {
  const digits = hex.slice(1)
  const channels =
    digits.length === 3 ? [...digits].map((digit) => digit + digit) : digits.match(/../g)
  const linear = channels.map((channel) => {
    const value = Number.parseInt(channel, 16) / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  })
  return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722
}

function contrast(first, second) {
  const [dark, light] = [luminance(first), luminance(second)].sort((a, b) => a - b)
  return (light + 0.05) / (dark + 0.05)
}

test('normal text meets the 4.5:1 contrast target on shared Web surfaces', () => {
  const modes = [...palette.matchAll(/color-scheme: (light|dark);([^}]+)/g)].map((match) =>
    match.slice(1),
  )
  assert.deepEqual(
    modes.map(([mode]) => mode),
    ['light', 'dark'],
  )
  for (const [mode, body] of modes) {
    const colors = Object.fromEntries(
      [...body.matchAll(/--cw-palette-([\w-]+): (#[\da-f]+);/gi)].map((match) => match.slice(1)),
    )
    for (const surface of ['bg', 'panel', 'overlay', 'field', 'selected']) {
      for (const foreground of ['text', 'muted']) {
        const actual = contrast(colors[foreground], colors[surface])
        assert.ok(actual >= 4.5, `${mode} ${foreground}/${surface}: ${actual.toFixed(2)}`)
      }
    }
    for (const [foreground, surface] of [
      ['on-accent', 'accent'],
      ['danger', 'panel'],
    ]) {
      const actual = contrast(colors[foreground], colors[surface])
      assert.ok(actual >= 4.5, `${mode} ${foreground}/${surface}: ${actual.toFixed(2)}`)
    }
  }
})

test('status analytics read the shared palette through aliases', () => {
  const declarations = Object.fromEntries(
    [...statusCard.matchAll(/--status-([\w-]+): ([^;]+);/g)].map(([, name, value]) => [
      name,
      value,
    ]),
  )
  const expected = Object.fromEntries(
    [
      ['canvas', 'field'],
      ['surface', 'panel'],
      ['accent', 'accent'],
    ].map(([name, alias]) => [name, `var(--cw-alias-${alias})`]),
  )
  assert.deepEqual(declarations, expected)
  assert.ok(!statusCard.includes('light-dark('), 'status styles must not declare color literals')
  assert.ok(!status.includes('light-dark('), 'web foundation must not declare color literals')
})

test('Web mounts and localizes the appearance control using the first-paint theme key', () => {
  assert.ok(bootstrap.includes(`localStorage.getItem('${THEME_STORAGE_KEY}')`))
  assert.match(
    main,
    /<ThemeProvider runtime=\{webTheme\}>\s*<AppErrorBoundary>\s*<Root\s*\/>\s*<\/AppErrorBoundary>/,
  )
  assert.match(preferences, /<ThemeSwitch\s+className=\{className\}\s+labels=/)
  assert.match(preferences, /<AppearanceSwitch\s+className=\{switchClassName\}\s*\/>/)
  for (const [key, translation] of [
    ['common.appearance', 'Appearance'],
    ['shell.system', 'System'],
    ['common.light', 'Light'],
    ['common.dark', 'Dark'],
  ]) {
    assert.ok(preferences.includes(`t('${key}')`), `missing t('${key}')`)
    assert.ok(hasCoreKey(key), `missing core locale key: ${key}`)
    assert.equal(lookupCoreValue('en', key), translation)
  }
  for (const [property, alias] of [
    ['bg', 'bg'],
    ['surface', 'panel'],
    ['fg', 'text'],
    ['field', 'field'],
    ['muted', 'muted'],
  ]) {
    assert.ok(status.includes(`--${property}: var(--cw-alias-${alias});`))
  }
  for (const [property, alias] of [
    ['paper', 'bg'],
    ['surface', 'panel'],
    ['ink', 'text'],
    ['field', 'field'],
    ['muted', 'muted'],
  ]) {
    assert.ok(admin.includes(`--admin-${property}: var(--cw-alias-${alias});`))
  }
})

test('error pages CSS modules use semantic tokens without color literals', () => {
  const modules = [
    ['ErrorStateCard', errorCard],
    ['ErrorTopbar', errorTopbar],
    ['NotFoundPage', notFound],
    ['AppErrorBoundary', appError],
  ]
  for (const [name, css] of modules) {
    assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b/i, `${name} must not hardcode hex colors`)
    assert.doesNotMatch(css, /\b(?:rgba?|hsla?)\s*\(/i, `${name} must not hardcode color functions`)
    assert.doesNotMatch(css, /oklch\(\s*[\d.]+/i, `${name} must not hardcode oklch colors`)
    assert.ok(!css.includes('light-dark('), `${name} must not declare color literals`)
  }
})
