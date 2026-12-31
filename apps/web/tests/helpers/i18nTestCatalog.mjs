import { CORE_LOCALE_BUNDLES } from '../../src/i18n/locales.ts'

export { CORE_LOCALE_BUNDLES }

export function allCoreEntries() {
  const entries = []
  for (const [ns, bundle] of Object.entries(CORE_LOCALE_BUNDLES)) {
    if (ns === 'hub') continue
    for (const [localKey, zh] of Object.entries(bundle['zh-CN'])) {
      entries.push({ key: `${ns}.${localKey}`, ns, localKey, zh, en: bundle.en[localKey] })
    }
  }
  return entries
}

export function lookupEnglishByChinese(zh) {
  const matches = allCoreEntries().filter((entry) => entry.zh === zh)
  return matches[0]?.en
}

export function lookupCoreValue(locale, fullKey) {
  const dot = fullKey.indexOf('.')
  if (dot <= 0) return undefined
  const ns = fullKey.slice(0, dot)
  const localKey = fullKey.slice(dot + 1)
  return CORE_LOCALE_BUNDLES[ns]?.[locale]?.[localKey]
}

export function hasCoreKey(fullKey) {
  return (
    lookupCoreValue('zh-CN', fullKey) !== undefined && lookupCoreValue('en', fullKey) !== undefined
  )
}
