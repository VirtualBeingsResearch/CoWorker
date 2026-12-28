import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { collectTargets, main, runBuildClean } from '../build-clean.js'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function write(root: string, relativePath: string, content = 'x'): void {
  const full = path.join(root, relativePath)
  mkdirSync(path.dirname(full), { recursive: true })
  writeFileSync(full, content, 'utf8')
}

function relativeTargets(root: string, targets: readonly string[]): string[] {
  return targets.map((target) => path.relative(root, target).split(path.sep).join('/'))
}

/** A temp repo with build outputs, protected directories and unrelated files. */
function fixture(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-build-clean-'))
  tempDirs.push(root)

  write(root, 'packages/alpha/dist/index.js')
  write(root, 'packages/alpha/dist/nested/chunk.js')
  write(root, 'packages/alpha/tsconfig.tsbuildinfo')
  write(root, 'packages/beta/dist/index.js')
  write(root, 'packages/beta/tsconfig.tsbuildinfo')
  write(root, 'packages/dsh-plugin/dist/index.js')
  write(root, 'packages/dsh-plugin/tsconfig.tsbuildinfo')
  write(root, 'packages/server/dist/cli.js')
  write(root, 'packages/server/tsconfig.tsbuildinfo')
  write(root, 'plugins/x/dist/index.js')
  write(root, 'plugins/x/tsconfig.tsbuildinfo')
  write(root, 'tsconfig.tsbuildinfo')
  write(root, 'build-root.tsbuildinfo')

  // Protected: never targets, even when they contain build-like names.
  write(root, 'packages/dsh-plugin/.artifacts/coworker-im-0.6.0-abcdef12-win32-x64.tgz', 'tgz')
  write(root, 'packages/server/public/index.html', '<html></html>')
  write(root, 'packages/server/public/tsconfig.tsbuildinfo', 'public')
  write(root, 'data/runtime.json', '{}')
  write(root, 'outbox/pending.json', '[]')
  write(root, 'node_modules/dep/index.js', 'module.exports = 1')
  write(root, 'packages/node_modules/dep/dist/index.js', 'keep')
  write(root, 'packages/.cache/dist/keep.js', 'keep')

  // Unrelated files that look similar but are not build outputs.
  write(root, 'packages/alpha/package.json', '{}')
  write(root, 'packages/alpha/src/index.ts', 'export {}')
  write(root, 'packages/alpha/dist.bak/keep.js', 'keep')
  write(root, 'packages/alpha/other-dist/keep.js', 'keep')
  write(root, 'keep.tsbuildinfo.bak', 'keep')
  write(root, 'README.md', 'keep')

  return root
}

const protectedPaths = [
  'packages/dsh-plugin/.artifacts/coworker-im-0.6.0-abcdef12-win32-x64.tgz',
  'packages/server/public/index.html',
  'packages/server/public/tsconfig.tsbuildinfo',
  'data/runtime.json',
  'outbox/pending.json',
  'node_modules/dep/index.js',
  'packages/node_modules/dep/dist/index.js',
  'packages/.cache/dist/keep.js',
  'packages/alpha/package.json',
  'packages/alpha/src/index.ts',
  'packages/alpha/dist.bak/keep.js',
  'packages/alpha/other-dist/keep.js',
  'keep.tsbuildinfo.bak',
  'README.md',
]

describe('scripts/build-clean.ts', () => {
  it('collects only packages/*/dist, packages/*/tsconfig.tsbuildinfo and root *.tsbuildinfo', () => {
    const root = fixture()

    expect(relativeTargets(root, collectTargets(root))).toEqual([
      'packages/alpha/dist',
      'packages/alpha/tsconfig.tsbuildinfo',
      'packages/beta/dist',
      'packages/beta/tsconfig.tsbuildinfo',
      'packages/dsh-plugin/dist',
      'packages/dsh-plugin/tsconfig.tsbuildinfo',
      'packages/server/dist',
      'packages/server/tsconfig.tsbuildinfo',
      'plugins/x/dist',
      'plugins/x/tsconfig.tsbuildinfo',
      'build-root.tsbuildinfo',
      'tsconfig.tsbuildinfo',
    ])
  })

  it('--dry-run reports planned removals and changes nothing', () => {
    const root = fixture()
    const lines: string[] = []
    const result = runBuildClean({ root, dryRun: true, log: (line) => lines.push(line) })

    expect(relativeTargets(root, result.targets)).toEqual(
      relativeTargets(root, collectTargets(root)),
    )
    expect(result.removed).toEqual([])
    expect(result.targets.filter((target) => !existsSync(target))).toEqual([])

    const planned = lines.filter((line) => line.includes('would remove'))
    expect(planned).toHaveLength(result.targets.length)
    const output = lines.join('\n')
    expect(output).toContain('would remove packages/alpha/dist')
    expect(output).toContain('would remove tsconfig.tsbuildinfo')
    expect(output).toContain('dry run')
    expect(output).not.toContain('removing')
  })

  it('removes build output and never touches protected or unrelated paths', () => {
    const root = fixture()
    const result = runBuildClean({ root, log: () => {} })

    expect(result.targets.length).toBeGreaterThan(0)
    expect(result.removed).toEqual(result.targets)
    expect(collectTargets(root)).toEqual([])
    expect(
      result.targets.filter((target) => existsSync(target)),
      'every collected target should be gone',
    ).toEqual([])

    const missing = protectedPaths.filter(
      (relativePath) => !existsSync(path.join(root, relativePath)),
    )
    expect(missing).toEqual([])
    expect(readFileSync(path.join(root, 'packages/server/public/index.html'), 'utf8')).toBe(
      '<html></html>',
    )
  })

  it('is a no-op on an empty tree or a missing root', () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-build-clean-empty-'))
    tempDirs.push(root)
    const lines: string[] = []

    expect(collectTargets(root)).toEqual([])
    expect(collectTargets(path.join(root, 'does-not-exist'))).toEqual([])
    expect(runBuildClean({ root, log: (line) => lines.push(line) })).toEqual({
      targets: [],
      removed: [],
    })
    expect(lines.join('\n')).toContain('no build output')
  })

  it('supports --help, --dry-run and rejects unknown arguments with exit code 2', () => {
    const root = fixture()
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(main(['--help'], root)).toBe(0)
      expect(logSpy.mock.calls.flat().join('\n')).toContain('Usage: pnpm run build:clean')

      expect(main(['--dry-run'], root)).toBe(0)
      expect(logSpy.mock.calls.flat().join('\n')).toContain('would remove packages/alpha/dist')
      expect(existsSync(path.join(root, 'packages/alpha/dist'))).toBe(true)

      expect(main(['--bogus'], root)).toBe(2)
      expect(errorSpy.mock.calls.flat().join('\n')).toContain('Unknown argument: --bogus')
      expect(existsSync(path.join(root, 'packages/alpha/dist'))).toBe(true)

      expect(main([], root)).toBe(0)
      expect(existsSync(path.join(root, 'packages/alpha/dist'))).toBe(false)
      expect(existsSync(path.join(root, 'tsconfig.tsbuildinfo'))).toBe(false)
      expect(existsSync(path.join(root, 'packages/dsh-plugin/.artifacts'))).toBe(true)
    } finally {
      logSpy.mockRestore()
      errorSpy.mockRestore()
    }
  })
})
