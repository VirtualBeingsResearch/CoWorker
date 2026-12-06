import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createImNodeIdentity } from '@virtualbeings/im-proto/wire'
import { createHumanImRuntime, type HumanImRuntime } from '../src/host/im/runtime.js'
import { HumanImActions } from '../src/host/im/actions.js'

const dirs: string[] = []
const runtimes: HumanImRuntime[] = []
afterEach(async () => {
  while (runtimes.length) await runtimes.pop()!.close()
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

async function runtime() {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'human-im-actions-'))
  dirs.push(dataDir)
  const identity = await createImNodeIdentity({
    capabilities: { participant: true, relay: true, host: true },
    actors: ['default'],
  })
  const im = await createHumanImRuntime({ dataDir, identity })
  await im.configure({ capabilities: { participant: true, relay: true, host: true } })
  runtimes.push(im)
  return im
}

describe('HumanImActions', () => {
  it('creates rooms, returns local preferences, and persists preference updates', async () => {
    const im = await runtime()
    const actions = HumanImActions(im)
    const created = (await actions.call('im.createRoom', {
      kind: 'group',
      name: 'Actions room',
    })) as { room_id: string; host_node_id: string }
    expect(created.room_id).toBeTruthy()
    const listed = (await actions.call('im.listRooms', {})) as Array<Record<string, unknown>>
    expect(listed).toHaveLength(1)
    expect(listed[0]?.self_node_id).toBe(im.publicIdentity.node_id)
    expect(listed[0]?.local_prefs).toEqual({})
    const prefs = await actions.call('im.setLocalPrefs', {
      ...created,
      local_alias: 'local name',
      muted: true,
    })
    expect(prefs).toEqual({ local_alias: 'local name', muted: true })
    const view = (await actions.call('im.getRoom', created)) as Record<string, unknown>
    expect(view.local_prefs).toEqual(prefs)
  })

  it('validates attachment base64 and caps decoded size before preparing', async () => {
    const im = await runtime()
    const actions = HumanImActions(im)
    const room = (await actions.call('im.createRoom', {
      kind: 'group',
      name: 'Attachment room',
    })) as { room_id: string; host_node_id: string }
    const base = { ...room, filename: 'small.bin', media_type: 'application/octet-stream' }
    await expect(
      actions.call('im.prepareAttachment', { ...base, data_base64: 'A===' }),
    ).rejects.toThrow('invalid attachment bytes')
    await expect(
      actions.call('im.prepareAttachment', { ...base, data_base64: 'AAAAAA==', max_bytes: 3 }),
    ).rejects.toThrow('attachment exceeds configured size limit')
    await expect(
      actions.call('im.prepareAttachment', { ...base, data_base64: 'AA==', file_path: 'ignored' }),
    ).resolves.toMatchObject({ filename: 'small.bin', size: 1 })
    await expect(
      actions.call('im.prepareAttachment', {
        ...base,
        data_base64: 'AA==',
        filename: '../secret',
      }),
    ).rejects.toThrow('invalid attachment filename')
  })

  it('treats local-only voice presence as a no-op', async () => {
    const im = await runtime()
    const actions = HumanImActions(im)
    const room = (await actions.call('im.createRoom', {
      kind: 'voice',
      name: 'Solo voice room',
    })) as { room_id: string; host_node_id: string }
    await expect(
      actions.call('im.voicePresence', {
        ...room,
        target_node_ids: [],
        joined: true,
      }),
    ).resolves.toEqual({ sent: 0 })
  })

  it('uses RoomService permissions and exposes inbox records directly', async () => {
    const im = await runtime()
    const actions = HumanImActions(im)
    const group = (await actions.call('im.createRoom', {
      kind: 'group',
      name: 'Writable room',
    })) as { room_id: string; host_node_id: string }
    const message = (await actions.call('im.sendMessage', {
      ...group,
      content: 'before edit',
      client_msg_id: 'human-actions-message',
    })) as { message_id: string; content: string }
    expect(message.content).toBe('before edit')
    const edit = await actions.call('im.editMessage', {
      ...group,
      message_id: message.message_id,
      content: 'after edit',
    })
    expect(edit).toMatchObject({ status: 'accepted', message_id: message.message_id })
    const updated = (await actions.call('im.getRoom', group)) as {
      messages: Array<{ message_id: string; content: string }>
    }
    expect(updated.messages.find((item) => item.message_id === message.message_id)?.content).toBe(
      'after edit',
    )

    const room = (await actions.call('im.room.create', {
      kind: 'channel',
      name: 'Read only channel',
    })) as { room_id: string; host_node_id: string }
    await expect(actions.call('im.getReadReceipts', { ...room, seq: 1 })).rejects.toThrow(
      'receipts_disabled',
    )
    expect(await actions.call('im.listInbox', {})).toEqual([])
  })
})
