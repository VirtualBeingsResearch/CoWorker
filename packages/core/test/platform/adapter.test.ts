import { describe, expect, it, vi } from 'vitest'
import type { RoomView } from '@virtualbeings/im-proto/node'
import {
  AttentionControl,
  ImToolService,
  createMainCommunicateAdapter,
  createSpriteCommunicateAdapter,
  type ImRuntime,
  type PlatformRouter,
  type SpriteManifest,
} from '../../src/index.js'

const LOCAL = 'im_abcdefghij12'
const SPACE = 'spc_1'
const GROUP = 'room_1'
const view = (room_id: string, kind: 'space' | 'group'): RoomView =>
  ({
    room_id,
    host_node_id: LOCAL,
    actor: 'main',
    name: kind === 'space' ? 'Shared' : 'Frontend',
    kind,
    history_visible_from_seq: 1,
    announcement: null,
    read_receipts_enabled: false,
    allow_member_dm: true,
    members_visible: true,
    messages: [],
    visible_rooms: [],
  }) as unknown as RoomView

/** The IM network of one node, which remembers what it was asked and where it looked. */
function network() {
  const asked: Array<{ room_id: string; host_node_id: string; actor: string; action: string }> = []
  const posted: string[] = []
  const peeked: string[] = []
  const im = {
    identity: { node_id: LOCAL },
    actors: () => ['main'],
    settings: () => ({ wait_timeout_ms: 50 }),
    onEvent: () => () => {},
    peers: { list: async () => [] },
    rooms: {
      peek: (id: string, host: string, actor: string) => {
        peeked.push(`${id}@${host}`)
        return host === LOCAL && actor === 'main' && (id === SPACE || id === GROUP)
          ? view(id, id === SPACE ? 'space' : 'group')
          : undefined
      },
      roomUploadLimit: () => ({ max_bytes: 1024, max_files: 1 }),
      list: () => [view(SPACE, 'space'), view(GROUP, 'group')],
      action: async (op: {
        room_id: string
        host_node_id: string
        actor: string
        action: string
      }) => {
        asked.push({
          room_id: op.room_id,
          host_node_id: op.host_node_id,
          actor: op.actor,
          action: op.action,
        })
        return { status: 'accepted', action_id: 'act_1' }
      },
      post: async (op: { content: string }) => {
        posted.push(op.content)
        return { status: 'accepted' }
      },
    },
  } as unknown as ImRuntime
  return { im, asked, posted, peeked }
}

const channels = () => ({
  send: vi.fn(async () => 'sent by a channel'),
  supportsMessageExtra: () => false,
  listConnections: async () => [
    {
      participant_id: 'wecom:group:1',
      channel: 'wecom',
      kind: 'group',
      display_name: 'A group',
      active: true,
      last_sent_at: null,
      last_received_at: null,
    },
  ],
})

const platformOf = (): { router: PlatformRouter; send: ReturnType<typeof vi.fn> } => {
  const send = vi.fn(async () => 'answered by the platform')
  return {
    send,
    router: {
      where: 'local',
      send,
      listConnections: async () => [
        {
          participant_id: `space:${SPACE}`,
          channel: 'platform',
          kind: 'space',
          display_name: 'Shared (member · modules: doc, work)',
          active: true,
          last_sent_at: null,
          last_received_at: null,
        },
      ],
    } as unknown as PlatformRouter,
  }
}

const imTools = (im: ImRuntime) =>
  new ImToolService({ resolveContext: (actor) => (im.actors().includes(actor) ? { im } : null) })

const mainline = (im: ImRuntime, platform: PlatformRouter | null) =>
  createMainCommunicateAdapter({
    fallback: channels(),
    getRegistry: () => null,
    getIm: () => imTools(im),
    getPlatform: () => platform,
  })

describe('an object of the platform as an address of `communicate`', () => {
  it('is the platform’s to answer, as the request was made', async () => {
    const { im } = network()
    const { router, send } = platformOf()
    const request = {
      participant_id: 'obj:doc:spc_1:doc_1',
      message: '',
      extra: { action: 'doc.read', input: { since_version: 2 } },
    }
    expect(await mainline(im, router).send(request)).toBe('answered by the platform')
    expect(send).toHaveBeenCalledWith(request)
  })

  it('is nobody’s where this CoWorker has no platform, and goes where it always went', async () => {
    const { im } = network()
    const bus = channels()
    const main = createMainCommunicateAdapter({
      fallback: bus,
      getRegistry: () => null,
      getIm: () => imTools(im),
      getPlatform: () => null,
    })
    await main.send({ participant_id: 'obj:doc:spc_1:doc_1', message: 'hello' })
    expect(bus.send).toHaveBeenCalledTimes(1)
  })
})

