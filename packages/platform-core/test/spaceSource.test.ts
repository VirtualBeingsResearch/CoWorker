import { describe, expect, it, vi } from 'vitest'
import { RoomService } from '@virtualbeings/im-proto/node'
import { MemoryStorage } from '@virtualbeings/im-proto/storage-memory'
import { createImNodeIdentity } from '@virtualbeings/im-proto/wire'
import {
  ImSpaceSource,
  createSpaceLifecycleHub,
  type SpaceSnapshot,
} from '../src/permission/index.js'

const ACTOR = 'default'
const SPACE = 'team'

/**
 * TC-PERM-01, storage side: the platform keeps no Space of its own. It reads
 * the one `im-proto` hosts, and a change made there at once shows up here.
 * The same checks run with the notifications wired and left out, because a
 * host may forget to wire them.
 */
async function fixture(wireNotifications: boolean) {
  const identity = await createImNodeIdentity({
    actors: [ACTOR],
    capabilities: { host: true, relay: false, participant: true },
  })
  const hub = createSpaceLifecycleHub()
  const rooms = new RoomService({
    identity,
    storage: new MemoryStorage(),
    ...(wireNotifications ? { lifecycle: hub.hooks } : {}),
    sendEvent: async () => ({ event_id: 'evt_unused', status: 'sent' }),
  })
  const action = (name: string, params: Record<string, unknown>) =>
    rooms.action(
      { room_id: SPACE, host_node_id: identity.node_id, actor: ACTOR, action: name, params },
      750,
    )
  await rooms.create({ kind: 'space', room_id: SPACE, name: 'Team', actor: ACTOR })
  await action('space.tag.create', { tag_id: 'core', name: 'Core' })
  await rooms.create({ kind: 'group', room_id: 'plain', name: 'Plain room', actor: ACTOR })
  return { rooms, source: new ImSpaceSource(() => rooms, hub), identity, action, hub }
}

const tags = (space: SpaceSnapshot | undefined) => space?.tags.map((tag) => tag.tag_id)

describe.each([true, false])('ImSpaceSource (notifications wired: %s)', (wired) => {
  it('serves the im-proto Space, and only the Space', async () => {
    const { source } = await fixture(wired)
    const space = await source.space(SPACE)
    expect(space).toMatchObject({
      space_id: SPACE,
      name: 'Team',
      room_state_version: 2,
      deleted: false,
      members: [{ role: 'owner', tag_ids: [] }],
    })
    expect(tags(space)).toEqual(['core'])
    // A plain room is not a Space, and a Space this host does not have is not here.
    expect(await source.space('plain')).toBeUndefined()
    expect(await source.space('elsewhere')).toBeUndefined()
  })

  it('shows a Tag created, and one deleted, through im-proto governance', async () => {
    const { source, action } = await fixture(wired)
    expect(tags(await source.space(SPACE))).toEqual(['core'])
    await action('space.tag.create', { tag_id: 'fe', name: 'Frontend' })
    expect(tags(await source.space(SPACE))).toEqual(['core', 'fe'])
    await action('space.tag.delete', { tag_id: 'core' })
    expect(tags(await source.space(SPACE))).toEqual(['fe'])
  })

  it('shows the Tags a member was given and then stripped of', async () => {
    const { source, action, identity } = await fixture(wired)
    const owner = `${ACTOR}@${identity.node_id}`
    await action('space.tag.create', { tag_id: 'fe', name: 'Frontend' })
    await action('space.member.set_tags', { member_id: owner, tag_ids: ['fe'] })
    expect((await source.space(SPACE))?.members[0]?.tag_ids).toEqual(['fe'])
    await action('space.member.set_tags', { member_id: owner, tag_ids: [] })
    expect((await source.space(SPACE))?.members[0]?.tag_ids).toEqual([])
  })

  it('reports a deleted Space as deleted, with nobody left in it', async () => {
    const { source, action } = await fixture(wired)
    expect((await source.space(SPACE))?.members).toHaveLength(1)
    await action('space.delete', {})
    expect(await source.space(SPACE)).toMatchObject({ deleted: true, members: [] })
  })
})

describe('space lifecycle hub', () => {
  it('tells every subscriber, whichever of them fails', async () => {
    const hub = createSpaceLifecycleHub()
    const first = vi.fn()
    const failing = vi.fn(() => Promise.reject(new Error('down')))
    const last = vi.fn()
    const stop = hub.subscribe({ onSpaceStateChanged: first, onSpaceTagDeleted: failing })
    hub.subscribe({ onSpaceStateChanged: last, onSpaceMemberRemoved: last })

    await hub.hooks.onSpaceStateChanged?.('spc_core', 8)
    await hub.hooks.onSpaceTagDeleted?.('spc_core', 'tag_core')
    await hub.hooks.onSpaceMemberRemoved?.('spc_core', 'acc_x@im_node')
    expect(first).toHaveBeenCalledTimes(1)
    expect(failing).toHaveBeenCalledTimes(1)
    // The last listener asked for state changes and removals, and got both.
    expect(last).toHaveBeenCalledTimes(2)

    stop()
    await hub.hooks.onSpaceStateChanged?.('spc_core', 9)
    expect(first).toHaveBeenCalledTimes(1)
    expect(last).toHaveBeenCalledTimes(3)
  })

  it('carries what a real RoomService reports to the source', async () => {
    const { source, action, identity } = await fixture(true)
    expect(tags(await source.space(SPACE))).toEqual(['core'])
    // No read happens between the write and the next read: the notification dropped the snapshot.
    await action('space.tag.create', { tag_id: 'fe', name: 'Frontend' })
    expect((await source.space(SPACE))?.room_state_version).toBe(3)
    expect((await source.read(SPACE))?.host_node_id).toBe(identity.node_id)
  })
})
