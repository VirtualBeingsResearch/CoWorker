import { describe, expect, it } from 'vitest'
import { memberProfile, rosterMembers, rosterNames } from '../src/client/rooms/memberProfile.js'
import type { ActorMember, RoomMessage, RoomView } from '../src/client/rooms/types.js'

function member(actor: string, node_id: string, role: ActorMember['role'] = 'member'): ActorMember {
  return {
    actor,
    node_id,
    role,
    member_id: `${actor}@${node_id}`,
    tag_ids: [`${actor}-${node_id}`],
    history_visible_from_seq: 4,
    last_read_seq: 99,
  }
}

const self = member('you', 'local')
const admin = member('owner', 'admin-host', 'owner')
const speaker = member('lin', 'sender')
const sameActor = member('lin', 'other')
const silent = member('silent', 'sender')
const post = {
  message_id: 'm',
  seq: 5,
  speaker_actor: 'lin',
  speaker_node_id: 'sender',
  speaker_name: 'Lin from chat',
} as RoomMessage

function room(overrides: Partial<RoomView> = {}): RoomView {
  return {
    kind: 'group',
    role: 'member',
    members_visible: false,
    history_visible_from_seq: 4,
    allow_member_dm: false,
    members: [self, admin, speaker, sameActor, silent],
    messages: [post],
    tags: [self, admin, speaker, sameActor, silent].map(({ tag_ids }) => ({
      tag_id: tag_ids[0],
      name: `tag:${tag_ids[0]}`,
      description: 'private details',
      color: '#ffffff',
    })),
    ...overrides,
  } as RoomView
}

const peer = { name: 'Paired node', nodeId: 'sender', actors: ['lin'] }
const fromMessage = { messageId: post.message_id }
const profile = (view: RoomView, peers = [peer]) =>
  memberProfile(view, fromMessage, self.member_id, peers)

describe('member profile projection', () => {
  it('separates the hidden roster from the speaker record of the clicked message', () => {
    const view = room()
    expect(rosterMembers(view, self.member_id)).toEqual([self, admin])
    expect(memberProfile(view, { memberId: speaker.member_id }, self.member_id, [])).toBeUndefined()
    expect(profile(view)).toEqual({
      name: 'Lin from chat',
      address: 'lin@sender',
      role: 'member',
      tags: [{ tag_id: 'lin-sender', name: 'tag:lin-sender' }],
      directRecipient: { nodeId: 'sender', actor: 'lin' },
    })
    expect(profile(room({ kind: 'channel' }))?.tags).toEqual(profile(view)?.tags)
    expect(rosterMembers(room({ role: 'admin' }), self.member_id)).toHaveLength(5)
  })

  it('shows only actual attribution when an authorized matching record is missing', () => {
    const retired = room({ members: [sameActor, silent] })
    expect(profile(retired)).toMatchObject({ address: 'lin@sender', role: undefined, tags: [] })
    expect(profile(room({ kind: 'voice' }))).toMatchObject({
      address: 'lin@sender',
      role: undefined,
      tags: [],
    })
    expect(profile(room({ messages: [] }))).toBeUndefined()
    expect(profile(room({ history_visible_from_seq: 6 }))).toBeUndefined()
  })

  it('requires an exact paired recipient and suppresses shortcuts to self', () => {
    expect(profile(room({ allow_member_dm: true }), [])?.directRecipient).toBeUndefined()
    expect(profile(room(), [{ ...peer, actors: ['silent'] }])?.directRecipient).toBeUndefined()
    expect(profile(room(), [{ ...peer, nodeId: 'other' }])?.directRecipient).toBeUndefined()
    expect(profile(room({ kind: 'voice' }))?.directRecipient).toEqual({
      nodeId: 'sender',
      actor: 'lin',
    })
    expect(
      memberProfile(room(), { memberId: self.member_id }, self.member_id, [
        { nodeId: 'local', name: 'This device', actors: ['you'] },
      ])?.directRecipient,
    ).toBeUndefined()
  })

  it('uses only visible nonblank message attribution for each exact roster actor', () => {
    const view = room({
      members_visible: true,
      messages: [
        { ...post, speaker_name: 'Old unavailable name', seq: 3 },
        { ...post, speaker_name: '   ', seq: 6 },
        { ...post, speaker_name: 'Other Lin', speaker_node_id: 'other', seq: 7 },
        post,
      ],
    })
    expect(rosterNames(view)).toEqual(
      new Map([
        ['lin@other', 'Other Lin'],
        ['lin@sender', 'Lin from chat'],
      ]),
    )
    expect(memberProfile(view, { memberId: speaker.member_id }, self.member_id, [])?.name).toBe(
      'Lin from chat',
    )
    expect(memberProfile(view, { memberId: silent.member_id }, self.member_id, [])?.name).toBe(
      'silent@sender',
    )
  })
})
