import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMainModule } from './lib/execTool.mjs'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SLUG_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
const CATEGORY_RE = /^[a-z][a-z0-9_-]*$/

export interface NewPluginOptions {
  readonly root?: string
  readonly slug: string
  readonly tier: 1 | 2
  readonly category: string
}

export interface NewPluginResult {
  readonly slug: string
  readonly pluginDir: string
  readonly files: string[]
  readonly hints: string[]
}

function fail(message: string): never {
  throw new Error(message)
}

export function parseNewPluginArgs(argv: readonly string[], root = ROOT): NewPluginOptions {
  const values: Record<string, string> = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!
    if (arg === '--help' || arg === '-h') {
      values['help'] = '1'
      continue
    }
    if (!arg.startsWith('--')) fail(`Unexpected argument: ${arg}`)
    const key = arg.slice(2)
    if (!['slug', 'tier', 'category', 'root'].includes(key)) fail(`Unknown option: ${arg}`)
    const value = argv[index + 1]
    if (!value || value.startsWith('--')) fail(`Missing value for --${key}`)
    values[key] = value
    index += 1
  }
  if (values['help']) {
    return { root, slug: 'help', tier: 1, category: 'help' }
  }
  const slug = values['slug']?.trim() ?? ''
  if (!slug) fail('Missing required --slug <name>')
  if (!SLUG_RE.test(slug) || slug.length > 48) {
    fail('--slug must be lowercase letters/digits separated by dashes (max 48 chars)')
  }
  const tierRaw = values['tier'] ?? ''
  if (tierRaw !== '1' && tierRaw !== '2') fail('--tier must be 1 or 2')
  const category = values['category']?.trim() ?? ''
  if (!category || !CATEGORY_RE.test(category)) {
    fail(
      '--category must match /^[a-z][a-z0-9_-]*$/ (standard UI groups: channels, network, im, tools, other; or a custom lowercase identifier)',
    )
  }
  return {
    root: values['root'] ? path.resolve(values['root']) : root,
    slug,
    tier: tierRaw === '2' ? 2 : 1,
    category,
  }
}

function titleCase(slug: string): string {
  return slug
    .split('-')
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join(' ')
}

function readVersion(root: string): string {
  const versionFile = path.join(root, 'VERSION')
  if (!existsSync(versionFile)) fail(`Missing VERSION at ${versionFile}`)
  const version = readFileSync(versionFile, 'utf8').trim()
  if (!version) fail('VERSION is empty')
  return version
}

function writeFile(
  pluginDir: string,
  relativePath: string,
  content: string,
  files: string[],
): void {
  const target = path.join(pluginDir, relativePath)
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(target, content, 'utf8')
  files.push(relativePath)
}

/**
 * Generates a complete, guard-compliant built-in plugin workspace skeleton.
 * Written files target the workspace conventions (version, bilingual metadata,
 * UI/runtime locale pairs, build/typecheck/test scripts and README links).
 */
