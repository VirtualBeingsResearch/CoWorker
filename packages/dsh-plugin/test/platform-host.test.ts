/**
 * The collaboration platform inside the DSH Host (TC-HOST-03), and who may
 * reach it (TC-SEC-02).
 *
 * What is put together here is what the plugin's entry point puts together:
 * the node is started tied to the platform, the platform opens beside it on
 * `127.0.0.1`, and the DSH client asks for the platform over the owner's own
 * RPC. Nothing else is on the network: the node has no public endpoint, and
 * the platform has no provider.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { LocalJwtAuthority } from '@coworker/platform-core'
import { bearerOf, PLATFORM_PROTOCOL, tokenOfProtocols } from '@coworker/platform-core/local'
import { createImFetch } from '../src/host/fetch.js'
import { HumanImRuntime, type HumanCredentials } from '../src/host/im/runtime.js'
import {
  LocalPlatformHost,
  platformHooksOf,
  platformOpening,
  platformSealingKey,
} from '../src/host/platform.js'
import { createImRpc, type RpcPeer } from '../src/host/rpc.js'
import { EventsChannel, type EventFrame } from '../../platform-ui/src/client/events.js'

const credentialKey = 'coworker/human-identity'
const LOOPBACK = '127.0.0.1'
/** Where the DSH client's page is served from. */
const CLIENT = 'http://127.0.0.1:5173'

class TestCredentials implements HumanCredentials {
  private current: Awaited<ReturnType<HumanCredentials['modifyRecord']>>
  modifyRecord(key: string, mutate: Parameters<HumanCredentials['modifyRecord']>[1]) {
    expect(key).toBe(credentialKey)
    return Promise.resolve(mutate(this.current)).then((next) => {
      if (next) this.current = next
      return this.current
    })
  }
}

interface Answer {
  status: number
  headers: IncomingHttpHeaders
  text: string
}

/** Asks the loopback server as a client would, with every header said by hand. */
const ask = (
  port: number,
  request: { method: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<Answer> =>
  new Promise((resolve, reject) => {
    const sent = httpRequest(
      {
        host: LOOPBACK,
        port,
        method: request.method,
        path: request.path,
        headers: request.headers,
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          }),
        )
      },
    )
    sent.once('error', reject)
    sent.end(request.body)
  })

/** The status a WebSocket handshake was answered with: `101` when it opened. */
const handshake = (
  port: number,
  path: string,
  options: { token?: string; origin?: string; host?: string; protocol?: boolean },
): Promise<number> =>
  new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://${LOOPBACK}:${port}${path}`, {
      ...(options.protocol === false
        ? {}
        : {
            protocols: [PLATFORM_PROTOCOL, ...(options.token ? [`bearer.${options.token}`] : [])],
          }),
      headers: {
        // `Host` is said by hand too, unless the test says another one.
        ...(options.host ? { host: options.host } : {}),
        ...(options.origin ? { origin: options.origin } : {}),
      },
      handshakeTimeout: 5_000,
    })
    socket.once('open', () => {
      socket.close()
      resolve(101)
    })
    socket.once('unexpected-response', (_request, response) => {
      socket.terminate()
      resolve(response.statusCode ?? 0)
    })
    socket.once('error', (error: Error & { code?: string }) => {
      if (error.code === 'ECONNREFUSED') resolve(0)
      else reject(error)
    })
  })

