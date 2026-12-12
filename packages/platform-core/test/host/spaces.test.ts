/**
 * A Space on a host: `im-proto` makes it, the account that asked owns it,
 * the platform reads the very same record, and what is asked of the Space is
 * asked by `im-proto`'s own rules (TC-PERM-01, from the moment a Space
 * begins).
 */
import { describe, expect, it } from 'vitest'
import { RoomService } from '@virtualbeings/im-proto/node'
import { MemoryStorage } from '@virtualbeings/im-proto/storage-memory'
import { createImNodeIdentity } from '@virtualbeings/im-proto/wire'
import { actorOf, type AccountRecord } from '../../src/account.js'
import { AccountService, InMemoryAccountStore } from '../../src/auth/accounts.js'
import { isPlatformError } from '../../src/errors.js'
import {
  ImSpaceSource,
  createSpaceLifecycleHub,
  spaceSnapshotOf,
  type SpaceNaming,
  type SpaceSnapshot,
} from '../../src/permission/index.js'
import { LocalActors, nodeSpaces } from '../../src/host/actors.js'
import { SPACE_NAME_MAX_LENGTH, spaceGovernorOf, spaceOpenerOf } from '../../src/host/spaces.js'

const NICK = 'acc_01HZX0NCK0000000000000000'
const PEER = 'acc_01HZX0PEER0000000000000000'
const NOBODY = 'acc_01HZX0NOBD0000000000000000'
const ELSEWHERE = 'acc_01HZX0AWAY000000000000000'
const OTHER_NODE = 'im_0123456789ab'

const account = (account_id: string, home_platform_node_id: string): AccountRecord => ({
  account_id,
  handle: 'someone',
  home_domain: 'platform.test',
  home_platform_node_id,
  kind: 'human',
  display_name: 'Someone',
  avatar_url: null,
  status: 'active',
  merged_into_id: null,
  created_at: '2026-12-12T09:00:00.000Z',
  updated_at: '2026-12-12T09:00:00.000Z',
})

/**
 * A host that keeps two actors — an owner, and whoever it invites — the way a
 * host that opens accounts does.
 */
async function fixture() {
  const identity = await createImNodeIdentity({
    actors: [NICK, PEER],
    capabilities: { host: true, relay: false, participant: true },
  })
  const hub = createSpaceLifecycleHub()
  const rooms = new RoomService({
    identity,
    storage: new MemoryStorage(),
    lifecycle: hub.hooks,
    sendEvent: async () => ({ event_id: 'evt_unused', status: 'sent' }),
  })
  return {
    rooms,
    identity,
    opener: spaceOpenerOf({ rooms, node_id: identity.node_id }),
    governor: spaceGovernorOf({ rooms, node_id: identity.node_id }),
    source: new ImSpaceSource(() => rooms, hub),
    nick: actorOf(account(NICK, identity.node_id)),
    peer: actorOf(account(PEER, identity.node_id)),
    nobody: actorOf(account(NOBODY, identity.node_id)),
    elsewhere: actorOf(account(ELSEWHERE, OTHER_NODE)),
  }
}

/** What a refusal says — its code and its details — or that there was none. */
const refusal = async (run: () => Promise<unknown>) => {
  try {
    await run()
    return 'opened'
  } catch (error) {
    return isPlatformError(error) ? [error.code, error.details ?? {}] : 'not a platform error'
  }
}

const member = (space: SpaceSnapshot | undefined, actor: string) =>
  space?.members.find((who) => who.actor === actor)

