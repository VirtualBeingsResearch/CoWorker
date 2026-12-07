import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { tr } from '@coworker/i18n'
import { describe, expect, it, vi } from 'vitest'
import type { ImRuntime } from '../src/im/runtime.js'
import { ImToolService } from '../src/im/tools.js'

const localNode = 'im_aaaaaaaaaaaa'
const hostNode = 'im_bbbbbbbbbbbb'
const firstPeer = 'im_cccccccccccc'
const secondPeer = 'im_dddddddddddd'
const main = { actor: 'main', node_id: localNode }
const target = { actor: 'reviewer', node_id: firstPeer }
const secondTarget = { ...target, node_id: secondPeer }

function setup(members = [main, target], allowMemberDm = true) {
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
    sendEvent,
  } as unknown as ImRuntime
  const tool = new ImToolService({ resolveContext: () => ({ im }) })
  const send = (participant_id: string, extra?: Record<string, unknown>) =>
    tool.send('main', 'Main', { participant_id, message: 'Review this draft', extra })
  return {
    tool,
    send,
    sendEvent,
    peek,
    authorizeMemberDm,
    prepareFile,
    uploadToTarget,
    preparedAttachment,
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
