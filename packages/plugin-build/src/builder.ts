import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { build, type Metafile, type Plugin } from 'esbuild'
import {
  SHARED_IMPORT_MAP_SPECIFIERS,
  WEB_CONTRACTS_API_VERSION,
} from '@coworker/web-contracts/shared-modules'
import { cssModulesPlugin } from './cssModules.js'
import { writeThirdPartyNoticesFromMetafiles } from './notices.js'

export interface PluginWebBuildOptions {
  /** Plugin package root directory (defaults to `process.cwd()`). */
  readonly root?: string
  /** Browser entry file relative to `root` or absolute (defaults to `src/web/index.tsx`). */
  readonly entry?: string
  /** Output directory relative to `root` or absolute (defaults to `dist/web`). */
  readonly outDir?: string
  /** Root path used to compute deterministic CSS Module hashes (defaults to `root`). */
  readonly hashRoot?: string
  /** Optional override for the shared Import Map externals (defaults to `SHARED_IMPORT_MAP_SPECIFIERS`). */
  readonly external?: readonly string[]
  /** Optional override for `webApiVersion` recorded in `manifest.json`. */
  readonly webApiVersion?: number
  /** Whether to emit source maps (default `true`). */
  readonly sourcemap?: boolean
}

export interface PluginWebManifest {
  readonly webApiVersion: number
  readonly entryFile: string
  readonly cssFiles: readonly string[]
  readonly contentHash: string
}

export interface PluginWebBuildResult {
  readonly outDir: string
  readonly manifestPath: string
  readonly noticesPath: string
  readonly manifest: PluginWebManifest
  readonly metafile: Metafile
}

const SHARED_UI_ENTRY_MAP: readonly { readonly suffix: RegExp; readonly specifier: string }[] = [
  {
    suffix: /\/packages\/ui\/src\/primitives\/index\.(?:[cm]?[jt]sx?)$/,
    specifier: '@coworker/ui/primitives',
  },
  {
    suffix: /\/packages\/ui\/src\/patterns\/index\.(?:[cm]?[jt]sx?)$/,
    specifier: '@coworker/ui/patterns',
  },
  {
    suffix: /\/packages\/ui\/src\/icons\/index\.(?:[cm]?[jt]sx?)$/,
    specifier: '@coworker/ui/icons',
  },
  {
    suffix: /\/packages\/ui\/src\/hooks\/portal\.(?:[cm]?[jt]sx?)$/,
    specifier: '@coworker/ui/portal',
  },
  {
    suffix: /\/packages\/ui\/src\/hooks\/keyboard-composition\.(?:[cm]?[jt]sx?)$/,
    specifier: '@coworker/ui/keyboard-composition',
  },
  {
    suffix: /\/packages\/ui\/src\/hooks\/input-modality\.(?:[cm]?[jt]sx?)$/,
    specifier: '@coworker/ui/input-modality',
  },
  {
    suffix: /\/packages\/ui\/src\/i18n\.(?:[cm]?[jt]sx?)$/,
    specifier: '@coworker/ui/i18n',
  },
]

/**
 * Rewrites relative imports from bundled `@coworker/ui` L2 domains (such as
 * `packages/ui/src/node-admin/`) targeting shared L1 entry points back into
 * external Import Map specifiers so React Context, Toast, Confirm, and Portal
 * singletons stay shared with the host shell.
 */
function sharedUiExternalPlugin(external: readonly string[]): Plugin {
  const externalSet = new Set(external)
  return {
    name: 'coworker-shared-ui-external',
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^\.\.?\// }, (args) => {
        if (!args.importer) return null
        const importer = args.importer.replaceAll('\\', '/')
        if (!importer.includes('/packages/ui/src/')) return null
        const resolved = path.resolve(args.resolveDir, args.path).replaceAll('\\', '/')
        for (const entry of SHARED_UI_ENTRY_MAP) {
          if (externalSet.has(entry.specifier) && entry.suffix.test(resolved)) {
            return { path: entry.specifier, external: true }
          }
        }
        return null
      })
    },
  }
}

