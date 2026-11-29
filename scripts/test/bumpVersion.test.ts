import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  bumpVersion,
  changelogRange,
  finalizeChangelogSection,
  normalizeChangelogSubject,
  updateCargoLock,
  updateUvLock,
  upsertChangelogSection,
} from '../bump_version.js'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeTmpDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-bump-test-'))
  tempDirs.push(dir)
  return dir
}

describe('scripts/bump_version.ts', () => {
  it('matches new and legacy release tags in changelogRange', () => {
    const calls: string[][] = []
    const range = changelogRange('/fake-root', (root, args) => {
      expect(root).toBe('/fake-root')
      calls.push(args)
      return 'v0.3.1'
    })
    expect(range).toBe('v0.3.1..HEAD')
    expect(calls).toEqual([
      [
        'describe',
        '--tags',
        '--match',
        'v[0-9]*',
        '--match',
        'coworker-desktop-v[0-9]*',
        '--abbrev=0',
      ],
    ])
  })

  it('updates uv.lock coworker stanza when present and skips cleanly when package=false', () => {
    const dir = makeTmpDir()
    const uvWithPkg = path.join(dir, 'uv.lock')
    writeFileSync(
      uvWithPkg,
      '[[package]]\nname = "coworker"\nversion = "0.2.0"\n\n[[package]]\nname = "dep"\nversion = "1.0.0"\n',
      'utf8',
    )
    updateUvLock(uvWithPkg, '0.2.1')
    expect(readFileSync(uvWithPkg, 'utf8')).toBe(
      '[[package]]\nname = "coworker"\nversion = "0.2.1"\n\n[[package]]\nname = "dep"\nversion = "1.0.0"\n',
    )

    const uvPkgFalse = path.join(dir, 'uv-min.lock')
    const minContent = '[[package]]\nname = "chromadb"\nversion = "0.6.0"\n'
    writeFileSync(uvPkgFalse, minContent, 'utf8')
    updateUvLock(uvPkgFalse, '0.2.2')
    expect(readFileSync(uvPkgFalse, 'utf8')).toBe(minContent)
  })

  it('updates Cargo.lock workspace packages only', () => {
    const dir = makeTmpDir()
    const cargoLock = path.join(dir, 'Cargo.lock')
    writeFileSync(
      cargoLock,
      '[[package]]\nname = "coworker-desktop-app"\nversion = "0.2.0"\n\n[[package]]\nname = "dependency"\nversion = "0.2.0"\n\n[[package]]\nname = "coworker-desktop-core"\nversion = "0.2.0"\n',
      'utf8',
    )
    updateCargoLock(cargoLock, '0.2.1')
    expect(readFileSync(cargoLock, 'utf8')).toBe(
      '[[package]]\nname = "coworker-desktop-app"\nversion = "0.2.1"\n\n[[package]]\nname = "dependency"\nversion = "0.2.0"\n\n[[package]]\nname = "coworker-desktop-core"\nversion = "0.2.1"\n',
    )
  })

  it('upserts and finalizes CHANGELOG sections cleanly', () => {
    expect(
      upsertChangelogSection(
        '# Changelog\n\n## 0.1.0 - Unreleased\n\n- Initial release.\n',
        '0.2.0',
        '- feat: add bridge',
      ),
    ).toBe(
      '# Changelog\n\n## 0.2.0 - Unreleased\n\n- feat: add bridge\n\n## 0.1.0 - Unreleased\n\n- Initial release.\n',
    )

    expect(
      upsertChangelogSection(
        '# Changelog\n\n## 0.2.0 - Unreleased\n\n- TODO\n\n## 0.1.0 - Unreleased\n\n- Initial release.\n',
        '0.2.0',
        '- fix: repair updater',
      ),
    ).toBe(
      '# Changelog\n\n## 0.2.0 - Unreleased\n\n- fix: repair updater\n\n## 0.1.0 - Unreleased\n\n- Initial release.\n',
    )

    const manual = '# Changelog\n\n## 0.2.0 - Unreleased\n\n- 手写发布说明\n'
    expect(upsertChangelogSection(manual, '0.2.0', '- feat: add bridge')).toBe(manual)

    expect(
      upsertChangelogSection(
        '# Changelog\n\n## Unreleased\n\n- 手写发布说明\n\n## 0.1.0 - 2026-01-01\n\n- Initial release.\n',
        '0.2.0',
        '- feat: generated',
      ),
    ).toBe(
      '# Changelog\n\n## Unreleased\n\n## 0.2.0 - Unreleased\n\n- 手写发布说明\n\n## 0.1.0 - 2026-01-01\n\n- Initial release.\n',
    )

    expect(
      upsertChangelogSection(
        '# Changelog\n\n## Unreleased\n\n## 0.1.0 - 2026-01-01\n\n- Initial.\n',
        '0.2.0',
        '- feat: generated',
      ),
    ).toBe(
      '# Changelog\n\n## Unreleased\n\n## 0.2.0 - Unreleased\n\n- feat: generated\n\n## 0.1.0 - 2026-01-01\n\n- Initial.\n',
    )

    expect(
      finalizeChangelogSection(
        '# Changelog\n\n## Unreleased\n\n## 0.2.0 - Unreleased\n\n- Fixed.\n',
        '0.2.0',
        '2026-07-23',
      ),
    ).toBe('# Changelog\n\n## Unreleased\n\n## 0.2.0 - 2026-07-23\n\n- Fixed.\n')

    const already = '# Changelog\n\n## 0.2.0 - 2026-07-23\n\n- Fixed.\n'
    expect(finalizeChangelogSection(already, '0.2.0', '2026-07-23')).toBe(already)
  })

  it('normalizes commit subjects and filters release noise', () => {
    expect(
      normalizeChangelogSubject(
        'Pull request #91: optimize(subconscious): 优化审计，针对长期任务优化',
      ),
    ).toBe('optimize(subconscious): 优化审计，针对长期任务优化')
    expect(normalizeChangelogSubject('chore(release): bump version to 0.2.0')).toBeNull()
    expect(normalizeChangelogSubject('Merge pull request #12 from foo/bar')).toBeNull()
    expect(normalizeChangelogSubject('world_model: update morning progress')).toBe(
      'world_model: update morning progress',
    )
    expect(normalizeChangelogSubject('fix(testing): add local discipline')).toBe(
      'fix(testing): add local discipline',
    )
  })

  it('bumps all workspace manifests in a synthetic repo tree', () => {
    const dir = makeTmpDir()
    writeFileSync(path.join(dir, 'VERSION'), '0.4.9\n', 'utf8')
    writeFileSync(path.join(dir, 'package.json'), '{"name":"root","version":"0.4.9"}\n', 'utf8')
    mkdirSync(path.join(dir, 'packages', 'core'), { recursive: true })
    writeFileSync(
      path.join(dir, 'packages', 'core', 'package.json'),
      '{"name":"@coworker/core","version":"0.4.9"}\n',
      'utf8',
    )
    writeFileSync(
      path.join(dir, 'pyproject.toml'),
      '[project]\nname = "coworker"\nversion = "0.4.9"\n',
      'utf8',
    )
    writeFileSync(path.join(dir, 'Cargo.toml'), '[workspace.package]\nversion = "0.4.9"\n', 'utf8')
    writeFileSync(
      path.join(dir, 'Cargo.lock'),
      '[[package]]\nname = "coworker-desktop-app"\nversion = "0.4.9"\n\n[[package]]\nname = "coworker-desktop-core"\nversion = "0.4.9"\n',
      'utf8',
    )
    mkdirSync(path.join(dir, 'apps/coworker-desktop/desktop/src-tauri'), { recursive: true })
    writeFileSync(
      path.join(dir, 'apps/coworker-desktop/desktop/src-tauri/tauri.conf.json'),
      '{"version": "0.4.9"}\n',
      'utf8',
    )
    writeFileSync(
      path.join(dir, 'apps/coworker-desktop/desktop/package.json'),
      '{"version":"0.4.9"}\n',
      'utf8',
    )
    writeFileSync(
      path.join(dir, 'apps/coworker-desktop/desktop/package-lock.json'),
      '{"version":"0.4.9","packages":{"":{"version":"0.4.9"}}}\n',
      'utf8',
    )
    mkdirSync(path.join(dir, 'web'), { recursive: true })
    writeFileSync(path.join(dir, 'web/package.json'), '{"version":"0.4.9"}\n', 'utf8')
    writeFileSync(
      path.join(dir, 'web/package-lock.json'),
      '{"version":"0.4.9","packages":{"":{"version":"0.4.9"}}}\n',
      'utf8',
    )
    writeFileSync(path.join(dir, 'CHANGELOG.md'), '# Changelog\n\n## Unreleased\n\n', 'utf8')

    bumpVersion('0.5.0', dir, { gitOutput: () => 'feat(ts): full parity' })

    expect(readFileSync(path.join(dir, 'VERSION'), 'utf8')).toBe('0.5.0\n')
    expect(
      JSON.parse(readFileSync(path.join(dir, 'packages/core/package.json'), 'utf8')).version,
    ).toBe('0.5.0')
    expect(readFileSync(path.join(dir, 'CHANGELOG.md'), 'utf8')).toContain('## 0.5.0 - Unreleased')
    expect(readFileSync(path.join(dir, 'CHANGELOG.md'), 'utf8')).toContain(
      '- feat(ts): full parity',
    )
  })
})
