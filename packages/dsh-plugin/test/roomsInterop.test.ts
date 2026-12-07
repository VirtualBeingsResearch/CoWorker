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
  expect(await setPolicy(false)).toMatchObject({ status: 'accepted' })
  await expect.poll(() => alice.listRooms()[0]?.allow_member_dm).toBe(false)
  await expect(
    alice.sendRoomDm(target(bobId), 'Room no longer allows private chats'),
  ).rejects.toMatchObject({ code: 'dm_not_allowed' })
  expect(alice.listRoomDmPreviews().latest).toEqual([])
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

it('uses protocol-backed membership, directed voice and private attachment references between human nodes', async () => {
  const left = (await localHuman()).runtime
  const right = (await localHuman()).runtime
  await left.addPairing(right.identity().pairingCode)
  await right.addPairing(left.identity().pairingCode)
  const leftId = left.identity().nodeId
  const rightId = right.identity().nodeId
  const { peerExtension } = await decodePairingBundle(left.identity().pairingCode)
  expect(peerExtension?.capabilities.host).toBe(true)
  await left.createRoom({ room_id: 'voice-room', kind: 'voice', name: 'Voice' })
  const invite = await left.issueRoomInvite({
    room_id: 'voice-room',
    host_node_id: leftId,
    target_node_id: rightId,
    target_actor: 'default',
  })
  expect(invite).toMatchObject({ status: 'accepted' })
  await expect.poll(() => right.listRoomInvites().length).toBe(1)
  expect(
    await right.respondRoomInvite(right.listRoomInvites()[0]!.ticket.invite_id, 'accept'),
  ).toMatchObject({ status: 'joined' })
  const joined = {
    joined: true,
    muted: false,
    camOn: false,
    screenSharing: false,
    liveStreaming: false,
  }
  await left.setVoicePresence('voice-room', leftId, { ...joined, sessionId: 'left-session-123' })
  await right.setVoicePresence('voice-room', leftId, { ...joined, sessionId: 'right-session-123' })
  await expect.poll(() => left.pollRoomVoice('voice-room', leftId).presence.length).toBe(2)
  await expect.poll(() => right.pollRoomVoice('voice-room', leftId).presence.length).toBe(2)
  await left.sendVoiceSignal('voice-room', leftId, {
    sessionId: 'left-session-123',
    targetSessionId: 'right-session-123',
    targetNodeId: rightId,
    targetActor: 'default',
    signalType: 'offer',
    data: { sdp: 'v=0' },
  })
  expect(right.pollRoomVoice('voice-room', leftId).signals).toMatchObject([
    {
      node_id: leftId,
      from_actor: 'default',
      to_actor: 'default',
      signal_type: 'offer',
      data: { sdp: 'v=0' },
    },
  ])
  const file = Buffer.from('allowed attachment')
  const ref = await left.prepareRoomAttachment('voice-room', leftId, 'test.txt', 'text/plain', file)
  expect(
    await left.postRoom('voice-room', leftId, 'A file', { attachmentIds: [ref.attachment_id] }),
  ).toMatchObject({ status: 'accepted', seq: 1 })
  await expect
    .poll(
      () =>
        right.listRooms().find((room) => room.room_id === 'voice-room')?.messages[0]?.attachments,
    )
    .toEqual([ref])
  const download = await right.openRoomAttachment('voice-room', leftId, 1, ref.attachment_id)
  expect(Buffer.from(download.bytes)).toEqual(file)
  await expect(
    right.openRoomAttachment('voice-room', leftId, 2, ref.attachment_id),
  ).rejects.toThrow('attachment_not_found')
  expect(
    await left.roomAction('voice-room', leftId, 'members.kick', {
      member_id: `default@${rightId}`,
    }),
  ).toMatchObject({ status: 'accepted' })
  await expect.poll(() => right.listRooms()).toEqual([])
  await expect(
    right.openRoomAttachment('voice-room', leftId, 1, ref.attachment_id),
  ).rejects.toThrow('not_room_member')
}, 15000)