const FORBIDDEN_BUNDLED_PATTERNS: readonly { readonly label: string; readonly pattern: RegExp }[] =
  [
    { label: 'react', pattern: /(?:^|\/)node_modules\/react\// },
    { label: 'react-dom', pattern: /(?:^|\/)node_modules\/react-dom\// },
    {
      label: '@coworker/web-contracts',
      pattern:
        /(?:^|\/)(?:packages\/web-contracts\/(?:src|dist)|node_modules\/@coworker\/web-contracts)\//,
    },
    {
      label: '@coworker/ui/primitives',
      pattern: /(?:^|\/)(?:packages\/ui|node_modules\/@coworker\/ui)\/(?:src|dist)\/primitives\//,
    },
    {
      label: '@coworker/ui/patterns',
      pattern: /(?:^|\/)(?:packages\/ui|node_modules\/@coworker\/ui)\/(?:src|dist)\/patterns\//,
    },
    {
      label: '@coworker/ui/icons',
      pattern: /(?:^|\/)(?:packages\/ui|node_modules\/@coworker\/ui)\/(?:src|dist)\/icons\//,
    },
    {
      label: '@coworker/ui/portal',
      pattern:
        /(?:^|\/)(?:packages\/ui|node_modules\/@coworker\/ui)\/(?:src|dist)\/hooks\/portal\./,
    },
    {
      label: '@coworker/ui/keyboard-composition',
      pattern:
        /(?:^|\/)(?:packages\/ui|node_modules\/@coworker\/ui)\/(?:src|dist)\/hooks\/keyboard-composition\./,
    },
    {
      label: '@coworker/ui/input-modality',
      pattern:
        /(?:^|\/)(?:packages\/ui|node_modules\/@coworker\/ui)\/(?:src|dist)\/hooks\/input-modality\./,
    },
    {
      label: '@coworker/ui/i18n',
      pattern: /(?:^|\/)(?:packages\/ui|node_modules\/@coworker\/ui)\/(?:src|dist)\/i18n\./,
    },
  ]

/**
 * Fails the build if any Import Map singleton module leaked into the plugin's
 * emitted JavaScript bundle (which would cause duplicate React instances or
 * broken Context/Portal boundaries at runtime).
 */
export function assertNoBundledSharedModules(metafile: Metafile): void {
  const offenders = new Set<string>()
  for (const [outputFile, output] of Object.entries(metafile.outputs ?? {})) {
    if (!outputFile.endsWith('.js') && !outputFile.endsWith('.mjs')) continue
    for (const [inputPath, info] of Object.entries(output.inputs ?? {})) {
      if (!(Number(info?.bytesInOutput) > 0)) continue
      const normalized = inputPath.replaceAll('\\', '/')
      for (const rule of FORBIDDEN_BUNDLED_PATTERNS) {
        if (rule.pattern.test(normalized)) {
          offenders.add(`${rule.label} (${normalized})`)
        }
      }
    }
  }
  if (offenders.size > 0) {
    throw new Error(
      `Plugin web bundle must keep shared Import Map modules external, but bundled: ${[...offenders]
        .sort()
        .join(', ')}`,
    )
  }
}

async function listFilesRecursive(dir: string, base = dir): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const out: string[] = []
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...(await listFilesRecursive(full, base)))
    } else if (entry.isFile()) {
      out.push(path.relative(base, full).split(path.sep).join('/'))
    }
  }
  return out.sort()
}

function defaultEntryFor(root: string, pkgJson: Record<string, unknown>): string {
  const coworkerField = pkgJson['coworker']
  if (coworkerField && typeof coworkerField === 'object' && !Array.isArray(coworkerField)) {
    const webField = (coworkerField as Record<string, unknown>)['web']
    if (webField && typeof webField === 'object' && !Array.isArray(webField)) {
      const entry = (webField as Record<string, unknown>)['entry']
      if (typeof entry === 'string' && entry.trim()) return entry.trim()
    }
  }
  return 'src/web/index.tsx'
}

