/**
 * Workspace source aliases derived from each package's `exports` field.
 *
 * Tests exercise workspace source directly so a stale `dist/` can never hide a
 * regression. Reading the alias list from `packages/*\/package.json` and
 * `plugins/*\/package.json` keeps those aliases in step with every published
 * entry point.
 *
 * Matching is exact (`^…$`): Vite's plain string aliases match a prefix, so a
 * `@coworker/ui/theme` alias would also rewrite `@coworker/ui/theme/base.css`
 * to `theme.ts/base.css`. Exact patterns coexist with the `.css` exports.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'

/** Extensions that are runtime modules (or stylesheets) Vite can load from source. */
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

/** Conditions an import from workspace source may take, in resolution order. */
const RUNTIME_CONDITIONS = ['import', 'node', 'default', 'require']

/** Escapes a literal string for embedding in a regular expression. */
export function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Exact, anchored pattern for one export specifier. */
export function workspaceAliasPattern(specifier) {
  return new RegExp(`^${escapeRegExp(specifier)}$`)
}

function isModuleTarget(target) {
  if (/\.d\.[cm]?ts$/.test(target)) return false
  return MODULE_EXTENSIONS.has(path.posix.extname(target))
}

/** The runtime target of one export value; type-only conditions are skipped. */
function runtimeTarget(value) {
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  for (const condition of RUNTIME_CONDITIONS) {
    if (condition in value) {
      const target = runtimeTarget(value[condition])
      if (target) return target
    }
  }
  return undefined
}

/** Normalises the `exports` field into `[subpath, value]` pairs. */
function exportEntries(exportsField) {
  if (typeof exportsField === 'string') return [['.', exportsField]]
  if (!exportsField || typeof exportsField !== 'object' || Array.isArray(exportsField)) return []
  const keys = Object.keys(exportsField)
  // A top-level conditional export (no subpath keys) is the package root.
  if (keys.length > 0 && !keys.some((key) => key.startsWith('.'))) return [['.', exportsField]]
  return Object.entries(exportsField)
}

function specifierFor(packageName, subpath) {
  return subpath === '.' ? packageName : `${packageName}/${subpath.replace(/^\.\//, '')}`
}

/** Workspace roots that may hold npm packages with `exports` fields. */
const WORKSPACE_PACKAGE_ROOTS = ['packages', 'plugins']

function workspacePackages(root) {
  const packages = []
  for (const group of WORKSPACE_PACKAGE_ROOTS) {
    const groupDir = path.join(root, group)
    if (!existsSync(groupDir)) continue
    packages.push(
      ...readdirSync(groupDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(groupDir, entry.name))
        .filter((directory) => existsSync(path.join(directory, 'package.json')))
        .map((directory) => {
          const manifest = JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8'))
          return { directory, manifest }
        })
        .filter(({ manifest }) => typeof manifest?.name === 'string' && manifest.exports != null),
    )
  }
  return packages.sort((a, b) => a.directory.localeCompare(b.directory))
}

/**
 * Source file Vite should load for one runtime export target.
 * `./dist/<rel>.js` resolves through the four source candidates; anything else
 * that is a module export must already point at source. Throws when not found:
 * a silently skipped export would fall back to a potentially stale `dist/`.
 */
export function resolveExportSource(packageDir, target) {
  const relative = target.startsWith('./') ? target.slice(2) : target
  if (relative.startsWith('dist/') && relative.endsWith('.js')) {
    const base = relative.slice('dist/'.length, -'.js'.length)
    const candidates = ['.ts', '.tsx', '/index.ts', '/index.tsx'].map((suffix) =>
      path.join(packageDir, 'src', `${base}${suffix}`),
    )
    const source = candidates.find((candidate) => existsSync(candidate))
    if (source) return source
    throw new Error(
      `workspace-aliases: ${JSON.stringify(target)} in ${packageDir} has no source file; tried ${candidates
        .map((candidate) => path.relative(packageDir, candidate))
        .join(', ')}`,
    )
  }
  if (relative.startsWith('src/') && /\.(?:ts|tsx|css)$/.test(relative)) {
    const source = path.join(packageDir, relative)
    if (existsSync(source)) return source
    throw new Error(
      `workspace-aliases: export target ${JSON.stringify(target)} does not exist at ${source}`,
    )
  }
  throw new Error(
    `workspace-aliases: unsupported module export target ${JSON.stringify(target)} in ${packageDir}`,
  )
}

/**
 * Vite/Vitest aliases for every runtime module exported by a workspace package.
 * Every `find` is exact and every `replacement` is an absolute source file;
 * aliases are sorted by specifier length, longest first.
 */
export function loadWorkspaceAliases(root) {
  const resolvedRoot = path.resolve(root)
  const aliases = []
  for (const { directory, manifest } of workspacePackages(resolvedRoot)) {
    for (const [subpath, value] of exportEntries(manifest.exports)) {
      if (!subpath.startsWith('.') || subpath.includes('*')) continue
      const target = runtimeTarget(value)
      if (!target || target.includes('*') || !isModuleTarget(target)) continue
      const specifier = specifierFor(manifest.name, subpath)
      aliases.push({
        specifier,
        find: workspaceAliasPattern(specifier),
        replacement: resolveExportSource(directory, target),
      })
    }
  }
  aliases.sort(
    (a, b) => b.specifier.length - a.specifier.length || a.specifier.localeCompare(b.specifier),
  )
  return aliases.map(({ find, replacement }) => ({ find, replacement }))
}
