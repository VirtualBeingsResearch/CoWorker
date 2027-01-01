import { describe, expect, it } from 'vitest'
import { PLUGIN_API_VERSION, validatePluginManifest, type PluginManifest } from '../src/index.js'

function manifest(patch: Partial<PluginManifest> = {}): PluginManifest {
  return {
    id: 'local:probe',
    version: '1.0.0',
    apiVersion: PLUGIN_API_VERSION,
    trustTier: 'local',
    displayName: 'Probe',
    ...patch,
  }
}

describe('validatePluginManifest', () => {
  it('accepts well-formed string-list config paths', () => {
    const issues = validatePluginManifest(
      manifest({
        secretConfigPaths: ['accounts.bot.token'],
        atomicConfigPaths: ['accounts.bots'],
      }),
    )
    expect(issues).toEqual([])
  })

  it('rejects malformed atomicConfigPaths like secretConfigPaths', () => {
    expect(
      validatePluginManifest(manifest({ atomicConfigPaths: ['bots' as string, 42 as never] })),
    ).toEqual(['Plugin manifest.atomicConfigPaths must contain only non-empty strings'])
    expect(validatePluginManifest(manifest({ atomicConfigPaths: '' as never }))).toEqual([
      'Plugin manifest.atomicConfigPaths must be an array of strings',
    ])
    expect(validatePluginManifest(manifest({ atomicConfigPaths: [' '] }))).toEqual([
      'Plugin manifest.atomicConfigPaths must contain only non-empty strings',
    ])
  })

  it('keeps secretConfigPaths validation intact', () => {
    expect(validatePluginManifest(manifest({ secretConfigPaths: [''] }))).toEqual([
      'Plugin manifest.secretConfigPaths must contain only non-empty strings',
    ])
  })

  it('accepts optional category, localized text, and docsUrl metadata', () => {
    expect(
      validatePluginManifest(
        manifest({
          category: 'tools',
          localizedDisplayName: { 'zh-CN': '浏览器工具', en: 'Browser Tools' },
          localizedDescription: { 'zh-CN': '提供网页自动化能力', en: 'Web automation' },
          docsUrl:
            'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/x/README.md',
        }),
      ),
    ).toEqual([])
    expect(validatePluginManifest(manifest({ docsUrl: 'plugins/x/README.md' }))).toEqual([])
    expect(validatePluginManifest(manifest({ docsUrl: '/plugins/x/README.md' }))).toEqual([])
    expect(validatePluginManifest(manifest({ docsUrl: 'http://localhost:3000/docs' }))).toEqual([])
  })

  it('rejects malformed category, localized maps, and unsafe docsUrl values', () => {
    expect(validatePluginManifest(manifest({ category: '' }))).toEqual([
      'Plugin manifest.category must match /^[a-z][a-z0-9_-]*$/ (lowercase short identifier)',
    ])
    expect(validatePluginManifest(manifest({ category: 'Tools' }))).toEqual([
      'Plugin manifest.category must match /^[a-z][a-z0-9_-]*$/ (lowercase short identifier)',
    ])
    expect(validatePluginManifest(manifest({ localizedDisplayName: 'Tools' as never }))).toEqual([
      'Plugin manifest.localizedDisplayName must be an object mapping locales to non-empty strings',
    ])
    expect(
      validatePluginManifest(manifest({ localizedDescription: { 'zh-CN': 42 as never, en: ' ' } })),
    ).toEqual([
      'Plugin manifest.localizedDescription.zh-CN must be a non-empty string',
      'Plugin manifest.localizedDescription.en must be a non-empty string',
    ])
    for (const unsafe of [
      'javascript:alert(1)',
      'data:text/html,hello',
      '//evil.example/docs',
      'https://example.com/docs\nnext',
      ' docs/readme.md',
      '../secret.md',
      'https://exa mple.com',
    ]) {
      expect(validatePluginManifest(manifest({ docsUrl: unsafe })), unsafe).toEqual([
        'Plugin manifest.docsUrl must be an http(s) URL or a safe relative path without control characters',
      ])
    }
  })
})
