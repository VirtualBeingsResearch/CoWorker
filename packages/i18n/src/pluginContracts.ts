import { defineServiceToken, type Dispose } from '@coworker/plugin-sdk'

export interface I18nService {
  register(
    namespace: string,
    dictionaries: { 'zh-CN': Record<string, string>; en: Record<string, string> },
  ): Dispose
  t(namespace: string, key: string, params?: Record<string, unknown>): string
}

export const I18N_SERVICE = defineServiceToken<I18nService>('i18n:registry')
