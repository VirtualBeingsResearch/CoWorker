import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  channelDisplayName,
  messageDisplayName,
  roomMemberDisplayName,
  secondaryRoleLabel,
} from '../src/client/components/chat/shared.js'
import { translate } from '../src/client/i18n.js'
import type { ChannelView, CoworkerDetail, UiMessage } from '../src/client/types.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const packageRoot = path.resolve(here, '..')
const clientRoot = path.join(packageRoot, 'src', 'client')

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(full)
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : []
  })
}

function sourceOf(relative: string): string {
  return readFileSync(path.join(clientRoot, relative), 'utf8')
}

function localeKeys(value: unknown, prefix = ''): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [prefix]
  return Object.entries(value as Record<string, unknown>)
    .flatMap(([key, child]) => localeKeys(child, prefix ? `${prefix}.${key}` : key))
    .sort()
}

function placeholders(value: string): string[] {
  return [...value.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((match) => match[1]!).sort()
}

function message(overrides: Partial<UiMessage> = {}): UiMessage {
  return {
    id: 'm1',
    coworkerId: 'a',
    channelId: 'main',
    actor: 'main',
    text: 'hello',
    timestamp: '2026-01-02T00:00:00.000Z',
    fromUser: false,
    ...overrides,
  }
}

describe('localized channel labels', () => {
  it('localizes the main channel and never hardcodes Main line', () => {
    const t = (key: string, vars?: Record<string, string | number>): string =>
      translate('zh', key, vars)
    const main: ChannelView = { id: 'main', kind: 'main', label: '' }
    expect(channelDisplayName(t, main)).toBe('搭档')
    expect(channelDisplayName(t, { ...main, identityName: '阿特拉斯' })).toBe('阿特拉斯')
    expect(channelDisplayName(t, { ...main, alias: '长庚' })).toBe('长庚')
    expect(channelDisplayName(t, { ...main, defaultLabel: 'Atlas' })).toBe('Atlas')
    expect(channelDisplayName(t, main)).not.toBe('Main line')
  })

  it('renders the human author once with the profile name, never You/你 twice', () => {
    const t = (key: string, vars?: Record<string, string | number>): string =>
      translate('en', key, vars)
    const userMessage = message({ fromUser: true, actor: 'user' })
    expect(messageDisplayName(t, userMessage, null, null, null, 'Alice')).toBe('Alice')
    expect(messageDisplayName(t, userMessage, null, null, null, '')).toBe('You')
    expect(secondaryRoleLabel(t, userMessage, 'Alice')).toBeNull()

    const mainMessage = message({ actor: 'main' })
    expect(
      secondaryRoleLabel(t, mainMessage, messageDisplayName(t, mainMessage, null, null, null, '')),
    ).toBeNull()
  })
})

describe('room member author labels', () => {
  const t = (key: string, vars?: Record<string, string | number>): string =>
    translate('zh', key, vars)
  const detailWith = (identityName?: string): CoworkerDetail => ({
    coworkerId: 'c1',
    channels: [
      {
        id: 'main',
        kind: 'main',
        label: identityName ?? '',
        defaultLabel: identityName ?? '',
        ...(identityName ? { identityName } : {}),
      },
    ],
    rooms: [],
    attention: null,
  })

  it('names the main member from the live persona, never the stored snapshot', () => {
    // A room created from the web console stores the generic 「主线」 as the
    // member's display_name; the row must still show the persona name.
    const stored = { id: 'main', kind: 'main', display_name: '主线' }
    expect(roomMemberDisplayName(t, 'c1', stored, detailWith('阿特拉斯'), 'zoupers')).toBe(
      '阿特拉斯',
    )
    expect(roomMemberDisplayName(t, 'c1', stored, detailWith(), 'zoupers')).toBe('搭档')
    expect(roomMemberDisplayName(t, 'c1', stored, null, 'zoupers')).toBe('搭档')
  })

  it('keeps a sprite member name', () => {
    const sprite = { id: 'sprite:spr_1', kind: 'sprite', display_name: '长庚' }
    expect(roomMemberDisplayName(t, 'c1', sprite, detailWith(), 'zoupers')).toBe('长庚')
  })
})

describe('aggregated chat UI', () => {
  const sidebar = sourceOf('components/chat/Sidebar.tsx')
  const header = sourceOf('components/chat/ChatHeader.tsx')
  const composer = sourceOf('components/chat/Composer.tsx')
  const messageRow = sourceOf('components/chat/MessageRow.tsx')
  const onboarding = sourceOf('components/chat/OnboardingCard.tsx')
  const roomSettings = sourceOf('components/chat/RoomSettingsPanel.tsx')
  const workbench = sourceOf('components/workbench.tsx')

  it('aggregates every coworker into direct and room sections', () => {
    expect(sidebar).toContain('state.coworkers')
    expect(sidebar).toContain("channel.kind === 'room'")
    expect(sidebar).toContain('directEntries')
    expect(sidebar).toContain('roomEntries')
    expect(sidebar).toContain('state.coworkers.length > 1')
    expect(sidebar).toContain('room.hostNode')
    expect(sidebar).toContain("defaultUnmentionedPolicy: 'member_modes'")
    expect(sidebar).not.toContain('attention_mode')
    expect(sidebar).toContain('BellOffIcon')
    expect(sidebar).toContain('quietDot')
    expect(sidebar).toContain('settings.openCoworker')
  })

  it('shows onboarding only until the profile is prompted', () => {
    expect(workbench).toContain('!state.userProfile.prompted')
    expect(workbench).toContain("state.view !== 'settings'")
    expect(onboarding).toContain('onboarding.title')
    expect(onboarding).toContain('onboarding.subtitle')
    expect(onboarding).toContain('onboarding.save')
    expect(onboarding).toContain('onboarding.skip')
    expect(onboarding).toContain('setUserProfileName')
  })

  it('shows each author name once, without a repeating avatar chip', () => {
    expect(messageRow).toContain('display')
    expect(messageRow).not.toContain('display.slice(0, 2)')
  })

  it('keeps the in-panel settings page scrollable instead of clipped', () => {
    // The settings page is always taller than the panel, so its seat has to
    // scroll; a clipping seat leaves the lower cards unreachable.
    const settingsBranch = workbench.slice(workbench.indexOf("state.view === 'settings'"))
    expect(settingsBranch).toContain("overflow: 'auto'")
    expect(settingsBranch).not.toContain("overflow: 'hidden'")
  })

  it('edits remarks, room settings, and uses the mention-all token', () => {
    expect(header).toContain('chat.editRemark')
    expect(header).toContain('IconListPenOutlineRegular')
    expect(header).toContain('room.settings')
    expect(header).not.toContain("t('settings.open')")
    expect(composer).toContain('room.mentionAllToken')
    expect(composer).toContain('room.mentionAllHint')
    expect(composer).not.toContain('chat.editRemark')
    expect(messageRow).toContain('chat.sendFailed')
    expect(messageRow).toContain('secondaryRoleLabel')
  })

  it('keeps room settings free of attention and policy controls', () => {
    expect(roomSettings).toContain('room.youInRoom')
    expect(roomSettings).toContain('SwitchControl')
    expect(roomSettings).not.toContain("t('room.muteHint')")
    expect(roomSettings).toContain("t('chat.notifications')")
    expect(roomSettings).toContain("t('chat.silenceMentionAll')")
    expect(roomSettings).not.toContain('room.attentionMode')
    expect(roomSettings).not.toContain('defaultUnmentionedPolicy')
    expect(roomSettings).toContain('attention_mode')
    expect(roomSettings).toContain('role:')
  })

  it('re-saves live member names instead of pinning the stored snapshot', () => {
    expect(roomSettings).toContain('display_name: available.display_name')
  })
})

describe('forbidden native controls and locale parity', () => {
  it('never uses raw select, details, or checkbox controls', () => {
    const source = sourceFiles(clientRoot)
      .map((file) => readFileSync(file, 'utf8'))
      .join('\n')
    expect(source).not.toMatch(/<select\b/)
    expect(source).not.toMatch(/createElement\(\s*['"]select['"]/)
    expect(source).not.toMatch(/<details\b/)
    expect(source).not.toMatch(/createElement\(\s*['"]details['"]/)
    expect(source).not.toMatch(/type:\s*['"]checkbox['"]/)
    expect(source).not.toMatch(/type="checkbox"/)
  })

  it('keeps locale keys and placeholders identical and non-empty', () => {
    const en = JSON.parse(readFileSync(path.join(packageRoot, 'locale', 'en.json'), 'utf8'))
    const zh = JSON.parse(readFileSync(path.join(packageRoot, 'locale', 'zh.json'), 'utf8'))
    expect(localeKeys(en)).toEqual(localeKeys(zh))
    const walk = (left: unknown, right: unknown, key = ''): void => {
      if (typeof left === 'string') {
        expect(placeholders(left), `placeholders for ${key}`).toEqual(
          placeholders(typeof right === 'string' ? right : ''),
        )
        return
      }
      if (left && typeof left === 'object') {
        for (const [childKey, child] of Object.entries(left as Record<string, unknown>)) {
          walk(
            child,
            (right as Record<string, unknown> | undefined)?.[childKey],
            key ? `${key}.${childKey}` : childKey,
          )
        }
      }
    }
    walk(en, zh)
    const enUi = (en as { ui: Record<string, string> }).ui
    const zhUi = (zh as { ui: Record<string, string> }).ui
    for (const [key, value] of Object.entries(enUi)) {
      expect(value.trim(), `en ${key}`).not.toBe('')
      expect(zhUi[key]?.trim(), `zh ${key}`).not.toBe('')
    }
    const newKeys = [
      'onboarding.title',
      'settings.openCoworker',
      'settings.userProfile',
      'room.settings',
      'room.hostNode',
      'room.owner',
      'room.mentionAll',
      'room.mentionAllToken',
      'room.youInRoom',
      'chat.mute',
      'chat.notifications',
      'chat.notificationLevel.all',
      'chat.notificationLevel.mentions',
      'chat.notificationLevel.off',
      'chat.silenceMentionAll',
      'chat.editRemark',
      'chat.sendFailed',
      'chat.onlineCount',
    ]
    for (const key of newKeys) {
      expect(enUi[key], key).toBeTruthy()
      expect(zhUi[key], key).toBeTruthy()
    }
    expect(enUi['roles.main']).toBe('CoWorker')
    expect(zhUi['roles.main']).toBe('搭档')
  })
})