describe('the collaboration platform inside the DSH Host', () => {
  let directory: string
  let credentials: TestCredentials
  let im: HumanImRuntime
  let host: LocalPlatformHost
  let port: number
  let session: ReturnType<LocalPlatformHost['session']>
  const json = (body: unknown) => JSON.stringify(body)
  const api = (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) =>
    ask(port, {
      method,
      path: `/platform/v1${path}`,
      headers: {
        authorization: `Bearer ${session.session_token}`,
        origin: CLIENT,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...extra,
      },
      ...(body === undefined ? {} : { body: json(body) }),
    })

  const start = async (): Promise<void> => {
    const opening = platformOpening()
    im = await HumanImRuntime.start({
      credentials,
      credentialKey,
      databasePath: join(directory, 'messages.sqlite'),
      label: 'Nick',
      platform: platformHooksOf(opening),
    })
    host = await LocalPlatformHost.open({
      node: im.platformNode(),
      opening,
      directory: join(directory, 'platform'),
    })
    port = Number(new URL(host.url).port)
    session = host.session(CLIENT)
  }

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dsh-platform-'))
    credentials = new TestCredentials()
    await start()
  }, 60_000)

  afterAll(async () => {
    await host?.close().catch(() => undefined)
    await im?.close().catch(() => undefined)
    if (directory) await rm(directory, { recursive: true, force: true })
  })

  it('opens beside the node, on this machine’s loopback and nowhere else', () => {
    expect(host.url).toBe(`http://${LOOPBACK}:${port}`)
    // The person at the device is an account whose address names nobody on any other device.
    expect(session).toMatchObject({
      url: host.url,
      protocol: PLATFORM_PROTOCOL,
      account: {
        handle: 'nick',
        display_name: 'Nick',
        kind: 'human',
        address: `@nick@${im.identity().nodeId}.local`,
      },
    })
    expect(session.session_token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(im.identity().actorId).toBe('default')
    expect(host.platform.capabilities).toMatchObject({
      kind: 'desktop',
      public_webhooks: false,
      oauth_issuer: null,
      external_login: false,
      storage: { dialect: 'sqlite', blob: 'local' },
    })
  })

  it('answers only the address it is at, on any other interface of this machine', async () => {
    const elsewhere = Object.values(networkInterfaces())
      .flat()
      .find((address) => address && address.family === 'IPv4' && !address.internal)?.address
    if (!elsewhere) return
    const refused = await new Promise<number | null>((resolve) => {
      const probe = httpRequest(
        { host: elsewhere, port, method: 'GET', path: '/platform/health', timeout: 2_000 },
        (response) => {
          response.resume()
          resolve(response.statusCode ?? 0)
        },
      )
      probe.once('error', () => resolve(null))
      probe.once('timeout', () => {
        probe.destroy()
        resolve(null)
      })
      probe.end()
    })
    expect(refused).toBeNull()
  })

  it('lets nobody in without a token it issued, from a page it was not told of, or for another address (TC-SEC-02)', async () => {
    const evil = 'https://evil.test'
    // No token.
    expect(
      (await ask(port, { method: 'GET', path: '/platform/v1/me', headers: { origin: CLIENT } }))
        .status,
    ).toBe(403)
    // A token nobody issued, and one that looks like another's.
    expect(
      (
        await ask(port, {
          method: 'GET',
          path: '/platform/v1/me',
          headers: {
            origin: CLIENT,
            authorization: 'Bearer AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
          },
        })
      ).status,
    ).toBe(403)
    // A page the client was not served from, with a good token.
    expect((await api('GET', '/me', undefined, { origin: evil })).status).toBe(403)
    // For another address, with a good token: a name that resolves here is not this address.
    expect((await api('GET', '/me', undefined, { host: 'evil.test' })).status).toBe(403)
    expect((await api('GET', '/me', undefined, { host: `localhost:${port}` })).status).toBe(403)
    // Nothing is said of which one failed, and nothing is kept.
    const refused = await api('GET', '/me', undefined, { origin: evil })
    expect([refused.status, refused.headers['content-type'], refused.text]).toEqual([
      403,
      'application/json; charset=utf-8',
      JSON.stringify({ error: { code: 'forbidden', message: 'forbidden', details: {} } }),
    ])
    expect(refused.headers['access-control-allow-origin']).toBeUndefined()
    // The two channels, by handshake.
    for (const path of ['/ws/collab', '/ws/events']) {
      expect(await handshake(port, path, { origin: CLIENT })).toBe(403)
      expect(await handshake(port, path, { token: session.session_token, origin: evil })).toBe(403)
      expect(
        await handshake(port, path, {
          token: session.session_token,
          origin: CLIENT,
          host: 'evil.test',
        }),
      ).toBe(403)
      expect(
        await handshake(port, path, {
          token: session.session_token,
          origin: CLIENT,
          protocol: false,
        }),
      ).toBe(403)
    }
    // What a browser asks before a request with a token in it is answered for the client's page, and for no other.
    const preflight = {
      method: 'OPTIONS',
      path: '/platform/v1/me',
      headers: {
        origin: CLIENT,
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'authorization',
      },
    }
    const allowed = await ask(port, preflight)
    expect([
      allowed.status,
      allowed.headers['access-control-allow-origin'],
      allowed.headers['access-control-allow-headers'],
    ]).toEqual([204, CLIENT, 'authorization, content-type, x-request-id'])
    expect(
      (await ask(port, { ...preflight, headers: { ...preflight.headers, origin: evil } })).status,
    ).toBe(403)
  })

  it('reads and writes a document, a board and a search over the loopback, in the node’s own Spaces (TC-HOST-03)', async () => {
    const me = await api('GET', '/me')
    expect(me.status).toBe(200)
    expect(me.headers['access-control-allow-origin']).toBe(CLIENT)
    expect(me.headers['access-control-expose-headers']).toContain('x-space-bundle-sha256')
    expect(JSON.parse(me.text)['account']).toMatchObject({
      account_id: session.account.account_id,
      handle: 'nick',
    })

    // A Space opened through the platform is the node's own.
    const made = await api('POST', '/spaces', { name: 'Made on this device' })
    expect(made.status).toBe(201)
    const spaceId = String(JSON.parse(made.text)['space']['space_id'])
    expect(im.listRooms().map((room) => room.room_id)).toContain(spaceId)
    // …and one the node opened itself is the platform's, with the person as the member they are.
    const own = await im.createRoom({ kind: 'space', name: 'Opened through the node' })
    const listed = await api('GET', '/me')
    expect(JSON.parse(listed.text)['spaces']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ space_id: spaceId, role: 'owner' }),
        expect.objectContaining({ space_id: own.room_id, role: 'owner' }),
      ]),
    )
    const snapshot = await host.spaces.spaces.space(String(own.room_id))
    expect(snapshot).toMatchObject({
      owner_member_id: `${session.account.account_id}@${im.identity().nodeId}`,
      members: [{ actor: session.account.account_id }],
    })

    // A document.
    const target = `space:${spaceId}`
    const doc = await api('POST', '/actions', {
      action: 'space.doc.create',
      target,
      input: { title: 'Release notes', markdown: '# Hello\n\nWritten on this device.' },
    })
    expect(doc.status).toBe(200)
    const docUri = String(JSON.parse(doc.text)['result']['uri'])
    const read = await api('POST', '/actions', { action: 'doc.read', target: docUri })
    expect(read.status).toBe(200)
    expect(read.text).toContain('Written on this device.')

    // A board, with an item on it.
    const project = await api('POST', '/actions', {
      action: 'space.project.create',
      target,
      input: { project_key: 'launch', name: 'Launch' },
    })
    expect(project.status).toBe(200)
    const projectId = String(JSON.parse(project.text)['result']['project_id'])
    const item = await api('POST', '/actions', {
      action: 'work.create',
      target: `project:${spaceId}:${projectId}`,
      input: { title: 'Ship it' },
    })
    expect(item.status).toBe(200)
    expect(JSON.parse(item.text)['result']).toMatchObject({ title: 'Ship it' })

    // A search finds what was written.
    const found = await api('GET', `/search?space_id=${spaceId}&q=Release`)
    expect(found.status).toBe(200)
    expect(found.text).toContain('Release notes')
    // …and nothing is written by hand where the platform keeps it.
    const wrong = await api('POST', '/actions', {
      action: 'doc.read',
      target: `obj:doc:${own.room_id}:${docUri.split(':').pop()}`,
    })
    // It is not this Space's: whether that is said as not found or as not allowed, nothing of it is given.
    expect([403, 404]).toContain(wrong.status)
    expect(JSON.parse(wrong.text)['error']['code']).not.toBe('internal_error')
  })

  it('shows a chat of a Space as the node keeps it, and says something in it as the person at the device (TC-HOST-03)', async () => {
    const nodeId = im.identity().nodeId
    const space = await im.createRoom({ kind: 'space', name: 'Chats on this device' })
    const spaceId = String(space.room_id)
    const made = await im.roomAction(spaceId, nodeId, 'space.room.create', {
      kind: 'group',
      name: 'general',
    })
    expect(made).toMatchObject({ status: 'accepted', result: { child: { kind: 'group' } } })
    const roomId = String(
      im.listRooms().find((room) => room.kind === 'group' && room.name === 'general')!.room_id,
    )
    const uri = `obj:im:${spaceId}:${roomId}`
    expect((await im.postRoom(roomId, nodeId, 'Morning.', {}))['status']).toBe('accepted')

    // A client that shows the chat reads what the node keeps, as the person at the device sees it.
    const read = await api('POST', '/actions', { action: 'im.messages', target: uri })
    expect(read.status).toBe(200)
    const page = JSON.parse(read.text)['result']
    expect(page['room']).toMatchObject({ kind: 'group', name: 'general', host_node_id: nodeId })
    expect(page['messages']).toEqual([
      expect.objectContaining({
        seq: 1,
        text: 'Morning.',
        actor_id: session.account.account_id,
      }),
    ])
    expect(page['latest_seq']).toBe(1)
    // Asked of what came after a message, that is all it is told.
    const since = await api('POST', '/actions', {
      action: 'im.messages',
      target: uri,
      input: { since_seq: 1 },
    })
    expect(JSON.parse(since.text)['result']['messages']).toEqual([])

    // The plugin's page follows the Space on the channel it keeps — its own, as it is written — and is told when
    // something is said in the chat.
    const told = await new Promise<{ frame: EventFrame; lines: number }>((resolve, reject) => {
      // Every line is asked for the token first: one ask is one line.
      let lines = 0
      let held: string | undefined
      // Set once the channel is made, and read by what it is told until then.
      const waiting: { id?: ReturnType<typeof setTimeout> } = {}
      const channel = new EventsChannel({
        // As the plugin's page holds its session: asked of the host once, and held.
        bearer: {
          origin: host.url,
          kind: 'desktop',
          token: async () => {
            lines += 1
            return (held ??= host.session(CLIENT).session_token)
          },
        },
        url: `ws://${LOOPBACK}:${port}/ws/events`,
        onFrame: (frame) => {
          if (frame.event_type !== 'im.message') return
          clearTimeout(waiting.id)
          channel.close()
          resolve({ frame, lines })
        },
        onNotice: (notice) => {
          // Following the Space: said by the platform, as the person — in a Space where the platform is off.
          if (notice.type !== 'subscribed') return
          void api('POST', '/actions', {
            action: 'im.send',
            target: uri,
            input: { text: 'Afternoon.' },
          }).catch((error: unknown) => {
            clearTimeout(waiting.id)
            channel.close()
            reject(error instanceof Error ? error : new Error(String(error)))
          })
        },
      })
      waiting.id = setTimeout(() => {
        channel.close()
        reject(new Error('The page was not told of the message'))
      }, 10_000)
      channel.setSpaces([spaceId])
      channel.open()
    })
    expect(told.frame).toMatchObject({ space_id: spaceId, object_uri: uri, payload: { seq: 2 } })
    // …on the one line the page opened. A page that said what it followed before it said who it was had every
    // line closed at once and made another — hundreds a second — and was never told a thing.
    expect(told.lines).toBe(1)

    // …and it is the node's own chat that keeps it, read by the node as any other message.
    const kept = im.listRooms().find((room) => room.room_id === roomId)
    expect(kept?.messages.map(({ content }) => content)).toEqual(['Morning.', 'Afternoon.'])
    const again = JSON.parse(
      (await api('POST', '/actions', { action: 'im.messages', target: uri })).text,
    )['result']['messages'] as { seq: number; text: string; actor_id: string }[]
    expect(again.map(({ seq, text }) => [seq, text])).toEqual([
      [1, 'Morning.'],
      [2, 'Afternoon.'],
    ])
    // Said by the person's account, as the node names them.
    expect(again[1]!.actor_id).toBe(session.account.account_id)
  })

  it('lets the client in over both channels, with the token named in the handshake', async () => {
    for (const path of ['/ws/collab', '/ws/events']) {
      expect(await handshake(port, path, { token: session.session_token, origin: CLIENT })).toBe(
        101,
      )
      // The page it was served from may also come without saying so, when it asks for itself.
      expect(await handshake(port, path, { token: session.session_token })).toBe(101)
    }
  })

  it('issues a new token each time the client asks, and keeps the ones it asked for before', async () => {
    const before = session.session_token
    session = host.session(CLIENT)
    expect(session.session_token).not.toBe(before)
    expect((await api('GET', '/me', undefined, { authorization: `Bearer ${before}` })).status).toBe(
      200,
    )
    const again = await handshake(port, '/ws/events', { token: before, origin: CLIENT })
    expect(again).toBe(101)
  })

  it('lets in a partner paired with the node by a token its own authority signed, and nobody else by one', async () => {
    const nodeId = im.identity().nodeId
    // The CoWorker on this machine is an account of this node, as any partner paired with it is.
    const partner = await host.platform.accounts.localAccount({
      im_node_id: nodeId,
      handle: 'coworker',
      display_name: 'CoWorker',
      kind: 'agent',
    })
    const { access_token } = await host.platform.localJwt!.issueAccessToken(partner)
    // It is longer than any session token, and is read as a bearer all the same: from a header, and from a handshake.
    expect(access_token.length).toBeGreaterThan(512)
    expect(bearerOf(`Bearer ${access_token}`)).toBe(access_token)
    expect(tokenOfProtocols(`${PLATFORM_PROTOCOL}, bearer.${access_token}`)).toBe(access_token)
    const as = (token: string, headers: Record<string, string> = {}) =>
      ask(port, {
        method: 'GET',
        path: '/platform/v1/me',
        headers: { authorization: `Bearer ${token}`, ...headers },
      })
    // From no page at all — a process on this machine — and from the client's own page: as the partner.
    const mine = await as(access_token)
    expect(mine.status).toBe(200)
    expect(JSON.parse(mine.text)['account']).toMatchObject({
      account_id: partner.account_id,
      handle: 'coworker',
    })
    expect((await as(access_token, { origin: CLIENT })).status).toBe(200)
    // From a page the client was not served from, or for another address: refused as any token is.
    const notFrom: Record<string, string>[] = [
      { origin: 'https://evil.test' },
      { 'sec-fetch-site': 'cross-site' },
      { host: 'evil.test' },
      { host: `localhost:${port}` },
    ]
    for (const headers of notFrom) {
      expect((await as(access_token, headers)).status, JSON.stringify(headers)).toBe(403)
    }
    for (const path of ['/ws/collab', '/ws/events']) {
      expect(await handshake(port, path, { token: access_token })).toBe(101)
      expect(await handshake(port, path, { token: access_token, origin: CLIENT })).toBe(101)
      expect(
        await handshake(port, path, { token: access_token, origin: 'https://evil.test' }),
      ).toBe(403)
      expect(await handshake(port, path, { token: access_token, host: 'evil.test' })).toBe(403)
    }
    // A token this node did not sign is nobody's, whatever it looks like: another node's, this
    // node's with its signature changed, and this node's own from a sitting that is over.
    const elsewhere = await LocalJwtAuthority.open({ im_node_id: 'im_4BmT7cQz2XeA' })
    const over = await LocalJwtAuthority.open({
      im_node_id: nodeId,
      store: host.platform.store.repos.signingKeys,
      sealingKey: platformSealingKey(im.platformNode()),
      now: () => new Date(Date.now() - 2 * 3_600_000),
    })
    const nobody = [
      (await elsewhere.issueAccessToken(partner)).access_token,
      `${access_token.slice(0, -2)}${access_token.endsWith('AA') ? 'BB' : 'AA'}`,
      (await over.issueAccessToken(partner)).access_token,
    ]
    for (const token of nobody) {
      expect((await as(token)).status).toBe(403)
      expect(await handshake(port, '/ws/events', { token })).toBe(403)
    }
  })

  it('is the same person, with the same Spaces and the same document, after a restart', async () => {
    const accountId = session.account.account_id
    // The Spaces the node keeps; a chat inside one of them is a room of that Space and no Space.
    const spacesOf = () =>
      im
        .listRooms()
        .filter((room) => room.kind === 'space')
        .map((room) => room.room_id)
        .sort()
    const spaces = spacesOf()
    await host.close()
    await im.close()
    await start()
    expect(session.account).toMatchObject({
      account_id: accountId,
      address: `@nick@${im.identity().nodeId}.local`,
    })
    expect(spacesOf()).toEqual(spaces)
    const me = await api('GET', '/me')
    expect(JSON.parse(me.text)['spaces']).toHaveLength(spaces.length)
  }, 60_000)
})

