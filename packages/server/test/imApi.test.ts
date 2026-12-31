import { describe, expect, it, vi } from 'vitest'
import { relayRouteAllowed } from '@coworker/plugin-net-relay'
import type { ImRuntime } from '@coworker/im-runtime'
import {
  ackImFramesRequest,
  receiveImFrameRequest,
  registerImAdminRoutes,
  streamImFramesRequest,
  type ImAdminRoutesDeps,
} from '@coworker/plugin-im'
import { ServerPluginDispatchers } from '../src/plugins/index.js'
import { mountApp, createHarness, type Harness } from './helpers/runtimeHarness.js'

const ADMIN = { authorization: 'Bearer adm-tok' }

/**
 * Test assembly: mounts the IM protocol and admin routes exactly the way
 * `builtin:im` does in production, against a stub runtime. (Pluginization
 * rule: test doubles go through the assembly layer; `createApp` itself has no
 * IM fallback.)
 */
function mountImApi(
  harness: Harness,
  im: ImRuntime,
  deps: Partial<ImAdminRoutesDeps> = {},
): ReturnType<typeof mountApp> {
  const dispatchers = new ServerPluginDispatchers()
  dispatchers.publicHttp.register('builtin:im', {
    method: 'POST',
    path: '/a2a',
    allowBeforeSetup: true,
    handler: ({ request, remoteAddress }) =>
      receiveImFrameRequest(request, im, remoteAddress ? { remoteAddress } : undefined),
  })
  dispatchers.publicHttp.register('builtin:im', {
    method: 'GET',
    path: '/a2a/stream',
    allowBeforeSetup: true,
    handler: ({ request }) => streamImFramesRequest(request, im),
  })
  dispatchers.publicHttp.register('builtin:im', {
    method: 'POST',
    path: '/a2a/ack',
    allowBeforeSetup: true,
    handler: ({ request }) => ackImFramesRequest(request, im),
  })
  registerImAdminRoutes(
    { registerRoute: (route) => dispatchers.adminHttp.register('builtin:im', route) },
    {
      getIm: () => im,
      resolveEndpointCandidates: async () => [],
      ...deps,
    },
  )
  return mountApp(harness, { pluginDispatchers: dispatchers })
}

