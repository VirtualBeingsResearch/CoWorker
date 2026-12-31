import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'

/**
 * Export-surface guard support for `@virtualbeings/im-proto`.
 *
 * The snapshot is the contract for the six public package subpaths
 * (`package.json#exports`). It records:
 *   - the sorted runtime export keys of every subpath, and
 *   - the sorted exported declaration names plus their declaration kind
 *     (function, class, interface, type, const).
 *
 * The source surface is always checked, so the guard is independent of build output.
 * When `dist/` exists, its runtime modules and `.d.ts` files are checked against the
 * same snapshot as well. CI builds before it runs tests, so the built artifacts are
 * covered there; `pnpm test packages/im-proto` alone still checks the source surface.
 */

export const PUBLIC_SUBPATHS = [
  '.',
  './wire',
  './node',
  './storage',
  './storage-memory',
  './storage-sqlite',
] as const

export type PublicSubpath = (typeof PUBLIC_SUBPATHS)[number]

export interface ExportedDeclaration {
  name: string
  kind: 'function' | 'class' | 'interface' | 'type' | 'const' | 'enum' | 'namespace'
}

export interface ExportSurfaceSnapshot {
  format: 1
  baseline: string
  runtimeExports: Record<PublicSubpath, string[]>
  declarationSurface: Record<PublicSubpath, ExportedDeclaration[]>
}

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
export const PACKAGE_ROOT = path.resolve(TEST_DIR, '..')
export const SNAPSHOT_PATH = path.join(TEST_DIR, 'exportSurface.snapshot.json')

export const SOURCE_ENTRIES: Record<PublicSubpath, string> = {
  '.': 'src/index.ts',
  './wire': 'src/wire/index.ts',
  './node': 'src/node/index.ts',
  './storage': 'src/storage/index.ts',
  './storage-memory': 'src/storage/memory.ts',
  './storage-sqlite': 'src/storage/sqlite.ts',
}

export const DIST_ENTRIES: Record<PublicSubpath, { runtime: string; declaration: string }> = {
  '.': { runtime: 'dist/index.js', declaration: 'dist/index.d.ts' },
  './wire': { runtime: 'dist/wire/index.js', declaration: 'dist/wire/index.d.ts' },
  './node': { runtime: 'dist/node/index.js', declaration: 'dist/node/index.d.ts' },
  './storage': { runtime: 'dist/storage/index.js', declaration: 'dist/storage/index.d.ts' },
  './storage-memory': {
    runtime: 'dist/storage/memory.js',
    declaration: 'dist/storage/memory.d.ts',
  },
  './storage-sqlite': {
    runtime: 'dist/storage/sqlite.js',
    declaration: 'dist/storage/sqlite.d.ts',
  },
}

const COMPILER_OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2024,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  strict: true,
  skipLibCheck: true,
  noEmit: true,
  types: ['node'],
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
}

function compareDeclarations(left: ExportedDeclaration, right: ExportedDeclaration): number {
  if (left.name !== right.name) return left.name < right.name ? -1 : 1
  return left.kind < right.kind ? -1 : left.kind > right.kind ? 1 : 0
}

function formatDiagnostics(diagnostics: readonly ts.Diagnostic[]): string {
  return diagnostics
    .slice(0, 20)
    .map((diagnostic) => {
      const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')
      if (!diagnostic.file || diagnostic.start === undefined) return message
      const { line, character } = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start)
      return `${diagnostic.file.fileName}:${line + 1}:${character + 1} ${message}`
    })
    .join('\n')
}

function createSurfaceProgram(entryFiles: readonly string[]): ts.Program {
  const program = ts.createProgram(entryFiles, COMPILER_OPTIONS)
  const diagnostics = ts.getPreEmitDiagnostics(program)
  if (diagnostics.length)
    throw new Error(
      `TypeScript diagnostics while collecting export surface:\n${formatDiagnostics(diagnostics)}`,
    )
  return program
}

function declarationKind(symbol: ts.Symbol): ExportedDeclaration['kind'] {
  const flags = symbol.flags
  if (flags & ts.SymbolFlags.Class) return 'class'
  if (flags & ts.SymbolFlags.Function) return 'function'
  if (flags & ts.SymbolFlags.Interface) return 'interface'
  if (flags & ts.SymbolFlags.TypeAlias) return 'type'
  if (flags & ts.SymbolFlags.Enum) return 'enum'
  if (flags & (ts.SymbolFlags.BlockScopedVariable | ts.SymbolFlags.Variable)) return 'const'
  if (flags & (ts.SymbolFlags.NamespaceModule | ts.SymbolFlags.ValueModule)) return 'namespace'
  throw new Error(
    `Unsupported exported declaration kind for ${symbol.getName()} (flags ${symbol.flags})`,
  )
}

