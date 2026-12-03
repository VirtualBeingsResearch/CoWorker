import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  isPrivateOrLoopbackHostname,
  localAdminUrl,
  needsPlaintextConsent,
  parseRelayUrl,
  validateBaseUrl,
} from '../src/client/address.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const packageRoot = path.resolve(here, '..')

function keys(value: unknown, prefix = ''): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [prefix]
  return Object.entries(value as Record<string, unknown>)
    .flatMap(([key, child]) => keys(child, prefix ? `${prefix}.${key}` : key))
    .sort()
}

describe('client address helpers', () => {
  it('detects Relay instance URLs and leaves normal URLs alone', () => {
    expect(parseRelayUrl('https://relay.example.com/i/cw_abcdefgh1234')?.instanceId).toBe(
      'cw_abcdefgh1234',
    )
    expect(parseRelayUrl('https://relay.example.com/i/cw_short')).toBeNull()
    expect(parseRelayUrl('https://coworker.example.com/i/not-a-relay')).toBeNull()
    expect(parseRelayUrl('https://coworker.example.com')).toBeNull()
    expect(parseRelayUrl('not a url')).toBeNull()
  })

  it('requires explicit consent only for public plaintext HTTP', () => {
    expect(needsPlaintextConsent('http://127.0.0.1:8000')).toBe(false)
    expect(needsPlaintextConsent('http://192.168.1.10:8000')).toBe(false)
    expect(needsPlaintextConsent('http://example.com')).toBe(true)
    expect(needsPlaintextConsent('https://example.com')).toBe(false)
  })

  it('mirrors the host URL validation and admin URL shape', () => {
    expect(validateBaseUrl('http://example.com', false)).toBe('plaintext_remote_forbidden')
    expect(validateBaseUrl('http://example.com', true)).toBeNull()
    expect(validateBaseUrl('http://127.0.0.1:8000', false)).toBeNull()
    expect(validateBaseUrl('https://coworker.example.com/path?x=1', false)).toBe(
      'query_not_allowed',
    )
    expect(validateBaseUrl('ftp://coworker.example.com', false)).toBe('unsupported_protocol')
    expect(isPrivateOrLoopbackHostname('[::1]')).toBe(true)
    expect(localAdminUrl('http://127.0.0.1:8000/')).toBe('http://127.0.0.1:8000/admin')
    expect(localAdminUrl(null)).toBeNull()
  })
})

describe('settings locale completeness', () => {
  it('keeps every English and Chinese settings key in sync', () => {
    const en = JSON.parse(readFileSync(path.join(packageRoot, 'locale', 'en.json'), 'utf8'))
    const zh = JSON.parse(readFileSync(path.join(packageRoot, 'locale', 'zh.json'), 'utf8'))
    expect(keys(en)).toEqual(keys(zh))
    const ui = (value: Record<string, unknown>): Record<string, unknown> =>
      value['ui'] as Record<string, unknown>
    const enUi = ui(en)
    const zhUi = ui(zh)
    for (const key of [
      'settings.connectionMode',
      'settings.mode.direct',
      'settings.httpAllowed',
      'settings.agentPreset',
      'settings.agentPresetHint',
      'settings.addRemote',
      'settings.addLocal',
      'settings.openAdmin',
      'settings.copyAdminToken',
      'settings.proactiveBridge',
      'settings.proactiveBridgeHint',
      'settings.proactiveMode.none',
      'settings.proactiveMode.notice',
      'settings.proactiveMode.followup',
    ]) {
      expect(typeof enUi[key], key).toBe('string')
      expect(typeof zhUi[key], key).toBe('string')
    }
    expect(enUi['settings.connectionMode']).toBe('Connection mode')
    expect(zhUi['settings.connectionMode']).toBe('连接方式')
    expect(enUi['settings.mode.direct']).toBe('Direct (HTTP / HTTPS)')
    expect(zhUi['settings.mode.direct']).toBe('直连 (HTTP / HTTPS)')
    expect(enUi['settings.baseUrlPlaceholder']).toBe(
      'http://127.0.0.1:8000 or https://coworker.example.com',
    )
    expect(zhUi['settings.baseUrlPlaceholder']).toBe(
      'http://127.0.0.1:8000 或 https://coworker.example.com',
    )
  })
})
