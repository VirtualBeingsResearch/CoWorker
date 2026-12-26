import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decodePairingBundle } from '@virtualbeings/im-proto/wire'
import { afterEach, expect, it } from 'vitest'
import { ImAttentionBridge } from '../../core/src/im/attentionBridge.js'
import { ImToolService } from '../../core/src/im/tools.js'
import {
  AttentionRouter,
  HeuristicAttentionScorer,
  InboxWatcher,
  MailboxStore,
  ShortTermMemory,
} from '../../core/src/index.js'
import { createImRuntime } from '../../core/src/im/runtime.js'
import { HumanImRuntime, type HumanCredentials } from '../src/host/im/runtime.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function localHuman(now?: () => number) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-rooms-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  let record: Awaited<ReturnType<HumanCredentials['modifyRecord']>>
  const credentials: HumanCredentials = {
    async modifyRecord(_key, mutate) {
      record = (await mutate(record)) ?? record
      return record
    },
  }
  const start = async () => {
    const runtime = await HumanImRuntime.start({
      databasePath: join(dir, 'im.sqlite'),
      credentialKey: 'human',
      credentials,
      retryIntervalMs: 100,
      now,
    })
    cleanups.push(() => runtime.close())
    return runtime
  }
  return { runtime: await start(), start }
}

async function localCoworker() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-rooms-coworker-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const headers = new Headers()
      for (const key of ['x-im-node-id', 'x-im-timestamp', 'x-im-signature'])
        headers.set(key, String(req.headers[key]))
      const result = await runtime.receive(Buffer.concat(chunks), headers)
      res
        .writeHead(result.status === 'rejected' ? 422 : 202, { 'content-type': 'application/json' })
        .end(JSON.stringify({ accepted: result.status !== 'rejected', status: result.status }))
    })().catch((error: unknown) => {
      const status =
        error && typeof error === 'object' && 'status' in error ? Number(error.status) : 500
      res.writeHead(status).end()
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected fixture TCP listener')
  cleanups.push(async () => {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()))
    server.closeAllConnections()
    await closed
  })
  const runtime = await createImRuntime({
    dataDir: dir,
    endpoints: [`http://127.0.0.1:${address.port}/a2a`],
  })
  cleanups.push(() => runtime.close())
  return runtime
}

it('joins CoWorker-hosted Space, posts and persists room state, receipts and inbox', async () => {
  const human = await localHuman()
  const coworker = await localCoworker()
  const peer = await human.runtime.addPairing(await coworker.pairingCode())
  await coworker.peers.addCode(human.runtime.identity().pairingCode)
  const nodeId = human.runtime.identity().nodeId
  const space = await coworker.rooms.create({ kind: 'space', name: 'Team Space', actor: 'main' })
  await coworker.rooms.action({
    room_id: space.room_id,
    host_node_id: space.host_node_id,
    actor: 'main',
    action: 'space.room.create',
    params: { room_id: 'general', kind: 'group', name: 'General' },
  })
  const invite = await coworker.rooms.issueInvite({
    room_id: space.room_id,
    host_node_id: space.host_node_id,
    actor: 'main',
    target_node_id: nodeId,
    target_actor: 'default',
  })
  expect(invite).toMatchObject({ status: 'accepted' })
  expect(human.runtime.listRoomInvites()).toHaveLength(1)
  const id = human.runtime.listRoomInvites()[0]!.ticket.invite_id
  expect(await human.runtime.respondRoomInvite(id, 'accept')).toMatchObject({ status: 'joined' })
  expect(human.runtime.listRooms().find((room) => room.kind === 'space')).toMatchObject({
    name: 'Team Space',
    visible_rooms: [{ room_id: 'general' }],
  })
  expect(human.runtime.listRoomInvites()).toEqual([])
  await coworker.rooms.create({
    room_id: 'general',
    kind: 'group',
    name: 'General',
    actor: 'main',
    parent_space: { room_id: space.room_id, host_node_id: peer.nodeId },
  })
  await expect
    .poll(() => human.runtime.listRooms().find((room) => room.room_id === 'general'))
    .toMatchObject({
      name: 'General',
      parent_space: { room_id: space.room_id, host_node_id: peer.nodeId },
    })
  expect(human.runtime.listRoomInvites()).toEqual([])
  expect(
    await coworker.rooms.action({
      room_id: 'general',
      host_node_id: peer.nodeId,
      actor: 'main',
      action: 'room.settings',
      params: { read_receipts_enabled: true },
    }),
  ).toMatchObject({ status: 'accepted' })
  const sent = await human.runtime.postRoom('general', peer.nodeId, 'Room hello')
  expect(
    await coworker.rooms.action({
      room_id: 'general',
      host_node_id: peer.nodeId,
      actor: 'main',
      action: 'read_cursor',
      params: { seq: 1 },
    }),
  ).toMatchObject({ status: 'accepted' })
  expect(
    await human.runtime.roomAction('general', peer.nodeId, 'read_receipts', {
      message_id: sent.message_id,
    }),
  ).toMatchObject({ status: 'accepted', read: [`main@${peer.nodeId}`] })
  expect(sent).toMatchObject({ status: 'accepted', seq: 1 })
  expect(coworker.rooms.peek('general', peer.nodeId, 'main')?.messages[0]).toMatchObject({
    content: 'Room hello',
    speaker_node_id: nodeId,
  })
  expect(
    await human.runtime.roomAction('general', peer.nodeId, 'messages.search', { query: 'hello' }),
  ).toMatchObject({ status: 'accepted', messages: [{ content: 'Room hello' }] })
  const inbox = await human.runtime.listRoomInbox()
  const inviteNotice = inbox.find(
    (item) => item.type === 'room.invite.result' && item.room_id === space.room_id,
  )
  expect(inviteNotice).toMatchObject({ host_node_id: peer.nodeId, details: { status: 'joined' } })
  expect(inbox.some((item) => item.details.client_msg_id === sent.client_msg_id)).toBe(false)
  await Promise.all([
    human.runtime.readRoomInbox(inviteNotice!.id),
    human.runtime.readRoomInbox(inviteNotice!.id),
  ])
  const snapshot = human.runtime.listRooms().find((room) => room.room_id === space.room_id)
  expect(
    await coworker.sendEvent([nodeId], 'peer.room.invite_confirmed', {
      invite_id: id,
      room_id: space.room_id,
      host_node_id: peer.nodeId,
      status: 'joined',
      room_snapshot: snapshot,
    }),
  ).toMatchObject({ status: 'sent' })
  const inviteHistory = (await human.runtime.listRoomInbox()).filter(
    (item) => item.type === 'room.invite.result' && item.room_id === space.room_id,
  )
  expect(inviteHistory).toEqual([{ ...inviteNotice, read: true }])
  await human.runtime.close()
  const reopened = await human.start()
  expect(reopened.identity().nodeId).toBe(nodeId)
  expect(reopened.listRooms().find((room) => room.room_id === 'general')?.messages).toMatchObject([
    { content: 'Room hello' },
  ])
  expect(await reopened.listRoomInbox()).toContainEqual({ ...inviteNotice, read: true })
  expect(await reopened.removeRoomInbox([inviteNotice!.id])).toEqual({ removed: 1 })
  expect(await reopened.listRoomInbox()).not.toContainEqual({ ...inviteNotice, read: true })
  // A record that is already gone is not an error.
  expect(await reopened.removeRoomInbox([inviteNotice!.id])).toEqual({ removed: 0 })
}, 15000)

