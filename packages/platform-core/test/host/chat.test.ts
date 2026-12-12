/**
 * The chats of a host that keeps rooms, told through the platform's `im`
 * module.
 *
 * `chatOf` stands between `im-proto`'s rooms and the platform. What was said
 * is read from the room as the account asking sees it; what an account says is
 * posted to it as the node names that account — and by nobody whose platform
 * is another node.
 */
import { describe, expect, it } from 'vitest'
import {
  RoomError,
  type RoomMessage,
  type RoomService,
  type RoomView,
} from '@virtualbeings/im-proto/node'
import type { ActorContext } from '../../src/account.js'
import type { AccountService } from '../../src/auth/accounts.js'
import { isPlatformError } from '../../src/errors.js'
import { chatOf } from '../../src/host/chat.js'
import type { ImHistoryPage } from '../../src/im/index.js'

const NODE = 'im_ABCDEFGH1234'
const ELSEWHERE = 'im_ZZZZZZZZ9999'
const ROOM = 'room_general'
const NICK = 'acc_nick'
const SPACE = 'space_1'

/** A room as `im-proto` keeps one, for a test: what was said in it, who is in it, and how it answers a post. */
interface Kept {
  messages: RoomMessage[]
  members: string[]
  /** What the room refuses a post with, when it throws. */
  refuses?: string
  /** What the room answers a post with, when it answers a refusal as data. */
  answer?: { status: 'pending' | 'rejected'; error_code?: string }
  /** Every post it was asked for. */
  posted: Record<string, unknown>[]
}

const said = (
  seq: number,
  by: { actor: string; node: string; name: string },
  content: string,
): RoomMessage => ({
  message_id: `m_${seq}`,
  client_msg_id: `c_${seq}`,
  seq,
  speaker_actor: by.actor,
  speaker_node_id: by.node,
  speaker_name: by.name,
  content,
  created_at: `2026-12-12T09:00:${String(seq % 60).padStart(2, '0')}.000Z`,
  mentions: [],
  mention_all: false,
  attachments: [],
  edit_version: 0,
  reactions: [],
})

const HUMAN = { actor: 'default', node: NODE, name: 'Nick' }

/** A node's room service with one room, answered as `im-proto` answers. */
const roomsOf = (kept: Kept): RoomService =>
  ({
    peek(roomId: string, host: string, actor: string): RoomView | undefined {
      // As `im-proto`: a room is shown to a member of it alone.
      if (roomId !== ROOM || host !== NODE || !kept.members.includes(actor)) return undefined
      return {
        room_id: roomId,
        host_node_id: host,
        latest_seq: kept.messages.at(-1)?.seq ?? 0,
        messages: structuredClone(kept.messages),
      } as RoomView
    },
    async post(input: Record<string, unknown>) {
      kept.posted.push(input)
      if (kept.refuses) throw new RoomError(kept.refuses)
      if (kept.answer) return { room_id: ROOM, ...kept.answer }
      const seq = (kept.messages.at(-1)?.seq ?? 0) + 1
      kept.messages.push(
        said(
          seq,
          {
            actor: String(input['speaker_actor']),
            node: NODE,
            name: String(input['speaker_name']),
          },
          String(input['content']),
        ),
      )
      return {
        status: 'accepted',
        message_id: `m_${seq}`,
        seq,
        accepted_at: '2026-12-12T09:05:00.000Z',
      }
    },
  }) as unknown as RoomService

/** The node names the person at the device `default`; every other account by its own id. */
const naming = {
  node_id: NODE,
  accountOf: (actor: string) => (actor === HUMAN.actor ? NICK : actor),
  actorOf: (accountId: string) => (accountId === NICK ? HUMAN.actor : accountId),
}

const nick: ActorContext = { account_id: NICK, home_platform_node_id: NODE, kind: 'human' }
const guest: ActorContext = {
  account_id: 'acc_guest',
  home_platform_node_id: ELSEWHERE,
  kind: 'human',
}
const agent: ActorContext = {
  account_id: 'acc_coworker',
  home_platform_node_id: NODE,
  kind: 'agent',
}