function collectDeclarationSurface(
  program: ts.Program,
  entries: Record<PublicSubpath, string>,
): Record<PublicSubpath, ExportedDeclaration[]> {
  const checker = program.getTypeChecker()
  const surface = {} as Record<PublicSubpath, ExportedDeclaration[]>
  for (const subpath of PUBLIC_SUBPATHS) {
    const file = program.getSourceFile(entries[subpath])
    if (!file) throw new Error(`Entry file was not loaded: ${entries[subpath]}`)
    const moduleSymbol = checker.getSymbolAtLocation(file)
    if (!moduleSymbol) throw new Error(`Entry file is not an external module: ${entries[subpath]}`)
    const declarations = checker.getExportsOfModule(moduleSymbol).map((exported) => {
      let symbol = exported
      const seen = new Set<ts.Symbol>()
      while (symbol.flags & ts.SymbolFlags.Alias) {
        if (seen.has(symbol)) throw new Error(`Alias cycle resolving export ${exported.getName()}`)
        seen.add(symbol)
        symbol = checker.getAliasedSymbol(symbol)
      }
      return { name: exported.getName(), kind: declarationKind(symbol) }
    })
    surface[subpath] = declarations.sort(compareDeclarations)
  }
  return surface
}

export function sourceDeclarationSurface(): Record<PublicSubpath, ExportedDeclaration[]> {
  const entries = Object.fromEntries(
    PUBLIC_SUBPATHS.map((subpath) => [subpath, path.join(PACKAGE_ROOT, SOURCE_ENTRIES[subpath])]),
  ) as Record<PublicSubpath, string>
  return collectDeclarationSurface(createSurfaceProgram(Object.values(entries)), entries)
}

export function hasBuiltPackage(): boolean {
  return PUBLIC_SUBPATHS.every((subpath) => {
    const entry = DIST_ENTRIES[subpath]
    return (
      existsSync(path.join(PACKAGE_ROOT, entry.runtime)) &&
      existsSync(path.join(PACKAGE_ROOT, entry.declaration))
    )
  })
}

export function builtDeclarationSurface():
  Record<PublicSubpath, ExportedDeclaration[]> | undefined {
  if (!hasBuiltPackage()) return undefined
  const entries = Object.fromEntries(
    PUBLIC_SUBPATHS.map((subpath) => [
      subpath,
      path.join(PACKAGE_ROOT, DIST_ENTRIES[subpath].declaration),
    ]),
  ) as Record<PublicSubpath, string>
  return collectDeclarationSurface(createSurfaceProgram(Object.values(entries)), entries)
}

const sourceLoaders: Record<PublicSubpath, () => Promise<Record<string, unknown>>> = {
  '.': () => import('../src/index.js'),
  './wire': () => import('../src/wire/index.js'),
  './node': () => import('../src/node/index.js'),
  './storage': () => import('../src/storage/index.js'),
  './storage-memory': () => import('../src/storage/memory.js'),
  './storage-sqlite': () => import('../src/storage/sqlite.js'),
}

export async function sourceRuntimeSurface(): Promise<Record<PublicSubpath, string[]>> {
  const surface = {} as Record<PublicSubpath, string[]>
  for (const subpath of PUBLIC_SUBPATHS) {
    const loaded = await sourceLoaders[subpath]()
    surface[subpath] = sortedUnique(Object.keys(loaded))
  }
  return surface
}

export async function builtRuntimeSurface(): Promise<Record<PublicSubpath, string[]> | undefined> {
  if (!hasBuiltPackage()) return undefined
  const surface = {} as Record<PublicSubpath, string[]>
  for (const subpath of PUBLIC_SUBPATHS) {
    const url = pathToFileURL(path.join(PACKAGE_ROOT, DIST_ENTRIES[subpath].runtime)).href
    const loaded = (await import(/* @vite-ignore */ url)) as Record<string, unknown>
    surface[subpath] = sortedUnique(Object.keys(loaded))
  }
  return surface
}

export function readSnapshot(): ExportSurfaceSnapshot {
  return JSON.parse(readFileSync(SNAPSHOT_PATH, 'utf8')) as ExportSurfaceSnapshot
}

export function serializeSnapshot(snapshot: ExportSurfaceSnapshot): string {
  return `${JSON.stringify(snapshot, null, 2)}\n`
}
