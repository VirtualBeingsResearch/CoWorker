/**
 * `/ws/events` on a real server: who is told what, in which order, and what
 * is never told at all.
 */
import { once } from 'node:events'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import {
  AGENT2,
  GENERAL,
  NICK,
  OTHER,
  OUTSIDER,
  SPACE,
  actor,
  listOf,
  openHost,
  recordOf,
  type HostHarness,
  type Listening,
} from './harness.js'
import { Listener } from './listener.js'

let h: HostHarness
let server: Listening
beforeEach(async () => {
  h = await openHost()
  // A Space is a chat before it is a platform Space: its owner turns the rest on.
  await h.enable()
  server = await h.listen()
})
afterEach(async () => {
  await server.close()
  await h.close()
})

const enter = async (who = OTHER) =>
  Listener.enter(server.url, await h.token(who)).then(({ listener }) => listener)

describe('saying who one is', () => {
  it('is told nothing until it says who it is, and is closed if it asks first', async () => {
    const { listener, socket } = await Listener.knock(server.url)
    socket.send(JSON.stringify({ type: 'subscribe', space_ids: [SPACE] }))
    // A subscribe before the token is not a token.
    expect(await listener.shut()).toEqual({ code: 4401, reason: 'Unauthorized' })
  })

  it('is closed when the token is nobody’s, and told nothing either way', async () => {
    const { listener, ready } = await Listener.enter(server.url, 'not.a.token.for.anyone')
    expect(ready).toBeNull()
    expect(await listener.shut()).toEqual({ code: 4401, reason: 'Unauthorized' })
    expect(listener.drain()).toEqual([])
  })

  it('is closed when the first frame is not text', async () => {
    const { listener, socket } = await Listener.knock(server.url)
    socket.send(new Uint8Array([1, 2, 3]))
    expect(await listener.shut()).toEqual({ code: 4400, reason: 'Bad request' })
  })

  it('is answered ready, with the account the token is for', async () => {
    const { listener, ready } = await Listener.enter(server.url, await h.token(OTHER))
    expect(ready).toEqual({ type: 'ready', account_id: OTHER.account_id })
    expect(listener.closed).toBeNull()
    expect(h.failures).toEqual([])
  })

  it('is answered in order when it says who it is and what it follows in one breath', async () => {
    // A page's socket sends its token and its first command back to back,
    // before the host has looked at either.
    const token = await h.token(OTHER)
    const { listener, socket } = await Listener.knock(server.url)
    socket.send(JSON.stringify({ type: 'auth', token }))
    socket.send(JSON.stringify({ type: 'subscribe', space_ids: [SPACE] }))
    expect(await listener.next()).toEqual({ type: 'ready', account_id: OTHER.account_id })
    expect(await listener.next()).toEqual({ type: 'subscribed', space_ids: [SPACE] })
    expect(listener.closed).toBeNull()
    expect(h.failures).toEqual([])
  })
})

