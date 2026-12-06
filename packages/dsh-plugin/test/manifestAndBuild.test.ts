import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'

const here = path.dirname(fileURLToPath(import.meta.url))
const packageRoot = path.resolve(here, '..')
const root = path.resolve(packageRoot, '..', '..')
const manifest = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as Record<
  string,
  unknown
>

/** The eleven baseline browser modules DSH exposes to every Client module. */
const BASELINE_MODULES = new Set([
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  'zod',
  '@tanstack/react-virtual',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-dockkit',
])

function ensureDist(): void {
  if (!existsSync(path.join(packageRoot, 'dist', 'index.js'))) {
    execFileSync(process.execPath, ['scripts/build.mjs'], {
      cwd: packageRoot,
      stdio: 'inherit',
    })
  }
  if (!existsSync(path.join(packageRoot, 'dist-pkg', 'package.json'))) {
    execFileSync(process.execPath, ['scripts/pack-dist.mjs'], {
      cwd: packageRoot,
      stdio: 'inherit',
    })
  }
}

function clientSourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return clientSourceFiles(full)
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : []
  })
}

function localeKeys(value: unknown, prefix = ''): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [prefix]
  return Object.entries(value as Record<string, unknown>)
    .flatMap(([key, child]) => localeKeys(child, prefix ? `${prefix}.${key}` : key))
    .sort()
}