it('counts silent members in hidden-roster receipts without revealing their identities', async () => {
  const host = (await localHuman()).runtime
  const author = (await localHuman()).runtime
  const reader = (await localHuman()).runtime
  const hostId = host.identity().nodeId
  const roomId = 'hidden-roster'
  await host.createRoom({
    kind: 'group',
    name: 'Hidden roster',
    room_id: roomId,
    members_visible: false,
  })
  await host.roomAction(roomId, hostId, 'room.settings', {
    read_receipts_enabled: true,
    allow_member_dm: true,
  })
  for (const member of [author, reader]) {
    await host.addPairing(member.identity().pairingCode)
    await member.addPairing(host.identity().pairingCode)
    await host.issueRoomInvite({
      room_id: roomId,
      host_node_id: hostId,
      target_node_id: member.identity().nodeId,
      target_actor: 'default',
    })
    const { ticket } = member.listRoomInvites()[0]!
    expect(await member.respondRoomInvite(ticket.invite_id, 'accept')).toMatchObject({
      status: 'joined',
    })
  }
  const sent = await author.postRoom(roomId, hostId, 'A message to read')
  expect(sent).toMatchObject({ status: 'accepted' })
  expect(author.listRooms()[0]?.members.map((member) => member.node_id)).not.toContain(
    reader.identity().nodeId,
  )
  const sendToHiddenMember = () =>
    author.sendRoomDm(
      {
        roomId,
        hostNodeId: hostId,
        peerNodeId: reader.identity().nodeId,
        actorId: 'default',
      },
      'A hidden member cannot be contacted by guessing an address',
    )
  await expect(sendToHiddenMember()).rejects.toMatchObject({ code: 'dm_not_allowed' })
  const receipts = () =>
    author.roomAction(roomId, hostId, 'read_receipts', { message_id: sent.message_id })
  expect(await receipts()).toMatchObject({
    status: 'accepted',
    result: { read_count: 0, unread_count: 2 },
  })
  await expect.poll(() => reader.listRooms()[0]?.latest_seq).toBe(1)
  expect(await reader.roomAction(roomId, hostId, 'read_cursor', { seq: 1 })).toMatchObject({
    status: 'accepted',
  })
  const result = await receipts()
  expect(result.result).toEqual({ read_count: 1, unread_count: 1 })
  expect(
    await host.roomAction(roomId, hostId, 'read_receipts', { message_id: sent.message_id }),
  ).toMatchObject({
    status: 'accepted',
    read: [`default@${reader.identity().nodeId}`],
  })
  await host.close()
  expect(await receipts()).toMatchObject({ status: 'rejected', error_code: 'upstream_unreachable' })
}, 15000)

