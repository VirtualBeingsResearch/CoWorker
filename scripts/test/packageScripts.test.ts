import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CI_VERIFY_SCRIPTS, VERIFY_SCRIPTS, WEB_BUILD_FRESHNESS_STEP } from '../verify.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

interface PackageManifest {
  name?: string
  scripts?: Record<string, string>
}

interface ScriptEntry {
  source: string
  name: string
  command: string
}

function readManifest(relativePath: string): PackageManifest {
  return JSON.parse(readFileSync(path.join(repoRoot, relativePath), 'utf8')) as PackageManifest
}

function scriptSources(): string[] {
  const sources = ['package.json']
  for (const group of ['packages', 'apps', 'plugins']) {
    const groupDir = path.join(repoRoot, group)
    if (!existsSync(groupDir)) continue
    for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const relativePath = `${group}/${entry.name}/package.json`
      if (existsSync(path.join(repoRoot, relativePath))) sources.push(relativePath)
    }
  }
  return sources.sort()
}

function scriptEntries(): ScriptEntry[] {
  return scriptSources().flatMap((source) => {
    const scripts = readManifest(source).scripts ?? {}
    return Object.entries(scripts).map(([name, command]) => ({ source, name, command }))
  })
}

/**
 * Shell-level single-quoted tokens that cmd.exe cannot interpret: single quotes
 * are passed through literally there, so a POSIX-only `'./packages/*'` filter or
 * `'**\/*.test.ts'` glob arrives as a bogus literal argument. Single quotes
 * inside a double-quoted JS snippet are not shell quoting and are ignored.
 */
function cmdBreakingSingleQuotedPatterns(command: string): string[] {
  const offenders: string[] = []
  let inDoubleQuotes = false
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!
    if (char === '"') {
      inDoubleQuotes = !inDoubleQuotes
      continue
    }
    if (inDoubleQuotes || char !== "'") continue
    const end = command.indexOf("'", index + 1)
    if (end === -1) break
    const token = command.slice(index + 1, end)
    const before = command.slice(0, index)
    const isFilterValue =
      /(?:^|\s)(?:--filter|--exclude|--include|--testNamePattern|-t)(?:=|\s+)$/.test(before)
    const looksLikePattern = /[*?[\]{}]/.test(token) || token.includes('/') || token.includes('\\')
    if (looksLikePattern || isFilterValue) offenders.push(command.slice(index, end + 1))
    index = end
  }
  return offenders
}

describe('package.json scripts', () => {
  it('scans the root and every workspace package manifest', () => {
    const sources = scriptSources()
    expect(sources).toContain('package.json')
    const workspaceManifests = ['packages', 'apps', 'plugins'].flatMap((group) => {
      const groupDir = path.join(repoRoot, group)
      if (!existsSync(groupDir)) return []
      return readdirSync(groupDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => `${group}/${entry.name}/package.json`)
        .filter((relativePath) => existsSync(path.join(repoRoot, relativePath)))
    })
    expect(sources).toEqual(expect.arrayContaining(workspaceManifests))
    expect(sources).toContain('apps/web/package.json')
    expect(sources).toHaveLength(workspaceManifests.length + 1)
    expect(scriptEntries().length).toBeGreaterThan(workspaceManifests.length)
  })

  it('never single-quotes globs, paths, or filters that cmd.exe cannot interpret', () => {
    const offenders = scriptEntries().flatMap(({ source, name, command }) =>
      cmdBreakingSingleQuotedPatterns(command).map(
        (pattern) => `${source} script "${name}" contains ${pattern}`,
      ),
    )
    expect(offenders).toEqual([])
  })

  it('detects the POSIX-only single-quoted patterns this guard is for', () => {
    expect(cmdBreakingSingleQuotedPatterns("vitest run --exclude '**/*.browser.test.ts'")).toEqual([
      "'**/*.browser.test.ts'",
    ])
    expect(cmdBreakingSingleQuotedPatterns("pnpm --filter './packages/*' run build")).toEqual([
      "'./packages/*'",
    ])
    expect(cmdBreakingSingleQuotedPatterns("prettier --check 'packages/**/*.ts'")).toEqual([
      "'packages/**/*.ts'",
    ])
    expect(cmdBreakingSingleQuotedPatterns("pnpm --filter 'packages/foo' run build")).toEqual([
      "'packages/foo'",
    ])
    expect(cmdBreakingSingleQuotedPatterns("vitest run -t 'chat'")).toEqual(["'chat'"])
    expect(cmdBreakingSingleQuotedPatterns("pnpm --filter='foo' run build")).toEqual(["'foo'"])

    // Double quotes work in cmd.exe; single quotes inside JS code are literal.
    expect(cmdBreakingSingleQuotedPatterns('prettier --check "packages/**/*.ts"')).toEqual([])
    expect(cmdBreakingSingleQuotedPatterns('pnpm --filter ./packages/* run build')).toEqual([])
    expect(cmdBreakingSingleQuotedPatterns(`node -e "console.log('ok')"`)).toEqual([])
    expect(cmdBreakingSingleQuotedPatterns(`node -e "console.log('a/b')"`)).toEqual([])
  })
})

