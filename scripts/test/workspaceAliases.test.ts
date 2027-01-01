import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  loadWorkspaceAliases,
  workspaceAliasPattern,
  type WorkspaceAlias,
} from '../build/workspace-aliases.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const tempRoots: string[] = []

afterEach(() => {
  while (tempRoots.length > 0) rmSync(tempRoots.pop()!, { recursive: true, force: true })
})

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, 'utf8')) as T
}

interface PackageManifest {
  name?: string
  exports?: unknown
}

interface WorkspacePackage {
  directory: string
  name: string
  exports: unknown
}

interface ModuleExport {
  packageName: string
  directory: string
  specifier: string
  target: string
}

const MODULE_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.css',
])
const RUNTIME_CONDITIONS = ['import', 'node', 'default', 'require']

const WORKSPACE_PACKAGE_ROOTS = ['packages', 'plugins']

function workspacePackages(root: string): WorkspacePackage[] {
  const result: WorkspacePackage[] = []
  for (const group of WORKSPACE_PACKAGE_ROOTS) {
    const groupDir = path.join(root, group)
    if (!existsSync(groupDir)) continue
    result.push(
      ...readdirSync(groupDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .sort((a, b) => a.name.localeCompare(b.name))
        .flatMap((entry) => {
          const directory = path.join(groupDir, entry.name)
          const manifestPath = path.join(directory, 'package.json')
          if (!existsSync(manifestPath)) return []
          const manifest = readJson<PackageManifest>(manifestPath)
          if (typeof manifest.name !== 'string' || manifest.exports == null) return []
          return [{ directory, name: manifest.name, exports: manifest.exports }]
        }),
    )
  }
  return result
}

function exportPairs(exportsField: unknown): [string, unknown][] {
  if (typeof exportsField === 'string') return [['.', exportsField]]
  if (!exportsField || typeof exportsField !== 'object' || Array.isArray(exportsField)) return []
  const record = exportsField as Record<string, unknown>
  return Object.keys(record).some((key) => key.startsWith('.'))
    ? Object.entries(record)
    : [['.', record]]
}

function runtimeTargetOf(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  for (const condition of RUNTIME_CONDITIONS) {
    if (condition in record) {
      const target = runtimeTargetOf(record[condition])
      if (target) return target
    }
  }
  return undefined
}

/** Independent traversal of `packages/*\/package.json` and `plugins/*\/package.json` exports; the loader under test must match it. */
function moduleExports(root: string): ModuleExport[] {
  const entries: ModuleExport[] = []
  for (const pkg of workspacePackages(root)) {
    for (const [subpath, value] of exportPairs(pkg.exports)) {
      if (!subpath.startsWith('.') || subpath.includes('*')) continue
      const target = runtimeTargetOf(value)
      if (!target || target.includes('*')) continue
      if (/\.d\.[cm]?ts$/.test(target) || !MODULE_EXTENSIONS.has(path.posix.extname(target))) {
        continue
      }
      entries.push({
        packageName: pkg.name,
        directory: pkg.directory,
        specifier: subpath === '.' ? pkg.name : `${pkg.name}/${subpath.replace(/^\.\//, '')}`,
        target,
      })
    }
  }
  return entries
}

function expectedSource(directory: string, target: string): string {
  if (target.startsWith('./dist/') && target.endsWith('.js')) {
    const base = target.slice('./dist/'.length, -'.js'.length)
    const candidates = ['.ts', '.tsx', '/index.ts', '/index.tsx'].map((suffix) =>
      path.join(directory, 'src', `${base}${suffix}`),
    )
    const source = candidates.find((candidate) => existsSync(candidate))
    expect(source, `no workspace source for ${target}`).toBeDefined()
    return source!
  }
  expect(target.startsWith('./src/'), `unexpected module target ${target}`).toBe(true)
  const source = path.join(directory, target)
  expect(existsSync(source), `${target} should exist`).toBe(true)
  return source
}

function expectedAliasEntries(root: string): { specifier: string; source: string }[] {
  return moduleExports(root)
    .map((entry) => ({
      specifier: entry.specifier,
      source: expectedSource(entry.directory, entry.target),
    }))
    .sort(
      (a, b) => b.specifier.length - a.specifier.length || a.specifier.localeCompare(b.specifier),
    )
}

function aliasFor(aliases: WorkspaceAlias[], specifier: string): WorkspaceAlias {
  const pattern = workspaceAliasPattern(specifier).source
  const alias = aliases.find((candidate) => candidate.find.source === pattern)
  expect(alias, specifier).toBeDefined()
  return alias!
}

function replacementOf(aliases: WorkspaceAlias[], specifier: string): string | undefined {
  return aliases.find((alias) => alias.find.source === workspaceAliasPattern(specifier).source)
    ?.replacement
}

interface TsConfig {
  compilerOptions?: { paths?: Record<string, string[]> }
}

function readPaths(configPath: string): Map<string, string[]> {
  const config = readJson<TsConfig>(configPath)
  return new Map(Object.entries(config.compilerOptions?.paths ?? {}))
}

function resolveTsConfigPaths(
  paths: Map<string, string[]>,
  configDir: string,
  specifier: string,
): string[] | undefined {
  const exact = paths.get(specifier)
  if (exact) {
    return exact.map((target) => path.resolve(configDir, target))
  }
  let best: { prefixLen: number; suffixLen: number; matched: string; targets: string[] } | undefined
  for (const [pattern, targets] of paths) {
    const star = pattern.indexOf('*')
    if (star === -1 || pattern.indexOf('*', star + 1) !== -1) continue
    const prefix = pattern.slice(0, star)
    const suffix = pattern.slice(star + 1)
    if (
      specifier.length >= prefix.length + suffix.length &&
      specifier.startsWith(prefix) &&
      specifier.endsWith(suffix)
    ) {
      if (
        !best ||
        prefix.length > best.prefixLen ||
        (prefix.length === best.prefixLen && suffix.length > best.suffixLen)
      ) {
        best = {
          prefixLen: prefix.length,
          suffixLen: suffix.length,
          matched: specifier.slice(prefix.length, specifier.length - suffix.length),
          targets,
        }
      }
    }
  }
  if (!best) return undefined
  return best.targets.map((target) => path.resolve(configDir, target.replace('*', best.matched)))
}

function expectEveryPathExists(paths: Map<string, string[]>, configDir: string): void {
  expect(paths.size).toBeGreaterThan(0)
  for (const [specifier, targets] of paths) {
    expect(targets.length, specifier).toBeGreaterThan(0)
    const patternStar = specifier.indexOf('*')
    if (patternStar !== -1) {
      expect(specifier.indexOf('*', patternStar + 1), specifier).toBe(-1)
      for (const target of targets) {
        const targetStar = target.indexOf('*')
        expect(targetStar, `${specifier} -> ${target}`).toBeGreaterThanOrEqual(0)
        expect(target.indexOf('*', targetStar + 1), `${specifier} -> ${target}`).toBe(-1)
        const baseDir = path.resolve(configDir, target.slice(0, targetStar))
        const tail = target.slice(targetStar + 1).replace(/^[/\\]+/, '')
        expect(existsSync(baseDir), `${specifier} -> ${target}`).toBe(true)
        const matches = readdirSync(baseDir, { withFileTypes: true }).filter(
          (entry) => entry.isDirectory() && existsSync(path.join(baseDir, entry.name, tail)),
        )
        expect(matches.length, `${specifier} -> ${target}`).toBeGreaterThan(0)
      }
      continue
    }
    for (const target of targets) {
      expect(target.includes('*'), `${specifier} -> ${target}`).toBe(false)
      const resolved = path.resolve(configDir, target)
      expect(existsSync(resolved), `${specifier} -> ${target}`).toBe(true)
    }
  }
}

function fixture(manifests: Record<string, unknown>, files: readonly string[]): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-workspace-aliases-'))
  tempRoots.push(root)
  for (const [directory, manifest] of Object.entries(manifests)) {
    const manifestPath = path.join(root, 'packages', directory, 'package.json')
    mkdirSync(path.dirname(manifestPath), { recursive: true })
    writeFileSync(manifestPath, JSON.stringify(manifest), 'utf8')
  }
  for (const file of files) {
    const full = path.join(root, file)
    mkdirSync(path.dirname(full), { recursive: true })
    writeFileSync(full, 'export {}\n', 'utf8')
  }
  return root
}