it('keeps a Space and its managed child available when a single-room move is rejected', async () => {
  const old = (await localHuman()).runtime
  const next = (await localHuman()).runtime
  const oldId = old.identity().nodeId
  const nextId = next.identity().nodeId
  await old.addPairing(next.identity().pairingCode)
  await next.addPairing(old.identity().pairingCode)
  await old.createRoom({ kind: 'space', name: 'Team Space', room_id: 'team-space' })
  expect(
    await old.roomAction('team-space', oldId, 'space.room.create', {
      kind: 'group',
      name: 'Team Chat',
      room_id: 'team-chat',
    }),
  ).toMatchObject({ status: 'accepted' })
  for (const roomId of ['team-space', 'team-chat']) {
    await expect(
      old.roomAction(roomId, oldId, 'room.migrate', {
        new_room_id: roomId,
        new_host_node_id: nextId,
      }),
    ).rejects.toMatchObject({ code: 'migration_requires_space_topology' })
  }
  await expect(old.postRoom('team-chat', oldId, 'Still writable')).resolves.toMatchObject({
    status: 'accepted',
  })
  expect(old.listRooms()).toContainEqual(
    expect.objectContaining({
      room_id: 'team-space',
      visible_rooms: [expect.objectContaining({ room_id: 'team-chat', host_node_id: oldId })],
    }),
  )
  expect(next.listRooms()).toEqual([])
})

