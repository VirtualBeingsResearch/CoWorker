import { describe, expect, it } from 'vitest'
import { createMockWebHost } from '@coworker/web-testing'
import { PLUGIN_API_VERSION, type CoworkerPlugin } from '@coworker/plugin-sdk'
import { WEB_I18N_SERVICE } from '../src/index.js'

const makePlugin = (id: string, apply: CoworkerPlugin['apply']): CoworkerPlugin => ({
  manifest: {
    id,
    version: '0.1.0',
    apiVersion: PLUGIN_API_VERSION,
    trustTier: 'local',
    target: 'browser',
    displayName: id,
    requires: [WEB_I18N_SERVICE.id],
  },
  apply,
})

describe('web i18n service dictionary stacking', () => {
  it('merges declarative settings locales with browser bundle locales and unmounts independently', async () => {
    const mock = createMockWebHost({ surface: 'admin', language: 'zh-CN' })
    const id = 'test:demo'
    let translate: ((key: string) => string) | undefined
    const reader = makePlugin('test:reader', (ctx) => {
      const i18n = ctx.services.require(WEB_I18N_SERVICE)
      translate = (key) => i18n.t(id, key)
    })
    mock.host.register(reader)
    mock.host.register(
      makePlugin('test:declarative', (ctx) => {
        ctx.services.require(WEB_I18N_SERVICE).register(id, {
          'zh-CN': { 'settings.title': '参数配置' },
          en: { 'settings.title': 'Plugin settings' },
        })
      }),
    )
    mock.host.register(
      makePlugin(id, (ctx) => {
        ctx.services.require(WEB_I18N_SERVICE).register(id, {
          'zh-CN': { 'nav.label': '托管服务' },
          en: { 'nav.label': 'Hosted Services' },
        })
      }),
    )

    await mock.start()
    try {
      expect(translate?.('settings.title')).toBe('参数配置')
      expect(translate?.('nav.label')).toBe('托管服务')

      await mock.host.disable(id)
      expect(translate?.('nav.label')).toBe('nav.label')
      expect(translate?.('settings.title')).toBe('参数配置')

      await mock.host.enable(id)
      expect(translate?.('nav.label')).toBe('托管服务')
    } finally {
      await mock.shutdown()
    }
  })
})