export function generatePluginScaffold(options: NewPluginOptions): NewPluginResult {
  const root = options.root ?? ROOT
  const { slug, tier, category } = options
  const version = readVersion(root)
  const pluginDir = path.join(root, 'plugins', slug)
  if (existsSync(pluginDir)) fail(`Plugin directory already exists: ${pluginDir}`)
  const packageName = `@coworker/plugin-${slug}`
  const pluginId = `builtin:${slug}`
  const title = titleCase(slug)
  const zhTitle = `${title} 插件`
  const zhDescription = `${title} 内置业务插件的双语文档与运行时骨架。`
  const enDescription = `${title} built-in business plugin scaffold with bilingual metadata.`
  const files: string[] = []

  const packageJson = {
    name: packageName,
    version,
    private: true,
    type: 'module',
    exports: {
      '.': {
        types: './dist/index.d.ts',
        import: './dist/index.js',
      },
    },
    scripts: {
      build:
        tier === 2
          ? 'tsc -p tsconfig.json && node ../../packages/plugin-build/dist/cli.js'
          : 'tsc -p tsconfig.json',
      typecheck:
        tier === 2
          ? 'tsc --noEmit -p tsconfig.json && tsc --noEmit -p tsconfig.web.json'
          : 'tsc --noEmit -p tsconfig.json',
      test: `vitest run --root ../.. --config vitest.config.ts plugins/${slug}/test`,
    },
    ...(tier === 2 ? { coworker: { web: { entry: 'src/web/index.tsx' } } } : {}),
    dependencies: {
      '@coworker/i18n': 'workspace:*',
      '@coworker/plugin-sdk': 'workspace:*',
      '@coworker/server-contracts': 'workspace:*',
    },
    ...(tier === 2
      ? {
          devDependencies: {
            '@coworker/plugin-build': 'workspace:*',
            '@coworker/web-contracts': 'workspace:*',
            '@types/react': '^19.3.4',
            react: '^19.3.1',
          },
        }
      : {}),
  }
  writeFile(pluginDir, 'package.json', `${JSON.stringify(packageJson, null, 2)}\n`, files)

  writeFile(
    pluginDir,
    'tsconfig.json',
    `${JSON.stringify(
      {
        extends: '../../tsconfig.base.json',
        compilerOptions: { rootDir: 'src', outDir: 'dist' },
        include: ['src/**/*.ts'],
        ...(tier === 2 ? { exclude: ['src/web/**'] } : {}),
      },
      null,
      2,
    )}\n`,
    files,
  )
  if (tier === 2) {
    writeFile(
      pluginDir,
      'tsconfig.web.json',
      `${JSON.stringify(
        {
          extends: '../../tsconfig.base.json',
          compilerOptions: {
            composite: false,
            declaration: false,
            declarationMap: false,
            sourceMap: false,
            noEmit: true,
            jsx: 'react-jsx',
            lib: ['ES2024', 'DOM', 'DOM.Iterable'],
            resolveJsonModule: true,
            types: [],
          },
          include: ['src/web/**/*.ts', 'src/web/**/*.tsx'],
        },
        null,
        2,
      )}\n`,
      files,
    )
  }

  const slugUpper = slug.replace(/-/g, '_').toUpperCase()
  const pascalName = title.replace(/\s+/g, '')
  const i18nTs = `import { createRequire } from 'node:module'
import {
  createPluginTranslator,
  type PluginLocaleDictionaries,
  type PluginTranslator,
} from '@coworker/i18n'

export const ${slugUpper}_I18N_NAMESPACE = '${pluginId}'

const require = createRequire(import.meta.url)

const zhCN = require('../locales/runtime.zh-CN.json') as Record<string, string>
const en = require('../locales/runtime.en.json') as Record<string, string>

export const ${slugUpper}_RUNTIME_LOCALES: PluginLocaleDictionaries = { 'zh-CN': zhCN, en }

export const tr${pascalName}: PluginTranslator = createPluginTranslator(
  ${slugUpper}_I18N_NAMESPACE,
  ${slugUpper}_RUNTIME_LOCALES,
)
`
  writeFile(pluginDir, 'src/i18n.ts', i18nTs, files)

  const pluginTs = `import { createRequire } from 'node:module'
import { I18N_SERVICE } from '@coworker/i18n'
import {
  PLUGIN_API_VERSION,
  type CoworkerPlugin,
  type PluginConfigSchema,
} from '@coworker/plugin-sdk'
import {
  ${tier === 2 ? 'WEB_UI_EXTENSION_POINT,\n  resolvePluginWebBundle,' : 'WEB_UI_EXTENSION_POINT,'}
} from '@coworker/server-contracts'
import { ${slugUpper}_I18N_NAMESPACE, ${slugUpper}_RUNTIME_LOCALES } from './i18n.js'

export const ${slugUpper}_PLUGIN_ID = '${pluginId}'

const require = createRequire(import.meta.url)
${
  tier === 1
    ? `const UI_LOCALES = {
  'zh-CN': require('../locales/zh-CN.json') as Record<string, string>,
  en: require('../locales/en.json') as Record<string, string>,
}
`
    : ''
}function pluginVersion(): string {
  const pkg = require('../package.json') as { version?: unknown }
  return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0'
}

const configSchema: PluginConfigSchema<Record<string, unknown>> = {
  validate(raw: unknown) {
    if (raw === undefined || raw === null) return { ok: true, value: {} }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, reason: '${slug} plugin configuration must be an object' }
    }
    const unknown = Object.keys(raw as Record<string, unknown>)
    if (unknown.length > 0) {
      return { ok: false, reason: \`Unknown ${slug} plugin configuration field "\${unknown[0]}"\` }
    }
    return { ok: true, value: {} }
  },
}

export function create${pascalName}Plugin(): CoworkerPlugin<Record<string, unknown>> {
  return {
    manifest: {
      id: ${slugUpper}_PLUGIN_ID,
      version: pluginVersion(),
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      target: 'node',
      displayName: ${JSON.stringify(title)},
      description: ${JSON.stringify(enDescription)},
      category: ${JSON.stringify(category)},
      localizedDisplayName: { 'zh-CN': ${JSON.stringify(zhTitle)}, en: ${JSON.stringify(title)} },
      localizedDescription: {
        'zh-CN': ${JSON.stringify(zhDescription)},
        en: ${JSON.stringify(enDescription)},
      },
      docsUrl: 'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/${slug}/README.md',
      optionalRequires: [I18N_SERVICE.id],
      defaultEnabled: true,
    },
    configSchema,
    apply(ctx) {
      ctx.i18n?.register(${slugUpper}_I18N_NAMESPACE, ${slugUpper}_RUNTIME_LOCALES)
      ctx.extensionPoints.contribute(
        WEB_UI_EXTENSION_POINT,
        {
          id: 'settings',
          surface: 'admin',
          ${
            tier === 2
              ? `clientBundle: resolvePluginWebBundle(import.meta.url, {\n            devEntry: 'plugins/${slug}/src/web/index.tsx',\n          }),`
              : `declarativeConfig: {
            binding: { mode: 'plugin_config', pluginId: ${slugUpper}_PLUGIN_ID },
            settingsGroup: 'plugins',
            navId: '${slug}',
            titleKey: 'title',
            descriptionKey: 'description',
            order: 100,
            cards: [
              {
                id: 'general',
                titleKey: 'card.general.title',
                descriptionKey: 'card.general.description',
                fields: [],
              },
            ],
          },
          locales: UI_LOCALES,`
          }
        },
        { key: 'settings' },
      )
    },
  }
}
`
  writeFile(pluginDir, 'src/plugin.ts', pluginTs, files)
  writeFile(
    pluginDir,
    'src/index.ts',
    `export {\n  create${pascalName}Plugin,\n  ${slugUpper}_PLUGIN_ID,\n} from './plugin.js'\n`,
    files,
  )

  if (tier === 2) {
    const webTsx = `import { PLUGIN_API_VERSION, type CoworkerPlugin } from '@coworker/plugin-sdk'
import {
  ADMIN_SETTINGS_PANEL_EP,
  WEB_I18N_SERVICE,
  WEB_SLOTS_SERVICE,
  usePluginI18n,
} from '@coworker/web-contracts'
import zhCN from '../../locales/zh-CN.json' with { type: 'json' }
import en from '../../locales/en.json' with { type: 'json' }

const PLUGIN_ID = '${pluginId}'

function SettingsPanel({ ctx }: { readonly ctx: Parameters<CoworkerPlugin['apply']>[0] }) {
  const { t } = usePluginI18n(ctx, PLUGIN_ID)
  return (
    <section>
      <h3>{t('title')}</h3>
      <p>{t('description')}</p>
    </section>
  )
}

const plugin: CoworkerPlugin = {
  manifest: {
    id: PLUGIN_ID,
    version: '${version}',
    apiVersion: PLUGIN_API_VERSION,
    trustTier: 'builtin',
    target: 'browser',
    displayName: ${JSON.stringify(title)},
    description: ${JSON.stringify(enDescription)},
    category: ${JSON.stringify(category)},
    localizedDisplayName: { 'zh-CN': ${JSON.stringify(zhTitle)}, en: ${JSON.stringify(title)} },
    localizedDescription: {
      'zh-CN': ${JSON.stringify(zhDescription)},
      en: ${JSON.stringify(enDescription)},
    },
    docsUrl: 'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/${slug}/README.md',
    requires: [WEB_I18N_SERVICE.id, WEB_SLOTS_SERVICE.id],
    defaultEnabled: true,
  },
  apply(ctx) {
    const i18n = ctx.services.require(WEB_I18N_SERVICE)
    const slots = ctx.services.require(WEB_SLOTS_SERVICE)
    i18n.register(PLUGIN_ID, { 'zh-CN': zhCN, en })
    slots.registerKeyed(ADMIN_SETTINGS_PANEL_EP, {
      key: '${slug}',
      group: '${slug}',
      settingsGroup: 'plugins',
      navLabelKey: 'title',
      descriptionKey: 'description',
      namespace: PLUGIN_ID,
      order: 100,
      Component: () => <SettingsPanel ctx={ctx} />,
    })
  },
}

export default plugin
`
    writeFile(pluginDir, 'src/web/index.tsx', webTsx, files)
  }

  const uiZh = {
    title: zhTitle,
    description: zhDescription,
    'card.general.title': '基础设置',
    'card.general.description': `${title} 的声明式设置占位卡片。`,
  }
  const uiEn = {
    title,
    description: enDescription,
    'card.general.title': 'General',
    'card.general.description': `Placeholder declarative settings card for ${title}.`,
  }
  writeFile(pluginDir, 'locales/zh-CN.json', `${JSON.stringify(uiZh, null, 2)}\n`, files)
  writeFile(pluginDir, 'locales/en.json', `${JSON.stringify(uiEn, null, 2)}\n`, files)
  writeFile(
    pluginDir,
    'locales/runtime.zh-CN.json',
    `${JSON.stringify({ 'plugin.ready': `${title} 运行时已就绪。` }, null, 2)}\n`,
    files,
  )
  writeFile(
    pluginDir,
    'locales/runtime.en.json',
    `${JSON.stringify({ 'plugin.ready': `${title} runtime is ready.` }, null, 2)}\n`,
    files,
  )

  const testTs = `import { describe, expect, it } from 'vitest'
import { validatePluginManifest } from '@coworker/plugin-sdk'
import { create${title.replace(/\s+/g, '')}Plugin, ${slug.replace(/-/g, '_').toUpperCase()}_PLUGIN_ID } from '../src/index.js'

describe('builtin:${slug}', () => {
  it('declares a valid node manifest', () => {
    const plugin = create${title.replace(/\s+/g, '')}Plugin()
    expect(validatePluginManifest(plugin.manifest)).toEqual([])
    expect(plugin.manifest.id).toBe(${slug.replace(/-/g, '_').toUpperCase()}_PLUGIN_ID)
    expect(plugin.manifest.target).toBe('node')
    expect(plugin.manifest.category).toBe('${category}')
  })
})
`
  writeFile(pluginDir, 'test/plugin.test.ts', testTs, files)

  const zhReadme = `# \`${pluginId}\`（\`plugins/${slug}\`）

中文 · [English](README.en.md)

[← 返回运行时插件系统](../../docs/development/plugins.md)

${zhDescription}

## 基本信息

| 项目 | 值 |
| :--- | :--- |
| 插件 ID | \`${pluginId}\` |
| 工作区包名 | \`${packageName}\` |
| 分类 | \`${category}\` |
| 前端形态 | ${tier === 2 ? 'Tier 2 动态 ESM（`src/web/index.tsx`）' : 'Tier 1 声明式配置'} |

## 配置与默认值

插件配置保存在 \`plugins.config['${pluginId}']\`，声明式绑定使用 \`plugin_config\`；UI 与运行时文案分别位于 \`locales/{zh-CN,en}.json\` 与 \`locales/runtime.{zh-CN,en}.json\`。

## 相关文档

- [运行时插件系统](../../docs/development/plugins.md)

## 验证命令

\`\`\`bash
pnpm test plugins/${slug}/
\`\`\`
`
  const enReadme = `# \`${pluginId}\` (\`plugins/${slug}\`)

[中文](README.md) · English

[← Back to Runtime Plugin System](../../docs/development/plugins.en.md)

${enDescription}

## Basic Information

| Item | Value |
| :--- | :--- |
| Plugin ID | \`${pluginId}\` |
| Workspace package | \`${packageName}\` |
| Category | \`${category}\` |
| Frontend tier | ${tier === 2 ? 'Tier 2 dynamic ESM (`src/web/index.tsx`)' : 'Tier 1 declarative configuration'} |

## Configuration and Defaults

Plugin configuration lives in \`plugins.config['${pluginId}']\` with \`plugin_config\` binding; UI and runtime strings live in \`locales/{zh-CN,en}.json\` and \`locales/runtime.{zh-CN,en}.json\`.

## Related Documentation

- [Runtime Plugin System](../../docs/development/plugins.en.md)

## Verification Commands

\`\`\`bash
pnpm test plugins/${slug}/
\`\`\`
`
  writeFile(pluginDir, 'README.md', zhReadme, files)
  writeFile(pluginDir, 'README.en.md', enReadme, files)

  const hints = [
    `Install: add "${packageName}": "workspace:*" to packages/server/package.json, then run pnpm install at the repository root to link the new workspace package and update pnpm-lock.yaml.`,
    `Assembly: register builtin:${slug} in packages/server/src/plugins/builtinAssembly.ts.`,
    `Conformance: register '${slug}' in PLUGIN_FACTORIES and INVALID_CONFIGS in packages/server/test/pluginConformance.test.ts${tier === 2 ? `, and in WEB_PLUGIN_LOADERS in packages/web-testing/test/builtinWebPluginsConformance.test.ts` : ''}.`,
    `Index: add a sorted row to the plugin index tables in docs/development/plugins.md and docs/development/plugins.en.md.`,
    tier === 2
      ? `Web: build the browser bundle with pnpm --filter ${packageName} run build.`
      : `Config: extend the declarative card fields and configSchema in plugins/${slug}/src/plugin.ts.`,
  ]
  return { slug, pluginDir, files, hints }
}