it('delivers sealed private text between unpaired room members through their shared DSH Host', async () => {
  const host = (await localHuman()).runtime
  const alice = (await localHuman()).runtime
  const bobFixture = await localHuman()
  const bob = bobFixture.runtime
  const hostNodeId = host.identity().nodeId
  const aliceId = alice.identity().nodeId
  const bobId = bob.identity().nodeId
  const roomId = 'private-text'
  const target = (peerNodeId: string) => ({ roomId, hostNodeId, peerNodeId, actorId: 'default' })
  const setPolicy = (allow_member_dm: boolean) =>
    host.roomAction(roomId, hostNodeId, 'room.settings', { allow_member_dm })
  await host.createRoom({ kind: 'group', name: 'Private text', room_id: roomId })
  expect(await setPolicy(true)).toMatchObject({ status: 'accepted' })
  for (const member of [alice, bob]) {
    await host.addPairing(member.identity().pairingCode)
    await member.addPairing(host.identity().pairingCode)
    expect(
      await host.issueRoomInvite({
        room_id: roomId,
        host_node_id: hostNodeId,
        target_node_id: member.identity().nodeId,
        target_actor: 'default',
      }),
    ).toMatchObject({ status: 'accepted' })
    const { ticket } = member.listRoomInvites()[0]!
    expect(await member.respondRoomInvite(ticket.invite_id, 'accept')).toMatchObject({
      status: 'joined',
    })
  }
  await expect.poll(() => alice.listRooms()[0]?.members.some((m) => m.node_id === bobId)).toBe(true)
  const text = 'Only for Bob'
  const sent = await alice.sendRoomDm(target(bobId), text)
  expect(sent).toMatchObject({ status: 'sent', direction: 'outbound', text })
  expect(bob.listRoomDmMessages(target(aliceId))).toEqual([
    {
      ...target(aliceId),
      id: sent.id,
      direction: 'inbound',
      text,
      timestamp: sent.timestamp,
      status: 'received',
    },
  ])
  expect(alice.listRoomDmMessages(target(bobId))).toEqual([sent])
  expect(bob.listRoomDmPreviews().inbound).toMatchObject([{ ...target(aliceId), id: sent.id }])
  expect(host.listRoomDmPreviews()).toEqual({ latest: [], inbound: [] })
  expect(host.listRooms()[0]?.messages).toEqual([])
  expect(alice.listPeers().map((p) => p.nodeId)).toEqual([hostNodeId])
  expect(bob.listPeers().map((p) => p.nodeId)).toEqual([hostNodeId])
  expect(alice.listChatPreviews()).toEqual({ latest: [], inbound: [] })
  await bob.close()
  await expect(alice.sendRoomDm(target(bobId), 'Please retry')).rejects.toMatchObject({
    code: 'upstream_unreachable',
  })
  expect(alice.listRoomDmMessages(target(bobId))).toEqual([sent])
  const restartedBob = await bobFixture.start()
  expect(restartedBob.listRoomDmMessages(target(aliceId))[0]).toMatchObject({ id: sent.id, text })
  expect(await restartedBob.sendRoomDm(target(aliceId), 'Reply')).toMatchObject({ status: 'sent' })
  expect(alice.listRoomDmMessages(target(bobId)).at(-1)).toMatchObject({
    text: 'Reply',
    status: 'received',
  })
  expect(alice.deleteRoomDm(target(bobId))).toBe(true)
  expect(alice.listRoomDmMessages(target(bobId))).toEqual([])
  expect(alice.listRoomDmPreviews()).toEqual({ latest: [], inbound: [] })
  expect(restartedBob.listRoomDmMessages(target(aliceId))).toHaveLength(2)
  expect(await restartedBob.sendRoomDm(target(aliceId), 'After local deletion')).toMatchObject({
    status: 'sent',
  })
  expect(alice.listRoomDmMessages(target(bobId))).toMatchObject([
    { text: 'After local deletion', direction: 'inbound' },
  ])
  expect(alice.listRoomDmPreviews().latest).toMatchObject([{ text: 'After local deletion' }])
  expect(await setPolicy(false)).toMatchObject({ status: 'accepted' })
  await expect.poll(() => alice.listRooms()[0]?.allow_member_dm).toBe(false)
  await expect(
    alice.sendRoomDm(target(bobId), 'Room no longer allows private chats'),
  ).rejects.toMatchObject({ code: 'dm_not_allowed' })
  expect(alice.listRoomDmPreviews().latest).toEqual([])
}, 15000)

it('acks a locally hosted post whose broadcast targets an unpaired member', async () => {
  const host = (await localHuman()).runtime
  const member = (await localHuman()).runtime
  const hostId = host.identity().nodeId
  const memberId = member.identity().nodeId
  const roomId = 'stale-member'
  await host.createRoom({ kind: 'group', name: 'Stale member', room_id: roomId })
  await host.addPairing(member.identity().pairingCode)
  await member.addPairing(host.identity().pairingCode)
  expect(
    await host.issueRoomInvite({
      room_id: roomId,
      host_node_id: hostId,
      target_node_id: memberId,
      target_actor: 'default',
    }),
  ).toMatchObject({ status: 'accepted' })
  const { ticket } = member.listRoomInvites()[0]!
  expect(await member.respondRoomInvite(ticket.invite_id, 'accept')).toMatchObject({
    status: 'joined',
  })
  // Unbinding settles the room relationship while the trust channel exists:
  // the member is removed from the hosted room instead of lingering as a ghost,
  // and the summary reports what was cleaned up.
  expect(await host.removePeer(memberId)).toMatchObject({
    removed: true,
    removedFromHostedRooms: 1,
    deletedHostedOwnerRooms: 0,
    leftRemoteRooms: 0,
  })
  expect(host.listRooms().find((room) => room.room_id === roomId)?.member_count).toBe(1)
  const sent = await host.postRoom(roomId, hostId, 'Accepted where it is hosted')
  expect(sent).toMatchObject({ status: 'accepted' })
  expect(host.listRooms().find((room) => room.room_id === roomId)?.messages).toMatchObject([
    { content: 'Accepted where it is hosted' },
  ])
  // The composer reports a synchronous accepted result; the inbox must not
  // duplicate it as a room update record.
  const inbox = await host.listRoomInbox()
  expect(inbox.some((item) => item.details.client_msg_id === sent.client_msg_id)).toBe(false)
}, 15000)

