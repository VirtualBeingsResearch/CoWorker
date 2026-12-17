/**
 * The browser copy of the canonical URI parser must stay byte-identical to the
 * platform core implementation used by hosts and persistence.
 */
import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'

describe('the two canonical URI readers', () => {
  it('stay the same source', async () => {
    const [shared, core] = await Promise.all([
      readFile(new URL('../../ui/src/platform/canonicalUri.ts', import.meta.url), 'utf8'),
      readFile(new URL('../../platform-core/src/canonicalUri.ts', import.meta.url), 'utf8'),
    ])
    expect(shared).toBe(core)
  })
})
