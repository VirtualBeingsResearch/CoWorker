import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PLUGIN_API_VERSION } from '@coworker/plugin-sdk'
import { loadExternalPlugins } from '../src/index.js'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('loadExternalPlugins double-gated whitelist', () => {
  it('refuses loading when allowExternal is false', async () => {
    const result = await loadExternalPlugins({
      allowExternal: false,
      entries: ['/nonexistent/plugin.mjs'],
    })
    expect(result.loaded).toEqual([])
    expect(result.failed).toEqual([])
  })

  it('loads valid v2 local plugin and rejects v1, forged builtin, and unsafe specifiers', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'coworker-ext-plugin-'))
    tempDirs.push(dir)

    const validPath = path.join(dir, 'valid.mjs')
    writeFileSync(
      validPath,
      `export default {
        manifest: {
          id: 'local:sample-ext',
          version: '1.0.0',
          apiVersion: ${PLUGIN_API_VERSION},
          trustTier: 'local',
          displayName: 'Sample Ext',
        },
        apply() {},
      }\n`,
      'utf8',
    )

    const v1Path = path.join(dir, 'legacy-v1.mjs')
    writeFileSync(
      v1Path,
      `export default {
        manifest: {
          id: 'local:legacy-v1',
          version: '1.0.0',
          apiVersion: 1,
          trustTier: 'local',
          displayName: 'Legacy v1',
        },
        apply() {},
      }\n`,
      'utf8',
    )

    const forgedBuiltinPath = path.join(dir, 'forged.mjs')
    writeFileSync(
      forgedBuiltinPath,
      `export default {
        manifest: {
          id: 'builtin:forged',
          version: '1.0.0',
          apiVersion: ${PLUGIN_API_VERSION},
          trustTier: 'local',
          displayName: 'Forged',
        },
        apply() {},
      }\n`,
      'utf8',
    )

    const result = await loadExternalPlugins({
      allowExternal: true,
      entries: [
        validPath,
        v1Path,
        forgedBuiltinPath,
        './relative.mjs',
        '..\\win-relative.mjs',
        '/tmp/*.mjs',
        'data:text/javascript,export default {}',
        'https://example.com/plugin.mjs',
        'node:fs',
      ],
    })

    expect(result.loaded.map((p) => p.manifest.id)).toEqual(['local:sample-ext'])
    expect(result.failed).toHaveLength(8)
    expect(result.failed[0]?.message).toMatch(/Unsupported plugin apiVersion: expected 2, got 1/)
    expect(result.failed[1]?.message).toMatch(/reserved "builtin:"/)
    expect(result.failed[2]?.message).toMatch(/Relative path/)
    expect(result.failed[3]?.message).toMatch(/Relative path/)
    expect(result.failed[4]?.message).toMatch(/Wildcard/)
    expect(result.failed[5]?.message).toMatch(/Unsupported external plugin specifier/)
    expect(result.failed[6]?.message).toMatch(/Unsupported external plugin specifier/)
    expect(result.failed[7]?.message).toMatch(/Unsupported external plugin specifier/)
  })
})