describe('spaceOpenerOf', () => {
  it('makes the Space with im-proto, and the account that asked owns it', async () => {
    const { opener, nick, identity, rooms, source } = await fixture()
    const space = await opener.open(nick, { name: '  Core team  ' })
    const owner = `${NICK}@${identity.node_id}`
    expect(space).toMatchObject({
      name: 'Core team',
      host_node_id: identity.node_id,
      deleted: false,
      owner_member_id: owner,
      tags: [],
      members: [{ member_id: owner, actor: NICK, node_id: identity.node_id, role: 'owner' }],
      children: [],
    })
    expect(space.space_id).toEqual(expect.any(String))
    // The record is im-proto's, and the platform reads that one and keeps none of its own.
    expect(rooms.hostedRoom(space.space_id)?.kind).toBe('space')
    expect(await source.space(space.space_id)).toEqual(space)
  })

  it('leaves the Space governed by im-proto, where a change made there is read from here', async () => {
    const { opener, nick, identity, rooms, source } = await fixture()
    const space = await opener.open(nick, { name: 'Launch day' })
    expect((await rooms.listHosted()).map(({ room_id }) => room_id)).toEqual([space.space_id])
    await rooms.action(
      {
        room_id: space.space_id,
        host_node_id: identity.node_id,
        actor: NICK,
        action: 'space.tag.create',
        params: { tag_id: 'launch', name: 'Launch' },
      },
      750,
    )
    expect((await source.space(space.space_id))?.tags).toEqual([
      { tag_id: 'launch', name: 'Launch' },
    ])
  })

  it('keeps whether members may see one another', async () => {
    const { opener, nick, rooms } = await fixture()
    const hidden = await opener.open(nick, { name: 'Quiet', members_visible: false })
    expect(hidden.members_visible).toBe(false)
    expect(rooms.hostedRoom(hidden.space_id)?.members_visible).toBe(false)
  })

  it('is refused to an account that is not an actor of this host, and makes nothing', async () => {
    const { opener, nobody, rooms } = await fixture()
    expect(await refusal(() => opener.open(nobody, { name: 'Nope' }))).toEqual([
      'permission_denied',
      { action: 'open' },
    ])
    expect(await rooms.listHosted()).toEqual([])
  })

  it('is refused to an account whose platform is another host', async () => {
    const { opener, elsewhere, rooms } = await fixture()
    expect(await refusal(() => opener.open(elsewhere, { name: 'Nope' }))).toEqual([
      'host_capability_unavailable',
      { capability: 'open_space' },
    ])
    expect(await rooms.listHosted()).toEqual([])
  })

  it('is refused a name that is no name', async () => {
    const { opener, nick, rooms } = await fixture()
    for (const name of ['', '   ', 'x'.repeat(SPACE_NAME_MAX_LENGTH + 1)])
      expect(await refusal(() => opener.open(nick, { name }))).toEqual([
        'invalid_params',
        { name: 'not_a_space_name' },
      ])
    expect(await rooms.listHosted()).toEqual([])
  })

  it('makes every Space owned by the account a member is found by', async () => {
    const { opener, nick, identity, source } = await fixture()
    const first = await opener.open(nick, { name: 'One' })
    const second = await opener.open(nick, { name: 'Two' })
    expect(first.space_id).not.toBe(second.space_id)
    for (const space of [first, second])
      expect(member(await source.space(space.space_id), NICK)).toMatchObject({
        member_id: `${NICK}@${identity.node_id}`,
        role: 'owner',
      })
  })
})

describe('spaceGovernorOf', () => {
  /** A Space its owner opened, on a host that keeps a second account who is not in it. */
  async function team() {
    const made = await fixture()
    const space = await made.opener.open(made.nick, { name: 'Team' })
    return { ...made, spaceId: space.space_id }
  }

  it('carries out what im-proto allows the account, and says what it changed', async () => {
    const { governor, nick, spaceId, source } = await team()
    expect((await source.space(spaceId))?.members.map(({ actor, role }) => [actor, role])).toEqual([
      [NICK, 'owner'],
    ])
    const tagged = await governor.act(nick, spaceId, 'space.tag.create', {
      tag_id: 'core',
      name: '核心研发',
    })
    expect(tagged.result).toMatchObject({ status: 'accepted', result: { tag_id: 'core' } })
    expect(tagged.space.tags).toEqual([{ tag_id: 'core', name: '核心研发' }])
    // A write says which state it left the Space at.
    expect(tagged.changed_to).toBe(tagged.space.room_state_version)
    // A question changes nothing, and says so.
    const listed = await governor.act(nick, spaceId, 'space.tag.list', {})
    expect(listed.result).toMatchObject({ status: 'accepted', tags: [{ tag_id: 'core' }] })
    expect(listed.changed_to).toBeNull()
  })

  it('refuses, as the platform says it, what im-proto refuses — and im-proto refuses as data', async () => {
    const { governor, peer, spaceId } = await team()
    // Who is not in the Space may neither read its Tags nor make one: im-proto decides, and the platform only says it.
    for (const [action, params] of [
      ['space.tag.create', { name: 'x' }],
      ['space.tag.list', {}],
    ] as const)
      expect(await refusal(() => governor.act(peer, spaceId, action, params))).toEqual([
        'permission_denied',
        { action },
      ])
  })

  it('refuses an account that is not an actor of this host, and one whose platform is elsewhere', async () => {
    const { governor, nobody, elsewhere, spaceId } = await team()
    expect(await refusal(() => governor.act(nobody, spaceId, 'space.tag.list', {}))).toEqual([
      'permission_denied',
      { action: 'space.tag.list' },
    ])
    expect(await refusal(() => governor.act(elsewhere, spaceId, 'space.tag.list', {}))).toEqual([
      'host_capability_unavailable',
      { capability: 'govern_space' },
    ])
  })

  it('does not carry out what the platform has to carry out itself', async () => {
    const { governor, nick, spaceId, rooms } = await team()
    const before = rooms.hostedRoomVersion(spaceId)
    expect(await refusal(() => governor.act(nick, spaceId, 'space.migrate', {}))).toEqual([
      'host_capability_unavailable',
      { capability: 'space_migration' },
    ])
    expect(rooms.hostedRoomVersion(spaceId)).toBe(before)
  })

  it('says a parameter im-proto refused, in its own envelope', async () => {
    const { governor, nick, spaceId } = await team()
    expect(
      await refusal(() =>
        governor.act(nick, spaceId, 'space.tag.create', { tag_id: 'core', name: '' }),
      ),
    ).toEqual(['invalid_params', expect.any(Object)])
  })
})

