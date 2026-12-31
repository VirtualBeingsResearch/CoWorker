import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { ADMIN_NAV_EP, ADMIN_ROUTE_EP, WEB_I18N_SERVICE } from '@coworker/web-contracts'
import { createMockWebHost } from '@coworker/web-testing'
import webPlugin from '../src/web/index.js'
import {
  attentionOwnerPath,
  buildChannelModeRequest,
  buildFocusRequest,
  buildLockRequest,
  normalizeMaxAutoHops,
} from '../src/web/model.js'

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_ID = 'builtin:im'

describe('im browser plugin', () => {
  it('keeps zh-CN and en locale keys strictly aligned', () => {
    const zh = JSON.parse(
      readFileSync(path.join(pluginRoot, 'locales', 'zh-CN.json'), 'utf8'),
    ) as Record<string, string>
    const en = JSON.parse(
      readFileSync(path.join(pluginRoot, 'locales', 'en.json'), 'utf8'),
    ) as Record<string, string>
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
  })

  it('builds exact admin attention policy requests and treats zero hops as unlimited', () => {
    expect(normalizeMaxAutoHops(0)).toBe(0)
    expect(normalizeMaxAutoHops('2')).toBe(2)
    expect(attentionOwnerPath('sprite:spr_atlas', 'policy')).toBe(
      '/api/admin/attention/sprite%3Aspr_atlas/policy',
    )
    expect(buildLockRequest(' room:one ', 'badge', ' human lock ')).toEqual({
      channel_key: 'room:one',
      mode: 'badge',
      reason: 'human lock',
    })
    expect(buildChannelModeRequest('room:one', 'digest')).toEqual({
      channel_key: 'room:one',
      mode: 'digest',
    })
    expect(buildFocusRequest([' focus ', 'focus', ''])).toEqual({ active_focus: ['focus'] })
  })

  it('registers primary nav entry, /admin/p/im route, and locales and tears down cleanly', async () => {
    const mock = createMockWebHost({ surface: 'admin', language: 'zh-CN' })
    let translate: ((key: string) => string) | undefined
    mock.host.register({
      manifest: {
        id: 'test:im-i18n-probe',
        version: '0.1.0',
        apiVersion: webPlugin.manifest.apiVersion,
        trustTier: 'local',
        target: 'browser',
        displayName: 'Probe',
        requires: [WEB_I18N_SERVICE.id],
      },
      apply(ctx) {
        const i18n = ctx.services.require(WEB_I18N_SERVICE)
        translate = (key) => i18n.t(PLUGIN_ID, key)
      },
    })
    mock.host.register(webPlugin)
    await mock.start()

    expect(mock.host.extensionPoints.list(ADMIN_NAV_EP)).toMatchObject([
      { id: 'im-network', workspace: 'primary', path: '/admin/p/im', namespace: PLUGIN_ID },
    ])
    expect(mock.host.extensionPoints.list(ADMIN_ROUTE_EP)).toMatchObject([
      { key: 'im', pathPattern: '/admin/p/im/*', namespace: PLUGIN_ID },
    ])
    expect(translate?.('nav.label')).toBe('协作网络')

    await mock.host.disable(PLUGIN_ID)
    expect(mock.host.extensionPoints.list(ADMIN_NAV_EP)).toHaveLength(0)
    expect(mock.host.extensionPoints.list(ADMIN_ROUTE_EP)).toHaveLength(0)

    await mock.shutdown()
  })
})
