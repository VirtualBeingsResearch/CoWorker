import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  PLUGIN_API_VERSION,
  validatePluginManifest,
  type CoworkerPlugin,
  type ExtensionPointToken,
} from '@coworker/plugin-sdk'
import {
  ADMIN_BOOTSTRAP_STEP_EP,
  ADMIN_CHANNEL_ITEM_EP,
  ADMIN_COMMAND_EP,
  ADMIN_NAV_EP,
  ADMIN_ROUTE_EP,
  ADMIN_SETTINGS_PANEL_EP,
  PUBLIC_CHAT_TOOLBAR_EP,
  PUBLIC_ROUTE_EP,
  PUBLIC_STATUS_CARD_EP,
  PUBLIC_TOPBAR_ACTION_EP,
  WEB_I18N_SERVICE,
} from '@coworker/web-contracts'
import { createMockWebHost } from '../src/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../../..')
const PLUGINS_DIR = path.join(REPO_ROOT, 'plugins')

type WebPluginModule = { readonly default: CoworkerPlugin }

const WEB_PLUGIN_LOADERS: Record<string, () => Promise<WebPluginModule>> = {
  'channel-telegram': () => import('../../../plugins/channel-telegram/src/web/index.js'),
  'channel-wecom': () => import('../../../plugins/channel-wecom/src/web/index.js'),
  'channel-weixin': () => import('../../../plugins/channel-weixin/src/web/index.js'),
  im: () => import('../../../plugins/im/src/web/index.js'),
  'net-relay': () => import('../../../plugins/net-relay/src/web/index.js'),
  'net-tunnel': () => import('../../../plugins/net-tunnel/src/web/index.js'),
  'service-host': () => import('../../../plugins/service-host/src/web/index.js'),
  'tool-web-search': () => import('../../../plugins/tool-web-search/src/web/index.js'),
}

const WEB_EXTENSION_TOKENS: readonly ExtensionPointToken<unknown>[] = [
  ADMIN_NAV_EP,
  ADMIN_ROUTE_EP,
  ADMIN_SETTINGS_PANEL_EP,
  ADMIN_CHANNEL_ITEM_EP,
  ADMIN_BOOTSTRAP_STEP_EP,
  ADMIN_COMMAND_EP,
  PUBLIC_ROUTE_EP,
  PUBLIC_TOPBAR_ACTION_EP,
  PUBLIC_STATUS_CARD_EP,
  PUBLIC_CHAT_TOOLBAR_EP,
]

