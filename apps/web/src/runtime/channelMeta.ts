import { useMemo } from 'react'
import type { WebLanguage } from '@coworker/web-contracts'
import { useAdminI18n } from '../i18n/admin'
import { toWebLanguage, useWebPluginHost, useWebPluginHostSnapshot } from './WebPluginHostContext'

export interface ResolvedChannelMeta {
  readonly pluginId: string
  readonly channelId: string
  readonly label: string
  readonly iconName?: string
}

/**
 * Resolves active plugin `channelMeta` entries from the current surface's
 * `ui-manifest`, translating `labelKey` in the owning plugin's locale namespace.
 */
export function useChannelMetaMap(): ReadonlyMap<string, ResolvedChannelMeta> {
  const { language } = useAdminI18n()
  const webHost = useWebPluginHost()
  const snapshot = useWebPluginHostSnapshot()
  const webLang: WebLanguage = toWebLanguage(language)

  return useMemo(() => {
    const map = new Map<string, ResolvedChannelMeta>()
    for (const entry of snapshot.manifestPlugins) {
      const meta = entry.channelMeta
      if (!meta || !meta.channelId) continue
      const dictLabel = entry.locales?.[webLang]?.[meta.labelKey]
      const translated = webHost
        ? webHost.provider.translate(entry.id, meta.labelKey, undefined, webLang)
        : undefined
      const label =
        translated && translated !== meta.labelKey ? translated : (dictLabel ?? meta.channelId)
      map.set(meta.channelId, {
        pluginId: entry.id,
        channelId: meta.channelId,
        label,
        ...(meta.iconName ? { iconName: meta.iconName } : {}),
      })
    }
    return map
  }, [snapshot.manifestPlugins, webHost, webLang])
}
