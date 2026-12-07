import { describe, expect, it } from 'vitest'
import { hostedRoomState, type HostedRoom } from '../src/client/hostedRoomsState.js'
import { hostedRoomsLocale } from '../src/client/hostedRoomsLocale.js'

const room: HostedRoom = {
  room_id: 'room-1',
  host_node_id: 'host-1',
  kind: 'group',
  name: 'Team chat',
  owner_member_id: 'remote-owner',
  member_count: 2,
  archived: false,
}

const eviction_at = Date.UTC(2026, 11, 14)

describe('hosted room presentation', () => {
  it('shows the server-authoritative archive state even if the browser clock differs', () => {
    expect(hostedRoomState(room)).toBe('active')
    expect(hostedRoomState({ ...room, eviction_at })).toBe('retiring')
    expect(hostedRoomState({ ...room, eviction_at, archived: true })).toBe('archived')
  })

  it('shows the migration state even when the old copy also has a retirement deadline', () => {
    expect(
      hostedRoomState({
        ...room,
        eviction_at,
        archived: true,
        migration: { new_host_node_id: 'host-2', new_room_id: 'room-2' },
      }),
    ).toBe('migrated')
  })

  it('localizes the grace period, deadline and read-only result in both locales', () => {
    const en = hostedRoomsLocale(0)
    const zh = hostedRoomsLocale(1)
    expect(en['hostedRooms.retirementConfirm']).toMatch(/7 days.*becomes read-only/)
    expect(zh['hostedRooms.retirementConfirm']).toMatch(/7 天.*只读/)
    expect(en['hostedRooms.retirementScheduled']).toContain('{date}')
    expect(zh['hostedRooms.retirementScheduled']).toContain('{date}')
  })
})
