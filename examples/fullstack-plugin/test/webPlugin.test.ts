import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  ADMIN_COMMAND_EP,
  ADMIN_NAV_EP,
  ADMIN_ROUTE_EP,
  PUBLIC_CHAT_TOOLBAR_EP,
  PUBLIC_STATUS_CARD_EP,
  PUBLIC_TOPBAR_ACTION_EP,
  WEB_I18N_SERVICE,
} from '@coworker/web-contracts'
import { createMockWebHost } from '@coworker/web-testing'
import { WEB_UI_EXTENSION_POINT } from '@coworker/server-contracts'
import {
  FULLSTACK_EXAMPLE_PLUGIN_ID,
  STRICT_STANDALONE_CSP,
  createFullstackExamplePlugin,
} from '../src/plugin.js'
import webPlugin from '../src/web/index.js'

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

describe('examples/fullstack-plugin', () => {
  it('keeps zh-CN and en locale keys strictly aligned', () => {
    const zh = JSON.parse(
      readFileSync(path.join(pluginRoot, 'locales', 'zh-CN.json'), 'utf8'),
    ) as Record<string, string>
    const en = JSON.parse(
      readFileSync(path.join(pluginRoot, 'locales', 'en.json'), 'utf8'),
    ) as Record<string, string>
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
    expect(existsSync(path.join(pluginRoot, 'standalone', 'index.html'))).toBe(true)
  })

  it('registers Tier 1 declarative config and Tier 3 standalone page on the Node side', () => {
    const contributions: unknown[] = []
    const nodePlugin = createFullstackExamplePlugin({
      packageRoot: pluginRoot,
      skipClientBundle: true,
    })
    expect(nodePlugin.manifest.id).toBe(FULLSTACK_EXAMPLE_PLUGIN_ID)
    expect(nodePlugin.manifest.trustTier).toBe('local')
    expect(nodePlugin.manifest.target).toBe('node')

    nodePlugin.apply({
      pluginId: FULLSTACK_EXAMPLE_PLUGIN_ID,
      config: {
        get: () => ({}),
        onUpdate: () => () => undefined,
      },
      services: {
        inject: () => () => undefined,
        optional: () => undefined,
      },
      extensionPoints: {
        contribute: (token: { id: string }, value: unknown) => {
          expect(token.id).toBe(WEB_UI_EXTENSION_POINT.id)
          contributions.push(value)
          return () => undefined
        },
      },
    } as never)

    expect(contributions).toHaveLength(2)
    expect(contributions[0]).toMatchObject({
      id: 'settings',
      surface: 'admin',
      declarativeConfig: {
        binding: { mode: 'plugin_config', pluginId: FULLSTACK_EXAMPLE_PLUGIN_ID },
        settingsGroup: 'plugins',
      },
    })
    expect(contributions[1]).toMatchObject({
      id: 'app',
      surface: 'both',
      standalonePage: {
        slug: 'fullstack-example',
        csp: STRICT_STANDALONE_CSP,
      },
    })
  })

  it('mounts admin & public slots in an isolated mock browser host and cleans up on disable', async () => {
    const mock = createMockWebHost({ surface: 'admin', language: 'zh-CN' })
    let translate: ((key: string) => string) | undefined

    mock.host.register({
      manifest: {
        id: 'test:i18n-probe',
        version: '0.1.0',
        apiVersion: webPlugin.manifest.apiVersion,
        trustTier: 'local',
        target: 'browser',
        displayName: 'i18n Probe',
        requires: [WEB_I18N_SERVICE.id],
      },
      apply(ctx) {
        const i18n = ctx.services.require(WEB_I18N_SERVICE)
        translate = (key) => i18n.t(FULLSTACK_EXAMPLE_PLUGIN_ID, key)
      },
    })
    mock.host.register(webPlugin)
    await mock.start()

    expect(mock.host.extensionPoints.list(ADMIN_NAV_EP)).toHaveLength(1)
    expect(mock.host.extensionPoints.list(ADMIN_ROUTE_EP)).toHaveLength(1)
    expect(mock.host.extensionPoints.list(ADMIN_COMMAND_EP)).toHaveLength(1)
    expect(mock.host.extensionPoints.list(PUBLIC_TOPBAR_ACTION_EP)).toHaveLength(1)
    expect(mock.host.extensionPoints.list(PUBLIC_STATUS_CARD_EP)).toHaveLength(1)
    expect(mock.host.extensionPoints.list(PUBLIC_CHAT_TOOLBAR_EP)).toHaveLength(1)

    expect(translate?.('nav.label')).toBe('全栈示例')
    mock.setLanguage('en')
    expect(translate?.('nav.label')).toBe('Full-Stack Example')

    await mock.host.disable(FULLSTACK_EXAMPLE_PLUGIN_ID)
    expect(mock.host.extensionPoints.list(ADMIN_NAV_EP)).toHaveLength(0)
    expect(mock.host.extensionPoints.list(ADMIN_ROUTE_EP)).toHaveLength(0)
    expect(mock.host.extensionPoints.list(ADMIN_COMMAND_EP)).toHaveLength(0)
    expect(mock.host.extensionPoints.list(PUBLIC_TOPBAR_ACTION_EP)).toHaveLength(0)
    expect(mock.host.extensionPoints.list(PUBLIC_STATUS_CARD_EP)).toHaveLength(0)
    expect(mock.host.extensionPoints.list(PUBLIC_CHAT_TOOLBAR_EP)).toHaveLength(0)
    expect(translate?.('nav.label')).toBe('nav.label')

    await mock.shutdown()
  })
})