describe('authenticated IM server API', () => {
  it('passes raw bytes and peer-bound headers to durable ingress', async () => {
    const harness = await createHarness({ adminToken: 'adm-tok' })
    const receive = vi.fn(async (body: Uint8Array, headers: Headers) => {
      expect([...body]).toEqual([0, 255, 1])
      expect(headers.get('x-im-node-id')).toBe('peer-node')
      return { status: 'delivered' as const }
    })
    const im = { receive } as unknown as ImRuntime
    const app = mountImApi(harness, im)
    try {
      const response = await app.request('/a2a', {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'x-im-node-id': 'peer-node',
          'x-im-timestamp': '1710000000000',
          'x-im-signature': 'signature',
        },
        body: new Uint8Array([0, 255, 1]),
      })
      expect(response.status).toBe(202)
      expect(await response.json()).toEqual({ accepted: true, status: 'delivered' })
      expect(receive).toHaveBeenCalledOnce()
    } finally {
      await harness.close()
    }
  })

  it('enforces the IM body cap before calling runtime', async () => {
    const harness = await createHarness({ adminToken: 'adm-tok' })
    const receive = vi.fn()
    const im = { receive } as unknown as ImRuntime
    const app = mountImApi(harness, im)
    try {
      const response = await app.request('/a2a', {
        method: 'POST',
        headers: { 'content-length': String(20 * 1024 * 1024 + 1) },
      })
      expect(response.status).toBe(413)
      expect(receive).not.toHaveBeenCalled()
    } finally {
      await harness.close()
    }
  })

  it('rejects invalid signed frames without leaking transport details', async () => {
    const harness = await createHarness({ adminToken: 'adm-tok' })
    const im = {
      receive: vi.fn(async () => {
        throw Object.assign(new Error('private peer key detail'), {
          status: 401,
          code: 'IM_SIGNATURE_INVALID',
        })
      }),
    } as unknown as ImRuntime
    const app = mountImApi(harness, im)
    try {
      const response = await app.request('/a2a', {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'x-im-node-id': 'peer-node',
          'x-im-timestamp': '1710000000000',
          'x-im-signature': 'invalid-signature',
        },
        body: new Uint8Array([0, 255, 1]),
      })
      expect(response.status).toBe(401)
      const payload = await response.text()
      expect(payload).not.toContain('private peer key detail')
      expect(payload).toContain('IM_SIGNATURE_INVALID')
    } finally {
      await harness.close()
    }
  })

  it('sanitizes other rejected transport errors', async () => {
    const harness = await createHarness({ adminToken: 'adm-tok' })
    const im = {
      receive: vi.fn(async () => {
        throw Object.assign(new Error('private peer key detail'), {
          status: 403,
          code: 'peer_forbidden',
        })
      }),
    } as unknown as ImRuntime
    const app = mountImApi(harness, im)
    try {
      const response = await app.request('/a2a', {
        method: 'POST',
        headers: {
          'x-im-node-id': 'peer-node',
          'x-im-timestamp': '1710000000000',
          'x-im-signature': 'signature',
        },
        body: '{}',
      })
      expect(response.status).toBe(403)
      const payload = await response.text()
      expect(payload).not.toContain('private peer key detail')
      expect(payload).toContain('peer_forbidden')
    } finally {
      await harness.close()
    }
  })

  it('unbinds a peer through the runtime and reports the room cleanup summary', async () => {
    const harness = await createHarness({ adminToken: 'adm-tok' })
    const removePeer = vi.fn(async (_nodeId: string) => ({
      removed: true,
      removedFromHostedRooms: 1,
      deletedHostedOwnerRooms: 0,
      leftRemoteRooms: 2,
    }))
    const im = { removePeer } as unknown as ImRuntime
    const app = mountImApi(harness, im)
    try {
      const removed = await app.request('/api/admin/im/peers/im_peer0000001', {
        method: 'DELETE',
        headers: ADMIN,
      })
      expect(removed.status).toBe(200)
      expect(await removed.json()).toEqual({
        deleted: true,
        removed: true,
        removedFromHostedRooms: 1,
        deletedHostedOwnerRooms: 0,
        leftRemoteRooms: 2,
      })
      expect(removePeer).toHaveBeenCalledWith('im_peer0000001')
    } finally {
      await harness.close()
    }
  })

  it('writes and clears relay credentials without returning the secret', async () => {
    const harness = await createHarness({ adminToken: 'adm-tok' })
    const update = vi.fn(async (_nodeId: string, patch: Record<string, unknown>) => ({
      node_id: 'peer-node',
      ...patch,
      relay_token_configured: patch['relay_token'] !== null,
      ...(typeof patch['relay_token'] === 'string' ? { relay_token: patch['relay_token'] } : {}),
    }))
    const im = { peers: { update } } as unknown as ImRuntime
    const app = mountImApi(harness, im)
    try {
      const configured = await app.request('/api/admin/im/peers/peer-node', {
        method: 'PATCH',
        headers: { ...ADMIN, 'content-type': 'application/json' },
        body: JSON.stringify({
          relay_url: 'https://relay.example/a2a',
          relay_token: 'write-only-secret',
        }),
      })
      expect(configured.status).toBe(200)
      const configuredText = await configured.text()
      expect(configuredText).not.toContain('write-only-secret')
      expect(configuredText).toContain('relay_token_configured')
      expect(update).toHaveBeenLastCalledWith('peer-node', {
        relay_url: 'https://relay.example/a2a',
        relay_token: 'write-only-secret',
      })

      const cleared = await app.request('/api/admin/im/peers/peer-node', {
        method: 'PATCH',
        headers: { ...ADMIN, 'content-type': 'application/json' },
        body: JSON.stringify({ relay_token: null }),
      })
      expect(cleared.status).toBe(200)
      expect(await cleared.json()).toMatchObject({ relay_token_configured: false })
    } finally {
      await harness.close()
    }
  })

  it('requires admin authorization for IM operations and redacts relay tokens', async () => {
    const harness = await createHarness({ adminToken: 'adm-tok' })
    const im = {
      publicIdentity: { node_id: 'local-node' },
      name: 'Local',
      settings: () => ({ allow_relay: false }),
      card: async () => ({ name: 'Local' }),
      peers: { list: () => [{ node_id: 'peer-node', relay_token: 'secret-outbound-token' }] },
    } as unknown as ImRuntime
    const app = mountImApi(harness, im)
    try {
      expect((await app.request('/api/admin/im/node')).status).toBe(401)
      const node = await app.request('/api/admin/im/node', { headers: ADMIN })
      expect(node.status).toBe(200)
      const peers = await app.request('/api/admin/im/peers', { headers: ADMIN })
      expect(peers.status).toBe(200)
      const text = await peers.text()
      expect(text).not.toContain('secret-outbound-token')
      expect(text).toContain('relay_token_configured')
    } finally {
      await harness.close()
    }
  })

  it('pre-checks pairing invite headers and enforces the 32 KiB pairing body cap on /a2a', async () => {
    const harness = await createHarness({ adminToken: 'adm-tok' })
    const canAcceptPairingRequestHeader = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
    const receive = vi.fn(async () => ({
      status: 'delivered' as const,
      pair_status: 'pending' as const,
    }))
    const im = {
      canAcceptPairingRequestHeader,
      receive,
    } as unknown as ImRuntime
    const app = mountImApi(harness, im)
    try {
      const denied = await app.request('/a2a', {
        method: 'POST',
        headers: {
          'x-im-node-id': 'im_aaaaaaaaaaaa',
          'x-im-pair-token-id': 'pair_aaaaaaaaaaaaaaaa',
        },
        body: '{}',
      })
      expect(denied.status).toBe(401)
      expect(receive).not.toHaveBeenCalled()

      const tooLarge = await app.request('/a2a', {
        method: 'POST',
        headers: {
          'x-im-node-id': 'im_aaaaaaaaaaaa',
          'x-im-pair-token-id': 'pair_aaaaaaaaaaaaaaaa',
          'content-length': String(32 * 1024 + 1),
        },
      })
      expect(tooLarge.status).toBe(413)
      expect(receive).not.toHaveBeenCalled()

      const accepted = await app.request('/a2a', {
        method: 'POST',
        headers: {
          'x-im-node-id': 'im_aaaaaaaaaaaa',
          'x-im-pair-token-id': 'pair_aaaaaaaaaaaaaaaa',
        },
        body: '{}',
      })
      expect(accepted.status).toBe(202)
      expect(await accepted.json()).toEqual({
        accepted: true,
        status: 'delivered',
        pair_status: 'pending',
      })
    } finally {
      await harness.close()
    }
  })

  it('exposes admin pairing invite and approval endpoints with authentication', async () => {
    const harness = await createHarness({ adminToken: 'adm-tok' })
    const im = {
      createPairInvite: vi.fn(async (input: Record<string, unknown>) => ({
        invite: {
          token_id: 'pair_aaaaaaaaaaaaaaaa',
          label: input['label'],
          mode: 'confirm',
          max_uses: 1,
          used_count: 0,
          pending_count: 0,
          status: 'active',
          created_at: '2026-01-01T00:00:00.000Z',
          expires_at: '2026-01-01T00:15:00.000Z',
        },
        invite_code: 'im-pair:v1:stub',
      })),
      listPairInvites: vi.fn(async () => []),
      revokePairInvite: vi.fn(async (id: string) => id === 'pair_aaaaaaaaaaaaaaaa'),
      listPairRequests: vi.fn(async () => []),
      approvePairRequest: vi.fn(async (id: string) => ({
        request: { request_id: id, status: 'accepted' },
        peer: { node_id: 'im_bbbbbbbbbbbb', relay_token: 'secret' },
      })),
      declinePairRequest: vi.fn(async (id: string) => ({ request_id: id, status: 'declined' })),
      addPairingCode: vi.fn(async () => ({
        peer: { node_id: 'im_bbbbbbbbbbbb', pairing_state: 'pending_outbound' },
        pair_status: 'pending',
      })),
    } as unknown as ImRuntime
    const app = mountImApi(harness, im)
    try {
      expect((await app.request('/api/admin/im/pair-invites')).status).toBe(401)
      expect((await app.request('/api/admin/im/pair-requests')).status).toBe(401)

      const created = await app.request('/api/admin/im/pair-invites', {
        method: 'POST',
        headers: { ...ADMIN, 'content-type': 'application/json' },
        body: JSON.stringify({ label: 'For Alice', ttl_ms: 900_000, max_uses: 1, mode: 'confirm' }),
      })
      expect(created.status).toBe(201)
      expect(await created.json()).toMatchObject({ invite_code: 'im-pair:v1:stub' })

      const revoked = await app.request('/api/admin/im/pair-invites/pair_aaaaaaaaaaaaaaaa', {
        method: 'DELETE',
        headers: ADMIN,
      })
      expect(revoked.status).toBe(200)
      expect(await revoked.json()).toEqual({ revoked: true })

      const missing = await app.request('/api/admin/im/pair-invites/pair_missing', {
        method: 'DELETE',
        headers: ADMIN,
      })
      expect(missing.status).toBe(404)

      const approved = await app.request('/api/admin/im/pair-requests/req-1/respond', {
        method: 'POST',
        headers: { ...ADMIN, 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'accept' }),
      })
      expect(approved.status).toBe(200)
      const approvedText = await approved.text()
      expect(approvedText).not.toContain('secret')

      const added = await app.request('/api/admin/im/peers', {
        method: 'POST',
        headers: { ...ADMIN, 'content-type': 'application/json' },
        body: JSON.stringify({ pairing_code: 'im-pair:v1:stub', note: 'hi' }),
      })
      expect(added.status).toBe(201)
      expect(await added.json()).toMatchObject({ pair_status: 'pending' })
    } finally {
      await harness.close()
    }
  })

  it('serves Ed25519-authenticated /a2a/stream + /a2a/ack and admin inspect/diagnose/network APIs', async () => {
    expect(relayRouteAllowed('GET', '/a2a/stream')).toBe(true)
    expect(relayRouteAllowed('POST', '/a2a/ack')).toBe(true)

    const harness = await createHarness({ adminToken: 'adm-tok' })
    let publicEndpoint: string | null = null
    const im = {
      identity: { node_id: 'im_server123456' },
      authenticateStreamRequest: vi.fn(
        async (_method: string, _path: string, _body: Uint8Array, headers: Headers) => {
          if (headers.get('x-im-signature') !== 'valid-sig') {
            throw Object.assign(new Error('IM_AUTH_FAILED'), { status: 401 })
          }
          return { nodeId: 'im_client123456', peer: { node_id: 'im_client123456' } }
        },
      ),
      openReverseStream: vi.fn(
        async (_nodeId: string, onFrame: (frame: Record<string, unknown>) => void) => {
          await onFrame({ type: 'peer.relay', event_id: 'evt_reverse_1' })
          return () => undefined
        },
      ),
      acknowledgeReverseFrames: vi.fn(async (_nodeId: string, ids: string[]) => ({ acked: ids })),
      inspectPairingCode: vi.fn(async (code: string) => ({
        valid: code.startsWith('im-pair:v1:'),
        kind: 'invite',
        warnings: ['loopback_only'],
      })),
      diagnose: vi.fn(async () => ({
        node: {
          node_id: 'im_server123456',
          name: 'Aster',
          reachability: 'direct',
          endpoints: publicEndpoint ? [publicEndpoint] : ['http://127.0.0.1:8000'],
          scope: publicEndpoint ? 'direct_https' : 'loopback_only',
          capabilities: { participant: true, relay: true, host: true },
        },
        peers: [],
        issues: [],
      })),
      pairingCode: vi.fn(async () => `im-id:v1:${publicEndpoint ?? 'local'}`),
      card: vi.fn(async () => ({
        name: 'Aster',
        url: publicEndpoint ?? 'http://127.0.0.1:8000',
      })),
    } as unknown as ImRuntime
    const app = mountImApi(harness, im, {
      getImPublicEndpoint: () => publicEndpoint,
      setImPublicEndpoint: (next) => {
        publicEndpoint = next
      },
      resolveEndpointCandidates: async () => [
        {
          kind: 'tailscale',
          label: 'Tailscale (box.tail.ts.net)',
          url: 'https://box.tail.ts.net/a2a',
        },
      ],
    })
    try {
      expect((await app.request('/a2a/stream')).status).toBe(401)
      expect(
        (
          await app.request('/a2a/ack', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ event_ids: ['evt_reverse_1'] }),
          })
        ).status,
      ).toBe(401)

      const abort = new AbortController()
      const streamRes = await app.request('/a2a/stream', {
        headers: { 'x-im-signature': 'valid-sig' },
        signal: abort.signal,
      })
      expect(streamRes.status).toBe(200)
      expect(streamRes.headers.get('content-type')).toContain('text/event-stream')
      const reader = streamRes.body!.getReader()
      let seen = ''
      while (!seen.includes('evt_reverse_1')) {
        const chunk = await reader.read()
        if (chunk.done) break
        seen += new TextDecoder().decode(chunk.value)
      }
      expect(seen).toContain('event: ready')
      expect(seen).toContain('event: frame')
      expect(seen).toContain('evt_reverse_1')
      abort.abort()
      await reader.cancel()

      const ackRes = await app.request('/a2a/ack', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-im-signature': 'valid-sig' },
        body: JSON.stringify({ event_ids: ['evt_reverse_1'] }),
      })
      expect(ackRes.status).toBe(200)
      expect(await ackRes.json()).toEqual({ ok: true, acked: ['evt_reverse_1'] })

      const inspectRes = await app.request('/api/admin/im/inspect', {
        method: 'POST',
        headers: { ...ADMIN, 'content-type': 'application/json' },
        body: JSON.stringify({ pairing_code: 'im-pair:v1:abc' }),
      })
      expect(inspectRes.status).toBe(200)
      expect(await inspectRes.json()).toMatchObject({ valid: true, warnings: ['loopback_only'] })

      const diagRes = await app.request('/api/admin/im/diagnose', { headers: ADMIN })
      expect(diagRes.status).toBe(200)
      expect(await diagRes.json()).toMatchObject({ node: { node_id: 'im_server123456' } })

      const netGet = await app.request('/api/admin/im/network', { headers: ADMIN })
      expect(netGet.status).toBe(200)
      expect(await netGet.json()).toMatchObject({
        public_endpoint: null,
        candidates: [{ kind: 'tailscale', url: 'https://box.tail.ts.net/a2a' }],
      })

      const badNet = await app.request('/api/admin/im/network', {
        method: 'PATCH',
        headers: { ...ADMIN, 'content-type': 'application/json' },
        body: JSON.stringify({ public_endpoint: 'http://192.168.1.10:8000' }),
      })
      expect(badNet.status).toBe(400)

      const goodNet = await app.request('/api/admin/im/network', {
        method: 'PATCH',
        headers: { ...ADMIN, 'content-type': 'application/json' },
        body: JSON.stringify({ public_endpoint: 'https://im.example.test' }),
      })
      expect(goodNet.status).toBe(200)
      expect(await goodNet.json()).toMatchObject({
        public_endpoint: 'https://im.example.test/a2a',
        effective_endpoint: 'https://im.example.test/a2a',
        endpoint_source: 'manual',
        scope: 'direct_https',
      })
    } finally {
      await harness.close()
    }
  })

  it('automatically derives the IM endpoint from an active Cloudflare Tunnel when unset', async () => {
    const harness = await createHarness({ adminToken: 'adm-tok' })
    let publicEndpoint: string | null = null
    let tunnelUrl = 'https://demo-node.trycloudflare.com'
    const resolvedPublic = () =>
      publicEndpoint ?? (tunnelUrl ? `${tunnelUrl.replace(/\/+$/u, '')}/a2a` : null)
    const im = {
      identity: { node_id: 'im_tunnel123456' },
      diagnose: vi.fn(async () => {
        const eff = resolvedPublic()
        return {
          node: {
            node_id: 'im_tunnel123456',
            name: 'TunnelNode',
            reachability: 'direct',
            endpoints: [...(eff ? [eff] : []), 'http://127.0.0.1:8000'],
            scope: eff ? 'direct_https' : 'loopback_only',
            capabilities: { participant: true, relay: true, host: true },
          },
          peers: [],
          issues: [],
        }
      }),
      pairingCode: vi.fn(async () => `im-id:v1:${resolvedPublic() ?? 'local'}`),
      card: vi.fn(async () => ({
        name: 'TunnelNode',
        url: resolvedPublic() ?? 'http://127.0.0.1:8000',
      })),
    } as unknown as ImRuntime
    const app = mountImApi(harness, im, {
      getImPublicEndpoint: () => publicEndpoint,
      setImPublicEndpoint: (next) => {
        publicEndpoint = next
      },
      // The tunnel is plugin-owned now: the network view reads its URL from
      // the injected read-only status service.
      getTunnelStatus: () => ({
        snapshot: () => ({
          mode: tunnelUrl.includes('trycloudflare.com') ? 'quick' : 'named',
          configured: true,
          phase: 'running',
          url: tunnelUrl,
          public_url: null,
          token_configured: true,
          protocol: 'auto',
        }),
      }),
      resolveEndpointCandidates: async () => [],
    })
    try {
      const autoNet = await app.request('/api/admin/im/network', { headers: ADMIN })
      expect(autoNet.status).toBe(200)
      expect(await autoNet.json()).toMatchObject({
        public_endpoint: null,
        effective_endpoint: 'https://demo-node.trycloudflare.com/a2a',
        endpoint_source: 'tunnel',
        tunnel_mode: 'quick',
        scope: 'direct_https',
        candidates: [],
      })

      const overridden = await app.request('/api/admin/im/network', {
        method: 'PATCH',
        headers: { ...ADMIN, 'content-type': 'application/json' },
        body: JSON.stringify({ public_endpoint: 'https://custom.example.test' }),
      })
      expect(overridden.status).toBe(200)
      expect(await overridden.json()).toMatchObject({
        public_endpoint: 'https://custom.example.test/a2a',
        effective_endpoint: 'https://custom.example.test/a2a',
        endpoint_source: 'manual',
        candidates: [{ kind: 'tunnel', url: 'https://demo-node.trycloudflare.com/a2a' }],
      })

      const restored = await app.request('/api/admin/im/network', {
        method: 'PATCH',
        headers: { ...ADMIN, 'content-type': 'application/json' },
        body: JSON.stringify({ public_endpoint: null }),
      })
      expect(restored.status).toBe(200)
      expect(await restored.json()).toMatchObject({
        public_endpoint: null,
        effective_endpoint: 'https://demo-node.trycloudflare.com/a2a',
        endpoint_source: 'tunnel',
        candidates: [],
      })

      tunnelUrl = ''
      const stopped = await app.request('/api/admin/im/network', { headers: ADMIN })
      expect(stopped.status).toBe(200)
      expect(await stopped.json()).toMatchObject({
        public_endpoint: null,
        effective_endpoint: null,
        endpoint_source: 'none',
        scope: 'loopback_only',
      })
    } finally {
      await harness.close()
    }
  })
})