export function usage(): string {
  return [
    'Usage: pnpm plugin:new --slug <name> --tier <1|2> --category <category>',
    '',
    'Generates plugins/<slug> with package.json, tsconfig, bilingual metadata,',
    'UI/runtime locale pairs, tests, and bilingual README files.',
    '',
    'Categories (/^[a-z][a-z0-9_-]*$/):',
    '  channels  Messaging channels',
    '  network   Network access',
    '  im        Messaging & collaboration',
    '  tools     Domain tools',
    '  other     Other extensions (or pass any custom lowercase identifier;',
    '            "core" is reserved for critical system providers)',
  ].join('\n')
}

export function main(argv: readonly string[] = process.argv.slice(2), root = ROOT): number {
  try {
    const options = parseNewPluginArgs(argv, root)
    if (options.slug === 'help' && options.category === 'help') {
      process.stdout.write(`${usage()}\n`)
      return 0
    }
    const result = generatePluginScaffold(options)
    process.stdout.write(`Created ${path.relative(options.root ?? ROOT, result.pluginDir)}\n`)
    process.stdout.write(`Files: ${result.files.join(', ')}\n`)
    process.stdout.write('Next steps:\n')
    for (const hint of result.hints) process.stdout.write(`  - ${hint}\n`)
    return 0
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.stderr.write(`${usage()}\n`)
    return 1
  }
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main()
}