it('notifies an online member and records one room.removed notice when unbound', async () => {
  const host = (await localHuman()).runtime
  const member = (await localHuman()).runtime
  const hostId = host.identity().nodeId
  const memberId = member.identity().nodeId
  const roomId = 'online-unbind'
  await host.createRoom({ kind: 'group', name: 'Online unbind', room_id: roomId })
  await host.addPairing(member.identity().pairingCode)
  await member.addPairing(host.identity().pairingCode)
  expect(
    await host.issueRoomInvite({
      room_id: roomId,
      host_node_id: hostId,
      target_node_id: memberId,
      target_actor: 'default',
    }),
  ).toMatchObject({ status: 'accepted' })
  const { ticket } = member.listRoomInvites()[0]!
  expect(await member.respondRoomInvite(ticket.invite_id, 'accept')).toMatchObject({
    status: 'joined',
  })
  // The peer snapshot discloses the room impact before the unbind.
  expect(host.listPeers().find((peer) => peer.nodeId === memberId)?.rooms).toMatchObject({
    hostedMemberRooms: 1,
  })
  await expect.poll(() => member.listRooms().length).toBe(1)
  expect(await host.removePeer(memberId)).toMatchObject({
    removed: true,
    removedFromHostedRooms: 1,
  })
  // The transient removal reached the online member: view dropped, exactly one
  // inbox notice, no residue from a later durable copy.
  await expect.poll(() => member.listRooms().length).toBe(0)
  const notices = (await member.listRoomInbox()).filter((item) => item.type === 'room.removed')
  expect(notices).toHaveLength(1)
  expect(notices[0]).toMatchObject({ room_id: roomId, host_node_id: hostId })
}, 15000)

it('lets a stale member leave locally with force_local after the host forgot it', async () => {
  const host = (await localHuman()).runtime
  const member = (await localHuman()).runtime
  const hostId = host.identity().nodeId
  const memberId = member.identity().nodeId
  const roomId = 'zombie-room'
  await host.createRoom({ kind: 'group', name: 'Zombie room', room_id: roomId })
  await host.addPairing(member.identity().pairingCode)
  await member.addPairing(host.identity().pairingCode)
  expect(
    await host.issueRoomInvite({
      room_id: roomId,
      host_node_id: hostId,
      target_node_id: memberId,
      target_actor: 'default',
    }),
  ).toMatchObject({ status: 'accepted' })
  const { ticket } = member.listRoomInvites()[0]!
  expect(await member.respondRoomInvite(ticket.invite_id, 'accept')).toMatchObject({
    status: 'joined',
  })
  await expect.poll(() => member.listRooms().length).toBe(1)
  // The host unbinds the disabled member (no notification possible) and then
  // deletes the room; the member keeps a stale local view of a deleted room.
  await host.updatePeer(memberId, { enabled: false })
  expect(await host.removePeer(memberId)).toMatchObject({
    removed: true,
    removedFromHostedRooms: 1,
  })
  await host.roomAction(roomId, hostId, 'room.delete')
  expect(member.listRooms().find((room) => room.room_id === roomId)).toBeDefined()
  // A plain leave can no longer reach the host: it stays queued, never wedging
  // the member.
  expect(await member.roomAction(roomId, hostId, 'room.leave')).toMatchObject({
    status: 'pending',
  })
  // The local escape hatch converges the stale view without the host.
  expect(
    await member.roomAction(roomId, hostId, 'room.leave', { force_local: true }),
  ).toMatchObject({ status: 'accepted', local_only: true })
  expect(member.listRooms().find((room) => room.room_id === roomId)).toBeUndefined()
  expect((await member.listRoomInbox()).filter((item) => item.type === 'room.removed')).toEqual([])
}, 15000)

it('converges a stale view with one room.removed notice after unbind, room delete, and re-pair', async () => {
  const host = (await localHuman()).runtime
  const member = (await localHuman()).runtime
  const hostId = host.identity().nodeId
  const memberId = member.identity().nodeId
  const roomId = 'repair-converge'
  await host.createRoom({ kind: 'group', name: 'Repair converge', room_id: roomId })
  await host.addPairing(member.identity().pairingCode)
  await member.addPairing(host.identity().pairingCode)
  expect(
    await host.issueRoomInvite({
      room_id: roomId,
      host_node_id: hostId,
      target_node_id: memberId,
      target_actor: 'default',
    }),
  ).toMatchObject({ status: 'accepted' })
  const { ticket } = member.listRoomInvites()[0]!
  expect(await member.respondRoomInvite(ticket.invite_id, 'accept')).toMatchObject({
    status: 'joined',
  })
  await expect.poll(() => member.listRooms().length).toBe(1)

  // Host unbinds while member cannot be notified, then deletes the room.
  await host.updatePeer(memberId, { enabled: false })
  expect(await host.removePeer(memberId)).toMatchObject({
    removed: true,
    removedFromHostedRooms: 1,
  })
  await host.roomAction(roomId, hostId, 'room.delete')
  expect(member.listRooms().find((room) => room.room_id === roomId)).toBeDefined()

  // Re-pairing restores signed communication: a sync against the deleted room
  // receives a Host-signed terminal rejection, drops the dead view, and writes
  // exactly one room.removed notice to the inbox.
  await host.addPairing(member.identity().pairingCode)
  expect(await member.syncRoom(roomId, hostId)).toMatchObject({
    status: 'rejected',
    error_code: 'room_not_found',
  })
  expect(member.listRooms().find((room) => room.room_id === roomId)).toBeUndefined()
  const notices = (await member.listRoomInbox()).filter((item) => item.type === 'room.removed')
  expect(notices).toHaveLength(1)
  expect(notices[0]).toMatchObject({ room_id: roomId, host_node_id: hostId })
}, 15000)