describe('workspace aliases derived from package exports', () => {
  it('maps every module export to an existing source file with an exact pattern', () => {
    const aliases = loadWorkspaceAliases(repoRoot)
    const expected = expectedAliasEntries(repoRoot)

    expect(aliases).toHaveLength(expected.length)
    const sourceByPattern = new Map(aliases.map((alias) => [alias.find.source, alias.replacement]))
    for (const { specifier, source } of expected) {
      expect(sourceByPattern.get(workspaceAliasPattern(specifier).source), specifier).toBe(source)
    }
    const jsExports = moduleExports(repoRoot).filter((entry) => entry.target.endsWith('.js'))
    expect(jsExports.length).toBeGreaterThanOrEqual(12)
    for (const entry of jsExports) {
      expect(
        sourceByPattern.has(workspaceAliasPattern(entry.specifier).source),
        `${entry.specifier} (${entry.target}) is missing from the aliases`,
      ).toBe(true)
    }
    for (const alias of aliases) {
      expect(alias.find).toBeInstanceOf(RegExp)
      expect(alias.find.source.startsWith('^'), alias.find.source).toBe(true)
      expect(alias.find.source.endsWith('$'), alias.find.source).toBe(true)
      expect(path.isAbsolute(alias.replacement), alias.replacement).toBe(true)
      expect(existsSync(alias.replacement), alias.replacement).toBe(true)
    }
    for (const { specifier } of expected) {
      const matching = aliases.filter((alias) => alias.find.test(specifier))
      expect(matching, specifier).toHaveLength(1)
      expect(matching[0]!.find.source).toBe(workspaceAliasPattern(specifier).source)
    }
  })

  it('keeps prefix-sharing exports separate: @coworker/ui/theme vs theme/base.css', () => {
    const aliases = loadWorkspaceAliases(repoRoot)
    const theme = aliasFor(aliases, '@coworker/ui/theme')
    const baseCss = aliasFor(aliases, '@coworker/ui/theme/base.css')

    expect(theme.replacement).toBe(path.join(repoRoot, 'packages/ui/src/theme.ts'))
    expect(baseCss.replacement).toBe(path.join(repoRoot, 'packages/ui/src/styles/base.css'))
    expect(theme.find.test('@coworker/ui/theme')).toBe(true)
    expect(theme.find.test('@coworker/ui/theme/base.css')).toBe(false)
    expect(baseCss.find.test('@coworker/ui/theme/base.css')).toBe(true)
    expect(baseCss.find.test('@coworker/ui/theme')).toBe(false)
    expect(theme.find.test('@coworker/ui/theme/base.css/extra')).toBe(false)
  })

  it('covers string exports, directory entries and new packages, and skips non-module exports', () => {
    const aliases = loadWorkspaceAliases(repoRoot)

    expect(replacementOf(aliases, '@virtualbeings/dsh-plugin-coworker-im')).toBe(
      path.join(repoRoot, 'packages/dsh-plugin/src/index.ts'),
    )
    expect(replacementOf(aliases, '@virtualbeings/dsh-plugin-coworker-im/client')).toBe(
      path.join(repoRoot, 'packages/dsh-plugin/src/client/index.tsx'),
    )
    expect(replacementOf(aliases, '@coworker/core/relay/crypto')).toBeUndefined()
    expect(replacementOf(aliases, '@coworker/im-runtime/relay/protocol')).toBe(
      path.join(repoRoot, 'packages/im-runtime/src/relay/protocol.ts'),
    )
    expect(
      replacementOf(aliases, '@virtualbeings/dsh-plugin-coworker-im/package.json'),
    ).toBeUndefined()
    expect(replacementOf(aliases, '@virtualbeings/dsh-plugin-coworker-im/icon')).toBeUndefined()
  })

  it('sorts aliases by specifier length, longest first', () => {
    const specifierByPattern = new Map(
      expectedAliasEntries(repoRoot).map(({ specifier }) => [
        workspaceAliasPattern(specifier).source,
        specifier,
      ]),
    )
    const specifiers: string[] = []
    for (const alias of loadWorkspaceAliases(repoRoot)) {
      const specifier = specifierByPattern.get(alias.find.source)
      expect(specifier, alias.find.source).toBeDefined()
      specifiers.push(specifier!)
    }
    for (let index = 1; index < specifiers.length; index += 1) {
      expect(specifiers[index - 1]!.length).toBeGreaterThanOrEqual(specifiers[index]!.length)
    }
    expect(specifiers.indexOf('@coworker/ui/theme/base.css')).toBeLessThan(
      specifiers.indexOf('@coworker/ui/theme'),
    )
  })
})

