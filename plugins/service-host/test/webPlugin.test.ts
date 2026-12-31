import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  ADMIN_NAV_EP,
  ADMIN_COMMAND_EP,
  ADMIN_ROUTE_EP,
  ADMIN_SETTINGS_PANEL_EP,
  WEB_I18N_SERVICE,
} from '@coworker/web-contracts'
import { createMockWebHost } from '@coworker/web-testing'
import plugin from '../src/web/index.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const id = 'builtin:service-host'
describe('hosted services browser plugin', () => {
  it('keeps translated keys and placeholders aligned', () => {
    const en = JSON.parse(readFileSync(path.join(root, 'locales/en.json'), 'utf8')) as Record<
      string,
      string
    >
    const zh = JSON.parse(readFileSync(path.join(root, 'locales/zh-CN.json'), 'utf8')) as Record<
      string,
      string
    >
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
    for (const key of Object.keys(en))
      expect(en[key]!.match(/\{\{\w+\}\}/gu)).toEqual(zh[key]!.match(/\{\{\w+\}\}/gu))
  })
  it.each(['en', 'zh-CN'] as const)(
    'registers navigation, command, settings, routes and %s translations with clean teardown',
    async (language) => {
      const mock = createMockWebHost({ surface: 'admin', language })
      let translate: ((key: string) => string) | undefined
      mock.host.register({
        manifest: {
          id: 'test:probe',
          version: '0.1.0',
          apiVersion: plugin.manifest.apiVersion,
          trustTier: 'local',
          target: 'browser',
          displayName: 'Probe',
          requires: [WEB_I18N_SERVICE.id],
        },
        apply(ctx) {
          const i18n = ctx.services.require(WEB_I18N_SERVICE)
          translate = (key) => i18n.t(id, key)
        },
      })
      mock.host.register(plugin)
      await mock.start()
      try {
        for (const token of [
          ADMIN_NAV_EP,
          ADMIN_COMMAND_EP,
          ADMIN_ROUTE_EP,
          ADMIN_SETTINGS_PANEL_EP,
        ])
          expect(mock.host.extensionPoints.list<unknown>(token)).toHaveLength(1)
        expect(translate?.('nav.label')).toBe(language === 'en' ? 'Hosted Services' : '托管服务')
        await mock.host.disable(id)
        for (const token of [
          ADMIN_NAV_EP,
          ADMIN_COMMAND_EP,
          ADMIN_ROUTE_EP,
          ADMIN_SETTINGS_PANEL_EP,
        ])
          expect(mock.host.extensionPoints.list<unknown>(token)).toHaveLength(0)
        await mock.host.enable(id)
        expect(mock.host.extensionPoints.list(ADMIN_NAV_EP)).toHaveLength(1)
      } finally {
        await mock.shutdown()
      }
    },
  )
})
