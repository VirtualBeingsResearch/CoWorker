import { describe, expect, it, vi } from 'vitest'
import { main as checkVersionMain, releaseTagVersion } from '../check_version.js'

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
