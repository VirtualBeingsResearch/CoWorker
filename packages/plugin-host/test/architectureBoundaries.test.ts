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
    const serverAssemblyAllowlist = new Set(['src/cli.ts', 'src/plugins/channelConfigBridges.ts'])
    const serverDir = path.join(PACKAGES_DIR, 'server')
    for (const file of collectSourceFiles(path.join(serverDir, 'src'), ['.ts', '.tsx', '.mts'])) {
      const rel = path.relative(serverDir, file).replaceAll('\\', '/')
      const isAssembly = serverAssemblyAllowlist.has(rel)
      for (const spec of extractSpecifiers(fs.readFileSync(file, 'utf8'))) {
        if (!isAssembly) {
          expect(
            isConcretePluginSpec(spec),
            `${path.relative(REPO_ROOT, file)} must not import concrete plugin ${spec}`,
          ).toBe(false)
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
      dataDir: '/tmp/canary-data',
      workspaceRoot: '/tmp/canary-ws',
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
})
