import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { catalogKeys, configureLocale, tr, withLocale } from '../src/index.js'

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const catalogsDir = path.join(pkgDir, 'catalogs')

function extractPlaceholders(template: string): string[] {
  const matches = [...template.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]!)
  return [...new Set(matches)].sort()
}

describe('@coworker/i18n (packages/i18n/catalogs)', () => {
  it('loads zh-CN and en catalogs with identical file names, keys, and placeholder sets', () => {
    configureLocale('zh-CN', catalogsDir)
    const zhFiles = readdirSync(path.join(catalogsDir, 'zh-CN'))
      .filter((f) => f.endsWith('.toml'))
      .sort()
    const enFiles = readdirSync(path.join(catalogsDir, 'en'))
      .filter((f) => f.endsWith('.toml'))
      .sort()
    expect(zhFiles.length).toBeGreaterThan(0)
    expect(zhFiles).toEqual(enFiles)

    const zhKeys = catalogKeys('zh-CN')
    const enKeys = catalogKeys('en')
    expect(zhKeys.length).toBeGreaterThan(50)
    expect(zhKeys).toEqual(enKeys)

    const mismatches: string[] = []
    for (const key of zhKeys) {
      const zhTemplate = tr(key)
      const enTemplate = withLocale('en', () => tr(key))
      const zhPh = extractPlaceholders(zhTemplate)
      const enPh = extractPlaceholders(enTemplate)
      if (JSON.stringify(zhPh) !== JSON.stringify(enPh)) {
        mismatches.push(`${key}: zh-CN=${zhPh.join(',')} vs en=${enPh.join(',')}`)
      }
    }
    expect(mismatches).toEqual([])
  })

  it('keeps the bundled catalogs in sync with source TOMLs', () => {
    configureLocale('zh-CN', catalogsDir)
    const outDir = mkdtempSync(path.join(os.tmpdir(), 'coworker-i18n-bundle-'))
    const outPath = path.join(outDir, 'catalogs.json')
    execFileSync(process.execPath, [path.join(pkgDir, 'scripts', 'bundle-catalogs.mjs'), outPath])
    const bundled = JSON.parse(readFileSync(outPath, 'utf8')) as Record<
      string,
      Record<string, string>
    >
    expect(Object.keys(bundled['zh-CN'] ?? {}).sort()).toEqual(catalogKeys('zh-CN'))
    expect(Object.keys(bundled['en'] ?? {}).sort()).toEqual(catalogKeys('en'))
  })

  it.each(['zh-CN', 'en'] as const)('renders IM messages and receipts in %s', (locale) => {
    configureLocale(locale, catalogsDir)
    const chinese = locale === 'zh-CN'
    const room = '接口讨论'
    const content = 'Keep {{node_id}} and #24 verbatim.'
    const message = tr('im.room_inbound', {
      kind: 'group',
      room,
      time: '12-06 15:20',
      speaker: 'Ana',
      content,
    })
    expect(message).toBe(`[group ${room} | 12-06 15:20] Ana${chinese ? '：' : ': '}${content}`)
    expect(tr('im.room_quote_recalled', { target_seq: 142 })).toBe(
      chinese ? '[引用 #142：[被撤回消息]]' : '[Quote #142: [recalled message]]',
    )
    expect(tr('im.help_room')).toBe(chinese ? '房间操作' : 'Room actions')
    expect(tr('im.help_space')).toBe(chinese ? '空间操作' : 'Space actions')
    expect(tr('im.help_control')).toBe(chinese ? 'IM 节点操作' : 'IM node actions')
    expect(tr('im.online')).toBe(chinese ? '在线' : 'online')
    expect(tr('im.offline')).toBe(chinese ? '离线' : 'offline')
    expect(tr('im.post_ack', { channel_id: 'room:core@im_ab', seq: 14 })).toBe(
      chinese ? '已送达 room:core@im_ab (seq=14)。' : 'Delivered to room:core@im_ab (seq=14).',
    )
    for (const receipt of [
      'post_queued',
      'action_queued',
      'invite_queued',
      'query_timeout',
      'dm_queued',
    ]) {
      const result = tr(`im.${receipt}`, {
        timeout: '125ms',
        id: 'request-42',
        expires_local: '12-13 15:20',
      })
      expect(result).toMatch(
        chinese ? /^等待 125ms 上游未响应/ : /^No upstream response after 125ms/,
      )
      expect(result).not.toContain('{{')
      if (receipt === 'query_timeout') expect(result).toContain('error=upstream_unreachable')
      else expect(result).toContain('request-42')
    }
  })

  it('switches locale cleanly via AsyncLocalStorage without leaking', () => {
    configureLocale('zh-CN')
    const zh = tr('api.auth.communication_token_invalid')
    const en = withLocale('en', () => tr('api.auth.communication_token_invalid'))
    expect(zh).not.toBe(en)
    expect(zh).not.toBe('api.auth.communication_token_invalid')
    expect(en).not.toBe('api.auth.communication_token_invalid')
  })
})
