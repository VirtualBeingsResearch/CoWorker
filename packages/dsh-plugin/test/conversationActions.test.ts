import { describe, expect, it } from 'vitest'
import { conversationLocale } from '../src/client/conversationLocale.js'
import {
  decodeLocalRead,
  encodeLocalRead,
  hasUnreadDm,
  markConversationRead,
  noteIncomingDm,
} from '../src/client/localRead.js'

const timestamp = '2026-12-07T09:30:00.000Z'

describe('mark chat read locally', () => {
  it('clears known unread messages without swallowing new messages or another chat', () => {
    let state = noteIncomingDm(new Map(), 'selected', { id: 'pending', timestamp })
    state = noteIncomingDm(state, 'other', { id: 'other-id', timestamp })
    state = markConversationRead(state, 'selected', ['preview'])
    state = decodeLocalRead(encodeLocalRead(state))
    expect(state.get('selected')).toEqual({ seen: ['preview', 'pending'], pending: [] })
    expect(hasUnreadDm(state, 'selected')).toBe(false)
    expect(hasUnreadDm(state, 'other')).toBe(true)
    expect(noteIncomingDm(state, 'selected', { id: 'pending', timestamp })).toBe(state)
    expect(
      hasUnreadDm(noteIncomingDm(state, 'selected', { id: 'new-id', timestamp }), 'selected'),
    ).toBe(true)
  })

  it('provides keyboard and screen-reader labels in both locales', () => {
    const en = conversationLocale(0)
    const zh = conversationLocale(1)
    expect(en['conversations.moreFor']).toBe('Options for {name}')
    expect(zh['conversations.moreFor']).toBe('{name} 的会话选项')
    expect(en['conversations.markRead']).toBe('Mark messages read locally')
    expect(zh['conversations.markRead']).toBe('在本地标为已读')
  })
})