it('reconnects directly to a migrated room when its previous Host is offline', async () => {
  const old = (await localHuman()).runtime
  const next = (await localHuman()).runtime
  const member = await localHuman()
  const oldId = old.identity().nodeId
  const nextId = next.identity().nodeId
  await old.addPairing(next.identity().pairingCode)
  await next.addPairing(old.identity().pairingCode)
  await old.addPairing(member.runtime.identity().pairingCode)
  await member.runtime.addPairing(old.identity().pairingCode)
  await old.createRoom({ kind: 'group', name: 'Before move', room_id: 'previous-room' })
  await old.issueRoomInvite({
    room_id: 'previous-room',
    host_node_id: oldId,
    target_node_id: member.runtime.identity().nodeId,
    target_actor: 'default',
  })
  const ticket = member.runtime.listRoomInvites()[0]!.ticket
  expect(await member.runtime.respondRoomInvite(ticket.invite_id, 'accept')).toMatchObject({
    status: 'joined',
  })
  await member.runtime.close()
  await old.roomAction('previous-room', oldId, 'room.migrate', {
    new_room_id: 'destination-room',
    new_host_node_id: nextId,
  })
  await expect.poll(() => old.listRooms()).toEqual([])
  await old.close()
  await next.postRoom('destination-room', nextId, 'Available on the new Host')
  const restored = await member.start()
  await restored.addPairing(next.identity().pairingCode)
  await next.addPairing(restored.identity().pairingCode)
  expect(
    await restored.roomAction('previous-room', oldId, 'room.migration.recover', {
      new_room_id: 'destination-room',
      new_host_node_id: nextId,
    }),
  ).toMatchObject({ status: 'accepted', room_id: 'destination-room', host_node_id: nextId })
  expect(restored.listRooms()).toMatchObject([
    { room_id: 'destination-room', messages: [{ content: 'Available on the new Host' }] },
  ])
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

it('lets the remote Owner move a retiring DSH room to their own node', async () => {
  const host = (await localHuman()).runtime
  const owner = (await localHuman()).runtime
  const hostId = host.identity().nodeId
  const ownerId = owner.identity().nodeId
  await host.addPairing(owner.identity().pairingCode)
  await owner.addPairing(host.identity().pairingCode)
  await owner.createRoom({ kind: 'group', name: 'Moving', room_id: 'moving-room' }, hostId)
  await owner.postRoom('moving-room', hostId, 'Before the move')
  const { eviction_at } = await host.retireHostedRoom('moving-room')
  await expect.poll(() => owner.listRooms()[0]?.eviction_at).toBe(eviction_at)
  expect(
    await owner.roomAction('moving-room', hostId, 'room.migrate', {
      new_room_id: 'moved-room',
      new_host_node_id: ownerId,
    }),
  ).toMatchObject({ status: 'pending' })
  await expect
    .poll(() => owner.listRooms())
    .toMatchObject([
      {
        room_id: 'moved-room',
        host_node_id: ownerId,
        role: 'owner',
        messages: [{ content: 'Before the move', speaker_node_id: ownerId }],
      },
    ])
  expect(owner.listRooms()[0]?.eviction_at).toBeUndefined()
  expect(await host.listHostedRooms()).toMatchObject([
    { room_id: 'moving-room', migration: { new_room_id: 'moved-room', new_host_node_id: ownerId } },
  ])
}, 15000)

it('restores writes after a DSH migration conflict and accepts a new destination ID', async () => {
  const host = (await localHuman()).runtime
  const owner = (await localHuman()).runtime
  const hostId = host.identity().nodeId
  const ownerId = owner.identity().nodeId
  await host.addPairing(owner.identity().pairingCode)
  await owner.addPairing(host.identity().pairingCode)
  await owner.createRoom({ kind: 'group', name: 'Occupied', room_id: 'occupied-room' })
  await owner.createRoom({ kind: 'group', name: 'Original', room_id: 'original-room' }, hostId)
  const migrate = (newRoomId: string) =>
    owner.roomAction('original-room', hostId, 'room.migrate', {
      new_room_id: newRoomId,
      new_host_node_id: ownerId,
    })
  const conflict = await migrate('occupied-room')
  expect(conflict).toMatchObject({
    status: 'rejected',
    error_code: 'migration_destination_conflict',
  })
  await expect
    .poll(async () =>
      (await owner.listRoomInbox()).filter((event) => event.type === 'room.migration_rejected'),
    )
    .toMatchObject([
      {
        room_id: 'original-room',
        host_node_id: hostId,
        details: {
          error_code: 'migration_destination_conflict',
          new_room_id: 'occupied-room',
          new_host_node_id: ownerId,
        },
      },
    ])
  expect(await owner.postRoom('original-room', hostId, 'Still writable')).toMatchObject({
    status: 'accepted',
  })
  await owner.syncRoom('original-room', hostId)
  expect(
    (await owner.listRoomInbox()).filter((event) => event.type === 'room.migration_rejected'),
  ).toHaveLength(1)
  await migrate('replacement-room')
  await expect
    .poll(() => owner.listRooms())
    .toEqual(
      expect.arrayContaining([
        expect.objectContaining({ room_id: 'occupied-room', name: 'Occupied', messages: [] }),
        expect.objectContaining({
          room_id: 'replacement-room',
          name: 'Original',
          messages: [expect.objectContaining({ content: 'Still writable' })],
        }),
      ]),
    )
}, 15000)

it('automatically syncs a room moved while this DSH node was offline', async () => {
  let clock = Date.now()
  const now = () => clock
  const old = (await localHuman(now)).runtime
  const next = (await localHuman(now)).runtime
  const member = await localHuman(now)
  await old.addPairing(next.identity().pairingCode)
  await next.addPairing(old.identity().pairingCode)
  await old.addPairing(member.runtime.identity().pairingCode)
  await member.runtime.addPairing(old.identity().pairingCode)
  await next.addPairing(member.runtime.identity().pairingCode)
  await member.runtime.addPairing(next.identity().pairingCode)
  const oldId = old.identity().nodeId
  const nextId = next.identity().nodeId
  await old.createRoom({ kind: 'group', name: 'Before move', room_id: 'offline-room' })
  await old.issueRoomInvite({
    room_id: 'offline-room',
    host_node_id: oldId,
    target_node_id: member.runtime.identity().nodeId,
    target_actor: 'default',
  })
  const ticket = member.runtime.listRoomInvites()[0]!.ticket
  expect(await member.runtime.respondRoomInvite(ticket.invite_id, 'accept')).toMatchObject({
    status: 'joined',
  })
  await member.runtime.close()
  await old.roomAction('offline-room', oldId, 'room.migrate', {
    new_room_id: 'online-room',
    new_host_node_id: nextId,
  })
  await expect.poll(() => old.listRooms()).toEqual([])
  clock += 3 * 24 * 60 * 60 * 1000
  await next.postRoom('online-room', nextId, 'Posted while offline')
  const restored = await member.start()
  await expect
    .poll(() => restored.listRooms())
    .toMatchObject([
      {
        room_id: 'online-room',
        host_node_id: nextId,
        messages: [{ content: 'Posted while offline' }],
      },
    ])
  const migrations = async () =>
    (await restored.listRoomInbox()).filter((item) => item.type === 'room.migrated')
  await expect.poll(migrations).toHaveLength(1)
  const [migration] = await migrations()
  expect(migration).toMatchObject({
    room_id: 'offline-room',
    host_node_id: oldId,
    details: { notice: { new_room_id: 'online-room', new_host: { node_id: nextId } } },
  })
  await restored.readRoomInbox(migration!.id)
  expect(await migrations()).toEqual([{ ...migration, read: true }])
}, 15000)

it('retrieves uncached attachments after two consecutive Host migrations', async () => {
  const original = (await localHuman()).runtime
  const intermediate = (await localHuman()).runtime
  const destination = (await localHuman()).runtime
  await original.addPairing(intermediate.identity().pairingCode)
  await intermediate.addPairing(original.identity().pairingCode)
  await intermediate.addPairing(destination.identity().pairingCode)
  await destination.addPairing(intermediate.identity().pairingCode)
  const originalId = original.identity().nodeId
  const intermediateId = intermediate.identity().nodeId
  const destinationId = destination.identity().nodeId
  const content = Buffer.from('cached only by the first Host')
  await original.createRoom({ kind: 'group', name: 'Migration chain', room_id: 'initial-room' })
  const ref = await original.prepareRoomAttachment(
    'initial-room',
    originalId,
    'file.txt',
    'text/plain',
    content,
  )
  await original.postRoom('initial-room', originalId, 'First upload', {
    attachmentIds: [ref.attachment_id],
  })
  await original.roomAction('initial-room', originalId, 'room.migrate', {
    new_room_id: 'intermediate-room',
    new_host_node_id: intermediateId,
  })
  await expect.poll(() => original.listRooms()).toEqual([])
  expect(
    intermediate.roomAttachmentProgress('intermediate-room', intermediateId, 1, ref.attachment_id),
  ).toEqual({ cachedBytes: 0, size: content.length })
  await intermediate.roomAction('intermediate-room', intermediateId, 'room.migrate', {
    new_room_id: 'final-room',
    new_host_node_id: destinationId,
  })
  await expect.poll(() => intermediate.listRooms()).toEqual([])
  const opened = await destination.openRoomAttachment(
    'final-room',
    destinationId,
    1,
    ref.attachment_id,
  )
  expect(Buffer.from(opened.bytes)).toEqual(content)
}, 15000)

it('retrieves migrated attachments through the signed predecessor and keeps new uploads local', async () => {
  const old = (await localHuman()).runtime
  const destination = (await localHuman()).runtime
  await old.addPairing(destination.identity().pairingCode)
  await destination.addPairing(old.identity().pairingCode)
  const oldId = old.identity().nodeId
  const destinationId = destination.identity().nodeId
  const original = Buffer.from('historical payload')
  await old.createRoom({ kind: 'group', name: 'Migration', room_id: 'migrate-files' })
  await old.postRoom('migrate-files', oldId, 'Before the destination became a member')
  await old.issueRoomInvite({
    room_id: 'migrate-files',
    host_node_id: oldId,
    target_node_id: destinationId,
    target_actor: 'default',
    history_mode: 'since_joined',
  })
  await expect.poll(() => destination.listRoomInvites().length).toBe(1)
  expect(
    await destination.respondRoomInvite(
      destination.listRoomInvites()[0]!.ticket.invite_id,
      'accept',
    ),
  ).toMatchObject({ status: 'joined' })
  const ref = await old.prepareRoomAttachment(
    'migrate-files',
    oldId,
    'old.txt',
    'text/plain',
    original,
  )
  expect(
    await old.postRoom('migrate-files', oldId, 'Before migration', {
      attachmentIds: [ref.attachment_id],
    }),
  ).toMatchObject({ status: 'accepted', seq: 2 })
  await old.roomAction('migrate-files', oldId, 'room.migrate', {
    new_room_id: 'migrate-destination',
    new_host_node_id: destinationId,
  })
  await expect
    .poll(
      () => destination.listRooms().find((room) => room.room_id === 'migrate-destination')?.members,
    )
    .toMatchObject([{ node_id: destinationId, actor: 'default', role: 'owner' }])
  expect(destination.listRooms()).toMatchObject([
    { room_id: 'migrate-destination', messages: [{ content: 'Before migration', seq: 2 }] },
  ])
  await expect
    .poll(() => old.listRooms().some((room) => room.room_id === 'migrate-files'))
    .toBe(false)
  expect(
    destination.roomAttachmentProgress('migrate-destination', destinationId, 2, ref.attachment_id),
  ).toEqual({ cachedBytes: 0, size: original.length })
  expect(
    Buffer.from(
      (
        await destination.openRoomAttachment(
          'migrate-destination',
          destinationId,
          2,
          ref.attachment_id,
        )
      ).bytes,
    ),
  ).toEqual(original)

  const next = Buffer.from('new payload')
  const fresh = await destination.prepareRoomAttachment(
    'migrate-destination',
    destinationId,
    'new.txt',
    'text/plain',
    next,
  )
  expect(
    await destination.postRoom('migrate-destination', destinationId, 'After migration', {
      attachmentIds: [fresh.attachment_id],
    }),
  ).toMatchObject({ status: 'accepted', seq: 3 })
  expect(
    Buffer.from(
      (
        await destination.openRoomAttachment(
          'migrate-destination',
          destinationId,
          3,
          fresh.attachment_id,
        )
      ).bytes,
    ),
  ).toEqual(next)
}, 15000)
