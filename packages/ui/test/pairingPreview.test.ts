import { describe, expect, it } from 'vitest'
import { parsePairingPreview } from '../src/node-admin/pairingPreview.js'

function encodeBase64Url(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

function makeCard(
  overrides: {
    nodeId?: string
    name?: string
    url?: string
    endpoints?: string[]
    reachability?: 'direct' | 'outbound_only'
  } = {},
) {
  return {
    name: overrides.name ?? 'Aster',
    description: '',
    version: '0.6.0',
    url: overrides.url ?? 'https://aster.example/a2a',
    protocolVersion: '0.3.0',
    capabilities: {
      extensions: [
        {
          uri: 'urn:virtualbeings:im-proto:v1',
          params: {
            node_id: overrides.nodeId ?? 'im_aaaaaaaaaaaa',
            public_key: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefg',
            actors: ['main', 'sprite:helper'],
            endpoints:
              overrides.endpoints ??
              (overrides.url === '' ? [] : [overrides.url ?? 'https://aster.example/a2a']),
            ...(overrides.reachability ? { reachability: overrides.reachability } : {}),
          },
        },
      ],
    },
  }
}

describe('parsePairingPreview', () => {
  it('previews a valid remote HTTPS friend invite with zero network calls', () => {
    const now = Date.parse('2026-06-01T00:00:00.000Z')
    const invite =
      'im-pair:v1:' +
      encodeBase64Url({
        v: 1,
        card: makeCard({ name: 'Cloud CoWorker', url: 'https://cw.example/a2a' }),
        token_id: 'pair_1234567890abcdef',
        token_secret: 'secret',
        expires_at: '2026-06-01T00:15:00.000Z',
      })
    const preview = parsePairingPreview(invite, { localNodeId: 'im_bbbbbbbbbbbb', nowMs: now })
    expect(preview).toMatchObject({
      valid: true,
      kind: 'invite',
      nodeId: 'im_aaaaaaaaaaaa',
      name: 'Cloud CoWorker',
      endpoint: 'https://cw.example/a2a',
      scope: 'direct_https',
      expired: false,
      warnings: [],
    })
  })

  it('flags loopback_only, expired, self_node, and outbound_only_invite warnings before submit', () => {
    const now = Date.parse('2026-06-01T01:00:00.000Z')
    const loopbackExpired =
      'im-pair:v1:' +
      encodeBase64Url({
        v: 1,
        card: makeCard({ nodeId: 'im_selfnode1234', url: 'http://127.0.0.1:45678/a2a' }),
        token_id: 'pair_1234567890abcdef',
        token_secret: 'secret',
        expires_at: '2026-06-01T00:15:00.000Z',
      })
    const preview = parsePairingPreview(loopbackExpired, {
      localNodeId: 'im_selfnode1234',
      nowMs: now,
    })
    expect(preview).toMatchObject({
      valid: true,
      scope: 'loopback_only',
      expired: true,
    })
    if (preview?.valid) {
      expect(preview.warnings).toEqual(['self_node', 'expired', 'loopback_only'])
    }

    const outboundInvite =
      'im-pair:v1:' +
      encodeBase64Url({
        v: 1,
        card: makeCard({ url: '', endpoints: [], reachability: 'outbound_only' }),
        token_id: 'pair_1234567890abcdef',
        token_secret: 'secret',
        expires_at: '2026-06-01T02:00:00.000Z',
      })
    const outboundPreview = parsePairingPreview(outboundInvite, { nowMs: now })
    expect(outboundPreview).toMatchObject({
      valid: true,
      scope: 'outbound_only',
      warnings: ['outbound_only_invite'],
    })
  })

  it('previews static im-id:v1 bundles and marks truncated inputs as invalid', () => {
    const bundle = 'im-id:v1:' + encodeBase64Url({ card: makeCard({ name: 'Static Peer' }) })
    expect(parsePairingPreview(bundle)).toMatchObject({
      valid: true,
      kind: 'bundle',
      name: 'Static Peer',
      scope: 'direct_https',
    })
    expect(parsePairingPreview('im-pair:v1:not-valid-base64!!!')).toEqual({
      valid: false,
      kind: 'invite',
    })
    expect(parsePairingPreview('random text')).toBeNull()
  })
})