it('ImRuntime.removePeer settles the room graph on both sides before dropping the peer', async () => {
  const human = await localHuman()
  const coworker = await localCoworker()
  const humanId = human.runtime.identity().nodeId
  const peer = await human.runtime.addPairing(await coworker.pairingCode())
  await coworker.peers.addCode(human.runtime.identity().pairingCode)
  // Coworker hosts a room the human joins (scenario ①).
  await coworker.rooms.create({ kind: 'group', name: 'CW room', room_id: 'cw-room', actor: 'main' })
  expect(
    await coworker.rooms.issueInvite({
      room_id: 'cw-room',
      host_node_id: coworker.identity.node_id,
      actor: 'main',
      target_node_id: humanId,
      target_actor: 'default',
    }),
  ).toMatchObject({ status: 'accepted' })
  const { ticket } = human.runtime.listRoomInvites()[0]!
  expect(await human.runtime.respondRoomInvite(ticket.invite_id, 'accept')).toMatchObject({
    status: 'joined',
  })
  // The human hosts a room coworker joins (scenario ③/④).
  await human.runtime.createRoom({ kind: 'group', name: 'Human room', room_id: 'human-room' })
  expect(
    await human.runtime.issueRoomInvite({
      room_id: 'human-room',
      host_node_id: humanId,
      target_node_id: peer.nodeId,
      target_actor: 'main',
      mode: 'direct',
    }),
  ).toMatchObject({ status: 'accepted' })
  await expect
    .poll(() => coworker.rooms.list('main').some((room) => room.room_id === 'human-room'))
    .toBe(true)

  const summary = await coworker.removePeer(humanId)
  expect(summary).toEqual({
    removed: true,
    removedFromHostedRooms: 1,
    deletedHostedOwnerRooms: 0,
    leftRemoteRooms: 1,
  })
  // The remote view is dropped locally and the hosted roster lost the member.
  expect(coworker.rooms.list('main').some((room) => room.room_id === 'human-room')).toBe(false)
  expect(
    (await coworker.rooms.listHosted()).find((room) => room.room_id === 'cw-room')?.member_count,
  ).toBe(1)
  // The peer and its queued frames are gone.
  expect(await coworker.peers.get(humanId)).toBeUndefined()
  expect(
    (await coworker.node.getOutbox()).some(
      (record) => record.state !== 'acked' && record.frame.target_node_ids.includes(humanId),
    ),
  ).toBe(false)
  // The transient notices landed on the still-online human: its own hosted
  // room keeps existing for the owner but loses the member, and its view of
  // the coworker-hosted room is dropped outright.
  await expect
    .poll(
      () => human.runtime.listRooms().find((room) => room.room_id === 'human-room')?.member_count,
    )
    .toBe(1)
  await expect
    .poll(() => human.runtime.listRooms().some((room) => room.room_id === 'cw-room'))
    .toBe(false)
}, 15000)

it('auto-joins a paired CoWorker member invited with a direct invite', async () => {
  const host = (await localHuman()).runtime
  const coworker = await localCoworker()
  const hostId = host.identity().nodeId
  const peer = await host.addPairing(await coworker.pairingCode())
  await coworker.peers.addCode(host.identity().pairingCode)
  const roomId = 'direct-invite'
  await host.createRoom({ kind: 'group', name: 'Direct invite', room_id: roomId })
  expect(
    await host.issueRoomInvite({
      room_id: roomId,
      host_node_id: hostId,
      target_node_id: peer.nodeId,
      target_actor: 'main',
      mode: 'direct',
    }),
  ).toMatchObject({ status: 'accepted' })
  await expect
    .poll(() => coworker.rooms.peek(roomId, hostId, 'main'))
    .toMatchObject({ room_id: roomId, host_node_id: hostId })
  expect(
    coworker.rooms
      .peek(roomId, hostId, 'main')
      ?.members.some((member) => member.node_id === peer.nodeId),
  ).toBe(true)
  const sent = await host.postRoom(roomId, hostId, 'Welcome, joined directly')
  await expect
    .poll(() => coworker.rooms.peek(roomId, hostId, 'main')?.messages.at(-1)?.content)
    .toBe('Welcome, joined directly')
  expect(sent).toMatchObject({ status: 'accepted' })
}, 15000)

it('auto-joins the hosting CoWorker actor invited directly into its own hosted room', async () => {
  const owner = (await localHuman()).runtime
  const coworker = await localCoworker()
  const peer = await owner.addPairing(await coworker.pairingCode())
  await coworker.peers.addCode(owner.identity().pairingCode)
  const roomId = 'self-hosted-invite'
  const hostId = peer.nodeId
  // The DSH owns the room, the paired CoWorker node hosts it, and the invite
  // targets the hosting node's own actor.
  await owner.createRoom({ kind: 'group', name: 'Hosted by CoWorker', room_id: roomId }, hostId)
  expect(
    await owner.issueRoomInvite({
      room_id: roomId,
      host_node_id: hostId,
      target_node_id: hostId,
      target_actor: 'main',
      mode: 'direct',
    }),
  ).toMatchObject({ status: 'accepted' })
  await expect
    .poll(() => coworker.rooms.peek(roomId, hostId, 'main'))
    .toMatchObject({
      room_id: roomId,
      host_node_id: hostId,
    })
  expect(
    coworker.rooms
      .peek(roomId, hostId, 'main')
      ?.members.some((member) => member.node_id === owner.identity().nodeId),
  ).toBe(true)
}, 15000)

