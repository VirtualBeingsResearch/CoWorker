import { describe, expect, it } from 'vitest'
import { PLUGIN_API_VERSION, type CoworkerPlugin } from '@coworker/plugin-sdk'
import {
  ADMIN_ROUTE_EP,
  PUBLIC_ROUTE_EP,
  WEB_CHROME_SERVICE,
  WEB_FORMAT_SERVICE,
  WEB_I18N_SERVICE,
  WEB_ROUTER_SERVICE,
  WEB_SLOTS_SERVICE,
} from '@coworker/web-contracts'
import { createMockWebHost } from '../src/index.js'

describe('@coworker/web-testing hardening', () => {
  it('isolates overlapping dirty guards and chrome publications, tracks i18n revisions, formats relative time, and enforces route ownership', async () => {
    const mock = createMockWebHost({ surface: 'admin', language: 'en' })
    const handles: {
      guard1?: () => void | Promise<void>
      chrome1?: () => void | Promise<void>
    } = {}
    let initialRev = -1
    let afterRegisterRev = -1
    let relativeText = ''

    const plugin: CoworkerPlugin = {
      manifest: {
        id: 'local:alpha',
        version: '1.0.0',
        apiVersion: PLUGIN_API_VERSION,
        trustTier: 'local',
        target: 'browser',
        displayName: 'Alpha',
        requires: [
          WEB_ROUTER_SERVICE.id,
          WEB_CHROME_SERVICE.id,
          WEB_I18N_SERVICE.id,
          WEB_FORMAT_SERVICE.id,
          WEB_SLOTS_SERVICE.id,
        ],
      },
      apply(ctx) {
        const router = ctx.services.require(WEB_ROUTER_SERVICE)
        const chrome = ctx.services.require(WEB_CHROME_SERVICE)
        const i18n = ctx.services.require(WEB_I18N_SERVICE)
        const format = ctx.services.require(WEB_FORMAT_SERVICE)
        const slots = ctx.services.require(WEB_SLOTS_SERVICE)

        // Duplicate-label dirty guards (e.g. React StrictMode overlap) must not clobber newer guard.
        handles.guard1 = router.registerDirtyGuard('form', () => true)
        router.registerDirtyGuard('form', () => true)

        // Stacked chrome publications restore previous active chrome instead of clearing.
        handles.chrome1 = chrome.publish({ description: 'first' })
        chrome.publish({ description: 'second' })

        // Dynamic locale registration increments revision so usePluginI18n re-renders.
        initialRev = i18n.getRevision?.() ?? 0
        i18n.register('local:alpha', { 'zh-CN': { title: '甲' }, en: { title: 'Alpha' } })
        afterRegisterRev = i18n.getRevision?.() ?? 0

        // Relative time uses Intl.RelativeTimeFormat instead of raw string/ISO fallback.
        relativeText = format.relative(new Date(Date.now() - 5 * 60 * 1000))

        // Own prefix succeeds.
        slots.registerKeyed(ADMIN_ROUTE_EP, {
          key: 'alpha-home',
          pathPattern: '/admin/p/alpha/*',
          titleKey: 'title',
          namespace: 'local:alpha',
          Component: () => null,
        })

        // Wildcard or cross-plugin route hijacking is rejected.
        expect(() =>
          slots.registerKeyed(ADMIN_ROUTE_EP, {
            key: 'hijack-wildcard',
            pathPattern: '/admin/p/*',
            titleKey: 'title',
            namespace: 'local:alpha',
            Component: () => null,
          }),
        ).toThrow()

        expect(() =>
          slots.registerKeyed(ADMIN_ROUTE_EP, {
            key: 'hijack-other',
            pathPattern: '/admin/p/im/*',
            titleKey: 'title',
            namespace: 'local:alpha',
            Component: () => null,
          }),
        ).toThrow()

        expect(() =>
          slots.registerKeyed(PUBLIC_ROUTE_EP, {
            key: 'hijack-public',
            pathPattern: '/p/beta/*',
            Component: () => null,
          }),
        ).toThrow()
      },
    }

    mock.host.register(plugin)
    await mock.start()

    expect(afterRegisterRev).toBeGreaterThan(initialRev)
    expect(relativeText).toMatch(/5 minutes ago|minutes ago/i)

    // Disposing first overlapping guard/chrome leaves the second active.
    await handles.guard1?.()
    expect(mock.isDirty()).toBe(true)
    await handles.chrome1?.()
    expect(mock.chromeByPlugin.get('local:alpha')?.description).toBe('second')

    // Disabling the plugin clears all guards and chrome entries.
    await mock.host.disable('local:alpha')
    expect(mock.isDirty()).toBe(false)
    expect(mock.chromeByPlugin.has('local:alpha')).toBe(false)

    await mock.shutdown()
  })
})
