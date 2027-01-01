import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { withLocale } from '@coworker/i18n'
import { trIm as tr } from '../src/i18n.js'
import { RoomError } from '@virtualbeings/im-proto/node'
import { describe, expect, it, vi } from 'vitest'
import type { ImRuntime } from '@coworker/im-runtime'
import type { ImTrafficEvent } from '../src/index.js'
import { ImToolService, isImDestination } from '../src/index.js'

const localNode = 'im_aaaaaaaaaaaa'
const hostNode = 'im_bbbbbbbbbbbb'
const firstPeer = 'im_cccccccccccc'
const secondPeer = 'im_dddddddddddd'
const main = { actor: 'main', node_id: localNode }
const target = { actor: 'reviewer', node_id: firstPeer }
const secondTarget = { ...target, node_id: secondPeer }

function setup(
  members = [main, target],
  allowMemberDm = true,
  pairedNodes = [firstPeer, secondPeer],
) {
  const getPeer = vi.fn(async (node: string) =>
    pairedNodes.includes(node)
      ? { paired: true, enabled: true, actors: ['reviewer', 'main', 'sprite:reviewer'] }
      : undefined,
  )
  const sendRoomDm = vi.fn<ImRuntime['sendRoomDm']>(async () => ({
    event_id: 'routed-id',
    status: 'sent',
  }))
  const authorizeMemberDm = vi.fn(async () => allowMemberDm)
  const peek = vi.fn(() => ({ members, allow_member_dm: true }))
  const sendEvent = vi.fn<ImRuntime['sendEvent']>(async () => ({
    event_id: 'sent-id',
    status: 'sent',
  }))
  const preparedAttachment = { attachment_id: 'prepared-id' }
  const prepareFile = vi.fn(async () => preparedAttachment)
  const uploadToTarget = vi.fn(async () => {})
  const im = {
    identity: { node_id: localNode, capabilities: { participant: true } },
    settings: () => ({ wait_timeout_ms: 2000 }),
    rooms: { peek, authorizeMemberDm },
    attachments: { prepareFile, uploadToTarget },
    peers: { get: async () => undefined, getExplicit: getPeer },
    sendRoomDm,
    sendEvent,
  } as unknown as ImRuntime
  const trafficEvents: ImTrafficEvent[] = []
  const tool = new ImToolService({
    resolveContext: () => ({ im }),
    traffic: (event) => trafficEvents.push(event),
  })
  const send = (participant_id: string, extra?: Record<string, unknown>) =>
    tool.send('main', 'Main', { participant_id, message: 'Review this draft', extra })
  return {
    tool,
    send,
    sendEvent,
    sendRoomDm,
    getPeer,
    peek,
    authorizeMemberDm,
    prepareFile,
    uploadToTarget,
    preparedAttachment,
    trafficEvents,
  }
}

const roomAddress = `room_dm:planning@${hostNode}:main:reviewer`
const invalidAddress = (target: string) => tr('im.invalid_address', { target })

