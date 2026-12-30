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
})
