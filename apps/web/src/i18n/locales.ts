import type { WebLanguage, WebLocaleBundle } from '@coworker/web-contracts'
import hubCatalogs from './hub.generated.json' with { type: 'json' }
import auditZh from '../features/audit/locales/zh-CN.json' with { type: 'json' }
import auditEn from '../features/audit/locales/en.json' with { type: 'json' }
import bootstrapZh from '../features/bootstrap/locales/zh-CN.json' with { type: 'json' }
import bootstrapEn from '../features/bootstrap/locales/en.json' with { type: 'json' }
import chatZh from '../features/chat/locales/zh-CN.json' with { type: 'json' }
import chatEn from '../features/chat/locales/en.json' with { type: 'json' }
import commonZh from '../features/common/locales/zh-CN.json' with { type: 'json' }
import commonEn from '../features/common/locales/en.json' with { type: 'json' }
import contentZh from '../features/content/locales/zh-CN.json' with { type: 'json' }
import contentEn from '../features/content/locales/en.json' with { type: 'json' }
import identityZh from '../features/identity/locales/zh-CN.json' with { type: 'json' }
import identityEn from '../features/identity/locales/en.json' with { type: 'json' }
import memoryZh from '../features/memory/locales/zh-CN.json' with { type: 'json' }
import memoryEn from '../features/memory/locales/en.json' with { type: 'json' }
import modelsZh from '../features/models/locales/zh-CN.json' with { type: 'json' }
import modelsEn from '../features/models/locales/en.json' with { type: 'json' }
import overviewZh from '../features/overview/locales/zh-CN.json' with { type: 'json' }
import overviewEn from '../features/overview/locales/en.json' with { type: 'json' }
import peopleZh from '../features/people/locales/zh-CN.json' with { type: 'json' }
import peopleEn from '../features/people/locales/en.json' with { type: 'json' }
import pluginsZh from '../features/plugins/locales/zh-CN.json' with { type: 'json' }
import pluginsEn from '../features/plugins/locales/en.json' with { type: 'json' }
import runtimeZh from '../features/runtime/locales/zh-CN.json' with { type: 'json' }
import runtimeEn from '../features/runtime/locales/en.json' with { type: 'json' }
import settingsZh from '../features/settings/locales/zh-CN.json' with { type: 'json' }
import settingsEn from '../features/settings/locales/en.json' with { type: 'json' }
import shellZh from '../features/shell/locales/zh-CN.json' with { type: 'json' }
import shellEn from '../features/shell/locales/en.json' with { type: 'json' }
import spritesZh from '../features/sprites/locales/zh-CN.json' with { type: 'json' }
import spritesEn from '../features/sprites/locales/en.json' with { type: 'json' }
import statusZh from '../features/status/locales/zh-CN.json' with { type: 'json' }
import statusEn from '../features/status/locales/en.json' with { type: 'json' }
import triggersZh from '../features/triggers/locales/zh-CN.json' with { type: 'json' }
import triggersEn from '../features/triggers/locales/en.json' with { type: 'json' }
import usageZh from '../features/usage/locales/zh-CN.json' with { type: 'json' }
import usageEn from '../features/usage/locales/en.json' with { type: 'json' }
import { hasOwn, selectEnglishPhrase } from './plural.ts'

export const CORE_LOCALE_BUNDLES: Readonly<Record<string, WebLocaleBundle>> = {
  hub: hubCatalogs as WebLocaleBundle,
  audit: { 'zh-CN': auditZh, en: auditEn },
  bootstrap: { 'zh-CN': bootstrapZh, en: bootstrapEn },
  chat: { 'zh-CN': chatZh, en: chatEn },
  common: { 'zh-CN': commonZh, en: commonEn },
  content: { 'zh-CN': contentZh, en: contentEn },
  identity: { 'zh-CN': identityZh, en: identityEn },
  memory: { 'zh-CN': memoryZh, en: memoryEn },
  models: { 'zh-CN': modelsZh, en: modelsEn },
  overview: { 'zh-CN': overviewZh, en: overviewEn },
  people: { 'zh-CN': peopleZh, en: peopleEn },
  plugins: { 'zh-CN': pluginsZh, en: pluginsEn },
  runtime: { 'zh-CN': runtimeZh, en: runtimeEn },
  settings: { 'zh-CN': settingsZh, en: settingsEn },
  shell: { 'zh-CN': shellZh, en: shellEn },
  sprites: { 'zh-CN': spritesZh, en: spritesEn },
  status: { 'zh-CN': statusZh, en: statusEn },
  triggers: { 'zh-CN': triggersZh, en: triggersEn },
  usage: { 'zh-CN': usageZh, en: usageEn },
}

export type TranslateFn = (
  key: string,
  values?: Readonly<Record<string, string | number>>,
) => string

export function interpolateTemplate(
  template: string,
  values?: Readonly<Record<string, string | number>>,
): string {
  if (!values) return template
  return template.replace(/\{\{(\w+)\}\}/g, (match, key: string) =>
    hasOwn(values, key) ? String(values[key]) : match,
  )
}

export function resolveCoreMessage(
  language: WebLanguage,
  key: string,
  values?: Readonly<Record<string, string | number>>,
  translateFromService?: (
    namespace: string,
    localKey: string,
    values?: Readonly<Record<string, string | number>>,
  ) => string | undefined,
): string {
  if (key.startsWith('web.hub.')) {
    const hubDict = CORE_LOCALE_BUNDLES.hub?.[language]
    const template = hubDict && hasOwn(hubDict, key) ? hubDict[key]! : undefined
    return template !== undefined ? interpolateTemplate(template, values) : key
  }
  const dot = key.indexOf('.')
  if (dot > 0) {
    const ns = key.slice(0, dot)
    const localKey = key.slice(dot + 1)
    const bundle = hasOwn(CORE_LOCALE_BUNDLES, ns) ? CORE_LOCALE_BUNDLES[ns] : undefined
    const dict = bundle?.[language]
    if (dict && hasOwn(dict, localKey)) {
      const base =
        language === 'en' ? selectEnglishPhrase(key, dict[localKey]!, values) : dict[localKey]!
      if (base !== dict[localKey]) {
        return interpolateTemplate(base, values)
      }
      const viaService = translateFromService?.(ns, localKey, values)
      if (viaService !== undefined && viaService !== localKey) return viaService
      return interpolateTemplate(base, values)
    }
  }
  return interpolateTemplate(key, values)
}
