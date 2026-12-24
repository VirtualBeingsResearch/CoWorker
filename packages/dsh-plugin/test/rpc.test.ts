import { describe, expect, it, vi } from 'vitest'
import { createImApi } from '../src/client/api.js'
import { createImFetch } from '../src/host/fetch.js'
import { HumanImError, type HumanImRuntime } from '../src/host/im/runtime.js'
import { createImRpc, matchesImRpc } from '../src/host/rpc.js'
import { roomMethods, roomRpc } from '../src/host/roomRpc.js'
import { IM_ENDPOINT, IM_ROUTE } from '../src/wire.js'

const browser = { id: 'browser', principal: { kind: 'owner' } }
const signal = new AbortController().signal

function setup() {
  const me = { nodeId: 'im_self', actorId: 'default', endpoint: 'loopback', pairingCode: 'public' }
  const ops = {
    identity: vi.fn(() => me),
    listPeers: vi.fn(() => []),
    addPairing: vi.fn(),
    listChatPreviews: vi.fn(() => ({ latest: [], inbound: [] })),
    listMessages: vi.fn(() => []),
    deleteDm: vi.fn(() => true),
    sendDm: vi.fn(),
  }
  const open = vi.fn(async () => ops)
  return { open, ops, me, rpc: createImRpc(open) }
}

describe('Coworker IM RPC', () => {
  it('routes validated room-scoped private chat deletion through the room RPC table', () => {
    expect(roomMethods.has('deleteRoomDm')).toBe(true)
    const deleteRoomDm = vi.fn(() => true)
    const runtime = { deleteRoomDm } as unknown as HumanImRuntime
    const fields = { roomId: 'room', hostNodeId: 'host', peerNodeId: 'peer', actorId: 'human' }
    expect(roomRpc(runtime, 'deleteRoomDm', fields)).toBe(true)
    expect(deleteRoomDm).toHaveBeenCalledWith(fields)
    expect(() => roomRpc(runtime, 'deleteRoomDm', { ...fields, roomId: '' })).toThrow(
      'invalid_request',
    )
  })

  it('routes inbox record removal through the room RPC table', () => {
    expect(roomMethods.has('removeRoomInbox')).toBe(true)
    const removeRoomInbox = vi.fn(() => ({ removed: 2 }))
    const runtime = { removeRoomInbox } as unknown as HumanImRuntime
    expect(roomRpc(runtime, 'removeRoomInbox', { ids: ['first', 'second'] })).toEqual({
      removed: 2,
    })
    expect(removeRoomInbox).toHaveBeenCalledWith(['first', 'second'])
    expect(() => roomRpc(runtime, 'removeRoomInbox', { ids: ['first', ''] })).toThrow(
      'invalid_request',
    )
  })

  it('admits authenticated owner peers by principal, not by the in-process browserPeer id', async () => {
    const { rpc, open } = setup()
    // DSH Desktop authenticates its page as an owner Peer separate from connection.browserPeer.
    await expect(
      rpc('coworkerIm.identity', {}, signal, {
        id: 'desktop-authenticated-session',
        principal: { kind: 'owner' },
      }),
    ).resolves.toMatchObject({ ok: true })
    expect(open).toHaveBeenCalledTimes(1)
    for (const peer of [
      { id: 'api', principal: { kind: 'api' } },
      { id: 'browser', principal: { kind: 'guest' } },
    ]) {
      await expect(rpc('coworkerIm.identity', {}, signal, peer)).resolves.toMatchObject({
        ok: false,
        error: { code: 'forbidden' },
      })
    }
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('keeps management, recovery and routing operations behind the same owner check', async () => {
    const { open } = setup()
    const extension = vi.fn(async () => ({ configured: true }))
    const rpc = createImRpc(open, extension)
    const owner = { id: 'desktop-authenticated-session', principal: { kind: 'owner' } }
    for (const method of [
      'identity.restore',
      'relayRoutes.set',
      'listHostedRooms',
      'retireHostedRoom',
    ]) {
      await expect(
        rpc(`coworkerIm.${method}`, {}, signal, { id: 'guest', principal: { kind: 'guest' } }),
      ).resolves.toMatchObject({ ok: false, error: { code: 'forbidden' } })
    }
    expect(extension).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
    await expect(rpc('coworkerIm.identity.restore', {}, signal, owner)).resolves.toEqual({
      ok: true,
      value: { configured: true },
    })
    expect(extension).toHaveBeenCalledWith('identity.restore', {}, signal, { origin: null })
  })

  it('routes only its RPC namespace and validates wire inputs', async () => {
    const { rpc, open, me, ops } = setup()
    expect(matchesImRpc('coworkerIm.identity')).toBe(true)
    expect(matchesImRpc('other.coworkerIm.identity')).toBe(false)
    await expect(rpc('coworkerIm.identity', [], signal, browser)).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    })
    await expect(
      rpc('coworkerIm.addPairing', { code: 123 }, signal, browser),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'invalid_pairing' },
    })
    expect(open).not.toHaveBeenCalled()
    await expect(rpc('coworkerIm.identity', {}, signal, browser)).resolves.toEqual({
      ok: true,
      value: me,
    })
    await expect(
      rpc('coworkerIm.listMessages', { peerNodeId: 'im_peer', actorId: 'main' }, signal, browser),
    ).resolves.toEqual({ ok: true, value: [] })
    expect(ops.listMessages).toHaveBeenCalledWith('im_peer', 'main')
    await expect(
      rpc('coworkerIm.deleteDm', { peerNodeId: 'im_peer', actorId: 'main' }, signal, browser),
    ).resolves.toEqual({ ok: true, value: true })
    expect(ops.deleteDm).toHaveBeenCalledWith('im_peer', 'main')
  })

  it('returns known failure codes and keeps internal error details on the Host', async () => {
    const { rpc, ops } = setup()
    const send = () =>
      rpc(
        'coworkerIm.sendDm',
        { peerNodeId: 'im_peer', actorId: 'main', text: 'hello' },
        signal,
        browser,
      )
    ops.sendDm.mockRejectedValueOnce(new HumanImError('outbox_full'))
    await expect(send()).resolves.toMatchObject({ ok: false, error: { code: 'outbox_full' } })
    ops.sendDm.mockRejectedValueOnce(new Error('internal profile path'))
    await expect(send()).resolves.toEqual({
      ok: false,
      error: { code: 'unavailable', message: 'unavailable', details: {} },
    })
  })
})

