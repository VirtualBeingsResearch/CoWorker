import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { I18nProvider } from '@coworker/ui/i18n'
import { translatorOf, type Locale } from '../../src/strings.js'

let reading: Locale = 'zh-CN'

/** Test-only active language, mirroring how a shell selects a translator. */
export const setLocale = (locale: Locale): void => {
  reading = locale
}

export const getLocale = (): Locale => reading

/** Render a static sample under the host-provided translator. */
export function renderWithI18n(node: ReactNode): string {
  return renderToStaticMarkup(
    createElement(I18nProvider, { locale: reading, tr: translatorOf(reading), children: node }),
  )
}