describe('room DM recipient selection', () => {
  it.each([roomAddress, `room_dm:planning@${hostNode}:reviewer:main`])(
    'preserves the existing unambiguous address %s and sends its Host scope',
    async (address) => {
      const { send, sendEvent, peek, authorizeMemberDm } = setup()
      await send(address)
      expect(peek).toHaveBeenCalledWith('planning', hostNode, 'main')
      expect(authorizeMemberDm).toHaveBeenCalledWith(
        'planning',
        localNode,
        firstPeer,
        'main',
        'reviewer',
        hostNode,
      )
      expect(sendEvent).toHaveBeenCalledExactlyOnceWith(
        [firstPeer],
        'peer.dm',
        expect.objectContaining({
          from_actor: 'main',
          to_actor: 'reviewer',
          room_id: 'planning',
          host_node_id: hostNode,
        }),
        'chat',
        2000,
      )
    },
  )

  it.each(['reviewer:other', 'main:main'])(
    'requires the invoking actor to appear exactly once in %s',
    async (sides) => {
      const address = `room_dm:planning@${hostNode}:${sides}`
      const { send, sendEvent, authorizeMemberDm } = setup()
      await expect(send(address)).rejects.toThrow(invalidAddress(address))
      expect(authorizeMemberDm).not.toHaveBeenCalled()
      expect(sendEvent).not.toHaveBeenCalled()
    },
  )

  it('requires a projected recipient on the exact target node when actors repeat', async () => {
    const { send, sendEvent, authorizeMemberDm } = setup([main, target, secondTarget])
    await expect(send(roomAddress)).rejects.toThrow(invalidAddress(roomAddress))
    await expect(send(roomAddress, { target_node_id: localNode })).rejects.toThrow(
      invalidAddress(roomAddress),
    )
    await expect(send(roomAddress, { target_node_id: null })).rejects.toThrow(
      invalidAddress(roomAddress),
    )
    expect(sendEvent).not.toHaveBeenCalled()
    await send(roomAddress, { target_node_id: secondPeer })
    expect(authorizeMemberDm).toHaveBeenCalledExactlyOnceWith(
      'planning',
      localNode,
      secondPeer,
      'main',
      'reviewer',
      hostNode,
    )
    expect(sendEvent).toHaveBeenCalledExactlyOnceWith(
      [secondPeer],
      'peer.dm',
      expect.objectContaining({ to_actor: 'reviewer' }),
      'chat',
      2000,
    )
  })

  it('requires the caller’s exact local membership and the scoped authorization decision', async () => {
    const departed = setup([{ ...main, node_id: hostNode }, target])
    await expect(departed.send(roomAddress)).rejects.toThrow(invalidAddress(roomAddress))
    expect(departed.authorizeMemberDm).not.toHaveBeenCalled()
    expect(departed.sendEvent).not.toHaveBeenCalled()

    const disabled = setup([main, target], false)
    await expect(disabled.send(roomAddress, { target_node_id: firstPeer })).rejects.toThrow(
      invalidAddress(roomAddress),
    )
    expect(disabled.authorizeMemberDm).toHaveBeenCalledExactlyOnceWith(
      'planning',
      localNode,
      firstPeer,
      'main',
      'reviewer',
      hostNode,
    )
    expect(disabled.sendEvent).not.toHaveBeenCalled()
  })

  it('keeps attachment storage scoped to the room ID and the selected recipient', async () => {
    const { tool, prepareFile, uploadToTarget, preparedAttachment } = setup()
    const workspaceRoot = fileURLToPath(new URL('./', import.meta.url))
    await tool.send(
      'main',
      'Main',
      { participant_id: roomAddress, message: '', attachments: [{ path: 'imTools.test.ts' }] },
      { workspaceRoot },
    )
    expect(prepareFile).toHaveBeenCalledExactlyOnceWith(
      realpathSync(fileURLToPath(import.meta.url)),
      {
        roomId: 'planning',
        targetNodeId: firstPeer,
      },
    )
    expect(uploadToTarget).toHaveBeenCalledExactlyOnceWith(preparedAttachment)
  })

  it('routes exact replies to the unpaired node even when both participants use the same actor name', async () => {
    const exact = `room_dm:planning@${hostNode}:${localNode}:main:${secondPeer}:main`
    const { send, sendEvent, sendRoomDm, getPeer, authorizeMemberDm } = setup(
      [main, { actor: 'main', node_id: firstPeer }, { actor: 'main', node_id: secondPeer }],
      true,
      [firstPeer],
    )
    await expect(send(exact, { target_node_id: firstPeer })).rejects.toThrow(invalidAddress(exact))
    await expect(send(exact)).resolves.toBe(tr('im.dm_sent', { target: exact }))
    expect(getPeer).toHaveBeenCalledExactlyOnceWith(secondPeer)
    expect(authorizeMemberDm).toHaveBeenCalledExactlyOnceWith(
      'planning',
      localNode,
      secondPeer,
      'main',
      'main',
      hostNode,
    )
    expect(sendRoomDm).toHaveBeenCalledExactlyOnceWith(
      {
        room_id: 'planning',
        host_node_id: hostNode,
        to_node_id: secondPeer,
        to_actor: 'main',
      },
      'main',
      'Review this draft',
    )
    expect(sendEvent).not.toHaveBeenCalled()
  })

  it('requires the caller’s exact node in an exact address and preserves the paired reply path', async () => {
    const sprite = { actor: 'sprite:reviewer', node_id: firstPeer }
    const { send, sendEvent, sendRoomDm, authorizeMemberDm } = setup([main, sprite])
    const wrong = `room_dm:planning@${hostNode}:${secondPeer}:main:${firstPeer}:sprite%3Areviewer`
    await expect(send(wrong)).rejects.toThrow(invalidAddress(wrong))
    expect(authorizeMemberDm).not.toHaveBeenCalled()
    const correct = `room_dm:planning@${hostNode}:${firstPeer}:sprite%3Areviewer:${localNode}:main`
    await send(correct)
    expect(sendRoomDm).not.toHaveBeenCalled()
    expect(sendEvent).toHaveBeenCalledExactlyOnceWith(
      [firstPeer],
      'peer.dm',
      expect.objectContaining({
        room_id: 'planning',
        host_node_id: hostNode,
        to_actor: 'sprite:reviewer',
        to_node_id: firstPeer,
      }),
      'chat',
      2000,
    )
  })

  it('uses the Host for an unpaired legacy recipient and rejects attachments before reading files', async () => {
    const { tool, send, sendEvent, sendRoomDm, prepareFile } = setup([main, target], true, [])
    await expect(
      tool.send('main', 'Main', {
        participant_id: roomAddress,
        message: 'Message',
        attachments: [{ path: 'imTools.test.ts' }],
      }),
    ).rejects.toThrow('unsupported_attachment')
    expect(prepareFile).not.toHaveBeenCalled()
    expect(sendRoomDm).not.toHaveBeenCalled()
    expect(sendEvent).not.toHaveBeenCalled()
    await send(roomAddress)
    expect(sendRoomDm).toHaveBeenCalledExactlyOnceWith(
      {
        room_id: 'planning',
        host_node_id: hostNode,
        to_actor: 'reviewer',
        to_node_id: firstPeer,
      },
      'main',
      'Review this draft',
    )
  })

  it('reports Host delivery failures without trying a direct send', async () => {
    const { send, sendEvent, sendRoomDm } = setup([main, target], true, [])
    sendRoomDm.mockRejectedValueOnce(new RoomError('upstream_unreachable'))
    await expect(send(roomAddress)).rejects.toThrow(
      tr('im.action_rejected', { code: 'upstream_unreachable', detail: roomAddress }),
    )
    expect(sendEvent).not.toHaveBeenCalled()
  })

  it('preserves unscoped peer DMs', async () => {
    const { send, sendEvent, authorizeMemberDm } = setup()
    await send(`peer:${firstPeer}:reviewer`)
    expect(sendEvent).toHaveBeenCalledTimes(1)
    const [nodeIds, type, payload] = sendEvent.mock.calls[0]!
    expect(nodeIds).toEqual([firstPeer])
    expect(type).toBe('peer.dm')
    expect(payload).not.toHaveProperty('room_id')
    expect(payload).not.toHaveProperty('host_node_id')
    expect(authorizeMemberDm).not.toHaveBeenCalled()
  })
})

