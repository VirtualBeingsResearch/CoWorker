import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/**
 * `playwright` and `sharp` carry native/runtime payloads that a headless
 * deployment does not need. They are optional dependencies, so installs can
 * skip them; the tools that use them load them lazily and degrade gracefully.
 * Playwright belongs to the browser tool plugin (`plugins/tool-browser`)
 * since the Phase 4 tool migration; `sharp` stays with Core's media tools.
 */

const PACKAGE_JSON = new URL('../package.json', import.meta.url)
const BROWSER_PLUGIN_PACKAGE_JSON = new URL(
  '../../../plugins/tool-browser/package.json',
  import.meta.url,
)

function readSource(relativePath: string): string {
  return readFileSync(new URL(relativePath, import.meta.url), 'utf8')
}

function topLevelRuntimeImports(source: string, moduleName: string): string[] {
  const specifier = new RegExp(
    `from\\s+['"]${moduleName}['"]|require\\(\\s*['"]${moduleName}['"]\\s*\\)`,
  )
  return source.split(/\r?\n/).filter((line) => {
    const trimmed = line.trim()
    if (!trimmed.startsWith('import ')) return false
    // Type-only imports are erased at runtime and are allowed.
    if (trimmed.startsWith('import type ')) return false
    return specifier.test(trimmed)
  })
}

describe('optional heavy dependencies', () => {
  it('declares playwright in the browser plugin and sharp in core as optionalDependencies', () => {
    const pkg = JSON.parse(readFileSync(PACKAGE_JSON, 'utf8')) as {
      dependencies?: Record<string, string>
      optionalDependencies?: Record<string, string>
    }
    expect(pkg.optionalDependencies?.['sharp']).toBeTruthy()
    expect(pkg.dependencies?.['sharp']).toBeUndefined()
    expect(pkg.dependencies?.['playwright']).toBeUndefined()

    const browserPlugin = JSON.parse(readFileSync(BROWSER_PLUGIN_PACKAGE_JSON, 'utf8')) as {
      dependencies?: Record<string, string>
      optionalDependencies?: Record<string, string>
    }
    expect(browserPlugin.optionalDependencies?.['playwright']).toBeTruthy()
    expect(browserPlugin.dependencies?.['playwright']).toBeUndefined()
  })

  it('loads sharp and playwright lazily instead of through a top-level runtime import', () => {
    const imageResize = readSource('../src/tools/imageResize.ts')
    const browserTools = readSource('../../../plugins/tool-browser/src/browserTools.ts')

    expect(topLevelRuntimeImports(imageResize, 'sharp')).toEqual([])
    expect(topLevelRuntimeImports(browserTools, 'playwright')).toEqual([])
    expect(topLevelRuntimeImports(browserTools, 'playwright-core')).toEqual([])
    expect(imageResize).toContain("await import('sharp')")
    expect(browserTools).toContain("['playwright', 'playwright-core']")
  })
})