describe('DSH plugin manifest', () => {
  it('declares the dual Host/Client package and matches the repository version', () => {
    const version = readFileSync(path.join(root, 'VERSION'), 'utf8').trim()
    expect(manifest['name']).toBe('@virtualbeings/dsh-plugin-coworker')
    expect(manifest['version']).toBe(version)
    expect(manifest['type']).toBe('module')
    const engines = manifest['engines'] as Record<string, string>
    expect(engines['dsh']).toBe('0.2.2-rc.5')
    expect(engines['node']).toBe('>=24.9.0')
    const exports = manifest['exports'] as Record<string, unknown>
    expect(exports['.']).toBeDefined()
    expect(exports['./client']).toBe('./dist/client.js')
    expect(exports['./package.json']).toBe('./package.json')
    expect(exports['./locale/*.json']).toBeDefined()
    expect(exports['./icon']).toBe('./icon.svg')
    const dsh = manifest['dsh'] as Record<string, unknown>
    expect(dsh['manifestVersion']).toBe(1)
    expect((dsh['bundle'] as Record<string, unknown>)['patch']).toBe('./cordis.patch.yml')
    const client = dsh['client'] as Record<string, unknown>
    expect(client['platform']).toBe('web')
    expect(client['immediately']).toBeUndefined()
    expect(client['inject']).toContain('@deepseek-ai/dsh-client-ui-conversation')
    expect(client['inject']).toContain('@deepseek-ai/dsh-client-ui-layout')
    expect(client['inject']).toContain('@deepseek-ai/dsh-client-ui-sidebar')
    expect(Array.isArray(client['external'])).toBe(true)
    const files = manifest['files'] as string[]
    for (const entry of ['dist', 'locale', 'docs', 'icon.svg', 'cordis.patch.yml']) {
      expect(files).toContain(entry)
    }
    expect(manifest['icon']).toBe('./icon.svg')
  })

  it('mounts exactly one Host row in cordis.patch.yml', () => {
    const patch = parseYaml(
      readFileSync(path.join(packageRoot, 'cordis.patch.yml'), 'utf8'),
    ) as Array<Record<string, unknown>>
    expect(Array.isArray(patch)).toBe(true)
    expect(patch).toHaveLength(1)
    const insert = patch[0]?.['insert'] as Array<Record<string, unknown>>
    expect(insert).toHaveLength(1)
    expect(insert[0]?.['id']).toBe('coworker')
    expect(insert[0]?.['name']).toBe('@virtualbeings/dsh-plugin-coworker')
  })

  it('keeps English and Chinese locale keys and placeholders in sync', () => {
    const en = JSON.parse(readFileSync(path.join(packageRoot, 'locale', 'en.json'), 'utf8'))
    const zh = JSON.parse(readFileSync(path.join(packageRoot, 'locale', 'zh.json'), 'utf8'))
    expect(localeKeys(en)).toEqual(localeKeys(zh))
    const placeholders = (value: string): string[] =>
      [...value.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((match) => match[1]!).sort()
    const walk = (left: unknown, right: unknown, key = ''): void => {
      if (typeof left === 'string') {
        expect(placeholders(left), `placeholders for ${key}`).toEqual(
          placeholders(typeof right === 'string' ? right : ''),
        )
        return
      }
      if (left && typeof left === 'object') {
        for (const [childKey, child] of Object.entries(left as Record<string, unknown>)) {
          walk(
            child,
            (right as Record<string, unknown> | undefined)?.[childKey],
            key ? `${key}.${childKey}` : childKey,
          )
        }
      }
    }
    walk(en, zh)
    // Every UI string is localized in both catalogs rather than left empty.
    const enUi = (en as { ui: Record<string, string> }).ui
    const zhUi = (zh as { ui: Record<string, string> }).ui
    for (const [key, value] of Object.entries(enUi)) {
      expect(value.trim(), `en ${key}`).not.toBe('')
      expect(zhUi[key]?.trim(), `zh ${key}`).not.toBe('')
    }
    expect((en as Record<string, unknown>)['meta']).toMatchObject({
      title: 'Coworker',
      detail: 'docs/DETAIL.md',
    })
    expect((zh as Record<string, unknown>)['meta']).toMatchObject({
      title: '搭档',
      detail: 'docs/DETAIL.md',
    })
    const icon = statSync(path.join(packageRoot, 'icon.svg'))
    expect(icon.size).toBeGreaterThan(0)
    expect(icon.size).toBeLessThan(256 * 1024)
    expect(readFileSync(path.join(packageRoot, 'icon.svg'), 'utf8')).toContain('<svg')
  })
})

describe('DSH plugin build artifacts', () => {
  it('emits a classic Client module with the package id and shared externals', () => {
    ensureDist()
    const client = readFileSync(path.join(packageRoot, 'dist', 'client.js'), 'utf8')
    expect(client).toContain('window.__ModuleLoader__.load')
    expect(client).toContain(`id: "@virtualbeings/dsh-plugin-coworker"`)
    expect(client).toContain('factory(require)')
    expect(client).toContain('require("react")')
    expect(client).not.toMatch(/__SECRET_INTERNALS|react\.production|createElementWithValidation/)
    // The baseline UI packages are external; their implementation is not inlined.
    expect(client).not.toContain('function createSlotRegistry')
    expect(client.toLowerCase()).not.toContain('react-dom.development')
  })

  it('keeps the Client bundle on DSH baseline modules and primitives', () => {
    ensureDist()
    const client = readFileSync(path.join(packageRoot, 'dist', 'client.js'), 'utf8')
    expect(client).toContain('require("@deepseek-ai/dsh-client-ui-primitives")')
    const required = [...client.matchAll(/require\("([^"]+)"\)/g)].map((match) => match[1]!)
    for (const specifier of new Set(required)) {
      expect(BASELINE_MODULES.has(specifier), specifier).toBe(true)
    }

    const source = clientSourceFiles(path.join(packageRoot, 'src', 'client'))
      .map((file) => readFileSync(file, 'utf8'))
      .join('\n')
    expect(source).not.toMatch(/<select\b/)
    expect(source).not.toMatch(/createElement\(\s*['"]select['"]/)
    expect(source).not.toMatch(/<details\b/)
    expect(source).not.toMatch(/createElement\(\s*['"]details['"]/)
    expect(source).not.toMatch(/type:\s*['"]checkbox['"]/)
    expect(source).not.toMatch(/from\s+['"]@virtualbeings\/im-proto\/(?:node|storage-sqlite)['"]/)
    expect(client).not.toMatch(/node:(?:crypto|fs|sqlite|http|path)/i)
  })

  it('emits a standalone Host module with workspace packages inlined', () => {
    ensureDist()
    const host = readFileSync(path.join(packageRoot, 'dist', 'index.js'), 'utf8')
    expect(host).not.toMatch(/^import .* from "@coworker\//m)
    expect(host).toContain('function applyCoworkerHost')
    expect(host).not.toContain('workspace:*')
    // The Host bundle must never inline the CoWorker CLI entry: its top-level
    // entrypoint guard would run the supervisor inside the DSH process.
    expect(host).not.toContain('Supervisor failed')
    expect(host).not.toContain('function runSupervisor')
    expect(existsSync(path.join(packageRoot, 'dist', 'local-host.js'))).toBe(true)
    const localHost = readFileSync(path.join(packageRoot, 'dist', 'local-host.js'), 'utf8')
    expect(localHost).toContain('launchLocalCoworker')
    expect(localHost).not.toMatch(/^import .* from "@coworker\//m)
    expect(localHost).not.toContain('Supervisor failed')
  })

  it('produces a publishable dist-pkg with no workspace dependency', () => {
    ensureDist()
    const pkgText = readFileSync(path.join(packageRoot, 'dist-pkg', 'package.json'), 'utf8')
    expect(pkgText).not.toContain('workspace:')
    const pkg = JSON.parse(pkgText) as Record<string, unknown>
    expect(pkg['name']).toBe('@virtualbeings/dsh-plugin-coworker')
    expect(pkg['private']).not.toBe(true)
    expect(pkg['version']).toBe(manifest['version'])
    const exports = pkg['exports'] as Record<string, string>
    expect(exports['./client']).toBe('./dist/client.js')
    expect((pkg['dsh'] as Record<string, unknown>)['manifestVersion']).toBe(1)
    expect(existsSync(path.join(packageRoot, 'dist-pkg', 'dist', 'index.js'))).toBe(true)
    expect(existsSync(path.join(packageRoot, 'dist-pkg', 'dist', 'client.js'))).toBe(true)
    expect(existsSync(path.join(packageRoot, 'dist-pkg', 'dist', 'catalogs.json'))).toBe(true)
    expect(existsSync(path.join(packageRoot, 'dist-pkg', 'dist', 'public', 'index.html'))).toBe(
      true,
    )
    expect(existsSync(path.join(packageRoot, 'dist-pkg', 'dist', 'coworker-cli.js'))).toBe(true)
    expect(existsSync(path.join(packageRoot, 'dist-pkg', 'dist', 'local-host.js'))).toBe(true)
    expect(existsSync(path.join(packageRoot, 'dist-pkg', 'locale', 'en.json'))).toBe(true)
    expect(existsSync(path.join(packageRoot, 'dist-pkg', 'docs', 'DETAIL.md'))).toBe(true)
    expect(existsSync(path.join(packageRoot, 'dist-pkg', 'cordis.patch.yml'))).toBe(true)
  })
})
