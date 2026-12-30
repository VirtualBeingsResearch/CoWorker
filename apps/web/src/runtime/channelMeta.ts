import { useMemo } from 'react'
import type { WebLanguage } from '@coworker/web-contracts'
import { useAdminI18n } from '../i18n/admin'
import { toWebLanguage, useWebPluginHost, useWebPluginHostSnapshot } from './WebPluginHostContext'
import { channelStatusDisplayName, useChannelStatuses } from './channelStatus'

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

/**
 * Localized display names for every known channel: the live status snapshot's
 * descriptor-driven `displayName` wins (real channels, including external
 * ones), the ui-manifest `channelMeta` label is the fallback. One map so list
 * renderers resolve names without per-row hook calls.
 */
export function useChannelDisplayNameMap(): ReadonlyMap<string, string> {
  const channelMetaMap = useChannelMetaMap()
  const statuses = useChannelStatuses()
  const { language } = useAdminI18n()
  return useMemo(() => {
    const map = new Map<string, string>()
    for (const status of statuses) {
      const name = channelStatusDisplayName(status, language === 'zh' ? 'zh' : 'en')
      if (name) map.set(status.id, name)
    }
    for (const [id, meta] of channelMetaMap) {
      if (!map.has(id)) map.set(id, meta.label)
    }
    return map
  }, [channelMetaMap, statuses, language])
}

/**
 * The localized display name of one channel, or `null` when nothing is known
 * about the id.
 */
export function useChannelDisplayName(channelId: string | null | undefined): string | null {
  const map = useChannelDisplayNameMap()
  if (!channelId) return null
  return map.get(channelId) ?? null
}
