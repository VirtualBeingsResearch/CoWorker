import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import {
  DM_HISTORY_LIMIT,
  HumanImStore,
  type HumanRoomDmMessage,
  type RoomDmScope,
} from '../src/host/im/store.js'

const scope = {
  roomId: 'planning',
  hostNodeId: 'im_host',
  peerNodeId: 'im_peer',
  actorId: 'default',
} satisfies RoomDmScope

function message(overrides: Partial<HumanRoomDmMessage> = {}): HumanRoomDmMessage {
  return {
    ...scope,
    id: 'first',
    direction: 'inbound',
    text: 'Private room text',
    timestamp: '2026-01-01T00:00:00.000Z',
    status: 'received',
    ...overrides,
  }
}

function withStore(run: (store: HumanImStore) => void) {
  const store = new HumanImStore(':memory:')
  try {
    run(store)
  } finally {
    store.close()
  }
}

describe('room-scoped private message store', () => {
  it('deduplicates an event per exact room, Host, peer, actor and origin', () => {
    withStore((store) => {
      const first = message()
      const outbound = message({ id: 'sent', direction: 'outbound', status: 'sent' })
      expect(store.saveRoomDm(first, scope.peerNodeId, 'shared-event')).toBe(true)
      expect(
        store.saveRoomDm(
          { ...first, id: 'replayed', text: 'A replay must never update the original' },
          scope.peerNodeId,
          'shared-event',
        ),
      ).toBe(false)
      expect(store.saveRoomDm(outbound, 'im_local', 'shared-event')).toBe(true)
      const otherScopes = [
        { ...scope, roomId: 'other-room' },
        { ...scope, hostNodeId: 'im_other_host' },
        { ...scope, peerNodeId: 'im_other_peer' },
        { ...scope, actorId: 'sprite:other' },
      ]
      for (const otherScope of otherScopes) {
        const other = message(otherScope)
        expect(store.saveRoomDm(other, otherScope.peerNodeId, 'shared-event')).toBe(true)
        expect(store.roomDmMessages(otherScope, 10)).toEqual([other])
      }
      expect(store.roomDmMessages(scope, 10)).toEqual([first, outbound])
      expect(store.roomDmMessages(scope, 1)).toEqual([outbound])
      expect(store.roomDmPreviews().latest).toHaveLength(5)
      expect(store.peers()).toEqual([])
      expect(store.messages(scope.peerNodeId, scope.actorId, 10)).toEqual([])
      expect(store.chatPreviews()).toEqual({ latest: [], inbound: [] })
      expect(store.due(Date.now(), 100)).toEqual([])
    })
  })

  it('previews the latest message and latest received row in the visible history page', () => {
    withStore((store) => {
      const older = message()
      const latest = message({
        id: 'latest',
        direction: 'outbound',
        status: 'sent',
        text: 'a'.repeat(241),
        timestamp: '2026-01-02T00:00:00.000Z',
      })
      const lastReceived = message({ id: 'last-received', timestamp: '2025-12-31T00:00:00.000Z' })
      expect(store.saveRoomDm(older, scope.peerNodeId, 'first')).toBe(true)
      expect(store.saveRoomDm(latest, 'im_local', 'latest')).toBe(true)
      expect(store.saveRoomDm(lastReceived, scope.peerNodeId, 'last-received')).toBe(true)
      expect(store.roomDmMessages(scope, 3)).toEqual([lastReceived, older, latest])
      expect(store.roomDmPreviews()).toEqual({
        latest: [{ ...latest, text: 'a'.repeat(240) }],
        inbound: [{ ...lastReceived, text: '' }],
      })
      // The browser cannot mark an incoming message it cannot load in the default history page.
      for (let i = 0; i < DM_HISTORY_LIMIT; i++) {
        const id = `outbound-${i}`
        expect(store.saveRoomDm({ ...latest, id }, 'im_local', id)).toBe(true)
      }
      expect(store.roomDmPreviews()).toEqual({
        latest: [{ ...latest, id: `outbound-${DM_HISTORY_LIMIT - 1}`, text: 'a'.repeat(240) }],
        inbound: [],
      })
    })
  })

  it('opens an existing direct-message database and preserves room history and replay protection across reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-room-dm-store-'))
    const filename = join(dir, 'messages.sqlite')
    const first = message()
    const direct = message({ text: 'Ordinary private text' })
    const eventId = 'same-event-in-both-tables'
    try {
      const previous = new HumanImStore(filename)
      try {
        previous.bindIdentity('im_local')
        expect(previous.receive(direct, eventId)).toBe(true)
      } finally {
        previous.close()
      }
      const legacy = new DatabaseSync(filename)
      try {
        legacy.exec('DROP TABLE human_room_dm')
      } finally {
        legacy.close()
      }
      const upgraded = new HumanImStore(filename)
      try {
        expect(upgraded.settings()?.node_id).toBe('im_local')
        expect(upgraded.roomDmMessages(scope, 10)).toEqual([])
        expect(upgraded.saveRoomDm(first, scope.peerNodeId, eventId)).toBe(true)
      } finally {
        upgraded.close()
      }
      const reopened = new HumanImStore(filename)
      try {
        expect(reopened.roomDmMessages(scope, 10)).toEqual([first])
        expect(reopened.saveRoomDm(first, scope.peerNodeId, eventId)).toBe(false)
        expect(reopened.messages(scope.peerNodeId, scope.actorId, 10)).toEqual([
          {
            id: direct.id,
            peerNodeId: direct.peerNodeId,
            actorId: direct.actorId,
            direction: direct.direction,
            text: direct.text,
            timestamp: direct.timestamp,
            status: direct.status,
          },
        ])
      } finally {
        reopened.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