describe('ImToolService traffic audit records', () => {
  it('records one outbound sent event per delivered peer DM', async () => {
    const { send, trafficEvents } = setup()
    await send(`peer:${firstPeer}:reviewer`)
    expect(trafficEvents).toEqual([
      {
        direction: 'outbound',
        participant_id: `peer:${firstPeer}:reviewer`,
        status: 'sent',
        actor: 'main',
      },
    ])
  })

  it('records a delivery failure when the network send throws', async () => {
    const { send, sendRoomDm, trafficEvents } = setup([main, target], true, [])
    sendRoomDm.mockRejectedValueOnce(new RoomError('upstream_unreachable'))
    await expect(send(roomAddress)).rejects.toThrow()
    expect(trafficEvents).toEqual([
      {
        direction: 'outbound',
        participant_id: roomAddress,
        status: 'failed',
        reason: 'delivery',
        actor: 'main',
      },
    ])
  })

  it('does not record address validation failures', async () => {
    const { send, trafficEvents } = setup()
    await expect(send('reviewer:other')).rejects.toThrow()
    expect(trafficEvents).toEqual([])
  })
})

describe('ImToolService.listConnections', () => {
  it('expands peer actors, falls back to main when absent, and skips disabled peers', async () => {
    const im = {
      identity: { node_id: localNode, capabilities: { participant: true } },
      settings: () => ({ wait_timeout_ms: 2000 }),
      rooms: { list: () => [] },
      peers: {
        list: async () => [
          {
            node_id: firstPeer,
            display_name: 'DSH Human',
            online: true,
            enabled: true,
            actors: ['default', 'default', 'sprite:helper'],
          },
          {
            node_id: secondPeer,
            display_name: 'Legacy Node',
            online: false,
            enabled: true,
            actors: [],
          },
          {
            node_id: hostNode,
            display_name: 'Disabled Node',
            online: false,
            enabled: false,
            actors: ['default'],
          },
        ],
      },
    } as unknown as ImRuntime
    const tool = new ImToolService({ resolveContext: () => ({ im }) })
    const connections = await tool.listConnections('main')
    expect(connections.map((entry) => entry.participant_id)).toEqual([
      `peer:${firstPeer}:default`,
      `peer:${firstPeer}:sprite:helper`,
      `peer:${secondPeer}:main`,
    ])
    expect(connections.every((entry) => tool.isDestination(entry.participant_id))).toBe(true)
    expect(connections.every((entry) => Boolean(entry.compact_label))).toBe(true)
  })
})

