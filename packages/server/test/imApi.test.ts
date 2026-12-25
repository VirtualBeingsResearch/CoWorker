import { describe, expect, it, vi } from 'vitest'
import { mountApp, createHarness } from './helpers/runtimeHarness.js'
import type { ServerAppOptions } from '../src/app.js'

const ADMIN = { authorization: 'Bearer adm-tok' }

describe('authenticated IM server API', () => {
  it('passes raw bytes and peer-bound headers to durable ingress', async () => {
    const harness = await createHarness({ adminToken: 'adm-tok' })
    const receive = vi.fn(async (body: Uint8Array, headers: Headers) => {
      expect([...body]).toEqual([0, 255, 1])
      expect(headers.get('x-im-node-id')).toBe('peer-node')
      return { status: 'delivered' as const }
    })
    const im = { receive } as unknown as NonNullable<ServerAppOptions['im']>
    const app = mountApp(harness, { im })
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
    const im = { receive } as unknown as NonNullable<ServerAppOptions['im']>
    const app = mountApp(harness, { im })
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
    } as unknown as NonNullable<ServerAppOptions['im']>
    const app = mountApp(harness, { im })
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
    } as unknown as NonNullable<ServerAppOptions['im']>
    const app = mountApp(harness, { im })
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

  it('writes and clears relay credentials without returning the secret', async () => {
    const harness = await createHarness({ adminToken: 'adm-tok' })
    const update = vi.fn(async (_nodeId: string, patch: Record<string, unknown>) => ({
      node_id: 'peer-node',
      ...patch,
      relay_token_configured: patch['relay_token'] !== null,
      ...(typeof patch['relay_token'] === 'string' ? { relay_token: patch['relay_token'] } : {}),
    }))
    const im = { peers: { update } } as unknown as NonNullable<ServerAppOptions['im']>
    const app = mountApp(harness, { im })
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
    } as unknown as NonNullable<ServerAppOptions['im']>
    const app = mountApp(harness, { im })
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
    } as unknown as NonNullable<ServerAppOptions['im']>
    const app = mountApp(harness, { im })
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
    } as unknown as NonNullable<ServerAppOptions['im']>
    const app = mountApp(harness, { im })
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
})
