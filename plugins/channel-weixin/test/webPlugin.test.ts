import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  ADMIN_BOOTSTRAP_STEP_EP,
  ADMIN_CHANNEL_ITEM_EP,
  WEB_I18N_SERVICE,
} from '@coworker/web-contracts'
import { createMockWebHost } from '@coworker/web-testing'
import webPlugin from '../src/web/index.js'

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_ID = 'builtin:channel-weixin'

describe('channel-weixin browser plugin', () => {
  it('keeps zh-CN and en locale keys strictly aligned', () => {
    const zh = JSON.parse(
      readFileSync(path.join(pluginRoot, 'locales', 'zh-CN.json'), 'utf8'),
    ) as Record<string, string>
    const en = JSON.parse(
      readFileSync(path.join(pluginRoot, 'locales', 'en.json'), 'utf8'),
    ) as Record<string, string>
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
  })

  it('registers channel tab, bootstrap step, and locales and tears them down cleanly', async () => {
    const mock = createMockWebHost({ surface: 'admin', language: 'zh-CN' })
    let translate: ((key: string) => string) | undefined
    mock.host.register({
      manifest: {
        id: 'test:weixin-i18n-probe',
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

    expect(mock.host.extensionPoints.list(ADMIN_CHANNEL_ITEM_EP)).toMatchObject([
      { channelId: 'weixin', tabLabelKey: 'tab.label', namespace: PLUGIN_ID },
    ])
    expect(mock.host.extensionPoints.list(ADMIN_BOOTSTRAP_STEP_EP)).toMatchObject([
      { id: 'weixin', namespace: PLUGIN_ID },
    ])
    expect(translate?.('tab.label')).toBe('微信 Claw')
    mock.setLanguage('en')
    expect(translate?.('tab.label')).toBe('Weixin Claw')

    await mock.host.disable(PLUGIN_ID)
    expect(mock.host.extensionPoints.list(ADMIN_CHANNEL_ITEM_EP)).toHaveLength(0)
    expect(mock.host.extensionPoints.list(ADMIN_BOOTSTRAP_STEP_EP)).toHaveLength(0)
    expect(translate?.('tab.label')).toBe('tab.label')

    await mock.shutdown()
  })
})
