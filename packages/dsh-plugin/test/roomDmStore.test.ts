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
import type { HumanImMessage } from '../src/host/im/runtime.js'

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

function directMessage(overrides: Partial<HumanImMessage> = {}): HumanImMessage {
  return {
    id: 'direct-first',
    peerNodeId: 'im_peer',
    actorId: 'default',
    direction: 'inbound',
    text: 'Direct text',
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
  it('deletes only the selected direct conversation history', () => {
    withStore((store) => {
      const direct = directMessage()
      expect(store.receive(direct, 'direct-event-1')).toBe(true)
      expect(store.receive({ ...direct, id: 'direct-second' }, 'direct-event-2')).toBe(true)
      expect(
        store.receive({ ...direct, id: 'other-actor', actorId: 'other' }, 'direct-event-3'),
      ).toBe(true)
      expect(
        store.receive({ ...direct, id: 'other-peer', peerNodeId: 'other_peer' }, 'direct-event-4'),
      ).toBe(true)
      expect(store.deleteDm(direct.peerNodeId, direct.actorId)).toBe(2)
      expect(store.messages(direct.peerNodeId, direct.actorId, 10)).toEqual([])
      expect(store.messages(direct.peerNodeId, 'other', 10)).toMatchObject([{ id: 'other-actor' }])
      expect(store.messages('other_peer', direct.actorId, 10)).toMatchObject([{ id: 'other-peer' }])
    })
  })

  it('deletes only the selected room-scoped private thread', () => {
    withStore((store) => {
      const first = message()
      const latest = message({
        id: 'room-latest',
        direction: 'outbound',
        status: 'sent',
        timestamp: '2026-01-02T00:00:00.000Z',
      })
      const otherActor = message({ ...scope, actorId: 'sprite:other', id: 'other-actor' })
      const otherRoom = message({ ...scope, roomId: 'other-room', id: 'other-room' })
      expect(store.saveRoomDm(first, scope.peerNodeId, 'room-event-1')).toBe(true)
      expect(store.saveRoomDm(latest, 'im_local', 'room-event-2')).toBe(true)
      expect(store.saveRoomDm(otherActor, scope.peerNodeId, 'room-event-3')).toBe(true)
      expect(store.saveRoomDm(otherRoom, scope.peerNodeId, 'room-event-4')).toBe(true)
      expect(store.deleteRoomDm(scope)).toBe(2)
      expect(store.roomDmMessages(scope, 10)).toEqual([])
      expect(store.roomDmMessages({ ...scope, actorId: 'sprite:other' }, 10)).toEqual([otherActor])
      expect(store.roomDmMessages({ ...scope, roomId: 'other-room' }, 10)).toEqual([otherRoom])
      expect(store.roomDmPreviews().latest).toHaveLength(2)
      expect(
        store
          .roomDmPreviews()
          .inbound.map((entry) => entry.id)
          .sort(),
      ).toEqual(['other-actor', 'other-room'])
    })
  })

  it('persists deleted histories so reopening neither restores nor duplicates them', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-private-delete-'))
    const filename = join(dir, 'messages.sqlite')
    try {
      const previous = new HumanImStore(filename)
      try {
        previous.receive(directMessage(), 'direct-event')
        previous.receive(
          directMessage({ id: 'kept-direct', peerNodeId: 'kept_peer' }),
          'kept-event',
        )
        previous.saveRoomDm(message(), scope.peerNodeId, 'room-event')
        expect(previous.deleteDm('im_peer', 'default')).toBe(1)
        expect(previous.deleteRoomDm(scope)).toBe(1)
      } finally {
        previous.close()
      }
      const reopened = new HumanImStore(filename)
      try {
        expect(reopened.messages('im_peer', 'default', 10)).toEqual([])
        expect(reopened.messages('kept_peer', 'default', 10)).toMatchObject([{ id: 'kept-direct' }])
        expect(reopened.roomDmMessages(scope, 10)).toEqual([])
        expect(reopened.roomDmPreviews()).toEqual({ latest: [], inbound: [] })
      } finally {
        reopened.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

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
