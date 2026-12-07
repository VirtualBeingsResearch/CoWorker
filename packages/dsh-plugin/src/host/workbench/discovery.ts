import { constants } from 'node:fs'
import { access, lstat, readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'

const packageName = '@coworker/server'
const binEntry = 'dist/cli.js'
const maxManifestBytes = 32 * 1024

export interface LocalCoworkerDiscoveryOptions {
  configuredEntry?: string
  pluginPackageDir: string
  env?: NodeJS.ProcessEnv
}

export async function validateLocalCoworkerEntry(entry: string): Promise<string | undefined> {
  const candidate = entry.trim()
  const jsEntry = /\.(?:js|mjs|cjs)$/i
  if (!path.isAbsolute(candidate) || !jsEntry.test(candidate)) return
  try {
    const canonical = await realpath(candidate)
    if (!jsEntry.test(canonical) || !(await stat(canonical)).isFile()) return
    await access(canonical, constants.R_OK)
    return canonical
  } catch {
    return undefined
  }
}

async function packageEntry(root: string): Promise<string | undefined> {
  try {
    const canonical = await realpath(root)
    const manifestPath = path.join(canonical, 'package.json')
    const manifestFile = await lstat(manifestPath)
    if (!manifestFile.isFile() || manifestFile.size > maxManifestBytes) return
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      name?: unknown
      bin?: { coworker?: unknown }
    } | null
    if (
      manifest?.name !== packageName ||
      (manifest.bin?.coworker !== `./${binEntry}` && manifest.bin?.coworker !== binEntry)
    )
      return
    const expected = path.join(canonical, binEntry)
    // A package root can be linked, but its bin must resolve inside that package at the declared path.
    const entry = await validateLocalCoworkerEntry(expected)
    return entry && path.relative(expected, entry) === '' ? entry : undefined
  } catch {
    return undefined
  }
}

function fromNodeModules(directory: string): string {
  return path.join(directory, packageName)
}

async function siblingEntry(pluginPackageDir: string): Promise<string | undefined> {
  if (!path.isAbsolute(pluginPackageDir)) return
  const canonical = await realpath(pluginPackageDir).catch(() => undefined)
  if (!canonical) return
  const plugin =
    path.join('dist', 'bundle') === path.relative(path.resolve(canonical, '../..'), canonical)
      ? path.resolve(canonical, '../..')
      : canonical
  const packages = path.dirname(plugin)
  if (path.basename(plugin) !== 'dsh-plugin' || path.basename(packages) !== 'packages') return
  return packageEntry(path.join(packages, 'server'))
}

function absoluteDirectories(entries: (string | undefined)[]): string[] {
  return [
    ...new Set(
      entries.filter((entry): entry is string => entry !== undefined && path.isAbsolute(entry)),
    ),
  ]
}

async function shimEntry(directory: string): Promise<string | undefined> {
  const shim = path.join(directory, 'coworker')
  const info = await lstat(shim).catch(() => undefined)
  if (info?.isSymbolicLink()) {
    const target = await realpath(shim).catch(() => undefined)
    if (target) {
      const entry = await packageEntry(path.resolve(target, '../..'))
      if (entry === target) return entry
    }
  }
  // Only use names emitted by Node package managers. Their scripts do not need to be interpreted.
  const wrappers =
    process.platform === 'win32'
      ? await Promise.all(
          ['.cmd', '.ps1'].map((extension) => stat(shim + extension).catch(() => undefined)),
        )
      : []
  if (!info?.isFile() && !wrappers.some((wrapper) => wrapper?.isFile())) return
  const container = path.dirname(directory)
  const moduleDirectories = [
    path.join(directory, 'node_modules'),
    path.join(directory, 'global', '5', 'node_modules'),
  ]
  if (path.basename(directory) === '.bin') moduleDirectories.push(container)
  if (path.basename(directory) === 'bin')
    moduleDirectories.push(path.join(container, 'lib', 'node_modules'))
  for (const modules of moduleDirectories) {
    const entry = await packageEntry(fromNodeModules(modules))
    if (entry) return entry
  }
}

export type LocalEntrySource = 'manual' | 'environment' | 'bundled' | 'workspace' | 'installed'
export type LocalEntry = { entry: string; source: LocalEntrySource }

export async function discoverLocalCoworkerEntry(
  options: LocalCoworkerDiscoveryOptions,
): Promise<string | undefined> {
  return (await discoverLocalCoworker(options))?.entry
}

export async function discoverLocalCoworker({
  configuredEntry,
  pluginPackageDir,
  env = process.env,
}: LocalCoworkerDiscoveryOptions): Promise<LocalEntry | undefined> {
  if (configuredEntry !== undefined) {
    const entry = await validateLocalCoworkerEntry(configuredEntry)
    return entry ? { entry, source: 'manual' } : undefined
  }
  const override = env['COWORKER_DSH_LOCAL_ENTRY']
  if (override) {
    const entry = await validateLocalCoworkerEntry(override)
    if (entry) return { entry, source: 'environment' }
  }
  if (path.isAbsolute(pluginPackageDir)) {
    const bundled = await packageEntry(path.join(pluginPackageDir, 'runtime'))
    if (bundled) return { entry: bundled, source: 'bundled' }
  }
  const sibling = await siblingEntry(pluginPackageDir)
  if (sibling) return { entry: sibling, source: 'workspace' }

  const prefix = env['npm_config_prefix'] ?? env['NPM_CONFIG_PREFIX']
  const npmAppData =
    process.platform === 'win32' && env['APPDATA'] && path.isAbsolute(env['APPDATA'])
      ? path.join(env['APPDATA'], 'npm')
      : undefined
  for (const directory of absoluteDirectories([prefix, npmAppData])) {
    const modules =
      process.platform === 'win32'
        ? path.join(directory, 'node_modules')
        : path.join(directory, 'lib', 'node_modules')
    const entry = await packageEntry(fromNodeModules(modules))
    if (entry) return { entry, source: 'installed' }
  }
  const pnpmHome = env['PNPM_HOME']
  if (pnpmHome && path.isAbsolute(pnpmHome)) {
    const entry = await packageEntry(
      fromNodeModules(path.join(pnpmHome, 'global', '5', 'node_modules')),
    )
    if (entry) return { entry, source: 'installed' }
  }

  const pathValue = env['PATH'] ?? (process.platform === 'win32' ? env['Path'] : undefined)
  for (const directory of absoluteDirectories(
    pathValue?.split(path.delimiter).map((value) => value.replace(/^"(.*)"$/, '$1')) ?? [],
  )) {
    const entry = await shimEntry(directory)
    if (entry) return { entry, source: 'installed' }
  }
}
