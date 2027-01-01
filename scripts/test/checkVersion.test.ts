import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { checkVersions, main as checkVersionMain, releaseTagVersion } from '../check_version.js'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function makeTree(webVersion: string): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-check-version-'))
  tempDirs.push(root)
  writeFileSync(path.join(root, 'VERSION'), '1.2.3\n', 'utf8')
  writeFileSync(path.join(root, 'package.json'), '{"version":"1.2.3"}\n', 'utf8')
  mkdirSync(path.join(root, 'apps', 'web'), { recursive: true })
  writeFileSync(
    path.join(root, 'apps', 'web', 'package.json'),
    `{"version":"${webVersion}"}\n`,
    'utf8',
  )
  return root
}

describe('scripts/check_version.ts', () => {
  it('accepts canonical vX.Y.Z and prerelease tags and rejects noncanonical tags', () => {
    expect(releaseTagVersion('tag', 'v0.3.2')).toBe('0.3.2')
    expect(releaseTagVersion('tag', 'v1.0.0-rc.1')).toBe('1.0.0-rc.1')
    expect(releaseTagVersion('branch', 'v0.3.2')).toBeNull()

    for (const bad of ['0.3.2', 'coworker-desktop-v0.3.2', 'v0.3', 'v0.3.2+build.1']) {
      expect(() => releaseTagVersion('tag', bad)).toThrow(/release tag must match/)
    }
  })

  it('passes against the live repository and ignores non-tag branch names', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(
        checkVersionMain({
          ...process.env,
          GITHUB_REF_TYPE: 'branch',
          GITHUB_REF_NAME: 'v99.99.99',
        }),
      ).toBe(0)

      expect(
        checkVersionMain({
          ...process.env,
          GITHUB_REF_TYPE: 'tag',
          GITHUB_REF_NAME: 'v99.99.99',
        }),
      ).toBe(1)
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('GITHUB_REF_NAME: expected'))
    } finally {
      logSpy.mockRestore()
      errSpy.mockRestore()
    }
  })
})

describe('scripts/check_version.ts workspace manifests', () => {
  it('checks apps/web/package.json without requiring a web npm lockfile', () => {
    const root = makeTree('1.2.3')
    expect(checkVersions({ root, env: {} })).toEqual({ ok: true, version: '1.2.3', errors: [] })

    writeFileSync(path.join(root, 'apps', 'web', 'package.json'), '{"version":"1.2.4"}\n', 'utf8')
    const result = checkVersions({ root, env: {} })
    expect(result.ok).toBe(false)
    expect(result.errors).toContain('apps/web/package.json: expected 1.2.3, got 1.2.4')
  })

  it('checks plugins/<slug>/package.json manifests under their group label', () => {
    const root = makeTree('1.2.3')
    const pluginManifest = path.join(root, 'plugins', 'tool-browser', 'package.json')
    mkdirSync(path.dirname(pluginManifest), { recursive: true })
    writeFileSync(pluginManifest, '{"version":"1.2.3"}\n', 'utf8')
    expect(checkVersions({ root, env: {} })).toEqual({ ok: true, version: '1.2.3', errors: [] })

    writeFileSync(pluginManifest, '{"version":"1.2.4"}\n', 'utf8')
    const result = checkVersions({ root, env: {} })
    expect(result.ok).toBe(false)
    expect(result.errors).toContain('plugins/tool-browser/package.json: expected 1.2.3, got 1.2.4')
  })

  it('checks plugins/<slug>/src/web/index.tsx manifest version literals', () => {
    const root = makeTree('1.2.3')
    const webEntry = path.join(root, 'plugins', 'service-host', 'src', 'web', 'index.tsx')
    mkdirSync(path.dirname(webEntry), { recursive: true })
    const source = (version: string) =>
      `const plugin = {\n  manifest: {\n    id: 'builtin:service-host',\n    version: '${version}',\n    apiVersion: 2,\n  },\n  apply() {},\n}\n`
    writeFileSync(webEntry, source('1.2.3'), 'utf8')
    expect(checkVersions({ root, env: {} })).toEqual({ ok: true, version: '1.2.3', errors: [] })

    writeFileSync(webEntry, source('1.2.4'), 'utf8')
    const result = checkVersions({ root, env: {} })
    expect(result.ok).toBe(false)
    expect(result.errors).toContain(
      'plugins/service-host/src/web/index.tsx: expected 1.2.3, got 1.2.4',
    )

    writeFileSync(webEntry, 'export default { manifest: { id: "builtin:service-host" } }\n', 'utf8')
    const missing = checkVersions({ root, env: {} })
    expect(missing.ok).toBe(false)
    expect(missing.errors).toContain(
      'plugins/service-host/src/web/index.tsx: missing manifest.version',
    )
  })

  it('ignores a leftover legacy web/package.json', () => {
    const root = makeTree('1.2.3')
    mkdirSync(path.join(root, 'web'), { recursive: true })
    writeFileSync(path.join(root, 'web', 'package.json'), '{"version":"9.9.9"}\n', 'utf8')

    expect(checkVersions({ root, env: {} }).ok).toBe(true)
  })
})