describe('who may ask the host for the platform', () => {
  const owner: RpcPeer = { id: 'browser-1', principal: { kind: 'owner' } }
  const asked: Array<{ method: string; context: { origin: string | null } }> = []
  const extension = async (
    method: string,
    _fields: Record<string, unknown>,
    _signal: AbortSignal,
    context: { origin: string | null },
  ) => {
    asked.push({ method, context })
    return { url: 'http://127.0.0.1:40000', session_token: 'x'.repeat(43) }
  }
  const rpc = createImRpc('browser-1', () => Promise.reject(new Error('not needed')), extension)
  const payload = {}

  it('is the owner’s own page, and nobody else (TC-HOST-03)', async () => {
    const signal = new AbortController().signal
    for (const peer of [
      { id: 'browser-2', principal: { kind: 'owner' } },
      { id: 'browser-1', principal: { kind: 'client' } },
      { id: 'someone-else', principal: { kind: 'api' } },
    ]) {
      expect(await rpc('coworkerIm.platformBootstrap', payload, signal, peer as RpcPeer)).toEqual(
        expect.objectContaining({
          ok: false,
          error: expect.objectContaining({ code: 'forbidden' }),
        }),
      )
    }
    expect(asked).toEqual([])
    expect(
      await rpc('coworkerIm.platformBootstrap', payload, signal, owner, { origin: CLIENT }),
    ).toEqual(
      expect.objectContaining({
        ok: true,
        value: expect.objectContaining({ session_token: 'x'.repeat(43) }),
      }),
    )
    expect(asked).toEqual([{ method: 'platformBootstrap', context: { origin: CLIENT } }])
  })

  it('is told where the owner’s page is served from by the request, and by nothing in its body', async () => {
    const seen: Array<string | null> = []
    const rpc = createImRpc(
      'browser-1',
      () => Promise.reject(new Error('not needed')),
      async (method, _fields, _signal, context) => {
        expect(method).toBe('platformBootstrap')
        seen.push(context.origin)
        return null
      },
    )
    const fetch = createImFetch(() => ({ peer: owner }), rpc)
    const send = (headers: Record<string, string>, payload: unknown = {}) =>
      fetch(
        new Request('http://dsh.local/coworker-im', {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify({
            type: 'client-request',
            rpcId: 'r1',
            method: 'coworker-im',
            payload: { method: 'platformBootstrap', payload },
          }),
        }),
      )
    expect(
      (
        await send(
          { origin: CLIENT, 'x-forwarded-host': 'evil.test' },
          { origin: 'https://evil.test' },
        )
      ).status,
    ).toBe(200)
    expect((await send({})).status).toBe(200)
    expect(seen).toEqual([CLIENT, null])
  })
})
