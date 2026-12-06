import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { settingsTabs, quotePreview } from '../src/client/components/chat/roomPanels.js'
import type { HumanRoomMessage } from '../src/client/imViews.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = (file: string): string => readFileSync(path.join(root, 'src/client', file), 'utf8')
const catalog = (locale: 'en' | 'zh'): Record<string, string> =>
  JSON.parse(readFileSync(path.join(root, 'locale', `${locale}.json`), 'utf8')).ui as Record<
    string,
    string
  >
const t = (key: string): string => catalog('en')[key] ?? key

describe('human IM client UI constraints', () => {
  it('keeps E2EE member tags out of message rows and localizes recalled quote labels', () => {
    const row = source('components/chat/MessageRow.tsx')
    expect(row).not.toMatch(/tag_ids|\.tags|Tag\b|<Badge/)
    expect(row).toContain('quotePreview(reply, t)')
    const message = { recalled_at: 'now', content: '' } as HumanRoomMessage
    expect(quotePreview(message, t)).toBe('[Recalled message]')
    expect(catalog('zh')['chat.recalledQuote']).toBe('[被撤回消息]')
  })

  it('only exposes Management to owner/admin, while members get local preferences', () => {
    const panel = source('components/chat/RoomSettingsPanel.tsx')
    expect(settingsTabs('member')).toEqual(['personal'])
    expect(settingsTabs('admin')).toEqual(['personal', 'management'])
    expect(settingsTabs('owner')).toEqual(['personal', 'management'])
    expect(panel).toContain('im.updateLocalPrefs')
    expect(panel).toContain('im.updateRoomSettings')
  })

  it('keeps member tags available in member listings and spaces, not chat rows', () => {
    expect(source('components/chat/InviteMembersPanel.tsx')).toContain('member.tag_ids.map')
    expect(source('components/chat/RoomMembersPanel.tsx')).toContain('member.tag_ids.flatMap')
    expect(source('components/chat/SpaceOverview.tsx')).toContain('child.access_tags.map')
    expect(source('components/chat/SpaceTagManager.tsx')).toContain('im.upsertSpaceTag')
  })
})