export async function buildPluginWeb(
  options: PluginWebBuildOptions = {},
): Promise<PluginWebBuildResult> {
  const root = path.resolve(options.root ?? process.cwd())
  const pkgPath = path.join(root, 'package.json')
  const pkgJson = existsSync(pkgPath)
    ? (JSON.parse(await readFile(pkgPath, 'utf8')) as Record<string, unknown>)
    : {}
  const entryRel = options.entry ?? defaultEntryFor(root, pkgJson)
  const entryPath = path.resolve(root, entryRel)
  if (!existsSync(entryPath)) {
    throw new Error(`Plugin web entry not found: ${entryPath}`)
  }
  const outDir = path.resolve(root, options.outDir ?? 'dist/web')
  const hashRoot = path.resolve(options.hashRoot ?? root)
  const external = [...(options.external ?? SHARED_IMPORT_MAP_SPECIFIERS)]
  const webApiVersion = options.webApiVersion ?? WEB_CONTRACTS_API_VERSION

  await rm(outDir, { recursive: true, force: true })
  await mkdir(outDir, { recursive: true })

  const cssCollector = new Map<string, string>()
  const result = await build({
    absWorkingDir: root,
    entryPoints: { index: entryPath },
    outdir: outDir,
    entryNames: '[name]',
    chunkNames: 'chunks/[name]-[hash]',
    assetNames: 'assets/[name]-[hash]',
    bundle: true,
    format: 'esm',
    splitting: true,
    platform: 'browser',
    target: ['es2022', 'chrome120'],
    jsx: 'automatic',
    sourcemap: options.sourcemap ?? true,
    metafile: true,
    legalComments: 'linked',
    external,
    plugins: [sharedUiExternalPlugin(external), cssModulesPlugin(hashRoot, cssCollector)],
  })

  assertNoBundledSharedModules(result.metafile)

  if (cssCollector.size > 0) {
    const mergedCss = [...cssCollector.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([, css]) => css.trim())
      .filter(Boolean)
      .join('\n\n')
    if (mergedCss) {
      const cssOutPath = path.join(outDir, 'index.css')
      const existingPlainCss = existsSync(cssOutPath)
        ? (await readFile(cssOutPath, 'utf8')).trim()
        : ''
      const combinedCss = existingPlainCss ? `${existingPlainCss}\n\n${mergedCss}` : mergedCss
      await writeFile(cssOutPath, `${combinedCss}\n`, 'utf8')
    }
  }

  const noticesPath = path.join(outDir, 'THIRD_PARTY_NOTICES.md')
  await writeThirdPartyNoticesFromMetafiles([result.metafile], root, noticesPath)

  const outputFiles = (await listFilesRecursive(outDir)).filter((rel) => rel !== 'manifest.json')
  const cssFiles = outputFiles.filter((rel) => rel.endsWith('.css'))
  const entryFile = 'index.js'
  if (!outputFiles.includes(entryFile)) {
    throw new Error(`Plugin web build did not emit expected entry file "${entryFile}" in ${outDir}`)
  }

  const hasher = createHash('sha256')
  for (const rel of outputFiles) {
    hasher.update(rel).update('\0')
    hasher.update(await readFile(path.join(outDir, rel)))
    hasher.update('\0')
  }
  const manifest: PluginWebManifest = {
    webApiVersion,
    entryFile,
    cssFiles,
    contentHash: hasher.digest('hex').slice(0, 16),
  }

  const manifestPath = path.join(outDir, 'manifest.json')
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

  return {
    outDir,
    manifestPath,
    noticesPath,
    manifest,
    metafile: result.metafile,
  }
}
