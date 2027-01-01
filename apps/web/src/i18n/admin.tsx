import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { Select } from '@coworker/ui/primitives'
import { Globe2 } from 'lucide-react'

import { ThemeSwitch } from '../theme/ThemeSwitch'
import { isKnownPublicPathname } from '../shell/routeMatch'
import { CORE_LOCALE_BUNDLES, resolveCoreMessage, type TranslateFn } from './locales'

export type AdminLanguage = 'zh' | 'en'
export type LanguageSurface = 'admin' | 'status'
export type { TranslateFn }

type ServiceTranslator = (
  namespace: string,
  localKey: string,
  values?: Readonly<Record<string, string | number>>,
) => string | undefined

type AdminI18nValue = {
  language: AdminLanguage
  surface: LanguageSurface
  setLanguage: (language: AdminLanguage) => void
  t: TranslateFn
  tr: TranslateFn
  registerServiceTranslator: (translator: ServiceTranslator | null) => void
}

const STORAGE_KEY = 'coworker-language'
const LEGACY_STORAGE_KEY = 'coworker-admin-language'
const I18nContext = createContext<AdminI18nValue | null>(null)

export function detectInitialLanguage(): AdminLanguage {
  try {
    const saved =
      window.localStorage.getItem(STORAGE_KEY) || window.localStorage.getItem(LEGACY_STORAGE_KEY)
    if (saved === 'zh' || saved === 'en') return saved
  } catch {
    // Storage can be unavailable in privacy-constrained browser contexts.
  }
  return navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

export function createCoreTranslator(
  language: AdminLanguage,
  serviceTranslator?: ServiceTranslator | null,
): TranslateFn {
  const webLang = language === 'zh' ? 'zh-CN' : 'en'
  return (key, values) => resolveCoreMessage(webLang, key, values, serviceTranslator ?? undefined)
}

export function LanguageProvider({
  children,
  surface = 'admin',
}: {
  children: ReactNode
  surface?: LanguageSurface
}) {
  const [language, setLanguageState] = useState<AdminLanguage>(detectInitialLanguage)
  const serviceTranslatorRef = useRef<ServiceTranslator | null>(null)
  const [serviceRevision, setServiceRevision] = useState(0)

  useEffect(() => {
    document.documentElement.lang = language === 'zh' ? 'zh-CN' : 'en'
    if (surface === 'status' && isKnownPublicPathname(window.location.pathname)) {
      document.title = language === 'zh' ? '搭档状态' : 'Coworker Status'
    }
  }, [language, surface])

  const value = useMemo<AdminI18nValue>(() => {
    const t = createCoreTranslator(language, serviceTranslatorRef.current)
    return {
      language,
      surface,
      setLanguage: (nextLanguage: AdminLanguage) => {
        try {
          window.localStorage.setItem(STORAGE_KEY, nextLanguage)
        } catch {
          /* Storage is optional. */
        }
        setLanguageState(nextLanguage)
      },
      t,
      tr: t,
      registerServiceTranslator: (translator) => {
        if (serviceTranslatorRef.current === translator) return
        serviceTranslatorRef.current = translator
        setServiceRevision((rev) => rev + 1)
      },
    }
    // serviceRevision ensures memo recomputes when WEB_I18N_SERVICE attaches/detaches.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [language, surface, serviceRevision])

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function AdminLanguageProvider({ children }: { children: ReactNode }) {
  return <LanguageProvider surface="admin">{children}</LanguageProvider>
}

export function StatusLanguageProvider({ children }: { children: ReactNode }) {
  return <LanguageProvider surface="status">{children}</LanguageProvider>
}

export function useAdminI18n() {
  const value = useContext(I18nContext)
  if (!value) throw new Error('useAdminI18n must be used inside LanguageProvider')
  return value
}

export function useT(): TranslateFn {
  return useAdminI18n().t
}

export { CORE_LOCALE_BUNDLES }

export function LanguageSwitch({ className = '' }: { className?: string }) {
  const { language, setLanguage, tr } = useAdminI18n()
  const label = tr('web.hub.language')
  return (
    <Select
      className={className.trim()}
      aria-label={label}
      value={language}
      onChange={(value) => {
        if (value === 'zh' || value === 'en') setLanguage(value)
      }}
      options={[
        { value: 'zh', label: tr('web.hub.language_zh') },
        { value: 'en', label: tr('web.hub.language_en') },
      ]}
      leadingIcon={<Globe2 size={14} />}
    />
  )
}

export function AppearanceSwitch({ className = '' }: { className?: string } = {}) {
  const { t } = useAdminI18n()
  return (
    <ThemeSwitch
      className={className}
      labels={{
        appearance: t('common.appearance'),
        system: t('shell.system'),
        light: t('common.light'),
        dark: t('common.dark'),
      }}
    />
  )
}

export function AdminLanguageSwitch({
  className = '',
  switchClassName = '',
  languageClassName = '',
}: {
  className?: string
  switchClassName?: string
  languageClassName?: string
}) {
  return (
    <div className={className}>
      <AppearanceSwitch className={switchClassName} />
      <LanguageSwitch className={languageClassName} />
    </div>
  )
}
