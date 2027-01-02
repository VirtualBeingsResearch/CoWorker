import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseToml } from 'smol-toml'
import type { SupportedLocale } from '@coworker/contracts'

export const SUPPORTED_LOCALES: readonly SupportedLocale[] = ['zh-CN', 'en']
export const DEFAULT_LOCALE: SupportedLocale = 'zh-CN'

export type PluginLocaleDictionaries = Record<SupportedLocale, Record<string, string>>
export type PluginTranslator = (key: string, params?: Record<string, unknown>) => string

type CatalogMap = Map<string, string>

const localeStore = new AsyncLocalStorage<SupportedLocale>()
const catalogs = new Map<SupportedLocale, CatalogMap>()
const pluginCatalogs = new Map<string, Record<SupportedLocale, Record<string, string>>>()
let globalLocale: SupportedLocale = DEFAULT_LOCALE
let loadedCatalogRoot: string | null = null

function defaultCatalogRoot(): string {
  const envRoot = process.env['COWORKER_I18N_DIR']?.trim()
  if (envRoot) return path.resolve(envRoot)
  const here = path.dirname(fileURLToPath(import.meta.url))
  // Single source of truth inside @coworker/i18n: packages/i18n/catalogs
  const candidates = [
    path.resolve(here, '../catalogs'),
    path.resolve(here, '../../catalogs'),
    path.resolve(process.cwd(), 'packages/i18n/catalogs'),
    path.resolve(process.cwd(), 'catalogs'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error(`Could not locate i18n catalogs directory. Checked: ${candidates.join(', ')}`)
}

function flattenToml(prefix: string, node: Record<string, unknown>, out: CatalogMap): void {
  for (const [key, value] of Object.entries(node)) {
    const fullKey = prefix ? `${prefix}.${key}` : key
    if (typeof value === 'string') {
      out.set(fullKey, value)
    } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      flattenToml(fullKey, value as Record<string, unknown>, out)
    }
  }
}

function bundledCatalogPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url))
  return path.join(here, 'catalogs.json')
}

export function loadCatalogs(rootDir?: string): void {
  if (!rootDir && !process.env['COWORKER_I18N_DIR']) {
    const bundled = bundledCatalogPath()
    if (existsSync(bundled)) {
      if (loadedCatalogRoot === bundled && catalogs.size === SUPPORTED_LOCALES.length) {
        return
      }
      const parsed = JSON.parse(readFileSync(bundled, 'utf8')) as Record<
        string,
        Record<string, string>
      >
      catalogs.clear()
      for (const locale of SUPPORTED_LOCALES) {
        const entries = parsed[locale]
        if (!entries) throw new Error(`Missing locale "${locale}" in bundled catalogs`)
        catalogs.set(locale, new Map(Object.entries(entries)))
      }
      loadedCatalogRoot = bundled
      return
    }
  }
  const resolved = path.resolve(rootDir ?? defaultCatalogRoot())
  if (loadedCatalogRoot === resolved && catalogs.size === SUPPORTED_LOCALES.length) {
    return
  }
  catalogs.clear()
  for (const locale of SUPPORTED_LOCALES) {
    const dir = path.join(resolved, locale)
    if (!existsSync(dir)) {
      throw new Error(`Missing locale catalog directory: ${dir}`)
    }
    const map: CatalogMap = new Map()
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.toml'))
      .sort()
    for (const file of files) {
      const content = readFileSync(path.join(dir, file), 'utf8').replace(/\r\n/g, '\n')
      const parsed = parseToml(content) as Record<string, unknown>
      flattenToml('', parsed, map)
    }
    catalogs.set(locale, map)
  }
  loadedCatalogRoot = resolved
}

export function configureLocale(locale: SupportedLocale, catalogRoot?: string): void {
  globalLocale = locale
  loadCatalogs(catalogRoot)
}

export function currentLocale(): SupportedLocale {
  return localeStore.getStore() ?? globalLocale
}

export function withLocale<T>(locale: SupportedLocale, fn: () => T): T {
  return localeStore.run(locale, fn)
}

export function tr(key: string, params: Record<string, unknown> = {}): string {
  if (catalogs.size === 0) {
    loadCatalogs()
  }
  const locale = currentLocale()
  const template = catalogs.get(locale)?.get(key) ?? catalogs.get(DEFAULT_LOCALE)?.get(key) ?? key
  return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => {
    if (Object.prototype.hasOwnProperty.call(params, name)) {
      return String(params[name] ?? '')
    }
    return `{{${name}}}`
  })
}

export function catalogKeys(locale: SupportedLocale): string[] {
  if (catalogs.size === 0) loadCatalogs()
  return [...(catalogs.get(locale)?.keys() ?? [])].sort()
}

