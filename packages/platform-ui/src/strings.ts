/*
 * The interface's words, in the language the person reads.
 *
 * They are owned by Coworker's catalogs (`platform.ui` in
 * `packages/i18n/catalogs/<locale>/platform.toml`) and copied, as they stand,
 * into `strings.generated.json`, which is all a page can read. This module is
 * a pure catalog reader: locale selection and the active translator belong
 * to the host shell, which injects them through the shared `I18nProvider`.
 */
import strings from './strings.generated.json' with { type: 'json' }
import type { Translate } from '@coworker/ui/i18n'

export type Locale = 'zh-CN' | 'en'

const said: Record<Locale, Record<string, string>> = {
  'zh-CN': (strings['zh-CN'] ?? {}) as Record<string, string>,
  en: (strings.en ?? {}) as Record<string, string>,
}

/** The language the interface reads in, for the language a browser or a host asks for. */
export const localeOf = (asked: string | null | undefined): Locale =>
  /^en\b/i.test(asked ?? '') ? 'en' : 'zh-CN'

export type Said = Record<string, string | number>

/** Whether the interface has a word under this name, in the language being read or in its own. */
export const hasWord = (locale: Locale, key: string): boolean =>
  said[locale][key] !== undefined || said['zh-CN'][key] !== undefined

/** A word of the interface, in the language asked for, falling back to the interface's own. */
export function trIn(locale: Locale, key: string, params?: Said): string {
  const word = said[locale][key] ?? said['zh-CN'][key]
  if (word === undefined) return key
  return params
    ? word.replace(/\{\{(\w+)\}\}/g, (whole, name: string) =>
        Object.hasOwn(params, name) ? String(params[name]) : whole,
      )
    : word
}

const translators = new Map<Locale, Translate>()

/** A stable translator for one locale, without any module-level active locale. */
export const translatorOf = (locale: Locale): Translate => {
  const kept = translators.get(locale)
  if (kept) return kept
  const translate: Translate = (key, params) => trIn(locale, key, params)
  translators.set(locale, translate)
  return translate
}