describe('a Space, one address with two natures', () => {
  it('is the platform’s for what it keeps beside a Space, and the IM network’s for the Space’s governance', async () => {
    const { im, asked } = network()
    const { router, send } = platformOf()
    const main = mainline(im, router)

    // Read, searched, written to: the platform's.
    await main.send({ participant_id: `space:${SPACE}`, message: '' })
    await main.send({
      participant_id: `space:${SPACE}`,
      message: '',
      extra: { action: 'space.tree' },
    })
    await main.send({
      participant_id: `space:${SPACE}@${LOCAL}`,
      message: '',
      extra: { action: 'space.search', q: 'notes' },
    })
    expect(send).toHaveBeenCalledTimes(3)
    // The host an address carries on first contact is not part of it.
    expect(send.mock.calls[2]?.[0]).toMatchObject({ participant_id: `space:${SPACE}@${LOCAL}` })
    expect(asked).toEqual([])

    // Who is in it, its rooms, its Tags, who holds them: the IM network's, at the same address.
    const governance = [
      'space.info',
      'space.list_rooms',
      'space.members.list',
      'space.tag.list',
      'space.member.set_tags',
      'space.leave',
    ]
    for (const action of governance)
      await main.send({ participant_id: `space:${SPACE}`, message: '', extra: { action } })
    expect(send).toHaveBeenCalledTimes(3)
    expect(
      asked.map(({ room_id, host_node_id, action }) => [room_id, host_node_id, action]),
    ).toEqual(governance.map((action) => [SPACE, LOCAL, action]))
  })

  it('is the IM network’s alone where this CoWorker has no platform: a Space named without its host is one of this node', async () => {
    const { im, asked, posted, peeked } = network()
    const main = mainline(im, null)
    // Asked of, or written to, without an action: its summary, as ever. Nothing is said in it.
    for (const request of [
      { participant_id: `space:${SPACE}`, message: '' },
      { participant_id: `space:${SPACE}`, message: 'hello Space' },
    ]) {
      expect((await main.send(request)).length).toBeGreaterThan(0)
      expect(await main.send(request)).toContain('Shared')
    }
    expect(posted).toEqual([])
    expect(asked).toEqual([])
    // Each time, the Space was looked for on this node, though its address named no host.
    expect(peeked.length).toBeGreaterThan(0)
    for (const at of peeked) expect(at).toBe(`${SPACE}@${LOCAL}`)
  })
})

describe('what else `communicate` reaches', () => {
  it('is reached as before: the attention controller first of all, and the IM network for the rest of its addresses', async () => {
    const { im, posted } = network()
    const { router, send } = platformOf()
    const control = new AttentionControl({
      mailbox: undefined as never,
      router: undefined as never,
    })
    const handled = vi.spyOn(control, 'handle').mockResolvedValue('the tray')
    const main = createMainCommunicateAdapter({
      fallback: channels(),
      getRegistry: () => null,
      getAttentionControl: () => control,
      getIm: () => imTools(im),
      getPlatform: () => router,
    })
    expect(
      await main.send({
        participant_id: 'attention:control',
        message: '',
        extra: { action: 'list_unread' },
      }),
    ).toBe('the tray')
    expect(handled).toHaveBeenCalledWith(
      'main',
      expect.objectContaining({ participant_id: 'attention:control' }),
    )
    // A room is the IM network's, as ever: the message is said in it, to this node.
    await main.send({ participant_id: `room:${GROUP}`, message: 'hello room' })
    expect(posted).toEqual(['hello room'])
    expect(send).not.toHaveBeenCalled()
  })

  it('lists the platform’s Space beside the IM network’s own line for it, and every other connection', async () => {
    const { im } = network()
    const { router } = platformOf()
    const listed = await mainline(im, router).listConnections()
    expect(listed.map(({ participant_id, channel }) => [participant_id, channel])).toEqual([
      // The IM network names a Space with its host; the platform by the address that outlives one.
      [`space:${SPACE}@${LOCAL}`, 'im'],
      [`room:${GROUP}@${LOCAL}`, 'im'],
      [`space:${SPACE}`, 'platform'],
      ['wecom:group:1', 'wecom'],
    ])
  })

  it('is not reached by a sprite: a sprite has no platform of its own, and its address goes where any other does', async () => {
    const { send } = platformOf()
    const bus = channels()
    const sprite = createSpriteCommunicateAdapter({
      spriteId: 'helper',
      registry: { list: () => [], getManifest: () => null, getRuntime: () => null },
      getManifest: () =>
        ({
          id: 'helper',
          name: 'Helper',
          status: 'active',
          authorized_participants: ['*'],
        }) as unknown as SpriteManifest,
      // A sprite's bus is asked for its connections and answered at once.
      host: {
        mainInbox: { push: () => 'id' } as never,
        external: { ...bus, listConnections: () => [] },
      },
      dataDir: '.',
    })
    await sprite.send({
      participant_id: 'obj:doc:spc_1:doc_1',
      message: '',
      extra: { action: 'doc.read' },
    })
    expect(bus.send).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()
  })
})
