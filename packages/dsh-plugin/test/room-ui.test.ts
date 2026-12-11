import { expect, it } from 'vitest'
import {
  deleteConfirmKey,
  deleteLabelKey,
  leaveConfirmKey,
} from '../src/client/rooms/confirmKeys.js'
import { roomEn, roomZh } from '../src/client/rooms/locales.js'

it('distinguishes the Space directory empty state from a tag preview with no matches', () => {
  for (const catalog of [roomEn, roomZh]) {
    expect(catalog['rooms.space.noRooms']).not.toBe(catalog['rooms.space.none'])
    expect(catalog['rooms.space.previewCount']).toContain('{count}')
    expect(catalog['rooms.space.openNamed']).toContain('{name}')
    expect(catalog['rooms.space.openChild']).toBeTruthy()
  }
})

it('separates Space delete and leave confirmations from plain room wording in both locales', () => {
  for (const catalog of [roomEn, roomZh]) {
    expect(catalog['rooms.settings.deleteSpace']).not.toBe(catalog['rooms.settings.delete'])
    expect(catalog['rooms.settings.deleteConfirm']).not.toBe(
      catalog['rooms.settings.deleteSpaceConfirm'],
    )
    expect(catalog['rooms.settings.leaveConfirm']).not.toBe(
      catalog['rooms.settings.leaveSpaceConfirm'],
    )
    expect(catalog['rooms.settings.leaveSpaceConfirm']).not.toBe(
      catalog['rooms.settings.leaveLastSpaceConfirm'],
    )
    // Only the Space variants disclose the child-room consequences.
    expect(catalog['rooms.settings.deleteConfirm']).not.toMatch(/child|子房间/u)
    expect(catalog['rooms.settings.deleteSpaceConfirm']).toMatch(/child|子房间/u)
    expect(catalog['rooms.settings.deleteSpaceConfirm']).toMatch(/unbound|unbind|解除/u)
    expect(catalog['rooms.settings.leaveLastSpaceConfirm']).toMatch(/child|子房间/u)
    expect(catalog['rooms.settings.leaveLastSpaceConfirm']).toMatch(/unbind|解除/u)
    expect(catalog['rooms.settings.leaveConfirm']).not.toMatch(/child|子房间/u)
  }
  expect(roomEn['rooms.settings.deleteSpace']).toBe('Delete this space')
  expect(roomZh['rooms.settings.deleteSpace']).toBe('删除此空间')
  expect(roomEn['rooms.settings.leaveSpaceConfirm']).toBe('Leave this space?')
  expect(roomZh['rooms.settings.leaveSpaceConfirm']).toBe('退出此空间？')
})

it('selects the delete and leave confirmation keys by room kind and last-member state', () => {
  expect(leaveConfirmKey({ kind: 'group', member_count: 3 })).toBe('rooms.settings.leaveConfirm')
  expect(leaveConfirmKey({ kind: 'channel', member_count: 1 })).toBe('rooms.settings.leaveConfirm')
  expect(leaveConfirmKey({ kind: 'space', member_count: 4 })).toBe(
    'rooms.settings.leaveSpaceConfirm',
  )
  expect(leaveConfirmKey({ kind: 'space', member_count: 1 })).toBe(
    'rooms.settings.leaveLastSpaceConfirm',
  )
  expect(deleteLabelKey({ kind: 'group' })).toBe('rooms.settings.delete')
  expect(deleteLabelKey({ kind: 'space' })).toBe('rooms.settings.deleteSpace')
  expect(deleteConfirmKey({ kind: 'voice' })).toBe('rooms.settings.deleteConfirm')
  expect(deleteConfirmKey({ kind: 'space' })).toBe('rooms.settings.deleteSpaceConfirm')
})
