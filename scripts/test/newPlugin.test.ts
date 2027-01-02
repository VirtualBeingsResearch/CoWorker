import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { afterEach, describe, expect, it } from 'vitest'
import { checkVersions } from '../check_version.js'
import { generatePluginScaffold, parseNewPluginArgs, usage } from '../new-plugin.js'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const REPO_VERSION = readFileSync(path.join(REPO_ROOT, 'VERSION'), 'utf8').trim()
const tempRoots: string[] = []

afterEach(() => {
  while (tempRoots.length > 0) rmSync(tempRoots.pop()!, { recursive: true, force: true })
})

function makeTempRoot(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-new-plugin-'))
  tempRoots.push(root)
  writeFileSync(path.join(root, 'VERSION'), `${REPO_VERSION}\n`, 'utf8')
  writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'coworker-test-root', version: REPO_VERSION }) + '\n',
    'utf8',
  )
  mkdirSync(path.join(root, 'apps/web'), { recursive: true })
  writeFileSync(
    path.join(root, 'apps/web/package.json'),
    JSON.stringify({ name: '@coworker/web', version: REPO_VERSION }) + '\n',
    'utf8',
  )
  mkdirSync(path.join(root, 'packages/server'), { recursive: true })
  mkdirSync(path.join(root, 'plugins'), { recursive: true })
  return root
}

function readJson(filePath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
}

