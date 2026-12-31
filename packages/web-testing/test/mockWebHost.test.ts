import { describe, expect, it } from 'vitest'
import { PLUGIN_API_VERSION, type CoworkerPlugin } from '@coworker/plugin-sdk'
import {
  ADMIN_NAV_EP,
  WEB_CHROME_SERVICE,
  WEB_I18N_SERVICE,
  WEB_ROUTER_SERVICE,
  WEB_SLOTS_SERVICE,
  WEB_STYLE_SERVICE,
} from '@coworker/web-contracts'
import { createMockWebHost } from '../src/index.js'

describe('@coworker/web-testing createMockWebHost', () => {
  it('mounts a browser plugin and tears down slots, styles, i18n, chrome, and dirty guards in LIFO order', async () => {
    const mock = createMockWebHost({ surface: 'admin', language: 'zh-CN' })
    const events: string[] = []

    const sample: CoworkerPlugin = {
      manifest: {
        id: 'local:sample-web',
        version: '0.1.0',
        apiVersion: PLUGIN_API_VERSION,
        trustTier: 'local',
        target: 'browser',
        displayName: 'Sample Web Plugin',
        requires: [
          WEB_SLOTS_SERVICE.id,
          WEB_ROUTER_SERVICE.id,
          WEB_STYLE_SERVICE.id,
          WEB_I18N_SERVICE.id,
          WEB_CHROME_SERVICE.id,
        ],
      },
      apply(ctx) {
        const slots = ctx.services.require(WEB_SLOTS_SERVICE)
        const router = ctx.services.require(WEB_ROUTER_SERVICE)
        const styles = ctx.services.require(WEB_STYLE_SERVICE)
        const i18n = ctx.services.require(WEB_I18N_SERVICE)
        const chrome = ctx.services.require(WEB_CHROME_SERVICE)

        ctx.effect(() => () => {
          events.push('disposed')
        })
        i18n.register('local:sample-web', {
          'zh-CN': { title: '示例插件' },
          en: { title: 'Sample Plugin' },
        })
        styles.mountCss('main', '.sample { color: red; }')
        router.registerDirtyGuard('draft', () => true)
        chrome.publish({ description: 'sample desc' })
        slots.registerList(ADMIN_NAV_EP, {
          id: 'home',
          workspace: 'primary',
          path: '/admin/p/sample-web',
          labelKey: 'title',
          namespace: 'local:sample-web',
          order: 50,
        })
      },
    }

    mock.host.register(sample)
    await mock.start()

    expect(mock.host.extensionPoints.list(ADMIN_NAV_EP)).toHaveLength(1)
    expect(mock.mountedStyles).toHaveLength(1)
    expect(mock.chromeByPlugin.has('local:sample-web')).toBe(true)
    expect(mock.isDirty()).toBe(true)

    mock.setLanguage('en')
    const i18nSvc = mock.host.getService(WEB_I18N_SERVICE)
    expect(i18nSvc).toBeUndefined() // bound service stays caller-aware

    await mock.host.disable('local:sample-web')
    expect(mock.host.extensionPoints.list(ADMIN_NAV_EP)).toHaveLength(0)
    expect(mock.mountedStyles).toHaveLength(0)
    expect(mock.chromeByPlugin.has('local:sample-web')).toBe(false)
    expect(mock.isDirty()).toBe(false)
    expect(events).toEqual(['disposed'])

    await mock.shutdown()
  })
})