it.each(['DSH', 'CoWorker'] as const)(
  'exchanges room-scoped text between DSH and CoWorker via a %s Host',
  async (kind) => {
    const human = (await localHuman()).runtime
    const agent = await localCoworker()
    const humanHost = kind === 'DSH' ? (await localHuman()).runtime : undefined
    const agentHost = kind === 'CoWorker' ? await localCoworker() : undefined
    const hostNodeId = humanHost?.identity().nodeId ?? agentHost!.identity.node_id
    const humanId = human.identity().nodeId
    const agentId = agent.identity.node_id
    const roomId = 'human-agent-private'
    if (humanHost) {
      await humanHost.addPairing(human.identity().pairingCode)
      await human.addPairing(humanHost.identity().pairingCode)
      await humanHost.addPairing(await agent.pairingCode())
      await agent.peers.addCode(humanHost.identity().pairingCode)
      await humanHost.createRoom({ kind: 'group', room_id: roomId, name: 'Human and agent' })
      expect(
        await humanHost.roomAction(roomId, hostNodeId, 'room.settings', { allow_member_dm: true }),
      ).toMatchObject({ status: 'accepted' })
    } else {
      await agentHost!.peers.addCode(human.identity().pairingCode)
      await human.addPairing(await agentHost!.pairingCode())
      await agentHost!.peers.addCode(await agent.pairingCode())
      await agent.peers.addCode(await agentHost!.pairingCode())
      await agentHost!.rooms.create({
        kind: 'group',
        room_id: roomId,
        name: 'Human and agent',
        actor: 'main',
      })
      expect(
        await agentHost!.rooms.action({
          room_id: roomId,
          host_node_id: hostNodeId,
          actor: 'main',
          action: 'room.settings',
          params: { allow_member_dm: true },
        }),
      ).toMatchObject({ status: 'accepted' })
    }
    async function invite(nodeId: string, actor: string) {
      const input = {
        room_id: roomId,
        host_node_id: hostNodeId,
        target_node_id: nodeId,
        target_actor: actor,
        mode: 'opt_in' as const,
      }
      return humanHost
        ? humanHost.issueRoomInvite(input)
        : agentHost!.rooms.issueInvite({ ...input, actor: 'main' })
    }
    expect(await invite(humanId, 'default')).toMatchObject({ status: 'accepted' })
    expect(
      await human.respondRoomInvite(human.listRoomInvites()[0]!.ticket.invite_id, 'accept'),
    ).toMatchObject({ status: 'joined' })
    expect(await invite(agentId, 'main')).toMatchObject({ status: 'accepted' })
    expect(
      await agent.rooms.respondInvite(
        agent.rooms.peekInvites('main')[0]!.ticket.invite_id,
        'main',
        'accept',
      ),
    ).toMatchObject({ status: 'joined' })
    await expect
      .poll(() =>
        human
          .listRooms()[0]
          ?.members.some((member) => member.node_id === agentId && member.room_dm_key_available),
      )
      .toBe(true)
    expect(human.listRooms()[0]?.member_dm_via_host).toBe(true)
    expect(await agent.peers.get(humanId)).toBeUndefined()
    expect(human.listPeers().map((peer) => peer.nodeId)).toEqual([hostNodeId])
    const mailbox = new MailboxStore(':memory:')
    const memory = new ShortTermMemory(':memory:')
    const inbox = new InboxWatcher()
    const router = new AttentionRouter({ mailbox })
    const scorerDir = await mkdtemp(join(tmpdir(), 'dsh-room-dm-scorer-'))
    cleanups.push(() => rm(scorerDir, { recursive: true, force: true }))
    router.registerOwner({
      ownerId: 'main',
      shortTerm: memory,
      inbox,
      scorer: new HeuristicAttentionScorer({ ownerId: 'main', dataDir: scorerDir }),
    })
    const bridge = new ImAttentionBridge({ runtime: agent, router, mailbox })
    cleanups.push(async () => {
      bridge.close()
      router.shutdown()
      mailbox.close()
      memory.close()
    })
    const received: unknown[] = []
    const hostReceived: unknown[] = []
    agentHost?.onEnvelope((event) => {
      if (event.type === 'peer.dm') hostReceived.push(event.payload)
    })
    agent.onEnvelope((event) => {
      if (event.type === 'peer.dm') received.push(event.payload)
    })
    const scope = { hostNodeId, roomId, peerNodeId: agentId, actorId: 'main' }
    expect(await human.sendRoomDm(scope, 'Review the plan')).toMatchObject({ status: 'sent' })
    expect(received).toMatchObject([
      {
        room_id: roomId,
        host_node_id: hostNodeId,
        to_node_id: agentId,
        from_actor: 'default',
        to_actor: 'main',
        content: 'Review the plan',
      },
    ])
    const [inbound] = inbox.getPending()
    expect(inbound?.participant_id).toContain(`room_dm:${roomId}@${hostNodeId}:`)
    expect(mailbox.listMessages(inbound!.participant_id, { ownerId: 'main' })).toMatchObject([
      { content: 'Review the plan' },
    ])
    expect(mailbox.listMessages(inbound!.participant_id, { ownerId: 'sprite:other' })).toEqual([])
    const tool = new ImToolService({ resolveContext: () => ({ im: agent }) })
    expect(
      await tool.send('main', 'Agent', {
        participant_id: inbound!.participant_id,
        message: 'I reviewed it',
      }),
    ).toBeTruthy()
    expect(human.listRoomDmMessages(scope)).toMatchObject([
      { text: 'Review the plan', direction: 'outbound' },
      { text: 'I reviewed it', direction: 'inbound' },
    ])
    expect(hostReceived).toEqual([])
    if (humanHost) expect(humanHost.listRoomDmPreviews()).toEqual({ latest: [], inbound: [] })
  },
  15000,
)

