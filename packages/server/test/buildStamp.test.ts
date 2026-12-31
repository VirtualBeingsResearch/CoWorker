import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BUILD_STAMP_FILENAME,
  BUILD_STAMP_VERSION,
  buildStampPath,
  computeBuildHash,
  listBuildInputs,
  readBuildStamp,
  resolveRunningBuild,
  writeBuildStamp,
} from '../src/buildStamp.js'

const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.()
})

/** A throwaway workspace with the layout `pnpm run build` reads. */
function makeWorkspace(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-build-stamp-'))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const write = (rel: string, content: string) => {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    writeFileSync(path.join(root, rel), content, 'utf8')
  }
  write('package.json', '{"name":"@coworker/workspace"}\n')
  write('pnpm-lock.yaml', 'lockfileVersion: 9\n')
  write('pnpm-workspace.yaml', "packages: ['packages/*']\n")
  write('tsconfig.base.json', '{"compilerOptions":{"strict":true}}\n')
  write('packages/contracts/package.json', '{"name":"@coworker/contracts"}\n')
  write('packages/contracts/tsconfig.json', '{"extends":"../../tsconfig.base.json"}\n')
  write('packages/contracts/src/index.ts', 'export const version = 1\n')
  write('packages/i18n/package.json', '{"name":"@coworker/i18n"}\n')
  write('packages/i18n/catalogs/en/common.toml', 'hello = "Hello"\n')
  write('packages/i18n/catalogs/zh-CN/common.toml', 'hello = "你好"\n')
  write('packages/i18n/scripts/bundle-catalogs.mjs', 'console.log("bundle")\n')
  write('packages/server/package.json', '{"name":"@coworker/server"}\n')
  write('packages/server/tsconfig.json', '{"extends":"../../tsconfig.base.json"}\n')
  write('packages/server/src/cli.ts', 'console.log("cli")\n')
  write('packages/server/src/other.ts', 'export const other = 1\n')
  write('plugins/tool-browser/package.json', '{"name":"@coworker/plugin-tool-browser"}\n')
  write('plugins/tool-browser/src/index.ts', 'export const tool = "browser"\n')
  write('plugins/tool-browser/locales/en.json', '{"title":"Browser"}\n')
  write('plugins/tool-browser/locales/zh-CN.json', '{"title":"浏览器"}\n')
  // None of these feed `pnpm run build`.
  write('packages/server/test/cli.test.ts', 'it("does nothing", () => {})\n')
  write('packages/server/public/index.html', '<html></html>\n')
  write('packages/server/dist/cli.js', 'console.log("compiled")\n')
  write('docs/guide.md', '# Guide\n')
  write('apps/web/src/main.ts', 'console.log("web")\n')
  return root
}

const BUILD_INPUTS = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.base.json',
  'packages/contracts/package.json',
  'packages/contracts/src/index.ts',
  'packages/contracts/tsconfig.json',
  'packages/i18n/catalogs/en/common.toml',
  'packages/i18n/catalogs/zh-CN/common.toml',
  'packages/i18n/package.json',
  'packages/i18n/scripts/bundle-catalogs.mjs',
  'packages/server/package.json',
  'packages/server/src/cli.ts',
  'packages/server/src/other.ts',
  'packages/server/tsconfig.json',
  'plugins/tool-browser/locales/en.json',
  'plugins/tool-browser/locales/zh-CN.json',
  'plugins/tool-browser/package.json',
  'plugins/tool-browser/src/index.ts',
]

const BUILT_AT = '2026-01-01T00:00:00.000Z'

function compiledEntry(root: string): string {
  return path.join(root, 'packages', 'server', 'dist', 'cli.js')
}

