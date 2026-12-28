import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BUILD_STAMP_VERSION,
  buildStampPath,
  computeBuildHash,
  listBuildInputs,
  readBuildStamp,
  writeBuildStamp,
} from '../../packages/server/src/buildStamp.js'
import { begin, finish, main } from '../build-stamp.js'

const cleanups: Array<() => void> = []

afterEach(() => {
  vi.restoreAllMocks()
  while (cleanups.length > 0) cleanups.pop()?.()
})

/** A workspace after `tsc` ran: sources plus a compiled entry point. */
function makeBuiltWorkspace(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-build-stamp-script-'))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const write = (rel: string, content: string) => {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    writeFileSync(path.join(root, rel), content, 'utf8')
  }
  write('package.json', '{"name":"@coworker/workspace"}\n')
  write('packages/server/package.json', '{"name":"@coworker/server"}\n')
  write('packages/server/src/cli.ts', 'console.log("cli")\n')
  write('packages/server/dist/cli.js', 'console.log("compiled")\n')
  // A tool plugin package whose sources are build inputs too.
  write('plugins/tool-browser/package.json', '{"name":"@coworker/plugin-tool-browser"}\n')
  write('plugins/tool-browser/src/index.ts', 'export const tool = "browser"\n')
  return root
}

function distDir(root: string): string {
  return path.join(root, 'packages', 'server', 'dist')
}

describe('build-stamp script', () => {
  it('drops the previous stamp, so a build that never finishes has none', () => {
    const root = makeBuiltWorkspace()
    writeBuildStamp(distDir(root), {
      v: BUILD_STAMP_VERSION,
      hash: 'a'.repeat(64),
      commit: null,
      builtAt: '',
    })
    expect(existsSync(buildStampPath(distDir(root)))).toBe(true)

    expect(begin(root)).toBe(0)

    expect(existsSync(buildStampPath(distDir(root)))).toBe(false)
  })

  it('stamps a finished build with the fingerprint of its sources', () => {
    const root = makeBuiltWorkspace()

    expect(finish(root)).toBe(0)

    const stamp = readBuildStamp(distDir(root))
    expect(stamp).toMatchObject({
      v: BUILD_STAMP_VERSION,
      hash: computeBuildHash(root),
      // The temporary directory is not a Git checkout.
      commit: null,
    })
    expect(Number.isNaN(Date.parse(stamp?.builtAt ?? ''))).toBe(false)
    // Tool plugin packages are part of the fingerprinted sources.
    expect(listBuildInputs(root)).toContain('plugins/tool-browser/src/index.ts')
  })

  it('follows the sources when they change between two builds', () => {
    const root = makeBuiltWorkspace()
    finish(root)
    const first = readBuildStamp(distDir(root))?.hash

    writeFileSync(
      path.join(root, 'packages', 'server', 'src', 'cli.ts'),
      'console.log("changed")\n',
      'utf8',
    )
    begin(root)
    finish(root)

    const second = readBuildStamp(distDir(root))?.hash
    expect(second).toBe(computeBuildHash(root))
    expect(second).not.toBe(first)
  })

  it('refuses to stamp when there is no compiled entry point', () => {
    const root = makeBuiltWorkspace()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    rmSync(distDir(root), { recursive: true, force: true })

    expect(finish(root)).toBe(1)

    expect(existsSync(buildStampPath(distDir(root)))).toBe(false)
  })

  it('rejects an unknown command', () => {
    const root = makeBuiltWorkspace()
    vi.spyOn(console, 'error').mockImplementation(() => {})

    expect(main(['stmap'], root)).toBe(2)

    expect(existsSync(buildStampPath(distDir(root)))).toBe(false)
  })
})

describe.skipIf(spawnSync('git', ['--version']).status !== 0)(
  'build stamp in a Git checkout',
  () => {
    it('records the commit the build was made from', () => {
      const root = makeBuiltWorkspace()
      const git = (...args: string[]) => spawnSync('git', args, { cwd: root, encoding: 'utf8' })
      git('init', '--initial-branch=main')
      git('config', 'user.name', 'Build Stamp Test')
      git('config', 'user.email', 'build-stamp@example.com')
      git('add', '-A')
      git('commit', '-m', 'initial')
      const head = git('rev-parse', '--short', 'HEAD').stdout.trim()
      expect(head).not.toBe('')

      expect(finish(root)).toBe(0)

      expect(readBuildStamp(distDir(root))?.commit).toBe(head)
    })
  },
)