it('uses protocol-backed membership and private attachment references between human nodes', async () => {
  const left = (await localHuman()).runtime
  const right = (await localHuman()).runtime
  await left.addPairing(right.identity().pairingCode)
  await right.addPairing(left.identity().pairingCode)
  const leftId = left.identity().nodeId
  const rightId = right.identity().nodeId
  const { peerExtension } = await decodePairingBundle(left.identity().pairingCode)
  expect(peerExtension?.capabilities.host).toBe(true)
  await left.createRoom({ room_id: 'shared-room', kind: 'group', name: 'Shared' })
  const invite = await left.issueRoomInvite({
    room_id: 'shared-room',
    host_node_id: leftId,
    target_node_id: rightId,
    target_actor: 'default',
  })
  expect(invite).toMatchObject({ status: 'accepted' })
  await expect.poll(() => right.listRoomInvites().length).toBe(1)
  expect(
    await right.respondRoomInvite(right.listRoomInvites()[0]!.ticket.invite_id, 'accept'),
  ).toMatchObject({ status: 'joined' })
  const file = Buffer.from('allowed attachment')
  const ref = await left.prepareRoomAttachment(
    'shared-room',
    leftId,
    'test.txt',
    'text/plain',
    file,
  )
  expect(
    await left.postRoom('shared-room', leftId, 'A file', { attachmentIds: [ref.attachment_id] }),
  ).toMatchObject({ status: 'accepted', seq: 1 })
  await expect
    .poll(
      () =>
        right.listRooms().find((room) => room.room_id === 'shared-room')?.messages[0]?.attachments,
    )
    .toEqual([ref])
  const download = await right.openRoomAttachment('shared-room', leftId, 1, ref.attachment_id)
  expect(Buffer.from(download.bytes)).toEqual(file)
  await expect(
    right.openRoomAttachment('shared-room', leftId, 2, ref.attachment_id),
  ).rejects.toThrow('attachment_not_found')
  expect(
    await left.roomAction('shared-room', leftId, 'members.kick', {
      member_id: `default@${rightId}`,
    }),
  ).toMatchObject({ status: 'accepted' })
  await expect.poll(() => right.listRooms()).toEqual([])
  await expect(
    right.openRoomAttachment('shared-room', leftId, 1, ref.attachment_id),
  ).rejects.toThrow('not_room_member')
}, 15000)

it('syncs an Owner retirement notice after being offline and preserves its read state', async () => {
  const day = 24 * 60 * 60 * 1000
  let clock = Date.now()
  const now = () => clock
  const host = (await localHuman(now)).runtime
  const { runtime: owner, start } = await localHuman(now)
  const roomId = 'host-retirement'
  const hostId = host.identity().nodeId
  await host.addPairing(owner.identity().pairingCode)
  await owner.addPairing(host.identity().pairingCode)
  expect(
    await owner.createRoom({ kind: 'group', name: 'Remote owner', room_id: roomId }, hostId),
  ).toMatchObject({ status: 'accepted', room_id: roomId })
  expect(owner.listRooms()).toMatchObject([
    { room_id: roomId, host_node_id: hostId, role: 'owner' },
  ])
  await owner.close()
  const { eviction_at } = await host.retireHostedRoom(roomId)
  expect((await host.listRoomInbox()).filter((item) => item.type === 'room.eviction')).toEqual([])
  // The queued push expires after 23 hours, so only a sync can recover the notice.
  clock += 2 * day
  const restored = await start()
  await host.addPairing(restored.identity().pairingCode)
  await restored.syncRoom(roomId, hostId)
  const notices = async (runtime: HumanImRuntime) =>
    (await runtime.listRoomInbox()).filter((item) => item.type === 'room.eviction')
  const [notice] = await notices(restored)
  expect(notice).toMatchObject({ room_id: roomId, host_node_id: hostId })
  expect(notice?.details).toEqual({ eviction_at })
  await restored.readRoomInbox(notice!.id)
  await restored.close()
  const reopened = await start()
  await host.addPairing(reopened.identity().pairingCode)
  await host.retireHostedRoom(roomId)
  await reopened.syncRoom(roomId, hostId)
  expect(await notices(reopened)).toEqual([{ ...notice, read: true }])
}, 15000)

