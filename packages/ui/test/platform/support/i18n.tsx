import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync } from 'node:fs'
import { I18nProvider, type Translate } from '@coworker/ui/i18n'

type Locale = 'zh-CN' | 'en'

// The platform catalogs are owned by the host shell. The pure UI tests read
// the generated words only to verify what a host-provided translator renders.
const strings = JSON.parse(
  readFileSync(
    new URL('../../../../platform-ui/src/strings.generated.json', import.meta.url),
    'utf8',
  ),
) as Record<Locale, Record<string, string>>

let reading: Locale = 'zh-CN'

export const setLocale = (locale: Locale): void => {
  reading = locale
}

export const getLocale = (): Locale => reading

export function translatorFor(locale: Locale): Translate {
  return (key, params) => {
    const word = strings[locale][key] ?? strings['zh-CN'][key]
    if (word === undefined) return key
    return params
      ? word.replace(/\{\{(\w+)\}\}/g, (whole, name: string) =>
          Object.hasOwn(params, name) ? String(params[name]) : whole,
        )
      : word
  }
}

export function renderWithI18n(node: ReactNode): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, {
      locale: reading,
      tr: translatorFor(reading),
      children: node,
    }),
  )
}
