import { expect, it } from 'vitest'
import { roomEn, roomZh } from '../src/client/rooms/locales.js'

it('distinguishes the Space directory empty state from a tag preview with no matches', () => {
  for (const catalog of [roomEn, roomZh]) {
    expect(catalog['rooms.space.noRooms']).not.toBe(catalog['rooms.space.none'])
    expect(catalog['rooms.space.previewCount']).toContain('{count}')
    expect(catalog['rooms.space.openNamed']).toContain('{name}')
    expect(catalog['rooms.space.openChild']).toBeTruthy()
  }
})
