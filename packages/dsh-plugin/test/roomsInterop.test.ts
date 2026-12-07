import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decodePairingBundle } from '@virtualbeings/im-proto/wire'
import { afterEach, expect, it } from 'vitest'
import { createImRuntime } from '../../core/src/im/runtime.js'
import { HumanImRuntime, type HumanCredentials } from '../src/host/im/runtime.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function localHuman() {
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
    })().catch(() => res.writeHead(401).end())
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
  expect(await human.runtime.listRoomInbox()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: 'room.invite.result', room_id: space.room_id }),
    ]),
  )
  await human.runtime.close()
  const reopened = await human.start()
  expect(reopened.identity().nodeId).toBe(nodeId)
  expect(reopened.listRooms().find((room) => room.room_id === 'general')?.messages).toMatchObject([
    { content: 'Room hello' },
  ])
  expect(await reopened.listRoomInbox()).not.toHaveLength(0)
}, 15000)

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

it('retrieves migrated attachments through the signed predecessor and keeps new uploads local', async () => {
  const old = (await localHuman()).runtime
  const destination = (await localHuman()).runtime
  await old.addPairing(destination.identity().pairingCode)
  await destination.addPairing(old.identity().pairingCode)
  const oldId = old.identity().nodeId
  const destinationId = destination.identity().nodeId
  const original = Buffer.from('historical payload')
  await old.createRoom({ kind: 'group', name: 'Migration', room_id: 'migrate-files' })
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
  ).toMatchObject({ status: 'accepted', seq: 1 })
  await old.roomAction('migrate-files', oldId, 'room.migrate', {
    new_room_id: 'migrate-destination',
    new_host_node_id: destinationId,
  })
  await expect
    .poll(() => destination.listRooms().some((room) => room.room_id === 'migrate-destination'))
    .toBe(true)
  await expect
    .poll(() => old.listRooms().some((room) => room.room_id === 'migrate-files'))
    .toBe(false)
  expect(
    destination.roomAttachmentProgress('migrate-destination', destinationId, 1, ref.attachment_id),
  ).toEqual({ cachedBytes: 0, size: original.length })
  expect(
    Buffer.from(
      (
        await destination.openRoomAttachment(
          'migrate-destination',
          destinationId,
          1,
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
  ).toMatchObject({ status: 'accepted', seq: 2 })
  expect(
    Buffer.from(
      (
        await destination.openRoomAttachment(
          'migrate-destination',
          destinationId,
          2,
          fresh.attachment_id,
        )
      ).bytes,
    ),
  ).toEqual(next)
}, 15000)
