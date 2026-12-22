import { describe, expect, it } from 'vitest'
import { coworkerVersion } from '../src/runtime/version.js'

describe('coworkerVersion', () => {
  it('resolves the release version from the nearest package manifest', () => {
    // The repo keeps every package manifest on the root version
    // (scripts/check_version.ts), so a run from sources must resolve a real
    // semver — the old hardcoded `Coworker/0.4.9` User-Agent cannot.
    expect(coworkerVersion()).toMatch(/^\d+\.\d+\.\d+/)
  })
})
