/**
 * 清理 TypeScript 构建产物。
 *
 * 只删除以下生成物:
 *   - packages/*\/dist 与 plugins/*\/dist
 *   - packages/*\/tsconfig.tsbuildinfo 与 plugins/*\/tsconfig.tsbuildinfo
 *   - 仓库根目录的 *.tsbuildinfo
 *
 * 绝不触碰 packages/dsh-plugin/.artifacts/（DSH profile 引用的 .tgz 安装包）、
 * packages/server/public/（Web 构建产物）、data/、outbox/、node_modules/ 或其它文件。
 *
 * 用法:
 *   pnpm run build:clean
 *   pnpm run build:clean -- --dry-run
 */
import { existsSync, readdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMainModule } from './lib/execTool.mjs'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export const USAGE = [
  'Usage: pnpm run build:clean -- [--dry-run]',
  '',
  'Removes only generated TypeScript build output:',
  '  packages/*/dist',
  '  plugins/*/dist',
  '  packages/*/tsconfig.tsbuildinfo',
  '  plugins/*/tsconfig.tsbuildinfo',
  '  *.tsbuildinfo (repository root)',
  '',
  'Leaves packages/dsh-plugin/.artifacts/, packages/server/public/, data/, outbox/ and',
  'node_modules/ untouched.',
  '',
  'Options:',
  '  --dry-run   list what would be removed without deleting anything',
  '  -h, --help  show this help',
].join('\n')

export type BuildCleanArgs =
  { kind: 'help' } | { kind: 'run'; dryRun: boolean } | { kind: 'error'; message: string }

export interface BuildCleanOptions {
  root?: string
  dryRun?: boolean
  log?: (line: string) => void
}

export interface BuildCleanResult {
  targets: string[]
  removed: string[]
}

export function parseArgs(argv: readonly string[]): BuildCleanArgs {
  const args = argv[0] === '--' ? argv.slice(1) : argv
  if (args.includes('--help') || args.includes('-h')) return { kind: 'help' }
  let dryRun = false
  for (const arg of args) {
    if (arg === '--dry-run' || arg === '-n') dryRun = true
    else return { kind: 'error', message: `Unknown argument: ${arg}` }
  }
  return { kind: 'run', dryRun }
}

/**
 * The exact build outputs that `build:clean` may remove. Only `<group>/<name>/dist`
 * and `<group>/<name>/tsconfig.tsbuildinfo` for the `packages` and `plugins` groups
 * plus root-level `*.tsbuildinfo` files are considered; every other path (including
 * nested build outputs) is out of scope.
 */
export function collectTargets(root: string = ROOT): string[] {
  if (!existsSync(root)) return []
  const targets: string[] = []
  for (const group of ['packages', 'plugins']) {
    const groupDir = path.join(root, group)
    if (!existsSync(groupDir)) continue
    const packages = readdirSync(groupDir, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.'),
      )
      .sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of packages) {
      const packageDir = path.join(groupDir, entry.name)
      for (const name of ['dist', 'tsconfig.tsbuildinfo']) {
        const candidate = path.join(packageDir, name)
        if (existsSync(candidate)) targets.push(candidate)
      }
    }
  }
  const rootBuildInfo = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.tsbuildinfo'))
    .sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of rootBuildInfo) targets.push(path.join(root, entry.name))
  return targets
}

/** Repository-relative, forward-slash path for stable log output on Windows. */
export function displayPath(root: string, target: string): string {
  return path.relative(root, target).split(path.sep).join('/')
}

export function runBuildClean(options: BuildCleanOptions = {}): BuildCleanResult {
  const root = options.root ?? ROOT
  const dryRun = options.dryRun ?? false
  const log = options.log ?? ((line: string) => console.log(line))
  const targets = collectTargets(root)
  if (targets.length === 0) {
    log('build:clean: no build output to clean.')
    return { targets, removed: [] }
  }
  for (const target of targets) {
    log(`build:clean: ${dryRun ? 'would remove' : 'removing'} ${displayPath(root, target)}`)
  }
  if (!dryRun) {
    for (const target of targets) {
      rmSync(target, { recursive: true, force: true })
    }
  }
  log(
    dryRun
      ? `build:clean: dry run; ${targets.length} target(s) would be removed, nothing changed.`
      : `build:clean: removed ${targets.length} target(s).`,
  )
  return { targets, removed: dryRun ? [] : targets }
}

export function main(argv: readonly string[] = process.argv.slice(2), root: string = ROOT): number {
  const parsed = parseArgs(argv)
  if (parsed.kind === 'help') {
    console.log(USAGE)
    return 0
  }
  if (parsed.kind === 'error') {
    console.error(`${parsed.message}\n\n${USAGE}`)
    return 2
  }
  try {
    runBuildClean({ root, dryRun: parsed.dryRun })
    return 0
  } catch (error) {
    console.error(`build:clean: failed: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

const isEntrypoint = isMainModule(import.meta.url)
if (isEntrypoint) {
  process.exitCode = main()
}
