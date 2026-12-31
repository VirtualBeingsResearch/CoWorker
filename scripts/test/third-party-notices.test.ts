import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  thirdPartyNoticesPlugin,
  thirdPartyPackagesFromBundle,
  thirdPartyPackagesFromMetafileOutputs,
} from '../build/third-party-notices.mjs'

describe('third-party notices from esbuild metafiles', () => {
  const root = path.resolve('notice-fixture')
  const input = (pkg: string, file = 'index.js') => path.join(root, 'node_modules', pkg, file)

  it('counts only third-party inputs that actually contribute bytes to an output', () => {
    const metafiles = [
      {
        outputs: {
          'dist/web/app.js': {
            inputs: {
              [input('used')]: { bytes: 1000, bytesInOutput: 42 },
              [input('@scope/kept', 'entry.js')]: { bytes: 50, bytesInOutput: 1 },
              [input('ghost')]: { bytes: 900, bytesInOutput: 0 },
              [input('@scope/dropped')]: { bytes: 20, bytesInOutput: 0 },
              [path.join(root, 'src', 'app.ts')]: { bytes: 100, bytesInOutput: 100 },
            },
          },
          'dist/web/app.css': {
            inputs: {
              [input('styled', 'style.css')]: { bytes: 200, bytesInOutput: 12 },
              [input('used')]: { bytes: 1000, bytesInOutput: 0 },
            },
          },
        },
      },
      {
        outputs: {
          'dist/host/client.js': {
            inputs: {
              [input('host-only')]: { bytes: 20, bytesInOutput: 4 },
              [input('ghost')]: { bytes: 900, bytesInOutput: 0 },
            },
          },
        },
      },
    ]

    expect([...thirdPartyPackagesFromMetafileOutputs(metafiles, root).keys()].sort()).toEqual([
      '@scope/kept',
      'host-only',
      'styled',
      'used',
    ])
  })

  it('ignores inputs that never reach an output', () => {
    const metafile = {
      inputs: { [input('not-in-output')]: { bytes: 100, bytesInOutput: 0 } },
      outputs: { 'dist/app.js': { inputs: { [input('ghost')]: { bytesInOutput: 0 } } } },
    }
    expect(thirdPartyPackagesFromMetafileOutputs([metafile], root).size).toBe(0)
  })
})

describe('third-party notices from Vite/Rolldown bundles', () => {
  const root = path.resolve('vite-notice-fixture')
  const modulePath = (pkg: string, file = 'index.js') => path.join(root, 'node_modules', pkg, file)

  it('includes rendered JS, extracted CSS, and emitted assets while dropping tree-shaken JS', () => {
    const bundle = {
      'assets/index.js': {
        type: 'chunk',
        modules: {
          [modulePath('kept')]: { renderedLength: 128 },
          [modulePath('@scope/kept', 'entry.mjs')]: { renderedLength: 16 },
          [modulePath('tree-shaken')]: { renderedLength: 0 },
          [modulePath('@scope/shaken')]: { renderedLength: 0 },
          [modulePath('css-only', 'theme.css')]: { renderedLength: 0 },
          [modulePath('@coworker/ui', 'src/index.ts')]: { renderedLength: 64 },
          [path.join(root, 'src', 'main.tsx')]: { renderedLength: 200 },
        },
      },
      'assets/font.woff2': {
        type: 'asset',
        originalFileNames: [modulePath('font-pkg', 'dist/font.woff2')],
      },
    }

    expect([...thirdPartyPackagesFromBundle(bundle, root).keys()].sort()).toEqual([
      '@scope/kept',
      'css-only',
      'font-pkg',
      'kept',
    ])
  })

  it('emits notices only for packages that survive into the Vite bundle', async () => {
    const temp = await mkdtemp(path.join(os.tmpdir(), 'cw-vite-notices-'))
    try {
      const writePkg = async (name: string, version: string) => {
        const dir = path.join(temp, 'node_modules', name)
        await mkdir(dir, { recursive: true })
        await writeFile(
          path.join(dir, 'package.json'),
          JSON.stringify({ name, version, license: 'MIT' }),
        )
        return path.join(dir, 'index.js')
      }
      const keptFile = await writePkg('kept-pkg', '1.0.0')
      const shakenFile = await writePkg('shaken-pkg', '2.0.0')
      const emitted: Array<{ type: string; fileName: string; source: string }> = []
      const plugin = thirdPartyNoticesPlugin({ root: temp })
      const context = {
        getModuleIds: () => [keptFile, shakenFile],
        emitFile: (asset: { type: string; fileName: string; source: string }) => {
          emitted.push(asset)
        },
      }
      await plugin.generateBundle.call(
        context,
        {},
        {
          'assets/index.js': {
            type: 'chunk',
            modules: {
              [keptFile]: { renderedLength: 42 },
              [shakenFile]: { renderedLength: 0 },
            },
          },
        },
      )
      expect(emitted).toHaveLength(1)
      expect(emitted[0]?.fileName).toBe('THIRD_PARTY_NOTICES.md')
      expect(emitted[0]?.source).toContain('- kept-pkg@1.0.0 — MIT — ')
      expect(emitted[0]?.source).not.toContain('shaken-pkg')
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  })
})
