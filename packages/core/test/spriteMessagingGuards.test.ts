import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BubbleStore,
  createSpriteCommunicateAdapter,
  InboxWatcher,
  makeSpriteManifest,
  type Bubble,
  type SpriteManifest,
} from '../src/index.js'

const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!()
})

function storeWithBubble(): { store: BubbleStore; bubble: Bubble } {
  const store = new BubbleStore({ maxConcurrent: 5 })
  const bubble = store.create({ goal: 'collect', forkedContext: [], maxCycles: 3 })
  if (typeof bubble === 'string') throw new Error(bubble)
  return { store, bubble }
}

function spriteAdapter(
  manifest: SpriteManifest,
  resolveBubble: (bubbleId: string) => { bubble: Bubble; own: boolean } | null,
) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'sprite-guards-'))
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }))
  let externalCalled = false
  const adapter = createSpriteCommunicateAdapter({
    spriteId: manifest.id,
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
    resolveBubble,
  })
  return { adapter, externalCalled: () => externalCalled }
}

describe('sprite communicate guards', () => {
  it('pins an instruction to its own bubble as the owning sprite', async () => {
    const { bubble } = storeWithBubble()
    const manifest = makeSpriteManifest({ id: 'spr_a', name: 'Reviewer' })
    const { adapter, externalCalled } = spriteAdapter(manifest, (id) =>
      id === bubble.id ? { bubble, own: true } : null,
    )
    const reply = await adapter.send({
      participant_id: `bubble:${bubble.id}`,
      message: 'check the queue again',
    })
    expect(reply).toContain(`bubble:${bubble.id}`)
    expect(externalCalled()).toBe(false)
    expect(bubble.inbox).toHaveLength(1)
    expect(bubble.inbox[0]).toMatchObject({
      kind: 'bubble_message',
      sender_id: 'sprite:spr_a',
      message: 'check the queue again',
      owner: true,
    })
  })

  it('delivers a peer message to a bubble of another runtime', async () => {
    const { bubble } = storeWithBubble()
    const manifest = makeSpriteManifest({ id: 'spr_b', name: 'Outsider' })
    const { adapter, externalCalled } = spriteAdapter(manifest, (id) =>
      id === bubble.id ? { bubble, own: false } : null,
    )
    // The bubble opened the conversation, so the sprite answers it wherever
    // it lives; a foreign bubble gets an ordinary peer message, not a pin.
    const reply = await adapter.send({
      participant_id: `bubble:${bubble.id}`,
      message: 'happy to help',
    })
    expect(reply).toContain(`bubble:${bubble.id}`)
    expect(externalCalled()).toBe(false)
    expect(bubble.inbox[0]).toMatchObject({
      sender_id: 'sprite:spr_b',
      message: 'happy to help',
      owner: false,
    })
  })

  it('fails loudly on an unresolvable bubble id instead of leaking it to external channels', async () => {
    const manifest = makeSpriteManifest({ id: 'spr_a', name: 'Reviewer' })
    const { adapter, externalCalled } = spriteAdapter(manifest, () => null)
    await expect(
      adapter.send({ participant_id: 'bubble:bbl_missing', message: 'hello?' }),
    ).rejects.toThrow('bbl_missing')
    expect(externalCalled()).toBe(false)
  })
})