describe('following a Space', () => {
  it('follows only the Spaces the account is in', async () => {
    const member = await enter()
    member.send({ type: 'subscribe', space_ids: [SPACE, 'nowhere'] })
    const answer = await member.next()
    expect(answer).toEqual({ type: 'subscribed', space_ids: [SPACE] })
    // A Space that is not here and a Space the account is not in are refused the same way.
    expect(await member.next()).toEqual({
      type: 'error',
      error: { code: 'permission_denied', message: 'permission_denied' },
      space_ids: ['nowhere'],
    })

    const stranger = await enter(OUTSIDER)
    stranger.send({ type: 'subscribe', space_ids: [SPACE] })
    expect(await stranger.next()).toEqual({
      type: 'error',
      error: { code: 'permission_denied', message: 'permission_denied' },
      space_ids: [SPACE],
    })
    // And is told nothing of what is written there.
    await h.platform.kernel.threads.open(actor(NICK), { space_id: SPACE, object_uri: GENERAL })
    await new Promise((done) => setTimeout(done, 30))
    expect(stranger.drain()).toEqual([])
  })

  it('is answered for a command that cannot be read, and the connection stays', async () => {
    const member = await enter()
    member.send({ type: 'teleport' })
    expect(await member.next()).toMatchObject({ type: 'error', error: { code: 'invalid_params' } })
    member.send('not json')
    expect(await member.next()).toMatchObject({ type: 'error', error: { code: 'invalid_params' } })
    member.send({ type: 'subscribe', space_ids: ['not an id'] })
    expect(await member.next()).toMatchObject({ type: 'error', error: { code: 'invalid_params' } })
    member.send({ type: 'ping' })
    expect(await member.next()).toEqual({ type: 'pong' })
    expect(member.closed).toBeNull()
  })

  it('is told of what is written in the Space, in order, and only of what it may see', async () => {
    const member = await enter(OTHER)
    const untagged = await enter(AGENT2)
    for (const listener of [member, untagged]) {
      listener.send({ type: 'subscribe', space_ids: [SPACE] })
      await listener.next()
    }
    const threads = h.platform.kernel.threads

    const first = await threads.open(actor(NICK), { space_id: SPACE, object_uri: GENERAL })
    const written = await threads.comment(actor(NICK), first.thread_id, 'Everyone reads this.')
    // A chat kept for a Tag, which this member holds and the other does not:
    // whoever does not hold it is not told it was written.
    const kept = await threads.open(actor(OTHER), {
      space_id: SPACE,
      object_uri: 'obj:im:team:room_core',
    })
    const keptWritten = await threads.comment(
      actor(OTHER),
      kept.thread_id,
      'Only the Tag reads this.',
    )

    // The thread was opened, and then written in: two writes, two frames, in order.
    const frame = await member.next()
    expect(frame).toMatchObject({
      seq: 1,
      space_id: SPACE,
      event_type: 'comment.created',
      object_uri: GENERAL,
      actor_id: NICK.account_id,
      occurred_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      payload: { thread_id: first.thread_id, comment_id: null },
    })
    expect(Object.keys(frame).sort()).toEqual(
      ['actor_id', 'event_type', 'object_uri', 'occurred_at', 'payload', 'seq', 'space_id'].sort(),
    )
    expect(await member.next()).toMatchObject({
      seq: 2,
      event_type: 'comment.created',
      object_uri: GENERAL,
      payload: { thread_id: first.thread_id, comment_id: written.comment_id },
    })
    // The member holds the Tag, and is told of the chat kept for it the same way.
    expect(await member.next()).toMatchObject({
      seq: 3,
      event_type: 'comment.created',
      object_uri: 'obj:im:team:room_core',
      payload: { thread_id: kept.thread_id, comment_id: null },
    })
    expect(await member.next()).toMatchObject({
      seq: 4,
      event_type: 'comment.created',
      object_uri: 'obj:im:team:room_core',
      payload: { thread_id: kept.thread_id, comment_id: keptWritten.comment_id },
    })

    // The other member was told of the open chat, in order...
    expect(await untagged.next()).toMatchObject({
      seq: 1,
      event_type: 'comment.created',
      object_uri: GENERAL,
    })
    expect(await untagged.next()).toMatchObject({
      seq: 2,
      event_type: 'comment.created',
      object_uri: GENERAL,
      payload: { comment_id: written.comment_id },
    })
    // ...and told nothing of the chat kept for the Tag: not even that there was one.
    await new Promise((done) => setTimeout(done, 30))
    expect(untagged.drain()).toEqual([])
    // Unsubscribed, the member is told no more.
    member.send({ type: 'unsubscribe', space_ids: [SPACE] })
    expect(await member.next()).toEqual({ type: 'unsubscribed', space_ids: [SPACE] })
    await threads.comment(actor(NICK), first.thread_id, 'After leaving.')
    expect(await untagged.next()).toMatchObject({ seq: 3, object_uri: GENERAL })
    await new Promise((done) => setTimeout(done, 30))
    expect(member.drain()).toEqual([])
  })

  it('is told when its notices change, wherever it is', async () => {
    const member = await enter(OTHER)
    const other = await enter(AGENT2)
    const inbox = h.platform.kernel.inbox
    const { delivered } = await inbox.deliver({
      recipient_ids: [OTHER.account_id],
      event_type: 'proposal.requested',
      space_id: null,
      source_domain: 'proposal',
      object_uri: 'space:team',
      dedup_key: 'asked:1',
      title: 'Approve the spec',
      actor_id: NICK.account_id,
    })
    expect(delivered).toEqual([OTHER.account_id])
    expect(await inbox.markRead(OTHER.account_id)).toBe(1)
    const frame = await member.next()
    expect(frame).toMatchObject({
      seq: 1,
      space_id: '',
      event_type: 'inbox.updated',
      actor_id: OTHER.account_id,
      payload: {
        inbox_ids: null,
        read: true,
        unread: { total: 0, approval: 0, assign_mention: 0, invite_system: 0 },
      },
    })
    // It is the account's own reading, and nobody else is told of it.
    await new Promise((done) => setTimeout(done, 30))
    expect(other.drain()).toEqual([])
  })

  it('stops following a Space the account left, before the next frame', async () => {
    const member = await enter(OTHER)
    member.send({ type: 'subscribe', space_ids: [SPACE] })
    await member.next()
    // `im-proto` reports that the account was removed.
    h.space.members = h.space.members.filter(({ actor: id }) => id !== OTHER.account_id)
    await h.platform.recheck(SPACE)
    expect(await member.next()).toEqual({ type: 'revoked', space_ids: [SPACE] })
    await h.platform.kernel.threads.open(actor(NICK), { space_id: SPACE, object_uri: GENERAL })
    await new Promise((done) => setTimeout(done, 30))
    expect(member.drain()).toEqual([])
  })

  it('disconnects live event sockets immediately when their device is revoked', async () => {
    const dev = await h.platform.accounts.registerDevice({
      account_id: OTHER.account_id,
      im_node_id: 'im_9xK2mPqR7vLK',
      device_name: 'Revocable laptop',
      device_kind: 'dsh_desktop',
      ed25519_pub: 'A'.repeat(43),
      x25519_pub: 'B'.repeat(43),
      enc_key_binding: 'C'.repeat(32),
    })
    const devToken = (
      await h.platform.localJwt!.issueAccessToken(OTHER, { device_id: dev.device_id })
    ).access_token
    const { listener, ready } = await Listener.enter(server.url, devToken)
    expect(ready).toEqual({ type: 'ready', account_id: OTHER.account_id })

    const revokeRes = await h.call('POST', `/platform/v1/me/devices/${dev.device_id}/revoke`, {
      token: await h.token(OTHER),
      body: {},
    })
    expect(revokeRes.status).toBe(200)
    expect(await listener.shut()).toEqual({ code: 4401, reason: 'Unauthorized' })
  })

  it('rechecks live collab connections when space.grant.set writes a grant', async () => {
    const rechecked: string[] = []
    const prev = h.platform.modules.doc.docs.live
    h.platform.modules.doc.docs.live = {
      onKept: prev?.onKept ?? (() => {}),
      onDropped: prev?.onDropped ?? (() => {}),
      onAccessChanged: (spaceId) => {
        rechecked.push(spaceId)
        prev?.onAccessChanged?.(spaceId)
      },
    }
    await h.call('POST', `/platform/v1/spaces/${SPACE}/enable-platform`, {
      token: await h.token(NICK),
      body: {},
    })
    const doc = await h.platform.modules.doc.docs.create(actor(NICK), {
      space_id: SPACE,
      title: 'Restricted doc',
      markdown: 'Body',
    })
    const res = await h.call('POST', `/platform/v1/spaces/${SPACE}/grants`, {
      token: await h.token(NICK),
      body: {
        object_uri: `obj:doc:${SPACE}:${doc.doc_id}`,
        principal_type: 'account',
        principal_id: NICK.account_id,
        permission: 'admin',
        override_mode: 'restrict',
      },
    })
    expect(res.status).toBe(200)
    expect(rechecked).toEqual([SPACE])
  })

  it('pushes space.state_changed and project.updated events to eligible subscribers', async () => {
    const coreMember = await enter(OTHER)
    const untagged = await enter(AGENT2)
    coreMember.send({ type: 'subscribe', space_ids: [SPACE] })
    untagged.send({ type: 'subscribe', space_ids: [SPACE] })
    await coreMember.next()
    await untagged.next()

    // Space-level event (space:<id>) must reach every subscribed member.
    await h.platform.kernel.events.emit({
      event_type: 'space.state_changed',
      actor: actor(NICK),
      space_id: SPACE,
      object_uri: `space:${SPACE}`,
      payload: { action: 'space.tag.create', room_state_version: 2 },
    })
    expect(await coreMember.next()).toMatchObject({
      event_type: 'space.state_changed',
      object_uri: `space:${SPACE}`,
    })
    expect(await untagged.next()).toMatchObject({
      event_type: 'space.state_changed',
      object_uri: `space:${SPACE}`,
    })

    // Project-level event (project:<space>:<id>) must reach coreMember (has tag_core) and NOT untagged.
    const proj = await h.platform.modules.work.projects.createProject(actor(NICK), {
      space_id: SPACE,
      project_key: 'CORE',
      name: 'Core Only',
      access_tags: ['tag_core'],
    })
    await h.platform.modules.work.projects.updateProject(actor(NICK), proj.project_id, {
      name: 'Core Only Renamed',
    })
    expect(await coreMember.next()).toMatchObject({
      event_type: 'work.updated',
      object_uri: `project:${SPACE}:${proj.project_id}`,
    })
    await new Promise((done) => setTimeout(done, 30))
    expect(untagged.drain()).toEqual([])
  })
})