it('applies Space tags from a remote DSH admin and updates access for both selected members', async () => {
  const host = (await localHuman()).runtime
  const admin = (await localHuman()).runtime
  const member = (await localHuman()).runtime
  const hostId = host.identity().nodeId
  for (const peer of [admin, member]) {
    await host.addPairing(peer.identity().pairingCode)
    await peer.addPairing(host.identity().pairingCode)
  }
  const roomId = 'team-space'
  const childId = 'staff-room'
  await host.createRoom({ kind: 'space', name: 'Team', room_id: roomId })
  for (const peer of [admin, member]) {
    await host.issueRoomInvite({
      room_id: roomId,
      host_node_id: hostId,
      target_node_id: peer.identity().nodeId,
      target_actor: 'default',
    })
    const invite = peer.listRoomInvites().find((item) => item.ticket.room_id === roomId)
    expect(invite).toBeDefined()
    expect(await peer.respondRoomInvite(invite!.ticket.invite_id, 'accept')).toMatchObject({
      status: 'joined',
    })
  }
  const adminId = `default@${admin.identity().nodeId}`
  const memberId = `default@${member.identity().nodeId}`
  const ownerId = `default@${hostId}`
  const local = (name: string, params: Record<string, unknown>) =>
    host.roomAction(roomId, hostId, name, params)
  expect(
    await local('space.members.set_role', { member_id: adminId, role: 'admin' }),
  ).toMatchObject({ status: 'accepted' })
  for (const name of ['staff', 'other']) {
    expect(await local('space.tag.create', { tag_id: name, name })).toMatchObject({
      status: 'accepted',
    })
  }
  expect(
    await local('space.room.create', {
      room_id: childId,
      kind: 'group',
      name: 'Staff',
      access_tags: ['staff'],
    }),
  ).toMatchObject({ status: 'accepted' })
  expect(
    await local('space.member.set_tags', { member_id: memberId, tag_ids: ['other'] }),
  ).toMatchObject({ status: 'accepted' })
  expect(member.listRooms().some((room) => room.room_id === childId)).toBe(false)
  const patch = (operation: 'add' | 'remove') =>
    admin.roomAction(roomId, hostId, 'space.member.patch_tags', {
      member_ids: [ownerId, memberId],
      tag_id: 'staff',
      operation,
    })
  expect(await patch('add')).toMatchObject({ status: 'accepted' })
  await expect.poll(() => member.listRooms().some((room) => room.room_id === childId)).toBe(true)
  const tagsOf = (peer: HumanImRuntime) =>
    peer.listRooms().find((room) => room.room_id === roomId)?.self_tag_ids
  expect(tagsOf(host)).toContain('staff')
  expect(tagsOf(member)).toEqual(expect.arrayContaining(['staff', 'other']))
  expect(await patch('remove')).toMatchObject({ status: 'accepted' })
  await expect.poll(() => member.listRooms().some((room) => room.room_id === childId)).toBe(false)
  expect(tagsOf(host)).not.toContain('staff')
  expect(tagsOf(member)).toEqual(['other'])
  const changes = async () =>
    (await member.listRoomInbox()).filter((item) => item.type === 'space.access_changed')
  await expect.poll(async () => (await changes()).length).toBe(3)
  expect(await changes()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        host_node_id: hostId,
        room_id: roomId,
        details: expect.objectContaining({
          room_name: 'Team',
          added_tags: ['staff'],
          removed_tags: [],
          added_rooms: 1,
          removed_rooms: 0,
        }),
      }),
      expect.objectContaining({
        host_node_id: hostId,
        room_id: roomId,
        details: expect.objectContaining({
          room_name: 'Team',
          added_tags: [],
          removed_tags: ['staff'],
          added_rooms: 0,
          removed_rooms: 1,
        }),
      }),
    ]),
  )
  const latest = (await changes()).find((item) => item.details.removed_rooms === 1)!
  await expect
    .poll(
      async () =>
        (await member.listRoomInbox()).find(
          (item) => item.type === 'room.removed' && item.room_id === childId,
        )?.details.space_policy_removal,
    )
    .toMatchObject({
      host_node_id: hostId,
      room_id: roomId,
      room_state_version: latest.details.room_state_version,
    })
  await member.readRoomInbox(latest.id)
  expect(
    (await member.listRoomInbox()).find(
      (item) => item.type === 'room.removed' && item.room_id === childId,
    )?.read,
  ).toBe(true)
  await member.syncRoom(roomId, hostId)
  expect(await changes()).toHaveLength(3)
  expect((await changes()).find((item) => item.id === latest.id)?.read).toBe(true)
}, 15000)

it('keeps a locally hosted Space listed once after syncing it with the local host', async () => {
  const host = (await localHuman()).runtime
  const hostId = host.identity().nodeId
  const roomId = 'local-team'
  await host.createRoom({ kind: 'space', name: 'Local team', room_id: roomId })
  await host.roomAction(roomId, hostId, 'space.room.create', {
    room_id: 'local-general',
    kind: 'group',
    name: 'General',
  })
  const listed = () => host.listRooms().filter((room) => room.room_id === roomId)
  expect(listed()).toMatchObject([
    {
      room_id: roomId,
      host_node_id: hostId,
      kind: 'space',
      visible_rooms: [expect.objectContaining({ room_id: 'local-general' })],
    },
  ])
  // The "Sync with host" button is offered on the local host's own Space too.
  await expect(host.syncRoom(roomId, hostId)).resolves.toMatchObject({ status: 'accepted' })
  await expect(host.syncRoom(roomId, hostId)).resolves.toMatchObject({ status: 'accepted' })
  expect(listed()).toHaveLength(1)
  expect(listed()[0]!.visible_rooms.map((child) => child.room_id)).toEqual(['local-general'])
}, 15000)
