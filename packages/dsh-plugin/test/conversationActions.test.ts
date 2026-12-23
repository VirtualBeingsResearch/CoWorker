import { describe, expect, it } from 'vitest'
import { conversationLocale } from '../src/client/conversationLocale.js'
import {
  decodeLocalRead,
  encodeLocalRead,
  forgetLocalRead,
  hasUnreadDm,
  markConversationRead,
  noteIncomingDm,
} from '@coworker/ui/im'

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
    expect(forgetLocalRead(state, 'selected').has('selected')).toBe(false)
    expect(forgetLocalRead(state, 'selected').has('other')).toBe(true)
  })

  it('provides keyboard and screen-reader labels in both locales', () => {
    const en = conversationLocale(0)
    const zh = conversationLocale(1)
    expect(en['conversations.moreFor']).toBe('Options for {name}')
    expect(zh['conversations.moreFor']).toBe('{name} 的会话选项')
    expect(en['conversations.markRead']).toBe('Mark messages read locally')
    expect(zh['conversations.markRead']).toBe('在本地标为已读')
    expect(en['conversations.delete']).toBe('Delete chat')
    expect(zh['conversations.delete']).toBe('删除私聊')
    expect(en['conversations.deleteConfirm']).toContain('other participant')
    expect(zh['conversations.deleteConfirm']).toContain('对方仍保留自己的副本')
    expect(en['conversations.deleted']).toBe('Chat deleted from this device')
    expect(zh['conversations.deleted']).toBe('已从此设备删除私聊')
    expect(en['conversations.mute']).toBe('Turn off unread reminders')
    expect(zh['conversations.mute']).toBe('关闭未读提醒')
    expect(en['conversations.unmute']).toBe('Turn on unread reminders')
    expect(zh['conversations.unmute']).toBe('开启未读提醒')
    expect(en['conversations.muted']).toBe('Unread reminders off')
    expect(zh['conversations.muted']).toBe('未读提醒已关闭')
    expect(en['conversations.unmuted']).toBe('Unread reminders on')
    expect(zh['conversations.unmuted']).toBe('已开启未读提醒')
  })
})