describe('a shared port', () => {
  it('leaves other channels on the port to whoever answers them', async () => {
    // Every listener on the port is told of every handshake; what each does with it is its own.
    const seen: string[] = []
    server.server.on('upgrade', (request, socket) => {
      seen.push(request.url ?? '')
      // The platform's channels answer theirs; this one answers only its own path.
      if (request.url === '/ws/other') socket.destroy()
    })
    const member = await enter()
    member.send({ type: 'ping' })
    expect(await member.next()).toEqual({ type: 'pong' })

    const other = new WebSocket(`${server.url}/ws/other`)
    await once(other, 'error')
    await new Promise((done) => setTimeout(done, 30))
    expect(seen).toEqual(['/ws/events', '/ws/other'])
  })

  it('is not answered to a handshake the host refuses', async () => {
    const guarded = await openHost({
      mayUpgrade: (head) => head.origin === 'https://desktop.local',
    })
    const guardedServer = await guarded.listen()
    try {
      const refused = new WebSocket(`${guardedServer.url}/ws/events`, {
        origin: 'https://evil.example.test',
      })
      await once(refused, 'error')
      expect(refused.readyState).toBe(WebSocket.CLOSED)
      const allowed = new WebSocket(`${guardedServer.url}/ws/events`, {
        origin: 'https://desktop.local',
      })
      await once(allowed, 'open')
      allowed.close()
      // And the editor's channel is guarded the same way.
      const editor = new WebSocket(`${guardedServer.url}/ws/collab`, {
        origin: 'https://evil.example.test',
      })
      await once(editor, 'error')
    } finally {
      await guardedServer.close()
      await guarded.close()
    }
  })
})

// What a client is told of the channel itself is not an event, and takes no number.
it('numbers only events', async () => {
  const member = await enter()
  member.send({ type: 'subscribe', space_ids: [SPACE] })
  await member.next()
  member.send({ type: 'ping' })
  await member.next()
  const threads = h.platform.kernel.threads
  const thread = await threads.open(actor(NICK), { space_id: SPACE, object_uri: GENERAL })
  await threads.comment(actor(NICK), thread.thread_id, 'One.')
  await threads.comment(actor(NICK), thread.thread_id, 'Two.')
  const said = await threads.listComments(actor(NICK), thread.thread_id)
  // Opening the thread is a write too, told the same way: it names no comment yet.
  const frames = [await member.next(), await member.next(), await member.next()]
  expect(listOf(frames).map(({ seq, payload }) => [seq, recordOf(payload)['comment_id']])).toEqual([
    [1, null],
    [2, said[0]!.comment_id],
    [3, said[1]!.comment_id],
  ])
})