describe('build stamp', () => {
  it('fingerprints exactly the inputs of pnpm run build', () => {
    const root = makeWorkspace()
    expect(listBuildInputs(root)).toEqual([...BUILD_INPUTS].sort())
  })

  it('includes tool plugin packages and locales in the build inputs', () => {
    const root = makeWorkspace()
    const inputs = listBuildInputs(root)
    expect(inputs).toContain('plugins/tool-browser/package.json')
    expect(inputs).toContain('plugins/tool-browser/src/index.ts')
    expect(inputs).toContain('plugins/tool-browser/locales/en.json')
    expect(inputs).toContain('plugins/tool-browser/locales/zh-CN.json')
  })

  it('changes with a build input and with nothing else', () => {
    const root = makeWorkspace()
    const edit = (rel: string, content: string) =>
      writeFileSync(path.join(root, rel), content, 'utf8')
    const before = computeBuildHash(root)
    expect(computeBuildHash(root)).toBe(before)

    for (const file of [
      'docs/guide.md',
      'apps/web/src/main.ts',
      'packages/server/public/index.html',
      'packages/server/test/cli.test.ts',
      'packages/server/dist/cli.js',
    ]) {
      edit(file, 'changed\n')
      expect(computeBuildHash(root), file).toBe(before)
    }

    let previous = before
    const changes: Array<[string, string]> = [
      ['packages/server/src/cli.ts', 'console.log("changed")\n'],
      ['plugins/tool-browser/src/index.ts', 'export const tool = "browser-v2"\n'],
      ['plugins/tool-browser/locales/zh-CN.json', '{"title":"浏览器工具"}\n'],
      ['packages/i18n/catalogs/en/common.toml', 'hello = "Hi"\n'],
      ['pnpm-lock.yaml', 'lockfileVersion: 9\n# changed\n'],
    ]
    for (const [file, content] of changes) {
      edit(file, content)
      const next = computeBuildHash(root)
      expect(next, file).not.toBe(previous)
      previous = next
    }
  })

  it('is read only when this runtime can interpret it', () => {
    const root = makeWorkspace()
    const distDir = path.dirname(compiledEntry(root))
    const hash = 'a'.repeat(64)

    expect(readBuildStamp(distDir)).toBeNull()

    writeBuildStamp(distDir, { v: BUILD_STAMP_VERSION, hash, commit: 'abc1234', builtAt: BUILT_AT })
    expect(readBuildStamp(distDir)).toEqual({
      v: BUILD_STAMP_VERSION,
      hash,
      commit: 'abc1234',
      builtAt: BUILT_AT,
    })

    // A build that could not resolve its commit still stamps; only the version and hash are required.
    writeFileSync(
      buildStampPath(distDir),
      JSON.stringify({ v: BUILD_STAMP_VERSION, hash, commit: 42 }),
      'utf8',
    )
    expect(readBuildStamp(distDir)?.commit).toBeNull()

    writeFileSync(
      buildStampPath(distDir),
      JSON.stringify({ v: BUILD_STAMP_VERSION + 1, hash, commit: 'abc1234' }),
      'utf8',
    )
    expect(readBuildStamp(distDir)).toBeNull()

    writeFileSync(buildStampPath(distDir), '{not json', 'utf8')
    expect(readBuildStamp(distDir)).toBeNull()
  })
})

describe('resolveRunningBuild', () => {
  it('reports source when the entry point is not compiled output', () => {
    const root = makeWorkspace()
    const entry = path.join(root, 'packages', 'server', 'src', 'cli.ts')
    expect(resolveRunningBuild(entry)).toEqual({ kind: 'source' })
  })

  it('reports unknown for compiled output without a stamp', () => {
    const root = makeWorkspace()
    expect(resolveRunningBuild(compiledEntry(root))).toEqual({ kind: 'unknown' })
  })

  it('tells a build that matches the workspace from one the workspace moved past', () => {
    const root = makeWorkspace()
    const entry = compiledEntry(root)
    const distDir = path.dirname(entry)
    const stamp = { v: BUILD_STAMP_VERSION, commit: 'abc1234', builtAt: BUILT_AT }
    writeBuildStamp(distDir, { ...stamp, hash: computeBuildHash(root) })

    expect(resolveRunningBuild(entry)).toEqual({
      kind: 'stamped',
      commit: 'abc1234',
      stale: false,
      builtAt: BUILT_AT,
    })

    // Pulled or edited after the build, without building again.
    writeFileSync(
      path.join(root, 'packages', 'server', 'src', 'cli.ts'),
      'console.log("pulled")\n',
      'utf8',
    )
    expect(resolveRunningBuild(entry)).toMatchObject({
      kind: 'stamped',
      commit: 'abc1234',
      stale: true,
    })

    // An image builds without `.git`; its stamp carries no commit but still matches.
    writeBuildStamp(distDir, { ...stamp, commit: null, hash: computeBuildHash(root) })
    expect(resolveRunningBuild(entry)).toEqual({
      kind: 'stamped',
      commit: null,
      stale: false,
      builtAt: BUILT_AT,
    })
  })

  it('does not call a build stale outside a workspace it can read', () => {
    const root = makeWorkspace()
    const entry = compiledEntry(root)
    writeBuildStamp(path.dirname(entry), {
      v: BUILD_STAMP_VERSION,
      hash: 'a'.repeat(64),
      commit: 'abc1234',
      builtAt: BUILT_AT,
    })
    rmSync(path.join(root, 'package.json'))

    expect(resolveRunningBuild(entry)).toEqual({ kind: 'unknown' })
  })

  it('lives next to the compiled entry point', () => {
    expect(path.basename(buildStampPath('anywhere'))).toBe(BUILD_STAMP_FILENAME)
  })
})

it('depends on Node built-ins only, so the build can import it before dist exists', () => {
  const source = readFileSync(
    fileURLToPath(new URL('../src/buildStamp.ts', import.meta.url)),
    'utf8',
  )
  const specifiers = [...source.matchAll(/from\s+'([^']+)'/g)].map((match) => match[1])

  expect(specifiers.length).toBeGreaterThan(0)
  for (const specifier of specifiers) {
    expect(specifier, specifier).toMatch(/^node:/)
  }
})
