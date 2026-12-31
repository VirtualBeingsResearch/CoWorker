import { describe, expect, it } from 'vitest'
import {
  ALL_WEB_EXTENSION_POINT_IDS,
  ALL_WEB_SERVICE_IDS,
  SHARED_IMPORT_MAP_SPECIFIERS,
  WEB_CONTRACTS_API_VERSION,
  createLocaleRegistry,
} from '../src/index.js'

describe('@coworker/web-contracts', () => {
  it('pins WEB_CONTRACTS_API_VERSION to 1 and exposes all 10 services and 10 extension points', () => {
    expect(WEB_CONTRACTS_API_VERSION).toBe(1)
    expect(ALL_WEB_SERVICE_IDS).toHaveLength(10)
    expect(ALL_WEB_EXTENSION_POINT_IDS).toHaveLength(10)
    expect(new Set(ALL_WEB_SERVICE_IDS).size).toBe(10)
    expect(new Set(ALL_WEB_EXTENSION_POINT_IDS).size).toBe(10)
  })

  it('keeps L2 domain UI subpaths out of SHARED_IMPORT_MAP_SPECIFIERS', () => {
    expect(SHARED_IMPORT_MAP_SPECIFIERS).toContain('react')
    expect(SHARED_IMPORT_MAP_SPECIFIERS).toContain('react-dom')
    expect(SHARED_IMPORT_MAP_SPECIFIERS).toContain('react-dom/client')
    expect(SHARED_IMPORT_MAP_SPECIFIERS).toContain('react/jsx-runtime')
    expect(SHARED_IMPORT_MAP_SPECIFIERS).toContain('@coworker/web-contracts')
    for (const forbidden of [
      '@coworker/ui/im',
      '@coworker/ui/node-admin',
      '@coworker/ui/collab-editor',
      '@coworker/ui/platform',
    ]) {
      expect(SHARED_IMPORT_MAP_SPECIFIERS).not.toContain(forbidden)
    }
  })
})

describe('createLocaleRegistry', () => {
  it('keeps independent bundles in one namespace and restores prior values on dispose', () => {
    const registry = createLocaleRegistry({
      core: { 'zh-CN': { hello: '核心' }, en: { hello: 'Core' } },
    })
    const disposeSettings = registry.add('plugin:demo', {
      'zh-CN': { title: '参数配置', shared: '配置侧' },
      en: { title: 'Plugin settings', shared: 'Settings' },
    })
    const disposePage = registry.add('plugin:demo', {
      'zh-CN': { nav: '服务管理', shared: '页面侧' },
      en: { nav: 'Service management', shared: 'Page' },
    })
    registry.add('core', { 'zh-CN': { extra: '扩展' }, en: { extra: 'Extra' } })

    expect(registry.get('plugin:demo')?.['zh-CN']).toEqual({
      title: '参数配置',
      nav: '服务管理',
      shared: '页面侧',
    })
    expect(registry.get('core')?.['zh-CN']).toEqual({ hello: '核心', extra: '扩展' })

    disposeSettings()
    expect(registry.get('plugin:demo')?.['zh-CN']).toEqual({
      nav: '服务管理',
      shared: '页面侧',
    })

    disposePage()
    expect(registry.get('plugin:demo')).toBeUndefined()
    expect(registry.get('core')?.['zh-CN']).toEqual({ hello: '核心', extra: '扩展' })
  })
})
