import { defineServiceToken, type Dispose, type PluginHostContext } from '@coworker/plugin-sdk'

export interface I18nService {
  register(
    namespace: string,
    dictionaries: { 'zh-CN': Record<string, string>; en: Record<string, string> },
  ): Dispose
  t(namespace: string, key: string, params?: Record<string, unknown>): string
}

export const I18N_SERVICE = defineServiceToken<I18nService>('i18n:registry')

/**
 * Provides `i18n:registry` via `provideBound` so plugin dictionaries are
 * automatically scoped to and removed with the calling plugin.
 */
export function provideI18nService(ctx: PluginHostContext, service: I18nService): string {
  ctx.services.provideBound(I18N_SERVICE, (callerCtx) => ({
    register: (namespace, dictionaries) => {
      const dispose = service.register(namespace, dictionaries)
      return callerCtx.effect(() => dispose, `i18n:${namespace}`)
    },
    t: (namespace, key, params) => service.t(namespace, key, params),
  }))
  return I18N_SERVICE.id
}
