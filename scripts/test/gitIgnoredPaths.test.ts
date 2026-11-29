import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { gitIgnored } from '../git-ignored-paths.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const ESLINT_CONFIG = path.join(ROOT, 'eslint.config.js')

const dirs: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true })
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `coworker-git-ignored-${prefix}-`))
  dirs.push(dir)
  return dir
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore' })
}

function write(root: string, rel: string, content: string): void {
  mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
  writeFileSync(path.join(root, rel), content, 'utf8')
}

describe('gitIgnored', () => {
  it('lists what Git ignores, down to the directory a tool ignores for itself', () => {
    const repo = tempDir('repo')
    git(repo, 'init', '--quiet')
    write(repo, '.gitignore', 'dist/\n')
    write(repo, 'dist/built.js', '')
    // uv writes this into every cache and environment directory it owns.
    write(repo, '.cache-uv/.gitignore', '*\n')
    write(repo, '.cache-uv/archive/wheel.js', '')
    write(repo, 'packages/core/src/new.ts', '')

    const ignored = gitIgnored(repo)

    expect(ignored).toContain('dist/**')
    expect(ignored).toContain('.cache-uv/**')
    expect(ignored.some((entry) => entry.includes('new.ts'))).toBe(false)
  })

  it('returns nothing outside a repository', () => {
    const tree = tempDir('tree')
    write(tree, '.gitignore', 'dist/\n')
    write(tree, 'dist/built.js', '')
    // Wherever the temporary directory lies, Git must not find a repository above it.
    vi.stubEnv('GIT_CEILING_DIRECTORIES', path.dirname(tree))

    expect(gitIgnored(tree)).toEqual([])
  })

  it("returns nothing when Git can't run", () => {
    const repo = tempDir('no-git')
    git(repo, 'init', '--quiet')
    write(repo, '.gitignore', 'dist/\n')
    write(repo, 'dist/built.js', '')
    const withoutGit = path.join(repo, 'bin')
    mkdirSync(withoutGit)
    vi.stubEnv('PATH', withoutGit)

    expect(gitIgnored(repo)).toEqual([])
  })

  it('is what the linter ignores, before its own list', () => {
    const config = readFileSync(ESLINT_CONFIG, 'utf8')

    expect(config).toContain('{ ignores: gitIgnored(root) },')
  })
})
