/*
 * The interface's words, in the language the person reads.
 *
 * They are owned by Coworker's catalogs (`platform.ui` in
 * `packages/i18n/catalogs/<locale>/platform.toml`) and copied, as they stand,
 * into `strings.generated.json`, which is all a page can read. The rules are
 * the catalog's: a key is asked for by name, `{{name}}` is filled from what
 * is given, and a word that is not there is the key itself — so it is seen,
 * and not mistaken for a translation.
 */
import strings from './strings.generated.json' with { type: 'json' }

export type Locale = 'zh-CN' | 'en'

const said: Record<Locale, Record<string, string>> = {
  'zh-CN': (strings['zh-CN'] ?? {}) as Record<string, string>,
  en: (strings.en ?? {}) as Record<string, string>,
}

let reading: Locale = 'zh-CN'
const listeners = new Set<() => void>()

/** The language the interface reads in, for the language a browser or a host asks for. */
export const localeOf = (asked: string | null | undefined): Locale =>
  /^en\b/i.test(asked ?? '') ? 'en' : 'zh-CN'

export const getLocale = (): Locale => reading

/** Reads in `locale` from now on, and tells every page that does. */
export const setLocale = (locale: Locale): void => {
  if (reading === locale) return
  reading = locale
  for (const listener of [...listeners]) listener()
}

export const subscribeLocale = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export type Said = Record<string, string | number>

/** Whether the interface has a word under this name, in the language being read or in its own. */
export const hasWord = (key: string): boolean =>
  said[reading][key] !== undefined || said['zh-CN'][key] !== undefined

/** A word of the interface, in the language being read. */
export function tr(key: string, params?: Said): string {
  const word = said[reading][key] ?? said['zh-CN'][key]
  if (word === undefined) return key
  return params
    ? word.replace(/\{\{(\w+)\}\}/g, (whole, name: string) =>
        Object.hasOwn(params, name) ? String(params[name]) : whole,
      )
    : word
}
