import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { catalogKeys, configureLocale, withLocale } from '@coworker/i18n'
import { ToolRegistry, type Tool } from '@coworker/core'
import { BrowserSessionStore, createBrowserTools } from '@coworker/plugin-tool-browser'
import { CodeJobRunner, createCodeTools } from '@coworker/plugin-tool-code-exec'
import { createToolScriptTool } from '@coworker/plugin-tool-script'
import { createWebTools } from '@coworker/plugin-tool-web-search'
import { OpenAIChannel, createClientTool } from '@coworker/plugin-channel-openai-compat'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const catalogs = path.join(repoRoot, 'packages/i18n/catalogs')
const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-tool-i18n-'))
const scriptCwd = path.join(tmp, 'script')
mkdirSync(scriptCwd, { recursive: true })

interface Baseline {
  definitions: Record<string, Record<'zh-CN' | 'en', unknown[]>>
  catalogs: Record<string, Record<string, Record<'zh-CN' | 'en', string>>>
}

const baseline = JSON.parse(
  readFileSync(path.join(repoRoot, 'scripts/test/fixtures/pluginToolI18nBaseline.json'), 'utf8'),
) as Baseline

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true })
})

function definitionsFor(tools: Tool[]): Record<'zh-CN' | 'en', unknown[]> {
  const registry = new ToolRegistry()
  registry.registerMany(tools)
  return {
    'zh-CN': withLocale('zh-CN', () => registry.definitions()),
    en: withLocale('en', () => registry.definitions()),
  }
}

function buildDefinitions(): Record<string, Record<'zh-CN' | 'en', unknown[]>> {
  const scriptInvoker = {
    names: () => [],
    isAvailable: () => false,
    invoke: async () => {
      throw new Error('not called')
    },
  }
  return {
    'tool-browser': definitionsFor(
      createBrowserTools(new BrowserSessionStore({ screenshotsDir: path.join(tmp, 'shots') })),
    ),
    'tool-code-exec': definitionsFor(createCodeTools(new CodeJobRunner(), tmp)),
    'tool-script': definitionsFor([
      createToolScriptTool({ getTools: () => scriptInvoker, cwd: scriptCwd }),
    ]),
    'tool-web-search': definitionsFor(
      createWebTools({}, async () => new Response(''), { inbox: null }),
    ),
    'channel-openai-compat': definitionsFor([
      createClientTool(new OpenAIChannel({ detailsDir: path.join(tmp, 'openai') })),
    ]),
  }
}

function loadRuntime(slug: string, locale: 'zh-CN' | 'en'): Record<string, string> {
  return JSON.parse(
    readFileSync(path.join(repoRoot, 'plugins', slug, 'locales', `runtime.${locale}.json`), 'utf8'),
  ) as Record<string, string>
}

describe('tool plugin bilingual i18n baseline', () => {
  it('keeps rendered tool definitions byte-identical to the pre-migration baseline', () => {
    const byName = (items: readonly unknown[] | undefined) =>
      [...(items ?? [])].sort((a, b) => {
        const an = String((a as { name?: string })?.name ?? '')
        const bn = String((b as { name?: string })?.name ?? '')
        return an === bn ? 0 : an < bn ? -1 : 1
      })
    const definitions = buildDefinitions()
    for (const [slug, localized] of Object.entries(definitions)) {
      for (const locale of ['zh-CN', 'en'] as const) {
        // ToolRegistry emits definitions in deterministic code-point `name` order.
        expect(
          JSON.parse(JSON.stringify(localized[locale])),
          `${slug} ${locale} tool definitions drifted`,
        ).toEqual(byName(baseline.definitions[slug]?.[locale]))
      }
    }
  })

  it('keeps every migrated schema/result template byte-identical in plugin runtime dictionaries', () => {
    for (const [slug, entries] of Object.entries(baseline.catalogs)) {
      for (const locale of ['zh-CN', 'en'] as const) {
        const runtime = loadRuntime(slug, locale)
        for (const [key, values] of Object.entries(entries)) {
          expect(runtime[key], `${slug} ${locale} ${key}`).toBe(values[locale])
        }
      }
    }
  })

  it('removes migrated schema and result keys from the central catalogs except core-bound client-tool keys', () => {
    configureLocale('zh-CN', catalogs)
    const zh = new Set(catalogKeys('zh-CN'))
    configureLocale('en', catalogs)
    const en = new Set(catalogKeys('en'))
    for (const entries of Object.values(baseline.catalogs)) {
      for (const key of Object.keys(entries)) {
        if (key.startsWith('tool_result.client_tool.bound_')) continue
        expect(zh.has(key), `zh-CN still contains ${key}`).toBe(false)
        expect(en.has(key), `en still contains ${key}`).toBe(false)
      }
    }
  })
})