function assertValidTypeScript(filePath: string): void {
  const source = readFileSync(filePath, 'utf8')
  const kind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(
    path.basename(filePath),
    source,
    ts.ScriptTarget.Latest,
    true,
    kind,
  )
  const diagnostics =
    (sf as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? []
  expect(
    diagnostics.map((diag) => ts.flattenDiagnosticMessageText(diag.messageText, ' ')),
    `${filePath} should parse without syntax errors`,
  ).toEqual([])
}

function assertLocalePair(dir: string, zhName: string, enName: string): void {
  const zh = readJson(path.join(dir, 'locales', zhName))
  const en = readJson(path.join(dir, 'locales', enName))
  expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
  for (const key of Object.keys(zh)) {
    expect(typeof zh[key]).toBe('string')
    expect(typeof en[key]).toBe('string')
  }
}

describe('new plugin scaffold', () => {
  it('generates a compliant Tier 1 workspace plugin', () => {
    const root = makeTempRoot()
    const options = parseNewPluginArgs(
      ['--slug', 'demo-tool', '--tier', '1', '--category', 'tools'],
      root,
    )
    const result = generatePluginScaffold(options)
    expect(result.files).toEqual(
      expect.arrayContaining([
        'package.json',
        'tsconfig.json',
        'src/i18n.ts',
        'src/plugin.ts',
        'src/index.ts',
        'locales/zh-CN.json',
        'locales/en.json',
        'locales/runtime.zh-CN.json',
        'locales/runtime.en.json',
        'test/plugin.test.ts',
        'README.md',
        'README.en.md',
      ]),
    )
    const pkg = readJson(path.join(result.pluginDir, 'package.json'))
    expect(pkg.name).toBe('@coworker/plugin-demo-tool')
    expect(pkg.version).toBe(REPO_VERSION)
    const scripts = pkg.scripts as Record<string, string>
    expect(scripts.build).toBeTruthy()
    expect(scripts.typecheck).toBeTruthy()
    expect(scripts.test).toContain('plugins/demo-tool/test')

    const i18nTs = readFileSync(path.join(result.pluginDir, 'src/i18n.ts'), 'utf8')
    expect(i18nTs).toContain('createPluginTranslator')
    expect(i18nTs).toContain('runtime.zh-CN.json')
    expect(i18nTs).toContain('runtime.en.json')
    assertValidTypeScript(path.join(result.pluginDir, 'src/i18n.ts'))

    const pluginTs = readFileSync(path.join(result.pluginDir, 'src/plugin.ts'), 'utf8')
    expect(pluginTs).toContain("target: 'node'")
    expect(pluginTs).toContain("'zh-CN'")
    expect(pluginTs).toContain('docsUrl')
    expect(pluginTs).toContain("mode: 'plugin_config'")
    expect(pluginTs).toContain('I18N_SERVICE')
    expect(pluginTs).toContain('ctx.i18n?.register(')
    expect(pluginTs).toContain('Unknown demo-tool plugin configuration field')
    expect(pluginTs).not.toMatch(/locales\s*:\s*\{\s*['"]zh-CN['"]\s*:\s*\{/)
    expect((pkg.dependencies as Record<string, string>)['@coworker/i18n']).toBe('workspace:*')
    assertValidTypeScript(path.join(result.pluginDir, 'src/plugin.ts'))
    assertValidTypeScript(path.join(result.pluginDir, 'src/index.ts'))
    assertValidTypeScript(path.join(result.pluginDir, 'test/plugin.test.ts'))

    assertLocalePair(result.pluginDir, 'zh-CN.json', 'en.json')
    assertLocalePair(result.pluginDir, 'runtime.zh-CN.json', 'runtime.en.json')

    const zhReadme = readFileSync(path.join(result.pluginDir, 'README.md'), 'utf8')
    const enReadme = readFileSync(path.join(result.pluginDir, 'README.en.md'), 'utf8')
    expect(zhReadme).toContain('](README.en.md)')
    expect(zhReadme).toContain('](../../docs/development/plugins.md)')
    expect(enReadme).toContain('](README.md)')
    expect(enReadme).toContain('](../../docs/development/plugins.en.md)')
    for (const content of [zhReadme, enReadme]) {
      expect(content).toContain('builtin:demo-tool')
      expect(content).toContain('@coworker/plugin-demo-tool')
      expect(content).toContain('plugins/demo-tool')
    }

    const versionCheck = checkVersions({ root, env: {} })
    expect(versionCheck.ok, versionCheck.errors.join('\n')).toBe(true)
    expect(result.hints.join('\n')).toContain('packages/server/package.json')
    expect(result.hints.join('\n')).toContain('pnpm install')
    expect(result.hints.join('\n')).toContain('builtinAssembly.ts')
    expect(result.hints.join('\n')).toContain('pluginConformance.test.ts')
    expect(result.hints.join('\n')).toContain('docs/development/plugins.md')
  })

  it('generates a compliant Tier 2 workspace plugin with a browser entry', () => {
    const root = makeTempRoot()
    const result = generatePluginScaffold(
      parseNewPluginArgs(['--slug', 'demo-web', '--tier', '2', '--category', 'tools'], root),
    )
    expect(result.files).toEqual(
      expect.arrayContaining([
        'tsconfig.web.json',
        'src/web/index.tsx',
        'locales/zh-CN.json',
        'locales/en.json',
        'locales/runtime.zh-CN.json',
        'locales/runtime.en.json',
      ]),
    )
    const web = readFileSync(path.join(result.pluginDir, 'src/web/index.tsx'), 'utf8')
    expect(web).toContain("target: 'browser'")
    expect(web).toContain(`version: '${REPO_VERSION}'`)
    expect(web).toContain('description:')
    expect(web).toContain('category: "tools"')
    expect(web).toContain('localizedDisplayName')
    expect(web).toContain('docsUrl')
    expect(web).toContain('WEB_I18N_SERVICE')
    expect(web).toContain('ADMIN_SETTINGS_PANEL_EP')
    expect(web).toContain('../../locales/zh-CN.json')
    expect(web).not.toContain('runtime.')
    const nodeTsConfig = readJson(path.join(result.pluginDir, 'tsconfig.json'))
    expect(nodeTsConfig.exclude).toEqual(['src/web/**'])
    const tier2PluginTs = readFileSync(path.join(result.pluginDir, 'src/plugin.ts'), 'utf8')
    expect(tier2PluginTs).not.toContain('UI_LOCALES')
    expect(result.hints.join('\n')).toContain('builtinWebPluginsConformance.test.ts')
    assertValidTypeScript(path.join(result.pluginDir, 'src/i18n.ts'))
    assertValidTypeScript(path.join(result.pluginDir, 'src/plugin.ts'))
    assertValidTypeScript(path.join(result.pluginDir, 'src/index.ts'))
    assertValidTypeScript(path.join(result.pluginDir, 'src/web/index.tsx'))
    assertValidTypeScript(path.join(result.pluginDir, 'test/plugin.test.ts'))
    const pkg = readJson(path.join(result.pluginDir, 'package.json'))
    expect(pkg.coworker).toEqual({ web: { entry: 'src/web/index.tsx' } })
    expect((pkg.scripts as Record<string, string>).build).toContain('plugin-build')
    expect((pkg.devDependencies as Record<string, string>)['react']).toBeTruthy()
    expect((pkg.devDependencies as Record<string, string>)['@types/react']).toBeTruthy()

    const versionCheck = checkVersions({ root, env: {} })
    expect(versionCheck.ok, versionCheck.errors.join('\n')).toBe(true)
  })

  it('validates CLI arguments and refuses to overwrite an existing plugin', () => {
    expect(() => parseNewPluginArgs([], REPO_ROOT)).toThrow(/slug/)
    expect(() =>
      parseNewPluginArgs(['--slug', 'Bad_Slug', '--tier', '1', '--category', 'tools']),
    ).toThrow(/slug/)
    expect(() =>
      parseNewPluginArgs(['--slug', 'demo', '--tier', '3', '--category', 'tools']),
    ).toThrow(/tier/)
    expect(() =>
      parseNewPluginArgs(['--slug', 'demo', '--tier', '1', '--category', 'bad cat']),
    ).toThrow(/category/)
    const help = usage()
    for (const category of ['channels', 'network', 'im', 'tools', 'other']) {
      expect(help).toContain(category)
    }
    const root = makeTempRoot()
    generatePluginScaffold(
      parseNewPluginArgs(['--slug', 'demo', '--tier', '1', '--category', 'tools'], root),
    )
    expect(() =>
      generatePluginScaffold(
        parseNewPluginArgs(['--slug', 'demo', '--tier', '1', '--category', 'tools'], root),
      ),
    ).toThrow(/already exists/)
  })
})
