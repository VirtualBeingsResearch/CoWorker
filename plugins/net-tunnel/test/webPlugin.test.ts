import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { ADMIN_ROUTE_EP, ADMIN_SETTINGS_PANEL_EP, WEB_I18N_SERVICE } from '@coworker/web-contracts'
import { createMockWebHost } from '@coworker/web-testing'
import webPlugin from '../src/web/index.js'

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_ID = 'builtin:net-tunnel'

describe('net-tunnel browser plugin', () => {
  it('keeps zh-CN and en locale keys strictly aligned', () => {
    const zh = JSON.parse(
      readFileSync(path.join(pluginRoot, 'locales', 'zh-CN.json'), 'utf8'),
    ) as Record<string, string>
    const en = JSON.parse(
      readFileSync(path.join(pluginRoot, 'locales', 'en.json'), 'utf8'),
    ) as Record<string, string>
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
  })

  it('registers network settings panel, route, and locales and tears them down cleanly', async () => {
    const mock = createMockWebHost({ surface: 'admin', language: 'zh-CN' })
    let translate: ((key: string) => string) | undefined
    mock.host.register({
      manifest: {
        id: 'test:tunnel-i18n-probe',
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

    expect(mock.host.extensionPoints.list(ADMIN_SETTINGS_PANEL_EP)).toMatchObject([
      { key: 'tunnel', group: 'tunnel', settingsGroup: 'network', namespace: PLUGIN_ID },
    ])
    expect(mock.host.extensionPoints.list(ADMIN_ROUTE_EP)).toMatchObject([
      { key: 'net-tunnel', pathPattern: '/admin/p/net-tunnel/*', namespace: PLUGIN_ID },
    ])
    expect(translate?.('nav.label')).toBe('公网访问（Cloudflare Tunnel）')

    await mock.host.disable(PLUGIN_ID)
    expect(mock.host.extensionPoints.list(ADMIN_SETTINGS_PANEL_EP)).toHaveLength(0)
    expect(mock.host.extensionPoints.list(ADMIN_ROUTE_EP)).toHaveLength(0)

    await mock.shutdown()
  })
})
