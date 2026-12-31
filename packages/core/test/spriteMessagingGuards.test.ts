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

  it('enforces sprite allowlist and signature on host_allowlist channels even when getExternalDispatch is wired', async () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'sprite-guards-ext-'))
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }))
    const manifest = makeSpriteManifest({
      id: 'spr_a',
      name: 'Reviewer',
      authorized_participants: ['tg:default:100'],
    })
    const hostSent: Array<{ participant_id: string; message: string; actor?: string }> = []
    const busSent: Array<{ participant_id: string; message: string; actor?: string }> = []
    const listedActors: string[] = []
    const externalDispatch = {
      send: async (req: { participant_id: string; message: string; actor?: string }) => {
        busSent.push(req)
        return 'bus-sent'
      },
      spriteAuthorizationFor: (pid: string): 'channel_managed' | 'host_allowlist' | null =>
        pid.startsWith('peer:') ? 'channel_managed' : 'host_allowlist',
      listConnections: async (actor: string) => {
        listedActors.push(actor)
        return [
          {
            participant_id: 'peer:im_node12345678:main',
            channel: 'im',
            kind: 'peer',
            display_name: 'Peer (online)',
            compact_label: 'Peer (online)',
            active: true,
          },
          {
            participant_id: 'tg:default:100',
            channel: 'telegram',
            kind: 'telegram',
            active: true,
          },
          {
            participant_id: 'tg:default:999',
            channel: 'telegram',
            kind: 'telegram',
            active: true,
          },
        ]
      },
    }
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
          send: async (req) => {
            hostSent.push({
              participant_id: req.participant_id,
              message: req.message,
              actor: req.actor,
            })
            return 'host-sent'
          },
          supportsMessageExtra: () => false,
        },
      },
      dataDir,
      getExternalDispatch: () => externalDispatch,
    })

    // 1. Unauthorized host_allowlist recipient MUST be refused, never dispatched.
    await expect(
      adapter.send({ participant_id: 'tg:default:999', message: 'sneaky' }),
    ).rejects.toThrow()
    expect(busSent).toHaveLength(0)
    expect(hostSent).toHaveLength(0)

    // 2. Authorized host_allowlist recipient goes through deliverSpriteToExternal with signature.
    const tgReply = await adapter.send({ participant_id: 'tg:default:100', message: 'hi' })
    expect(tgReply).toBe('host-sent')
    expect(busSent).toHaveLength(0)
    expect(hostSent).toHaveLength(1)
    expect(hostSent[0]!.actor).toBe('sprite:spr_a')
    expect(hostSent[0]!.message).toContain('Reviewer')
    expect(hostSent[0]!.message).toContain('hi')

    // 3. channel_managed (IM) recipient passes straight through with sprite actor & no signature.
    const imReply = await adapter.send({
      participant_id: 'peer:im_node12345678:main',
      message: 'raw im text',
    })
    expect(imReply).toBe('bus-sent')
    expect(busSent).toHaveLength(1)
    expect(busSent[0]!).toMatchObject({
      participant_id: 'peer:im_node12345678:main',
      message: 'raw im text',
      actor: 'sprite:spr_a',
    })

    // 4. listConnections queries external with this sprite's actor, keeps channel_managed rows,
    //    and filters host_allowlist rows by authorized_participants.
    const connections = await adapter.listConnections()
    expect(listedActors).toEqual(['sprite:spr_a'])
    const ids = connections.map((c) => c.participant_id)
    expect(ids).toContain('peer:im_node12345678:main')
    expect(ids).toContain('tg:default:100')
    expect(ids).not.toContain('tg:default:999')
  })
})