const makeRequest = (body: string) =>
  new Request(`http://127.0.0.1${IM_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  })

describe('Coworker IM Fetch route', () => {
  it('applies the default request timeout budget for room actions', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(signal)
    const api = createImApi({ call: async () => ({ ok: true, value: {} }) })
    try {
      await api.invoke('roomAction', { action: 'room.settings' }, signal)
      expect(timeout).toHaveBeenLastCalledWith(25_000)
    } finally {
      timeout.mockRestore()
    }
  })
  it('round-trips the Client API through the DSH unary envelope', async () => {
    const { me, rpc } = setup()
    const handler = createImFetch(() => ({ peer: browser }), rpc)
    const api = createImApi({
      async call(channel, method, payload) {
        expect(`${channel}/${method}`).toEqual(IM_ROUTE)
        const response = await handler(
          makeRequest(JSON.stringify({ type: 'client-request', rpcId: 'rpc-id', method, payload })),
        )
        expect(response.status).toBe(200)
        expect(response.headers.get('cache-control')).toBe('no-store')
        const envelope = await response.json()
        expect(envelope).toMatchObject({ type: 'server-response', rpcId: 'rpc-id' })
        if (typeof envelope !== 'object' || envelope === null || !('result' in envelope)) {
          throw new Error('Missing RPC result')
        }
        const { result } = envelope
        if (
          typeof result === 'object' &&
          result !== null &&
          'ok' in result &&
          result.ok === true &&
          'value' in result
        ) {
          return { ok: true, value: result.value }
        }
        throw new Error('Expected a successful RPC result')
      },
    })
    await expect(api.snapshot(signal)).resolves.toEqual({ local: me, peers: [] })
    await expect(api.chatPreviews(signal)).resolves.toEqual({ latest: [], inbound: [] })
  })

  it('rejects unauthenticated, oversized and malformed input before runtime dispatch', async () => {
    const { open, rpc } = setup()
    const unauthenticated = createImFetch(() => ({ rejection: 401 }), rpc)
    expect((await unauthenticated(makeRequest('{}'))).status).toBe(401)
    const handler = createImFetch(() => ({ peer: browser }), rpc)
    expect((await handler(makeRequest(' '.repeat(120 * 1024)))).status).toBe(413)
    expect((await handler(makeRequest('['))).status).toBe(400)
    const input = { type: 'client-request', rpcId: 'rpc-id', method: IM_ENDPOINT, payload: {} }
    expect((await handler(makeRequest(JSON.stringify(input)))).status).toBe(400)
    expect(open).not.toHaveBeenCalled()
  })
})
