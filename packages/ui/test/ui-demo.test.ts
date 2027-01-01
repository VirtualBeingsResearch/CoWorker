import { readFileSync, readdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const repo = new URL('../../../', import.meta.url)
const demo = 'apps/web/src/ui-demo/'

function read(file: string) {
  return readFileSync(new URL(file, repo), 'utf8')
}

function listFiles(directory: string) {
  return readdirSync(new URL(directory, repo), { recursive: true, encoding: 'utf8' })
    .filter((name) => /\.(?:[cm]?[jt]sx?|css)$/.test(name))
    .map((name) => directory + name.replaceAll('\\', '/'))
}

function exportedNames(source: string) {
  const names: string[] = []
  for (const statement of source.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const piece of (statement[1] ?? '').split(',')) {
      const entry = piece.trim()
      if (!entry || entry.startsWith('type ')) continue
      names.push(entry.split(/\s+as\s+/)[0] ?? entry)
    }
  }
  return names
}

function importedNames(source: string) {
  const names = new Set<string>()
  for (const statement of source.matchAll(
    /import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*['"]@coworker\/ui(?:\/(primitives|patterns|icons|i18n))?['"]/g,
  )) {
    for (const piece of (statement[1] ?? '').split(',')) {
      const entry = piece.trim()
      if (!entry || entry.startsWith('type ')) continue
      names.add(entry.split(/\s+as\s+/)[0] ?? entry)
    }
  }
  return names
}

const demoFiles = listFiles(demo)
const imported = new Set(demoFiles.flatMap((file) => [...importedNames(read(file))]))

// Positioning helpers re-exported alongside Select; they are exercised through
// the Select demos rather than demonstrated directly.
const utilityExports = [
  'resolveSelectMenuLeft',
  'resolveSelectMenuPlacement',
  'SELECT_MENU_MARGIN',
  'effectBadgesForKeys',
  'formatDefaultValue',
]

describe('the shared UI showcase', () => {
  it('demonstrates every runtime export of primitives and patterns', () => {
    const missing = [
      ...exportedNames(read('packages/ui/src/primitives/index.ts')),
      ...exportedNames(read('packages/ui/src/patterns/index.ts')),
      ...exportedNames(read('packages/ui/src/icons/index.tsx')),
    ]
      .filter((name) => !utilityExports.includes(name))
      .filter((name) => !imported.has(name))
    expect(missing).toEqual([])
  })

  it('stays out of the product document and bundle', () => {
    for (const file of listFiles('apps/web/src/')) {
      if (file.startsWith(demo)) continue
      expect(read(file), file).not.toMatch(/ui-demo/)
    }
    expect(read('apps/web/index.html')).not.toMatch(/ui-demo/)
  })

  it('assembles the portal container, toasts, and input modality the demos rely on', () => {
    const entry = read(`${demo}main.tsx`)
    expect(entry).toMatch(/<PortalProvider\s+container=\{document\.body\}>/)
    expect(entry).toMatch(/<ToastProvider>/)
    expect(entry).toMatch(/installInputModality\(window\)/)
  })
})
