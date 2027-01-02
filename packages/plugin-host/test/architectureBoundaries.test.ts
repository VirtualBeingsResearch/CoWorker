import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  PLUGIN_API_VERSION,
  defineEventToken,
  defineExtensionPoint,
  defineServiceToken,
  type CoworkerPlugin,
  type PluginLogger,
} from '@coworker/plugin-sdk'
import { CoworkerPluginHost } from '../src/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../../..')
const PACKAGES_DIR = path.join(REPO_ROOT, 'packages')
const PLUGINS_DIR = path.join(REPO_ROOT, 'plugins')
const APPS_WEB_SRC_DIR = path.join(REPO_ROOT, 'apps/web/src')
const SERVER_PUBLIC_DIR = path.join(REPO_ROOT, 'packages/server/public')

interface PackageManifest {
  name?: string
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}

function readJson<T>(filePath: string): T {
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T
}

function collectSourceFiles(dir: string, exts: readonly string[]): string[] {
  if (!fs.existsSync(dir)) return []
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue
      out.push(...collectSourceFiles(full, exts))
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      out.push(full)
    }
  }
  return out
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
}

function extractSpecifiers(code: string): string[] {
  const clean = stripComments(code)
  const specs: string[] = []
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]
  for (const re of patterns) {
    for (const match of clean.matchAll(re)) {
      if (match[1]) specs.push(match[1])
    }
  }
  return specs
}

function allManifestDeps(pkg: PackageManifest): string[] {
  return [
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.devDependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
  ]
}

// Canary business-autonomy contract: completely outside SDK and Host!
interface CanaryNotesService {
  add(note: string): () => void | Promise<void>
  list(): readonly { owner: string; note: string }[]
}

declare module '@coworker/plugin-sdk' {
  interface BusinessContextExtensions {
    readonly canaryNotes?: CanaryNotesService
  }
}

