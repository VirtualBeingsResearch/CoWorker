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
import {
  defaultWeComDisplayName,
  generateWeComInstanceId,
  WECOM_INSTANCE_ID_PATTERN,
} from '../src/web/wecomInstanceId.js'

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PLUGIN_ID = 'builtin:channel-wecom'

describe('channel-wecom browser plugin', () => {
  it('keeps zh-CN and en locale keys strictly aligned', () => {
    const zh = JSON.parse(
      readFileSync(path.join(pluginRoot, 'locales', 'zh-CN.json'), 'utf8'),
    ) as Record<string, string>
    const en = JSON.parse(
      readFileSync(path.join(pluginRoot, 'locales', 'en.json'), 'utf8'),
    ) as Record<string, string>
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
  })

  it('generates valid unique four-character instance IDs and default display names', () => {
    const generated = generateWeComInstanceId([])
    expect(generated).toHaveLength(4)
    expect(generated).toMatch(WECOM_INSTANCE_ID_PATTERN)
    expect(generateWeComInstanceId(['aaaa'], () => 0)).toBe('aaab')
    expect(defaultWeComDisplayName('ab12')).toBe('WeCom ab12')
  })

  it('registers channel tab, bootstrap step, and locales and tears them down cleanly', async () => {
    const mock = createMockWebHost({ surface: 'admin', language: 'zh-CN' })
    let translate: ((key: string) => string) | undefined
    mock.host.register({
      manifest: {
        id: 'test:wecom-i18n-probe',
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
      { channelId: 'wecom', tabLabelKey: 'tab.label', namespace: PLUGIN_ID },
    ])
    expect(mock.host.extensionPoints.list(ADMIN_BOOTSTRAP_STEP_EP)).toMatchObject([
      { id: 'wecom', namespace: PLUGIN_ID },
    ])
    expect(translate?.('tab.label')).toBe('企业微信')

    await mock.host.disable(PLUGIN_ID)
    expect(mock.host.extensionPoints.list(ADMIN_CHANNEL_ITEM_EP)).toHaveLength(0)
    expect(mock.host.extensionPoints.list(ADMIN_BOOTSTRAP_STEP_EP)).toHaveLength(0)

    await mock.shutdown()
  })
})