function scannedWebPluginSlugs(): string[] {
  return readdirSync(PLUGINS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((slug) => existsSync(path.join(PLUGINS_DIR, slug, 'src', 'web', 'index.tsx')))
    .sort()
}

function readPluginPackageVersion(slug: string): string {
  const pkg = JSON.parse(readFileSync(path.join(PLUGINS_DIR, slug, 'package.json'), 'utf8')) as {
    version?: unknown
  }
  return typeof pkg.version === 'string' ? pkg.version : ''
}

function readZhLocale(slug: string): Record<string, string> {
  return JSON.parse(
    readFileSync(path.join(PLUGINS_DIR, slug, 'locales', 'zh-CN.json'), 'utf8'),
  ) as Record<string, string>
}

function pluginEntries(mock: ReturnType<typeof createMockWebHost>, pluginId: string) {
  return WEB_EXTENSION_TOKENS.flatMap((token) =>
    mock.host.extensionPoints
      .listEntries(token)
      .filter((entry) => entry.pluginId === pluginId)
      .map((entry) => `${entry.pluginId}:${token.id}:${entry.key}`),
  )
}

describe('builtin browser plugin conformance fixtures', () => {
  it('keeps the loader table aligned 1:1 with plugins/*/src/web/index.tsx', () => {
    expect(Object.keys(WEB_PLUGIN_LOADERS).sort()).toEqual(scannedWebPluginSlugs())
  })
})

describe.each(scannedWebPluginSlugs())('builtin browser plugin conformance: %s', (slug) => {
  it('satisfies manifest invariants, registers browser contributions and dictionaries, and cleans up on disable', async () => {
    const module = await WEB_PLUGIN_LOADERS[slug]!()
    const plugin = module.default
    const id = `builtin:${slug}`

    expect(plugin.manifest.apiVersion).toBe(PLUGIN_API_VERSION)
    expect(plugin.manifest.apiVersion).toBe(2)
    expect(plugin.manifest.trustTier).toBe('builtin')
    expect(plugin.manifest.target).toBe('browser')
    expect(plugin.manifest.id).toBe(id)
    expect(plugin.manifest.version).toBe(readPluginPackageVersion(slug))
    expect(plugin.manifest.displayName.trim()).not.toBe('')
    expect(validatePluginManifest(plugin.manifest)).toEqual([])
    expect(plugin.manifest.category).toMatch(/^[a-z][a-z0-9_-]*$/)
    expect(plugin.manifest.localizedDisplayName?.['zh-CN']?.trim()).toBeTruthy()
    expect(plugin.manifest.localizedDisplayName?.en?.trim()).toBeTruthy()
    expect(plugin.manifest.localizedDescription?.['zh-CN']?.trim()).toBeTruthy()
    expect(plugin.manifest.localizedDescription?.en?.trim()).toBeTruthy()
    expect(plugin.manifest.docsUrl).toBeTruthy()

    const zhLocale = readZhLocale(slug)
    const sampleKey = Object.keys(zhLocale)[0]
    expect(sampleKey, `${slug} should expose a zh-CN dictionary key`).toBeDefined()
    const sampleTranslation = zhLocale[sampleKey!]!

    const mock = createMockWebHost({ surface: 'admin', language: 'zh-CN' })
    let translate: ((key: string) => string) | undefined
    mock.host.register({
      manifest: {
        id: 'test:web-conformance-i18n-probe',
        version: '0.1.0',
        apiVersion: PLUGIN_API_VERSION,
        trustTier: 'local',
        target: 'browser',
        displayName: 'Conformance i18n Probe',
        requires: [WEB_I18N_SERVICE.id],
      },
      apply(ctx) {
        const i18n = ctx.services.require(WEB_I18N_SERVICE)
        translate = (key) => i18n.t(id, key)
      },
    })
    mock.host.register(plugin)

    try {
      await mock.start()
      expect(mock.host.getStatus(id)?.state).toBe('active')

      // At least one expected browser extension point contribution.
      const activeEntries = pluginEntries(mock, id)
      expect(activeEntries.length, `${slug} should register browser contributions`).toBeGreaterThan(
        0,
      )

      // The plugin dictionary is registered and resolves zh-CN strings.
      expect(translate).toBeDefined()
      expect(translate?.(sampleKey!)).toBe(sampleTranslation)

      const disabled = await mock.host.disable(id)
      expect(disabled.state).toBe('disabled')
      expect(disabled.cleanupTimedOut).toBe(false)
      expect(disabled.residualTasks).toEqual([])
      expect(pluginEntries(mock, id)).toEqual([])
      expect(mock.mountedStyles.filter((entry) => entry.pluginId === id)).toEqual([])
      expect([...mock.dirtyGuards.keys()].filter((key) => key.startsWith(`${id}:`))).toEqual([])
      expect(mock.chromeByPlugin.has(id)).toBe(false)
      expect(translate?.(sampleKey!)).toBe(sampleKey)

      const reenabled = await mock.host.enable(id)
      expect(reenabled.state).toBe('active')
      expect(pluginEntries(mock, id)).toEqual(activeEntries)
      expect(translate?.(sampleKey!)).toBe(sampleTranslation)

      const disabledAgain = await mock.host.disable(id)
      expect(disabledAgain.state).toBe('disabled')
      expect(disabledAgain.cleanupTimedOut).toBe(false)
      expect(disabledAgain.residualTasks).toEqual([])
      expect(pluginEntries(mock, id)).toEqual([])
      expect(mock.mountedStyles.filter((entry) => entry.pluginId === id)).toEqual([])
      expect([...mock.dirtyGuards.keys()].filter((key) => key.startsWith(`${id}:`))).toEqual([])
      expect(mock.chromeByPlugin.has(id)).toBe(false)
      expect(translate?.(sampleKey!)).toBe(sampleKey)
    } finally {
      await mock.shutdown()
    }
  })
})