describe('bare IM peer address guidance', () => {
  it('claims bare <im_node>:<actor> addresses and suggests the peer: prefix in both locales', async () => {
    const { tool, send, sendEvent } = setup()
    const bare = `${firstPeer}:default`
    const canonical = `peer:${bare}`
    expect(isImDestination(bare)).toBe(true)
    expect(tool.isDestination(bare)).toBe(true)
    expect(isImDestination('wecom:alice')).toBe(false)
    expect(isImDestination('coworker-desktop:d:local:1')).toBe(false)

    await withLocale('zh-CN', async () => {
      await expect(send(bare)).rejects.toThrow(`可改用 ${canonical}`)
    })
    await withLocale('en', async () => {
      await expect(send(bare)).rejects.toThrow(`Use ${canonical} instead.`)
    })
    expect(sendEvent).not.toHaveBeenCalled()
  })
})

describe('im:control diagnostics (AX)', () => {
  it('returns node.status and peer.diagnose without exposing unapproved friend requests', async () => {
    const diagnose = vi.fn(async (context?: Record<string, unknown>) => ({
      node: {
        node_id: localNode,
        name: 'Aster',
        reachability: 'direct',
        endpoints: ['http://127.0.0.1:8000'],
        scope: 'loopback_only',
        capabilities: { participant: true, relay: true, host: true },
        tunnel_url: context?.['tunnelUrl'] ?? null,
        relay_connected: context?.['relayConnected'] ?? false,
        relay_url: context?.['relayUrl'] ?? null,
      },
      peers: [
        {
          node_id: firstPeer,
          name: 'Alice Laptop',
          enabled: true,
          paired: true,
          pairing_state: 'paired',
          reachability: 'outbound_only',
          relay_token_configured: false,
          transport_mode: 'reverse_stream',
          reverse_connected: true,
          online: true,
          outbound_endpoint_missing: false,
          issues: [],
        },
      ],
      issues: [{ code: 'local_loopback_only', severity: 'info', remediation: 'Configure HTTPS' }],
    }))
    const im = {
      identity: { node_id: localNode, capabilities: { participant: true } },
      settings: () => ({ wait_timeout_ms: 2000 }),
      rooms: {},
      diagnose,
    } as unknown as ImRuntime
    const tool = new ImToolService({
      resolveContext: () => ({
        im,
        diagnoseContext: () => ({
          tunnelUrl: 'https://cw.trycloudflare.com',
          relayConnected: true,
          relayUrl: 'https://relay.example/i/cw_abc12345',
        }),
      }),
    })

    const statusText = await tool.send('main', 'Main', {
      participant_id: 'im:control',
      message: '',
      extra: { action: 'node.status' },
    })
    const statusJson = JSON.parse(statusText) as Record<string, unknown>
    expect(statusJson['node']).toMatchObject({
      node_id: localNode,
      tunnel_url: 'https://cw.trycloudflare.com',
      relay_connected: true,
    })

    const peerDiagText = await tool.send('main', 'Main', {
      participant_id: 'im:control',
      message: '',
      extra: { action: 'peer.diagnose', node_id: firstPeer },
    })
    expect(JSON.parse(peerDiagText)).toMatchObject({
      node_id: firstPeer,
      transport_mode: 'reverse_stream',
      reverse_connected: true,
    })

    await expect(
      tool.send('main', 'Main', {
        participant_id: 'im:control',
        message: '',
        extra: { action: 'peer.diagnose', node_id: secondPeer },
      }),
    ).rejects.toThrow(secondPeer)
  })
})
