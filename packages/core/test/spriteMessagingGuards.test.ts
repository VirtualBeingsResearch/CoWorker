import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  createSpriteCommunicateAdapter,
  InboxWatcher,
  makeSpriteManifest,
  type SpriteManifest,
} from '../src/index.js'

describe('sprite communicate guards', () => {
  it('refuses a bubble address loudly instead of leaking it to external channels', async () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'sprite-guards-'))
    try {
      const manifest: SpriteManifest = makeSpriteManifest({ id: 'spr_a', name: 'Reviewer' })
      let externalCalled = false
      const adapter = createSpriteCommunicateAdapter({
        spriteId: 'spr_a',
        registry: {
          list: () => [manifest],
          getManifest: () => manifest,
          getRuntime: () => null,
        },
        host: {
          mainInbox: new InboxWatcher(),
          external: {
            send: async () => {
              externalCalled = true
              return 'external'
            },
            supportsMessageExtra: () => false,
          },
        },
        dataDir,
      })
      await expect(
        adapter.send({ participant_id: 'bubble:bbl_missing', message: 'hello?' }),
      ).rejects.toThrow('bubble:bbl_missing')
      expect(externalCalled).toBe(false)
    } finally {
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