describe('a node that had actors before it had accounts', () => {
  /**
   * A desktop that has always spoken as `default`: the account it makes for
   * the person at the device is that actor, and nobody else's is.
   */
  async function desktop() {
    const identity = await createImNodeIdentity({
      actors: ['default', PEER],
      capabilities: { host: true, relay: false, participant: true },
    })
    const lifecycle = createSpaceLifecycleHub()
    const rooms = new RoomService({
      identity,
      storage: new MemoryStorage(),
      lifecycle: lifecycle.hooks,
      sendEvent: async () => ({ event_id: 'evt_unused', status: 'sent' }),
    })
    // Who the person is, once the account is made — which is after this, as it is on the device.
    let sovereign: string | undefined
    const naming: SpaceNaming = {
      node_id: identity.node_id,
      accountOf: (actor) => (actor === 'default' ? sovereign : undefined),
      actorOf: (accountId) => (accountId === sovereign ? 'default' : accountId),
    }
    const accounts = new AccountService(new InMemoryAccountStore())
    const node = nodeSpaces({ rooms, node_id: identity.node_id, naming }, accounts, lifecycle)
    /** Opens the person's account, and says that `default` is them. */
    const person = async (): Promise<AccountRecord> => {
      const account = await accounts.localAccount({
        im_node_id: identity.node_id,
        handle: 'nick',
        display_name: 'Nick',
      })
      sovereign = account.account_id
      return account
    }
    return { identity, rooms, accounts, node, naming, person }
  }

  it('reads the Space with its accounts in it, and acts in im-proto with its actors', async () => {
    const { identity, rooms, node, person } = await desktop()
    const nick = await person()
    await node.refresh()
    // `im-proto` is told who may act by the name it has always known.
    expect(node.actors.list()).toEqual(['default'])
    const member = `${nick.account_id}@${identity.node_id}`
    const space = await node.openSpace(actorOf(nick), { name: 'Mine' })
    expect(space).toMatchObject({
      owner_member_id: member,
      members: [{ member_id: member, actor: nick.account_id, role: 'owner' }],
    })
    // The record is still `im-proto`'s, and says what it has always said.
    expect(rooms.hostedRoom(space.space_id)).toMatchObject({
      owner_member_id: `default@${identity.node_id}`,
      members: [{ member_id: `default@${identity.node_id}`, actor: 'default', role: 'owner' }],
    })
    // And the platform reads that record the same way everywhere.
    expect(await node.spaces.space(space.space_id)).toEqual(space)
    expect(await node.listSpaces()).toEqual([space])
    // What is asked of the Space is asked by that name too.
    const tagged = await node.governSpace(actorOf(nick), space.space_id, 'space.tag.create', {
      tag_id: 'core',
      name: 'Core',
    })
    expect(tagged.result).toMatchObject({ status: 'accepted' })
    expect(tagged.space.tags).toEqual([{ tag_id: 'core', name: 'Core' }])
    expect(rooms.hostedRoom(space.space_id)?.tags).toEqual([{ tag_id: 'core', name: 'Core' }])
    node.stop()
  })

  it('reads an actor of another node as nobody, however it is named', async () => {
    const { identity, rooms, node, person, naming } = await desktop()
    const nick = await person()
    const space = await node.openSpace(actorOf(nick), { name: 'Mine' })
    const record = rooms.hostedRoom(space.space_id)!
    const own = record.members[0]!
    // Another node is free to call one of its own actors `default`; it is not this one's account.
    const read = spaceSnapshotOf(
      {
        ...record,
        members: [
          ...record.members,
          {
            ...own,
            member_id: 'default@im_0123456789ab',
            node_id: 'im_0123456789ab',
            role: 'member',
          },
        ],
      },
      naming,
    )
    expect(read.members.map(({ member_id, actor }) => [member_id, actor])).toEqual([
      [`${nick.account_id}@${identity.node_id}`, nick.account_id],
      ['default@im_0123456789ab', 'default'],
    ])
    node.stop()
  })

  it('acts for an account opened a moment ago, before anything read the accounts again', async () => {
    const { node, person } = await desktop()
    const late = await person()
    // Nothing has read the accounts since it was opened.
    expect(node.actors.list()).toEqual([])
    // Whoever acts is read again first, so the account is an actor by then.
    const space = await node.openSpace(actorOf(late), { name: 'Late' })
    expect(space.space_id).toEqual(expect.any(String))
    expect(node.actors.list()).toEqual(['default'])
    node.stop()
  })

  it('preserves a custom actors.readWith reader supplied by the host', async () => {
    const { identity, rooms, accounts, naming, person } = await desktop()
    const nick = await person()
    const extra = await accounts.localAccount({
      im_node_id: identity.node_id,
      handle: 'extra',
      display_name: 'Extra',
    })
    const lifecycle = createSpaceLifecycleHub()
    const actors = new LocalActors()
    actors.readWith(async () =>
      (await accounts.listAccountIds(identity.node_id)).filter((id) => id !== nick.account_id),
    )
    const node = nodeSpaces({ rooms, node_id: identity.node_id, naming }, accounts, lifecycle, {
      actors,
    })
    await node.refresh()
    expect(actors.list()).toEqual([extra.account_id])
    node.stop()
  })
})