export function registerPluginCatalog(
  namespace: string,
  dictionaries: Record<SupportedLocale, Record<string, string>>,
): () => void {
  const ns = namespace.trim()
  if (!ns) throw new Error('Plugin i18n namespace must be non-empty')
  const entry = {
    'zh-CN': { ...dictionaries['zh-CN'] },
    en: { ...dictionaries.en },
  }
  pluginCatalogs.set(ns, entry)
  return () => {
    if (pluginCatalogs.get(ns) === entry) {
      pluginCatalogs.delete(ns)
    }
  }
}

export function trPlugin(
  namespace: string,
  key: string,
  params: Record<string, unknown> = {},
): string {
  const entry = pluginCatalogs.get(namespace)
  const locale = currentLocale()
  const template = entry?.[locale]?.[key] ?? entry?.[DEFAULT_LOCALE]?.[key] ?? key
  return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => {
    if (Object.prototype.hasOwnProperty.call(params, name)) {
      return String(params[name] ?? '')
    }
    return `{{${name}}}`
  })
}

function interpolateCatalogTemplate(template: string, params: Record<string, unknown>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => {
    if (Object.prototype.hasOwnProperty.call(params, name)) {
      return String(params[name] ?? '')
    }
    return `{{${name}}}`
  })
}

/**
 * Builds a plugin-owned runtime translator. When the plugin is mounted under a
 * host, `ctx.i18n.register(namespace, …)` populates the `I18N_SERVICE` catalog
 * for this namespace and teardown removes it; pure unit tests that never mount
 * a host fall back to the dictionaries bundled with the plugin. Both paths
 * follow `currentLocale()` / `withLocale()`.
 */
export function createPluginTranslator(
  namespace: string,
  fallbackDictionaries: PluginLocaleDictionaries,
): PluginTranslator {
  const ns = namespace.trim()
  if (!ns) throw new Error('Plugin i18n namespace must be non-empty')
  return (key: string, params: Record<string, unknown> = {}) => {
    const locale = currentLocale()
    const registered = pluginCatalogs.get(ns)
    const template =
      registered?.[locale]?.[key] ??
      registered?.[DEFAULT_LOCALE]?.[key] ??
      fallbackDictionaries[locale]?.[key] ??
      fallbackDictionaries[DEFAULT_LOCALE]?.[key] ??
      key
    return interpolateCatalogTemplate(template, params)
  }
}

export interface PluginToolDefinitionLike {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
}

export interface PluginToolLike<
  TDefinition extends PluginToolDefinitionLike = PluginToolDefinitionLike,
> {
  readonly definition: TDefinition
}

function localizePluginSchemaNode(
  node: Record<string, unknown>,
  toolName: string,
  parameterPath: string[],
  translate: PluginTranslator,
  hasKey: (key: string) => boolean,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...node }
  if (parameterPath.length > 0) {
    const key = `tool_schema.parameter.${toolName}.${parameterPath.join('.')}`
    if (hasKey(key)) out['description'] = translate(key)
  }
  const properties = node['properties']
  if (properties && typeof properties === 'object' && !Array.isArray(properties)) {
    const localizedProperties: Record<string, unknown> = {}
    for (const [name, child] of Object.entries(properties as Record<string, unknown>)) {
      localizedProperties[name] =
        child && typeof child === 'object' && !Array.isArray(child)
          ? localizePluginSchemaNode(
              child as Record<string, unknown>,
              toolName,
              [...parameterPath, name],
              translate,
              hasKey,
            )
          : child
    }
    out['properties'] = localizedProperties
  }
  const items = node['items']
  if (items && typeof items === 'object' && !Array.isArray(items)) {
    out['items'] = localizePluginSchemaNode(
      items as Record<string, unknown>,
      toolName,
      [...parameterPath, 'item'],
      translate,
      hasKey,
    )
  }
  return out
}

/**
 * Mirrors `@coworker/core`'s tool-schema localization against plugin-owned
 * `tool_schema.*` dictionaries. Keys absent from the plugin dictionary keep
 * the definition's own fallback text, preserving pre-migration behavior.
 */
export function localizePluginToolDefinition<T extends PluginToolDefinitionLike>(
  definition: T,
  translate: PluginTranslator,
  hasKey: (key: string) => boolean,
): T {
  const out: { name: string; description: string; parameters: Record<string, unknown> } = {
    ...definition,
    parameters: definition.parameters,
  }
  const descriptionKey = `tool_schema.description.${definition.name}`
  if (hasKey(descriptionKey)) out.description = translate(descriptionKey)
  out.parameters = localizePluginSchemaNode(
    definition.parameters,
    definition.name,
    [],
    translate,
    hasKey,
  )
  return out as T
}

export function localizePluginTool<T extends PluginToolLike>(
  tool: T,
  translate: PluginTranslator,
  hasKey: (key: string) => boolean,
): T {
  return {
    ...tool,
    get definition() {
      return localizePluginToolDefinition(tool.definition, translate, hasKey)
    },
  } as T
}

export * from './pluginContracts.js'