describe('packages/dsh-plugin/package.json', () => {
  const scripts = readManifest('packages/dsh-plugin/package.json').scripts ?? {}

  it('does not shadow pnpm lifecycle install/uninstall hooks', () => {
    expect(scripts.install).toBeUndefined()
    expect(scripts.uninstall).toBeUndefined()
  })

  it('exposes explicit plugin:install and plugin:uninstall scripts', () => {
    expect(scripts['plugin:install']).toMatch(/manage\.mjs\s+install$/)
    expect(scripts['plugin:uninstall']).toMatch(/manage\.mjs\s+uninstall$/)
  })
})

describe('plugins/* package manifests', () => {
  it('defines build, typecheck, and test scripts for every builtin plugin', () => {
    const pluginsDir = path.join(repoRoot, 'plugins')
    const slugs = existsSync(pluginsDir)
      ? readdirSync(pluginsDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
          .sort()
      : []
    expect(slugs.length).toBeGreaterThan(0)

    const missing: string[] = []
    for (const slug of slugs) {
      const manifestPath = path.join(repoRoot, 'plugins', slug, 'package.json')
      if (!existsSync(manifestPath)) continue
      const scripts = readManifest(`plugins/${slug}/package.json`).scripts ?? {}
      for (const name of ['build', 'typecheck', 'test']) {
        if (typeof scripts[name] !== 'string' || scripts[name]!.trim() === '') {
          missing.push(`plugins/${slug}/package.json missing ${name}`)
        }
      }
      if (typeof scripts['test'] === 'string') {
        expect(scripts['test'], `plugins/${slug} test script targets its own suite`).toContain(
          `plugins/${slug}/test`,
        )
      }
    }
    expect(missing).toEqual([])
  })
})

describe('root package.json contracts', () => {
  const scripts = readManifest('package.json').scripts ?? {}

  it('exposes the maintenance and verification entry points', () => {
    const required = [
      'verify',
      'verify:ci',
      'build:clean',
      'dsh:build',
      'dsh:install',
      'dsh:uninstall',
      'web:dev',
      'web:demo',
      'web:build',
      'web:test',
      'web:strings',
      'test:ui',
      'server:check',
    ]
    expect(required.filter((name) => typeof scripts[name] !== 'string')).toEqual([])
  })

  it('wires the new entry points to their scripts', () => {
    expect(scripts.verify).toBe('tsx scripts/verify.ts')
    expect(scripts['verify:ci']).toBe('tsx scripts/verify.ts --ci')
    expect(scripts['build:clean']).toBe('tsx scripts/build-clean.ts')
    expect(scripts['dsh:build']).toBe(
      'pnpm --filter @virtualbeings/dsh-plugin-coworker-im run build',
    )
    expect(scripts['dsh:install']).toBe('node packages/dsh-plugin/scripts/manage.mjs install')
    expect(scripts['dsh:uninstall']).toBe('node packages/dsh-plugin/scripts/manage.mjs uninstall')
    expect(scripts['web:dev']).toBe('pnpm --filter @coworker/web run dev')
    expect(scripts['web:demo']).toBe('pnpm --filter @coworker/web run demo')
    expect(scripts['web:build']).toBe('pnpm --filter @coworker/web run build')
    expect(scripts['web:test']).toBe('pnpm --filter @coworker/web test')
    expect(scripts['web:strings']).toBe(
      'node packages/i18n/scripts/bundle-catalogs.mjs apps/web/src/i18n/hub.generated.json web.hub.',
    )
    expect(scripts['test:ui']).toBe('vitest run packages/ui/test --exclude "**/*.browser.test.ts"')
    expect(scripts['server:check']).toBe('pnpm --filter @coworker/server run check')
  })

  it('has a root script for every verify and --ci script step', () => {
    expect(VERIFY_SCRIPTS.filter((script) => typeof scripts[script] !== 'string')).toEqual([])
    const ciScriptSteps = CI_VERIFY_SCRIPTS.filter((name) => name !== WEB_BUILD_FRESHNESS_STEP)
    expect(ciScriptSteps.filter((script) => typeof scripts[script] !== 'string')).toEqual([])
    expect(ciScriptSteps).toContain('web:test')
  })
})