const chatOfKept = (kept: Kept) =>
  chatOf({
    rooms: () => roomsOf(kept),
    node_id: NODE,
    naming,
    accounts: {
      // Asked only for what a speaker is called.
      resolve: async (id: string) => ({ account_id: id, display_name: `Called ${id}` }),
    } as unknown as Pick<AccountService, 'resolve'>,
  })

const read = async (
  kept: Kept,
  actor: ActorContext,
  since_seq: number | null,
  limit = 200,
): Promise<ImHistoryPage> =>
  chatOfKept(kept).history!(SPACE, ROOM, { since_seq, limit, host_node_id: NODE }, actor)

const full = (count: number): Kept => ({
  messages: Array.from({ length: count }, (_, at) => said(at + 1, HUMAN, `Number ${at + 1}.`)),
  members: [HUMAN.actor, 'acc_coworker'],
  posted: [],
})

describe('the chats of a host that keeps rooms', () => {
  it('gives, asked of a chat from the start, the newest of what the room keeps, in the order it was said', async () => {
    const kept = full(250)
    const page = await read(kept, nick, null)
    expect(page.latest_seq).toBe(250)
    expect(page.messages.map(({ seq }) => seq)).toEqual(
      Array.from({ length: 200 }, (_, at) => at + 51),
    )
    expect(page.messages[0]).toMatchObject({
      message_id: 'm_51',
      text: 'Number 51.',
      actor_id: NICK,
      actor_name: 'Nick',
    })
    // Fewer than a page is the whole of it.
    expect((await read(full(3), nick, null)).messages).toHaveLength(3)
    // …and nothing is nothing.
    expect(await read(full(0), nick, null)).toEqual({ messages: [], latest_seq: 0 })
  })

  it('keeps no message that was taken back, and counts it still where the chat stands', async () => {
    const kept = full(3)
    kept.messages[2]!.recalled_at = '2026-12-12T10:00:00.000Z'
    const page = await read(kept, nick, null, 2)
    // The newest two are asked of; the newest of all was taken back, and takes no place among them.
    expect(page.latest_seq).toBe(3)
    expect(page.messages.map(({ seq }) => seq)).toEqual([1, 2])
    expect((await read(kept, nick, 2)).messages).toEqual([])
  })

  it('gives, asked of what came after a message, the first of it up to the limit', async () => {
    const kept = full(250)
    expect((await read(kept, nick, 245, 2)).messages.map(({ seq }) => seq)).toEqual([246, 247])
    expect((await read(kept, nick, 249)).messages.map(({ seq }) => seq)).toEqual([250])
    expect((await read(kept, nick, 250)).messages).toEqual([])
  })

  it('tells each speaker as an account of this host, or as the network names them', async () => {
    const kept: Kept = {
      messages: [
        said(1, HUMAN, 'Mine.'),
        // A speaker of another node is no account of this host.
        said(2, { actor: 'bob', node: ELSEWHERE, name: 'Bob' }, 'From elsewhere.'),
        // A speaker of this node that is an account, by its account.
        said(3, { actor: 'acc_coworker', node: NODE, name: 'CoWorker' }, 'By the CoWorker.'),
      ],
      members: [HUMAN.actor],
      posted: [],
    }
    const { messages } = await read(kept, nick, null)
    expect(messages.map(({ actor_id, actor_name }) => [actor_id, actor_name])).toEqual([
      [NICK, 'Nick'],
      [`bob@${ELSEWHERE}`, 'Bob'],
      ['acc_coworker', 'CoWorker'],
    ])
  })

  it('tells a speaker of this node as the account it is, on a host that names accounts by their own ids', async () => {
    const kept: Kept = {
      messages: [
        said(1, { actor: 'acc_coworker', node: NODE, name: 'CoWorker' }, 'By the CoWorker.'),
        said(2, { actor: 'bob', node: ELSEWHERE, name: 'Bob' }, 'From elsewhere.'),
      ],
      members: [NICK, 'acc_coworker'],
      posted: [],
    }
    const history = chatOf({ rooms: () => roomsOf(kept), node_id: NODE }).history!
    const { messages } = await history(
      SPACE,
      ROOM,
      { since_seq: null, limit: 200, host_node_id: NODE },
      agent,
    )
    // …so that whoever reads knows their own words from anybody else's.
    expect(messages.map(({ actor_id, actor_name }) => [actor_id, actor_name])).toEqual([
      ['acc_coworker', 'CoWorker'],
      [`bob@${ELSEWHERE}`, 'Bob'],
    ])
  })

  it('reads a chat as the account asking may see it: a room closed to them gives nothing', async () => {
    const kept = full(5)
    expect(await read(kept, guest, null)).toEqual({ messages: [], latest_seq: null })
  })

  it('says something as the node names the account, called as the account is called', async () => {
    const kept = full(2)
    const chat = chatOfKept(kept)
    const message = await chat.send!(SPACE, ROOM, nick, { host_node_id: NODE, text: 'Afternoon.' })
    expect(kept.posted).toEqual([
      {
        host_node_id: NODE,
        room_id: ROOM,
        speaker_actor: 'default',
        speaker_name: 'Called acc_nick',
        content: 'Afternoon.',
        extra: { auto_generated: false },
      },
    ])
    expect(message).toMatchObject({ seq: 3, text: 'Afternoon.', actor_id: NICK })
    // An agent of this node is declared as one.
    await chat.send!(SPACE, ROOM, agent, { host_node_id: NODE, text: 'On it.' })
    expect(kept.posted[1]).toMatchObject({
      speaker_actor: 'acc_coworker',
      extra: { auto_generated: true },
    })
  })

  it('is said by nobody whose platform is another node, and nothing reaches the room', async () => {
    const kept = full(2)
    const chat = chatOfKept(kept)
    const refused = await chat.send!(SPACE, ROOM, guest, {
      host_node_id: NODE,
      text: 'Let me in.',
    }).catch((error: unknown) => error)
    expect(isPlatformError(refused) && [refused.code, refused.details]).toEqual([
      'permission_denied',
      { action: 'im.send' },
    ])
    expect(kept.posted).toEqual([])
  })

  it('tells a room’s refusal in the platform’s own words', async () => {
    const cases: [Kept['refuses'] | Kept['answer'], string, unknown][] = [
      ['not_room_member', 'permission_denied', { action: 'im.send' }],
      ['forbidden', 'permission_denied', { action: 'im.send' }],
      ['unknown_local_actor', 'permission_denied', { action: 'im.send' }],
      ['host_disabled', 'host_capability_unavailable', { capability: 'im.send' }],
      ['room_deleted', 'not_found', undefined],
      ['space_not_chat', 'not_found', undefined],
      ['room_migrated', 'not_found', undefined],
      ['upstream_unreachable', 'upstream_unreachable', undefined],
      [{ status: 'pending' }, 'upstream_unreachable', undefined],
      [{ status: 'rejected', error_code: 'room_deleted' }, 'not_found', undefined],
      ['message_too_long', 'invalid_params', { text: 'message_too_long' }],
    ]
    for (const [how, code, details] of cases) {
      const kept = full(0)
      if (typeof how === 'string') kept.refuses = how
      else kept.answer = how
      const refused = await chatOfKept(kept).send!(SPACE, ROOM, nick, {
        host_node_id: NODE,
        text: 'Once.',
      }).catch((error: unknown) => error)
      expect(
        isPlatformError(refused) && [refused.code, refused.details],
        JSON.stringify(how),
      ).toEqual([code, details])
    }
  })

  it('answers a message the room took but does not show back, as the room said it took it', async () => {
    // A host that answered and then fell silent before the message was read back.
    const kept: Kept = {
      members: [HUMAN.actor],
      messages: [],
      posted: [],
    }
    const rooms = roomsOf(kept) as unknown as { post: () => Promise<Record<string, unknown>> }
    rooms.post = async () => ({
      status: 'accepted',
      message_id: 'm_9',
      seq: 9,
      accepted_at: '2026-12-12T09:09:00.000Z',
    })
    const message = await chatOf({
      rooms: () => rooms as unknown as RoomService,
      node_id: NODE,
      naming,
    }).send!(SPACE, ROOM, nick, { host_node_id: NODE, text: 'Into the void.' })
    expect(message).toEqual({
      seq: 9,
      at: '2026-12-12T09:09:00.000Z',
      actor_id: NICK,
      text: 'Into the void.',
      message_id: 'm_9',
    })
  })
})