describe('loadWorkspaceAliases resolution rules', () => {
  it('resolves dist exports in candidate order, skips wildcard and non-module exports', () => {
    const root = fixture(
      {
        alpha: {
          name: '@scope/alpha',
          exports: {
            '.': { types: './dist/index.d.ts', import: './dist/index.js' },
            './first': './dist/first.js',
            './second': './dist/second.js',
            './third': './dist/third.js',
            './fourth': './dist/fourth.js',
            './styles': './src/styles.css',
            './asset': './dist/icon.png',
            './data': './package.json',
            './locale/*.json': './locale/*.json',
            './wild/*': './dist/wild/*.js',
          },
        },
        beta: { name: '@scope/beta' },
        legacy: { name: '@scope/legacy', exports: './dist/index.js' },
        conditional: {
          name: '@scope/conditional',
          exports: { types: './dist/index.d.ts', import: './dist/index.js' },
        },
      },
      [
        'packages/alpha/src/index.ts',
        'packages/alpha/src/first.ts',
        'packages/alpha/src/first.tsx',
        'packages/alpha/src/second.tsx',
        'packages/alpha/src/second/index.ts',
        'packages/alpha/src/third/index.ts',
        'packages/alpha/src/third/index.tsx',
        'packages/alpha/src/fourth/index.tsx',
        'packages/alpha/src/styles.css',
        'packages/alpha/dist/icon.png',
        'packages/legacy/src/index.ts',
        'packages/conditional/src/index.ts',
      ],
    )

    const aliases = loadWorkspaceAliases(root)

    expect(aliases).toHaveLength(8)
    expect(replacementOf(aliases, '@scope/alpha')).toBe(
      path.join(root, 'packages/alpha/src/index.ts'),
    )
    expect(replacementOf(aliases, '@scope/alpha/first')).toBe(
      path.join(root, 'packages/alpha/src/first.ts'),
    )
    expect(replacementOf(aliases, '@scope/alpha/second')).toBe(
      path.join(root, 'packages/alpha/src/second.tsx'),
    )
    expect(replacementOf(aliases, '@scope/alpha/third')).toBe(
      path.join(root, 'packages/alpha/src/third/index.ts'),
    )
    expect(replacementOf(aliases, '@scope/alpha/fourth')).toBe(
      path.join(root, 'packages/alpha/src/fourth/index.tsx'),
    )
    expect(replacementOf(aliases, '@scope/alpha/styles')).toBe(
      path.join(root, 'packages/alpha/src/styles.css'),
    )
    expect(replacementOf(aliases, '@scope/legacy')).toBe(
      path.join(root, 'packages/legacy/src/index.ts'),
    )
    expect(replacementOf(aliases, '@scope/conditional')).toBe(
      path.join(root, 'packages/conditional/src/index.ts'),
    )
    expect(replacementOf(aliases, '@scope/alpha/asset')).toBeUndefined()
    expect(replacementOf(aliases, '@scope/alpha/data')).toBeUndefined()
    expect(replacementOf(aliases, '@scope/alpha/locale/*.json')).toBeUndefined()
    expect(replacementOf(aliases, '@scope/alpha/wild/*')).toBeUndefined()
    expect(replacementOf(aliases, '@scope/beta')).toBeUndefined()
  })

  it('throws when a dist export has no source candidate instead of falling back to dist', () => {
    const root = fixture(
      { broken: { name: '@scope/broken', exports: { '.': './dist/missing.js' } } },
      [],
    )
    expect(() => loadWorkspaceAliases(root)).toThrow(/missing\.js.*no source file/)
  })

  it('throws when a source export target does not exist', () => {
    const root = fixture(
      { broken: { name: '@scope/broken', exports: { '.': './src/missing.tsx' } } },
      [],
    )
    expect(() => loadWorkspaceAliases(root)).toThrow(/does not exist/)
  })

  it('throws for a module export outside dist/ and src/', () => {
    const root = fixture(
      { broken: { name: '@scope/broken', exports: { '.': './dist/index.mjs' } } },
      [],
    )
    expect(() => loadWorkspaceAliases(root)).toThrow(/unsupported module export target/)
  })
})

