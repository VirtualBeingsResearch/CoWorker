import { createContext, useContext, useMemo, type ReactNode } from 'react'

/** Values interpolated into a translated message. */
export type TranslateParams = Record<string, string | number>

/** A host-owned translator. Keys, catalogs and locale selection stay in the host. */
export type Translate = (key: string, params?: TranslateParams) => string

export interface I18nValue {
  locale: string
  tr: Translate
}

const I18nContext = createContext<I18nValue | null>(null)

export function I18nProvider({
  locale,
  tr,
  children,
}: {
  locale: string
  tr: Translate
  children: ReactNode
}) {
  const value = useMemo(() => ({ locale, tr }), [locale, tr])
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useI18n(): I18nValue {
  const value = useContext(I18nContext)
  if (!value) throw new Error('Shared UI text is rendered outside of its I18nProvider')
  return value
}

/** Translate a shared UI message with the host-provided function. */
export function useTr(): Translate {
  return useI18n().tr
}
