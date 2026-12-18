import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { thirdPartyPackagesFromMetafileOutputs } from '../build/third-party-notices.mjs'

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
