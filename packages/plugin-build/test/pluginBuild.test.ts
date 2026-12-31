import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { assertNoBundledSharedModules, buildPluginWeb, transformCssModule } from '../src/index.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('@coworker/plugin-build', () => {
  it('scopes CSS Modules deterministically across CRLF/LF and preserves :global()', () => {
    const lf =
      '.card {\n  color: red;\n}\n.card :global(.raw) {\n  display: flex;\n}\n@keyframes spin { from { opacity: 0; } to { opacity: 1; } }\n.spinner { animation: spin 1s linear; }\n'
    const crlf = lf.replace(/\n/g, '\r\n')
    const file = '/plugin/src/web/Panel.module.css'
    const first = transformCssModule(lf, file, '/plugin')
    const second = transformCssModule(crlf, file, '/plugin')

    expect(first).toEqual(second)
    expect(first.exports['card']).toMatch(/^_card_[a-zA-Z0-9]{6}_1$/)
    expect(first.css).toContain(`.${first.exports['card']} .raw`)
    expect(first.css).not.toContain(':global(')
    expect(first.css).toMatch(/@keyframes _spin_[a-zA-Z0-9]{6}_\d+/)
    expect(first.css).toMatch(/animation: _spin_[a-zA-Z0-9]{6}_\d+ 1s linear/)
  })

  it('builds an ESM plugin bundle with code splitting, CSS, manifest.json, and notices', async () => {
    const root = makeTempDir('cw-plugin-build-ok-')
    mkdirSync(path.join(root, 'src/web'), { recursive: true })
    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'test-plugin', version: '1.0.0' }),
    )
    writeFileSync(path.join(root, 'src/web/Panel.module.css'), '.panel { padding: 8px; }\n')
    writeFileSync(
      path.join(root, 'src/web/Panel.tsx'),
      `import React from 'react'\nimport styles from './Panel.module.css'\nexport default function Panel() { return React.createElement('div', { className: styles.panel }, 'ok') }\n`,
    )
    writeFileSync(
      path.join(root, 'src/web/index.tsx'),
      `import React from 'react'\nexport const LazyPanel = React.lazy(() => import('./Panel'))\nexport default { manifest: { id: 'local:test' }, apply() {} }\n`,
    )

    const result = await buildPluginWeb({ root })
    expect(result.manifest.webApiVersion).toBe(1)
    expect(result.manifest.entryFile).toBe('index.js')
    expect(result.manifest.cssFiles.length).toBeGreaterThanOrEqual(1)
    expect(result.manifest.contentHash).toMatch(/^[0-9a-f]{16}$/)
    expect(existsSync(path.join(result.outDir, 'index.js'))).toBe(true)
    expect(existsSync(path.join(result.outDir, 'manifest.json'))).toBe(true)
    expect(existsSync(result.noticesPath)).toBe(true)

    const entryJs = readFileSync(path.join(result.outDir, 'index.js'), 'utf8')
    expect(entryJs).toMatch(/from\s+["']react["']/)
    expect(entryJs).toContain('chunks/')
  })

  it('rejects a bundle that accidentally includes node_modules/react', async () => {
    const root = makeTempDir('cw-plugin-build-bad-react-')
    mkdirSync(path.join(root, 'src/web'), { recursive: true })
    mkdirSync(path.join(root, 'node_modules/react'), { recursive: true })
    writeFileSync(
      path.join(root, 'node_modules/react/package.json'),
      JSON.stringify({ name: 'react', version: '19.3.1', license: 'MIT' }),
    )
    writeFileSync(
      path.join(root, 'node_modules/react/index.js'),
      'export const version = "19.3.1"; export default { version };\n',
    )
    writeFileSync(
      path.join(root, 'src/web/index.tsx'),
      `import React from 'react'\nexport default { manifest: { id: 'local:bad' }, react: React, apply() {} }\n`,
    )

    await expect(buildPluginWeb({ root, external: [] })).rejects.toThrow(
      /must keep shared Import Map modules external.*react/i,
    )
  })

  it('rewrites relative L1 imports inside @coworker/ui L2 domains to external Import Map specifiers', async () => {
    const workspace = makeTempDir('cw-plugin-build-l2-')
    const uiDir = path.join(workspace, 'packages/ui/src')
    const pluginRoot = path.join(workspace, 'plugins/sample')
    mkdirSync(path.join(uiDir, 'primitives'), { recursive: true })
    mkdirSync(path.join(uiDir, 'node-admin'), { recursive: true })
    mkdirSync(path.join(pluginRoot, 'src/web'), { recursive: true })
    writeFileSync(
      path.join(uiDir, 'primitives/index.ts'),
      'export const Button = () => "shared-button"\n',
    )
    writeFileSync(
      path.join(uiDir, 'node-admin/sample.ts'),
      `import { Button } from '../primitives/index.js'\nexport const Widget = () => Button()\n`,
    )
    writeFileSync(
      path.join(pluginRoot, 'package.json'),
      JSON.stringify({ name: 'sample-plugin', version: '1.0.0' }),
    )
    writeFileSync(
      path.join(pluginRoot, 'src/web/index.tsx'),
      `import { Widget } from '../../../../packages/ui/src/node-admin/sample.js'\nexport default { manifest: { id: 'local:sample' }, Widget, apply() {} }\n`,
    )

    const result = await buildPluginWeb({ root: pluginRoot })
    const entryJs = readFileSync(path.join(result.outDir, 'index.js'), 'utf8')
    expect(entryJs).toMatch(/from\s+["']@coworker\/ui\/primitives["']/)
    expect(entryJs).not.toContain('shared-button')
  })

  it('deduplicates shared CSS Modules into a single index.css without absolute path comments', async () => {
    const root = makeTempDir('cw-plugin-build-css-dedup-')
    mkdirSync(path.join(root, 'src/web'), { recursive: true })
    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'dedup-plugin', version: '1.0.0' }),
    )
    writeFileSync(path.join(root, 'src/web/shared.module.css'), '.box { padding: 4px; }\n')
    writeFileSync(
      path.join(root, 'src/web/A.tsx'),
      `import React from 'react'\nimport styles from './shared.module.css'\nexport default () => React.createElement('div', { className: styles.box }, 'a')\n`,
    )
    writeFileSync(
      path.join(root, 'src/web/B.tsx'),
      `import React from 'react'\nimport styles from './shared.module.css'\nexport default () => React.createElement('div', { className: styles.box }, 'b')\n`,
    )
    writeFileSync(
      path.join(root, 'src/web/index.tsx'),
      `import React from 'react'\nimport styles from './shared.module.css'\nexport const A = React.lazy(() => import('./A'))\nexport const B = React.lazy(() => import('./B'))\nexport const cls = styles.box\nexport default { manifest: { id: 'local:dedup' }, apply() {} }\n`,
    )

    const result = await buildPluginWeb({ root })
    expect(result.manifest.cssFiles).toEqual(['index.css'])
    const css = readFileSync(path.join(result.outDir, 'index.css'), 'utf8')
    expect(css.match(/padding:\s*4px/g)).toHaveLength(1)
    expect(css).not.toContain(root)
    expect(css).not.toContain('cw-css-raw:')
  })

  it('rejects bundled external node_modules/@coworker/{web-contracts,ui} singletons and preserves plain CSS alongside CSS Modules', async () => {
    expect(() =>
      assertNoBundledSharedModules({
        inputs: {},
        outputs: {
          'dist/web/index.js': {
            bytes: 200,
            inputs: {
              'node_modules/@coworker/web-contracts/dist/index.js': { bytesInOutput: 120 },
            },
            imports: [],
            exports: [],
          },
        },
      }),
    ).toThrow(/@coworker\/web-contracts/)

    expect(() =>
      assertNoBundledSharedModules({
        inputs: {},
        outputs: {
          'dist/web/index.js': {
            bytes: 200,
            inputs: {
              'node_modules/@coworker/ui/dist/primitives/index.js': { bytesInOutput: 120 },
            },
            imports: [],
            exports: [],
          },
        },
      }),
    ).toThrow(/@coworker\/ui\/primitives/)

    const root = makeTempDir('cw-plugin-build-mixed-css-')
    mkdirSync(path.join(root, 'src/web'), { recursive: true })
    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'test-mixed-css', version: '0.1.0', type: 'module' }),
    )
    writeFileSync(path.join(root, 'src/web/plain.css'), '.plain-banner { margin: 8px; }\n')
    writeFileSync(path.join(root, 'src/web/mod.module.css'), '.card { padding: 6px; }\n')
    writeFileSync(
      path.join(root, 'src/web/index.tsx'),
      `import './plain.css'
import styles from './mod.module.css'
export const cls = styles.card
`,
    )

    const result = await buildPluginWeb({ root })
    expect(result.manifest.cssFiles).toEqual(['index.css'])
    const css = readFileSync(path.join(result.outDir, 'index.css'), 'utf8')
    expect(css).toContain('.plain-banner')
    expect(css).toContain('padding: 6px')
  })
})