describe('Four-layer plugin architecture boundary guards', () => {
  it('enforces @coworker/plugin-sdk zero-dependency and zero-business/Cordis boundary', () => {
    const sdkDir = path.join(PACKAGES_DIR, 'plugin-sdk')
    const sdkPkg = readJson<PackageManifest>(path.join(sdkDir, 'package.json'))
    expect(sdkPkg.dependencies ?? {}).toEqual({})

    const forbiddenSpec =
      /^(@cordisjs\/|cordis$|@coworker\/(core|channels|i18n|server|server-contracts|plugin-host))/
    for (const file of collectSourceFiles(path.join(sdkDir, 'src'), ['.ts', '.mts'])) {
      for (const spec of extractSpecifiers(fs.readFileSync(file, 'utf8'))) {
        expect(forbiddenSpec.test(spec), `${path.relative(REPO_ROOT, file)} imported ${spec}`).toBe(
          false,
        )
        expect(
          spec.startsWith('../..'),
          `${path.relative(REPO_ROOT, file)} escaped package via ${spec}`,
        ).toBe(false)
      }
    }

    const distDir = path.join(sdkDir, 'dist')
    if (fs.existsSync(distDir)) {
      for (const file of collectSourceFiles(distDir, ['.d.ts'])) {
        const dts = stripComments(fs.readFileSync(file, 'utf8'))
        expect(/\bcordis\b|@cordisjs\/core/i.test(dts), `${file} leaked Cordis`).toBe(false)
        expect(
          /ChannelAdapter|AttentionRouter|ToolRegistry|PluginCoreServices|ImRuntime|HttpRouteRegistry/.test(
            dts,
          ),
          `${file} leaked domain type`,
        ).toBe(false)
      }
    }
  })

  it('isolates Cordis 4.0.0-rc.16 strictly inside @coworker/plugin-host with zero business dependencies', () => {
    const hostPkg = readJson<PackageManifest>(path.join(PACKAGES_DIR, 'plugin-host/package.json'))
    expect(hostPkg.dependencies?.['cordis']).toBe('4.0.0-rc.16')
    expect(allManifestDeps(hostPkg)).not.toContain('@cordisjs/core')
    for (const forbidden of [
      '@coworker/core',
      '@coworker/channels',
      '@coworker/i18n',
      '@coworker/server',
      '@coworker/server-contracts',
    ]) {
      expect(allManifestDeps(hostPkg)).not.toContain(forbidden)
    }

    // No other workspace package under packages/ or plugins/ may depend on or import Cordis.
    const workspaceDirs = [
      ...fs
        .readdirSync(PACKAGES_DIR, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => path.join(PACKAGES_DIR, e.name)),
      ...(fs.existsSync(PLUGINS_DIR)
        ? fs
            .readdirSync(PLUGINS_DIR, { withFileTypes: true })
            .filter((e) => e.isDirectory())
            .map((e) => path.join(PLUGINS_DIR, e.name))
        : []),
    ]

    for (const dir of workspaceDirs) {
      const pkgPath = path.join(dir, 'package.json')
      if (!fs.existsSync(pkgPath)) continue
      const pkg = readJson<PackageManifest>(pkgPath)
      const isHost = pkg.name === '@coworker/plugin-host'
      if (!isHost) {
        const deps = allManifestDeps(pkg)
        expect(
          deps.filter((d) => d === 'cordis' || d.startsWith('@cordisjs/')),
          `${pkg.name} must not depend on Cordis`,
        ).toEqual([])

        for (const file of collectSourceFiles(path.join(dir, 'src'), ['.ts', '.tsx', '.mts'])) {
          for (const spec of extractSpecifiers(fs.readFileSync(file, 'utf8'))) {
            expect(
              spec === 'cordis' || spec.startsWith('cordis/') || spec.startsWith('@cordisjs/'),
              `${path.relative(REPO_ROOT, file)} must not import ${spec}`,
            ).toBe(false)
          }
        }
      }
      // Built public declarations of every package (including plugin-host!) must not leak Cordis types.
      const pkgDistDir = path.join(dir, 'dist')
      if (fs.existsSync(pkgDistDir)) {
        for (const file of collectSourceFiles(pkgDistDir, ['.d.ts'])) {
          const dts = stripComments(fs.readFileSync(file, 'utf8'))
          expect(
            /\bcordis\b|@cordisjs\/core/i.test(dts),
            `${path.relative(REPO_ROOT, file)} leaked Cordis type in public .d.ts`,
          ).toBe(false)
        }
      }
    }
  })

  it('keeps @coworker/server-contracts implementation-free and enforces plugins/* isolation rules', () => {
    const contractsDir = path.join(PACKAGES_DIR, 'server-contracts')
    const contractsPkg = readJson<PackageManifest>(path.join(contractsDir, 'package.json'))
    expect(Object.keys(contractsPkg.dependencies ?? {})).toEqual(['@coworker/plugin-sdk'])

    for (const file of collectSourceFiles(path.join(contractsDir, 'src'), ['.ts', '.mts'])) {
      for (const spec of extractSpecifiers(fs.readFileSync(file, 'utf8'))) {
        expect(
          spec.startsWith('@coworker/server') && !spec.startsWith('@coworker/server-contracts'),
          `server-contracts must not import ${spec}`,
        ).toBe(false)
        expect(spec.startsWith('../..'), `server-contracts escaped via ${spec}`).toBe(false)
      }
    }

    // Check any top-level plugins/* packages (enforces Plan §1.2 automatically as plugins migrate).
    if (fs.existsSync(PLUGINS_DIR)) {
      const forbiddenPluginDeps = [
        '@coworker/server',
        '@coworker/plugin-host',
        'cordis',
        '@cordisjs/core',
      ]
      const pluginDirs = fs
        .readdirSync(PLUGINS_DIR, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(PLUGINS_DIR, entry.name))
      const allPluginPackageNames = new Set(
        pluginDirs
          .map((dir) => path.join(dir, 'package.json'))
          .filter((pkgPath) => fs.existsSync(pkgPath))
          .map((pkgPath) => readJson<PackageManifest>(pkgPath).name)
          .filter((name): name is string => typeof name === 'string'),
      )

      for (const pluginDir of pluginDirs) {
        const pkgPath = path.join(pluginDir, 'package.json')
        if (!fs.existsSync(pkgPath)) continue
        const pkg = readJson<PackageManifest>(pkgPath)
        const deps = allManifestDeps(pkg)
        const peerPluginNames = [...allPluginPackageNames].filter((name) => name !== pkg.name)
        for (const forbidden of [...forbiddenPluginDeps, ...peerPluginNames]) {
          expect(deps, `${pkg.name} must not depend on ${forbidden}`).not.toContain(forbidden)
        }
        for (const file of collectSourceFiles(path.join(pluginDir, 'src'), [
          '.ts',
          '.tsx',
          '.mts',
        ])) {
          for (const spec of extractSpecifiers(fs.readFileSync(file, 'utf8'))) {
            expect(
              [...forbiddenPluginDeps, ...peerPluginNames].some(
                (f) => spec === f || spec.startsWith(`${f}/`),
              ),
              `${path.relative(REPO_ROOT, file)} imported forbidden ${spec}`,
            ).toBe(false)
            expect(
              spec.includes('/packages/server/') ||
                spec.includes('/packages/plugin-host/') ||
                spec.includes('/plugins/'),
              `${path.relative(REPO_ROOT, file)} escaped via relative path ${spec}`,
            ).toBe(false)
            // Resolve relative imports explicitly so nested subdirectories
            // cannot escape the plugin package boundary.
            if (spec.startsWith('.')) {
              const resolvedTarget = path.resolve(path.dirname(file), spec)
              const relFromPlugin = path.relative(pluginDir, resolvedTarget)
              expect(
                relFromPlugin.startsWith('..') || path.isAbsolute(relFromPlugin),
                `${path.relative(REPO_ROOT, file)} escaped its package via ${spec}`,
              ).toBe(false)
            }
          }
        }
      }
    }

    // Phase 4 slim-core guard: heavy tool payloads must stay out of @coworker/core.
    const coreDir = path.join(PACKAGES_DIR, 'core')
    const corePkg = readJson<PackageManifest>(path.join(coreDir, 'package.json'))
    const coreDeps = allManifestDeps(corePkg)
    const migratedHeavyDeps = [
      'playwright',
      'playwright-core',
      'linkedom',
      '@mozilla/readability',
      'turndown',
    ]
    for (const heavy of migratedHeavyDeps) {
      expect(
        coreDeps,
        `@coworker/core must not depend on migrated tool dep ${heavy}`,
      ).not.toContain(heavy)
    }
    for (const file of collectSourceFiles(path.join(coreDir, 'src'), ['.ts', '.mts'])) {
      for (const spec of extractSpecifiers(fs.readFileSync(file, 'utf8'))) {
        expect(
          migratedHeavyDeps.some((dep) => spec === dep || spec.startsWith(`${dep}/`)),
          `${path.relative(REPO_ROOT, file)} must not import migrated tool dep ${spec}`,
        ).toBe(false)
      }
    }
  })

  it('keeps server non-assembly sources, channels, and core free of concrete plugin imports', () => {
    const isConcretePluginSpec = (spec: string): boolean =>
      /^@coworker\/plugin-/.test(spec) &&
      spec !== '@coworker/plugin-sdk' &&
      !spec.startsWith('@coworker/plugin-sdk/') &&
      spec !== '@coworker/plugin-host' &&
      !spec.startsWith('@coworker/plugin-host/')

    // The server assembly layer (CLI entrypoint + injected section bridges) is
    // the only place allowed to import concrete plugin packages (Plan §1.2).
    const serverAssemblyAllowlist = new Set([
      'src/cli.ts',
      'src/plugins/builtinAssembly.ts',
      'src/plugins/channelConfigBridges.ts',
    ])
    // Non-assembly server modules must not reach assembly modules transitively
    // either (for example `app.ts` importing `./plugins/channelConfigBridges.js`).
    const serverDir = path.join(PACKAGES_DIR, 'server')
    const resolveServerAssemblyTarget = (fromFile: string, spec: string): string | null => {
      if (!spec.startsWith('.')) return null
      const resolved = path.resolve(path.dirname(fromFile), spec)
      const rel = path.relative(serverDir, resolved).replaceAll('\\', '/')
      const normalized = rel.replace(/\.js$/, '.ts')
      return serverAssemblyAllowlist.has(normalized) ? normalized : null
    }
    for (const file of collectSourceFiles(path.join(serverDir, 'src'), ['.ts', '.tsx', '.mts'])) {
      const rel = path.relative(serverDir, file).replaceAll('\\', '/')
      const isAssembly = serverAssemblyAllowlist.has(rel)
      for (const spec of extractSpecifiers(fs.readFileSync(file, 'utf8'))) {
        if (!isAssembly) {
          expect(
            isConcretePluginSpec(spec),
            `${path.relative(REPO_ROOT, file)} must not import concrete plugin ${spec}`,
          ).toBe(false)
          if (rel !== 'src/index.ts') {
            const assemblyTarget = resolveServerAssemblyTarget(file, spec)
            expect(
              assemblyTarget,
              `${path.relative(REPO_ROOT, file)} must not import assembly module ${spec} (transitively pulls concrete plugins)`,
            ).toBeNull()
          }
        }
        expect(
          spec.startsWith('@virtualbeings/'),
          `${path.relative(REPO_ROOT, file)} must not import ${spec}`,
        ).toBe(false)
      }
    }

    // channels, core, and i18n are shared domain packages: no concrete plugin imports either.
    for (const sharedPkg of ['channels', 'core', 'i18n'] as const) {
      const sharedDir = path.join(PACKAGES_DIR, sharedPkg)
      for (const file of collectSourceFiles(path.join(sharedDir, 'src'), ['.ts', '.mts'])) {
        for (const spec of extractSpecifiers(fs.readFileSync(file, 'utf8'))) {
          expect(
            isConcretePluginSpec(spec),
            `${path.relative(REPO_ROOT, file)} must not import concrete plugin ${spec}`,
          ).toBe(false)
        }
      }
    }

    // Slim-core guard: IM runtime ownership moved to plugins/im (P1c/P3).
    const coreDir = path.join(PACKAGES_DIR, 'core')
    const corePkg = readJson<PackageManifest>(path.join(coreDir, 'package.json'))
    const migratedImDeps = ['@virtualbeings/im-proto', '@coworker/im-runtime']
    for (const dep of migratedImDeps) {
      expect(
        allManifestDeps(corePkg),
        `@coworker/core must not depend on migrated IM dep ${dep}`,
      ).not.toContain(dep)
    }
    for (const file of collectSourceFiles(path.join(coreDir, 'src'), ['.ts', '.mts'])) {
      for (const spec of extractSpecifiers(fs.readFileSync(file, 'utf8'))) {
        expect(
          migratedImDeps.some((dep) => spec === dep || spec.startsWith(`${dep}/`)),
          `${path.relative(REPO_ROOT, file)} must not import migrated IM dep ${spec}`,
        ).toBe(false)
      }
    }
  })

  it('enforces acyclic workspace package dependency graph across packages/ and plugins/', () => {
    const graph = new Map<string, string[]>()
    const roots = [PACKAGES_DIR, ...(fs.existsSync(PLUGINS_DIR) ? [PLUGINS_DIR] : [])]
    for (const root of roots) {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const pkgPath = path.join(root, entry.name, 'package.json')
        if (!fs.existsSync(pkgPath)) continue
        const pkg = readJson<PackageManifest>(pkgPath)
        if (!pkg.name) continue
        const wsDeps = Object.entries(pkg.dependencies ?? {})
          .filter(([, ver]) => ver.startsWith('workspace:'))
          .map(([dep]) => dep)
        graph.set(pkg.name, wsDeps)
      }
    }

    const state = new Map<string, 'visiting' | 'visited'>()
    const stack: string[] = []
    const visit = (node: string) => {
      state.set(node, 'visiting')
      stack.push(node)
      for (const dep of graph.get(node) ?? []) {
        if (!graph.has(dep)) continue
        const s = state.get(dep)
        if (s === 'visiting') {
          const cycle = [...stack.slice(stack.indexOf(dep)), dep]
          throw new Error(`Workspace package dependency cycle detected: ${cycle.join(' -> ')}`)
        }
        if (!s) visit(dep)
      }
      stack.pop()
      state.set(node, 'visited')
    }
    for (const name of graph.keys()) {
      if (!state.has(name)) visit(name)
    }
    expect(graph.size).toBeGreaterThan(0)
  })

  it('proves business autonomy with an independent canary domain without touching SDK or Host', async () => {
    const CANARY_SVC = defineServiceToken<CanaryNotesService>('canary:notes')
    const CANARY_EXT = defineExtensionPoint<string>('canary:tags')
    const CANARY_EVT = defineEventToken<string>('canary:added')
    const noop = () => undefined
    const logger: PluginLogger = {
      debug: noop,
      info: noop,
      warn: noop,
      error: noop,
      child: () => logger,
    }
    const entries: Array<{ owner: string; note: string }> = []
    const seenEvents: string[] = []

    const host = new CoworkerPluginHost({
      logger,
    })

    const provider: CoworkerPlugin = {
      manifest: {
        id: 'builtin:canary-provider',
        version: '1.0.0',
        apiVersion: PLUGIN_API_VERSION,
        trustTier: 'builtin',
        displayName: 'Canary Provider',
        providesServices: [CANARY_SVC.id],
        definesExtensionPoints: [CANARY_EXT.id],
        critical: true,
      },
      apply(ctx) {
        ctx.extensionPoints.define(CANARY_EXT, { requireKey: true })
        ctx.services.provideBound(
          CANARY_SVC,
          (callerCtx) => ({
            add: (note) =>
              callerCtx.effect(() => {
                const row = { owner: callerCtx.pluginId, note }
                entries.push(row)
                ctx.events.emit(CANARY_EVT, `${callerCtx.pluginId}:${note}`)
                return () => {
                  const idx = entries.indexOf(row)
                  if (idx >= 0) entries.splice(idx, 1)
                }
              }, `canary-note:${note}`),
            list: () => [...entries],
          }),
          { shortcut: 'canaryNotes' },
        )
      },
    }

    const consumer: CoworkerPlugin = {
      manifest: {
        id: 'local:canary-consumer',
        version: '1.0.0',
        apiVersion: PLUGIN_API_VERSION,
        trustTier: 'local',
        displayName: 'Canary Consumer',
        requires: [CANARY_SVC.id],
      },
      apply(ctx) {
        ctx.events.on(CANARY_EVT, (msg) => {
          seenEvents.push(msg)
        })
        ctx.extensionPoints.contribute(CANARY_EXT, 'tag-1', { key: 'tag-1' })
        // Uses module-augmented optional shortcut directly on ctx without casting!
        ctx.canaryNotes?.add('hello-canary')
      },
    }

    host.register(provider)
    host.register(consumer)
    await host.start()
    expect(entries).toEqual([{ owner: 'local:canary-consumer', note: 'hello-canary' }])
    expect(seenEvents).toEqual(['local:canary-consumer:hello-canary'])
    expect(host.extensionPoints.list(CANARY_EXT)).toEqual(['tag-1'])

    await host.disable('local:canary-consumer')
    expect(entries).toEqual([])
    expect(host.extensionPoints.list(CANARY_EXT)).toEqual([])
    await host.shutdown()
  })

  it('keeps apps/web/src free of concrete plugin imports and hardcoded business plugin IDs', () => {
    const isConcretePluginSpec = (spec: string): boolean =>
      /^@coworker\/plugin-/.test(spec) &&
      spec !== '@coworker/plugin-sdk' &&
      !spec.startsWith('@coworker/plugin-sdk/') &&
      spec !== '@coworker/plugin-host' &&
      !spec.startsWith('@coworker/plugin-host/')
    const pluginSlugs = fs.existsSync(PLUGINS_DIR)
      ? fs
          .readdirSync(PLUGINS_DIR, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
          .sort()
      : []
    const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    // Dynamic slug scan catches every builtin plugin (including service-host and
    // future prefixes); the legacy prefix fallback still blocks base-style IDs
    // used by tests or external plugins before their slug exists.
    const builtinIdPrefixes = [...new Set(['tool', 'channel', 'net', 'im', ...pluginSlugs])]
      .sort()
      .map(escapeRegex)
    const hardcodedBusinessPluginId = new RegExp(
      '\\bbuiltin:(?:' + builtinIdPrefixes.join('|') + ')(?:[-.:/\\s\'"`]|$)',
    )
    expect(builtinIdPrefixes).toContain('service-host')
    expect(hardcodedBusinessPluginId.test("'builtin:service-host'")).toBe(true)

    const files = collectSourceFiles(APPS_WEB_SRC_DIR, ['.ts', '.tsx', '.mts', '.mjs'])
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      const rel = path.relative(REPO_ROOT, file).replaceAll('\\', '/')
      const raw = fs.readFileSync(file, 'utf8')
      for (const spec of extractSpecifiers(raw)) {
        expect(isConcretePluginSpec(spec), `${rel} must not import concrete plugin ${spec}`).toBe(
          false,
        )
        if (spec.startsWith('.')) {
          const resolved = path.resolve(path.dirname(file), spec)
          const relFromPlugins = path.relative(PLUGINS_DIR, resolved)
          expect(
            !relFromPlugins.startsWith('..') && !path.isAbsolute(relFromPlugins),
            `${rel} escaped into plugins/ via ${spec}`,
          ).toBe(false)
        } else {
          expect(spec.includes('/plugins/'), `${rel} must not import from plugins/: ${spec}`).toBe(
            false,
          )
        }
      }
      const codeOnly = stripComments(raw)
      expect(
        hardcodedBusinessPluginId.test(codeOnly),
        `${rel} must not reference hardcoded builtin plugin IDs`,
      ).toBe(false)
    }
  })

  it('keeps @coworker/channel-contracts pinned to the public contract packages only', () => {
    const manifest = readJson<Record<string, Record<string, string>>>(
      path.join(REPO_ROOT, 'packages/channel-contracts/package.json'),
    )
    const deps = { ...(manifest.dependencies ?? {}) }
    expect(
      Object.keys(deps).sort(),
      'channel-contracts may only depend on @coworker/contracts + @coworker/plugin-sdk',
    ).toEqual(['@coworker/contracts', '@coworker/plugin-sdk'])
    expect(deps['@coworker/contracts']).toBe('workspace:*')
    expect(deps['@coworker/plugin-sdk']).toBe('workspace:*')
    for (const source of collectSourceFiles(
      path.join(REPO_ROOT, 'packages/channel-contracts/src'),
      ['.ts'],
    )) {
      const rel = path.relative(REPO_ROOT, source).replaceAll('\\', '/')
      for (const spec of extractSpecifiers(fs.readFileSync(source, 'utf8'))) {
        if (!spec.startsWith('@coworker/')) continue
        expect(
          spec === '@coworker/contracts' ||
            spec === '@coworker/plugin-sdk' ||
            spec.startsWith('@coworker/contracts/') ||
            spec.startsWith('@coworker/plugin-sdk/'),
          `${rel} must not import ${spec} (contracts package only reaches its two pinned deps)`,
        ).toBe(true)
      }
    }
  })

  it('keeps builtin channel implementations free of base internals', () => {
    const forbidden = ['@coworker/core', '@coworker/channels']
    for (const plugin of ['channel-telegram', 'channel-wecom', 'channel-weixin']) {
      const srcDir = path.join(PLUGINS_DIR, plugin, 'src')
      for (const source of collectSourceFiles(srcDir, ['.ts', '.tsx'])) {
        if (source.replaceAll('\\', '/').includes(`${path.sep}web${path.sep}`)) continue
        const rel = path.relative(REPO_ROOT, source).replaceAll('\\', '/')
        for (const spec of extractSpecifiers(fs.readFileSync(source, 'utf8'))) {
          expect(
            forbidden.includes(spec),
            `${rel} must not import ${spec} (channels reach the base only through @coworker/channel-contracts)`,
          ).toBe(false)
        }
      }
    }
  })

  it('keeps channel names out of the base packages', () => {
    // The base must learn channels from descriptors: no source-level mentions
    // of concrete channel names outside comments. The only exception is the
    // v1 progress-file migration, which upgrades legacy Telegram placeholders
    // written before descriptors existed.
    const allowed = new Set(['packages/channels/src/shared/progress.ts'])
    const channelName = /\b(?:telegram|wecom|weixin)\b/i
    const baseDirs = [
      'packages/plugin-sdk/src',
      'packages/plugin-host/src',
      'packages/channel-contracts/src',
      'packages/channels/src',
      'packages/core/src',
    ]
    for (const dir of baseDirs) {
      for (const source of collectSourceFiles(path.join(REPO_ROOT, dir), ['.ts'])) {
        const rel = path.relative(REPO_ROOT, source).replaceAll('\\', '/')
        if (allowed.has(rel)) continue
        const codeOnly = stripComments(fs.readFileSync(source, 'utf8'))
        expect(
          channelName.test(codeOnly),
          `${rel} hard-codes a channel name; resolve channels through descriptors instead`,
        ).toBe(false)
      }
    }
  })

  it('isolates plugins/*/src/web from host/backend packages, enforces CSS Modules, and aligns locale keys', () => {
    if (!fs.existsSync(PLUGINS_DIR)) return
    const pluginDirs = fs
      .readdirSync(PLUGINS_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(PLUGINS_DIR, entry.name))
    const allPluginPackageNames = new Set(
      pluginDirs
        .map((dir) => path.join(dir, 'package.json'))
        .filter((pkgPath) => fs.existsSync(pkgPath))
        .map((pkgPath) => readJson<PackageManifest>(pkgPath).name)
        .filter((name): name is string => typeof name === 'string'),
    )
    const forbiddenWebPackages = [
      '@coworker/server',
      '@coworker/server-contracts',
      '@coworker/logging',
      '@coworker/core',
      '@coworker/channels',
      '@coworker/memory',
      '@coworker/plugin-host',
      'cordis',
      '@cordisjs/core',
    ]

    let webPluginCount = 0
    for (const pluginDir of pluginDirs) {
      const pkgPath = path.join(pluginDir, 'package.json')
      if (!fs.existsSync(pkgPath)) continue
      const pkg = readJson<PackageManifest>(pkgPath)
      const webDir = path.join(pluginDir, 'src/web')
      const localesDir = path.join(pluginDir, 'locales')
      const hasWeb = fs.existsSync(webDir)
      const hasLocales = fs.existsSync(localesDir)

      if (hasWeb) {
        webPluginCount += 1
        // Every stylesheet in plugins/*/src/web must be a CSS Module.
        const cssFiles = collectSourceFiles(webDir, ['.css'])
        const nonModuleCss = cssFiles
          .filter((file) => !file.endsWith('.module.css'))
          .map((file) => path.relative(REPO_ROOT, file).replaceAll('\\', '/'))
        expect(nonModuleCss, `${pkg.name} src/web must contain only .module.css files`).toEqual([])

        const forbidden = [
          ...forbiddenWebPackages,
          ...[...allPluginPackageNames].filter((name) => name !== pkg.name),
        ]
        for (const file of collectSourceFiles(webDir, ['.ts', '.tsx', '.mts', '.mjs'])) {
          const rel = path.relative(REPO_ROOT, file).replaceAll('\\', '/')
          for (const spec of extractSpecifiers(fs.readFileSync(file, 'utf8'))) {
            expect(
              forbidden.some((f) => spec === f || spec.startsWith(`${f}/`)),
              `${rel} must not import ${spec}`,
            ).toBe(false)
            expect(
              spec.includes('apps/web') || spec.includes('/plugins/'),
              `${rel} must not reach into apps/web or other plugins via ${spec}`,
            ).toBe(false)
            if (spec.startsWith('.')) {
              const resolved = path.resolve(path.dirname(file), spec)
              const relFromWeb = path.relative(webDir, resolved)
              const relFromLocales = path.relative(localesDir, resolved)
              const insideWeb = !relFromWeb.startsWith('..') && !path.isAbsolute(relFromWeb)
              const insideLocales =
                !relFromLocales.startsWith('..') && !path.isAbsolute(relFromLocales)
              expect(
                insideWeb || insideLocales,
                `${rel} relative import "${spec}" must stay inside src/web/ or locales/`,
              ).toBe(true)
            }
          }
        }
      }

      if (hasWeb || hasLocales) {
        const zhPath = path.join(localesDir, 'zh-CN.json')
        const enPath = path.join(localesDir, 'en.json')
        expect(fs.existsSync(zhPath), `${pkg.name} missing locales/zh-CN.json`).toBe(true)
        expect(fs.existsSync(enPath), `${pkg.name} missing locales/en.json`).toBe(true)
        const zhKeys = Object.keys(readJson<Record<string, unknown>>(zhPath)).sort()
        const enKeys = Object.keys(readJson<Record<string, unknown>>(enPath)).sort()
        expect(zhKeys, `${pkg.name} locales zh-CN/en keys must align`).toEqual(enKeys)
      }
    }
    expect(webPluginCount).toBeGreaterThan(0)
  })

  it('validates Import Map integrity in packages/server/public/index.html', () => {
    const htmlPath = path.join(SERVER_PUBLIC_DIR, 'index.html')
    if (!fs.existsSync(htmlPath)) return

    const sharedModulesSrc = fs.readFileSync(
      path.join(PACKAGES_DIR, 'web-contracts/src/sharedModules.ts'),
      'utf8',
    )
    const listMatch = sharedModulesSrc.match(/SHARED_IMPORT_MAP_SPECIFIERS\s*=\s*\[([\s\S]*?)\]/)
    expect(listMatch, 'Could not locate SHARED_IMPORT_MAP_SPECIFIERS').toBeTruthy()
    const requiredSpecifiers = [...listMatch![1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!)
    expect(requiredSpecifiers.length).toBeGreaterThanOrEqual(10)

    const html = fs.readFileSync(htmlPath, 'utf8')
    const importMapMatch = html.match(/<script\s+type="importmap">([\s\S]*?)<\/script>/i)
    expect(importMapMatch, 'index.html must contain <script type="importmap">').toBeTruthy()
    const moduleScriptIdx = html.search(/<script\b[^>]*type="module"/i)
    expect(moduleScriptIdx).toBeGreaterThan(importMapMatch!.index!)

    const parsed = JSON.parse(importMapMatch![1]!) as { imports?: Record<string, string> }
    expect(parsed.imports).toBeDefined()
    const imports = parsed.imports!
    for (const specifier of requiredSpecifiers) {
      const target = imports[specifier]
      expect(target, `Missing Import Map entry for ${specifier}`).toBeTruthy()
      expect(target!.startsWith('/assets/'), `${specifier} must map under /assets/`).toBe(true)
      const diskPath = path.join(SERVER_PUBLIC_DIR, target!.slice(1))
      expect(fs.existsSync(diskPath), `Missing Import Map asset on disk: ${target}`).toBe(true)
    }
    for (const forbidden of ['@coworker/ui/im', '@coworker/ui/node-admin']) {
      expect(forbidden in imports, `${forbidden} must never be in the host Import Map`).toBe(false)
    }
  })

  it('validates built plugins/*/dist/web/ artifacts exclude shared singletons and ship THIRD_PARTY_NOTICES.md', () => {
    if (!fs.existsSync(PLUGINS_DIR)) return
    const pluginDirs = fs
      .readdirSync(PLUGINS_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(PLUGINS_DIR, entry.name))

    const bundledReactSignatures = [
      'react.transitional.element',
      '__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE',
      '__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED',
    ]

    let checkedCount = 0
    for (const pluginDir of pluginDirs) {
      const distWebDir = path.join(pluginDir, 'dist/web')
      if (!fs.existsSync(distWebDir)) continue
      checkedCount += 1
      const relPlugin = path.relative(REPO_ROOT, pluginDir).replaceAll('\\', '/')

      const manifestPath = path.join(distWebDir, 'manifest.json')
      expect(fs.existsSync(manifestPath), `${relPlugin} missing dist/web/manifest.json`).toBe(true)
      const manifest = readJson<{
        webApiVersion?: unknown
        entryFile?: unknown
        cssFiles?: unknown
        contentHash?: unknown
      }>(manifestPath)
      expect(Number.isInteger(manifest.webApiVersion), `${relPlugin} invalid webApiVersion`).toBe(
        true,
      )
      expect(
        typeof manifest.entryFile === 'string' && manifest.entryFile.length > 0,
        `${relPlugin} invalid entryFile`,
      ).toBe(true)
      expect(
        typeof manifest.contentHash === 'string' && manifest.contentHash.length > 0,
        `${relPlugin} invalid contentHash`,
      ).toBe(true)
      const entryPath = path.resolve(distWebDir, manifest.entryFile as string)
      expect(
        entryPath.startsWith(path.resolve(distWebDir) + path.sep) && fs.existsSync(entryPath),
        `${relPlugin} missing entry file ${String(manifest.entryFile)}`,
      ).toBe(true)
      expect(Array.isArray(manifest.cssFiles), `${relPlugin} cssFiles must be an array`).toBe(true)
      for (const cssRel of manifest.cssFiles as string[]) {
        const cssPath = path.resolve(distWebDir, cssRel)
        expect(
          cssPath.startsWith(path.resolve(distWebDir) + path.sep) && fs.existsSync(cssPath),
          `${relPlugin} missing css file ${cssRel}`,
        ).toBe(true)
      }

      const noticesPath = path.join(distWebDir, 'THIRD_PARTY_NOTICES.md')
      expect(
        fs.existsSync(noticesPath),
        `${relPlugin} missing dist/web/THIRD_PARTY_NOTICES.md`,
      ).toBe(true)
      const notices = fs.readFileSync(noticesPath, 'utf8')
      expect(
        notices.startsWith('# Third-party notices'),
        `${relPlugin} invalid notices header`,
      ).toBe(true)
      expect(
        /^- (?:react|react-dom)@/m.test(notices),
        `${relPlugin} must not bundle react or react-dom`,
      ).toBe(false)

      for (const jsFile of collectSourceFiles(distWebDir, ['.js', '.mjs'])) {
        const code = fs.readFileSync(jsFile, 'utf8')
        const relJs = path.relative(REPO_ROOT, jsFile).replaceAll('\\', '/')
        for (const sig of bundledReactSignatures) {
          expect(code.includes(sig), `${relJs} appears to bundle React runtime (${sig})`).toBe(
            false,
          )
        }
      }
    }
    expect(checkedCount).toBeGreaterThan(0)
  })
})