describe('tsconfig paths stay in step with package exports', () => {
  const testsConfigPath = path.join(repoRoot, 'tsconfig.tests.json')
  const testsPaths = readPaths(testsConfigPath)
  const testsDir = path.dirname(testsConfigPath)

  it('maps every tsconfig.tests.json path to an existing file', () => {
    expectEveryPathExists(testsPaths, testsDir)
  })

  it('covers every TS export of backend/protocol packages and all plugins/*', () => {
    const pluginsRoot = path.join(repoRoot, 'plugins')
    const pluginPackages = workspacePackages(repoRoot)
      .filter((pkg) => path.dirname(pkg.directory) === pluginsRoot)
      .map((pkg) => pkg.name)
    expect(pluginPackages.length).toBeGreaterThan(0)

    const whitelist = new Set([
      '@coworker/channel-contracts',
      '@coworker/channels',
      '@coworker/contracts',
      '@coworker/core',
      '@coworker/i18n',
      '@coworker/im-runtime',
      '@coworker/logging',
      '@coworker/memory',
      '@coworker/migrate',
      '@coworker/plugin-build',
      '@coworker/plugin-host',
      '@coworker/plugin-sdk',
      '@coworker/server',
      '@coworker/server-contracts',
      '@coworker/web-contracts',
      '@coworker/web-testing',
      '@virtualbeings/im-proto',
      ...pluginPackages,
    ])
    const expected = new Map<string, string>()
    for (const entry of moduleExports(repoRoot)) {
      if (!whitelist.has(entry.packageName)) continue
      const source = expectedSource(entry.directory, entry.target)
      if (!/\.tsx?$/.test(source)) continue
      expected.set(entry.specifier, source)
    }
    for (const packageName of whitelist) {
      expect(expected.has(packageName), `${packageName} root export`).toBe(true)
    }
    for (const specifier of [
      '@coworker/logging',
      '@coworker/im-runtime',
      '@coworker/im-runtime/relay/crypto',
      '@coworker/im-runtime/relay/protocol',
      '@virtualbeings/im-proto/storage-sqlite',
    ]) {
      expect(expected.has(specifier), specifier).toBe(true)
    }

    for (const [specifier, source] of expected) {
      const resolved = resolveTsConfigPaths(testsPaths, testsDir, specifier)
      expect(resolved, `${specifier} is missing from tsconfig.tests.json paths`).toBeDefined()
      expect(resolved, `${specifier} should map to ${path.relative(repoRoot, source)}`).toContain(
        source,
      )
    }
  })
})
