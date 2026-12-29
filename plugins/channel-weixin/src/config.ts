/**
 * SDK v2 configuration contract of the weixin channel plugin.
 *
 * The legacy top-level `weixin.*` admin-config section (snake_case) stays the
 * persisted surface; the server assembly bridges it onto this camelCase plugin
 * configuration via `weixinConfigFromSection`, keeping the existing
 * `admin_config.json` keys and `WEIXIN__*` environment variables unchanged.
 */

export interface WeixinPluginRuntimeConfig {
  readonly enabled: boolean
  readonly maxDownloadMb: number
  readonly maxUploadMb: number
  readonly uploadTimeoutSeconds: number
}

/** Fallback values matching the `WEIXIN__*` environment defaults. */
export const WEIXIN_PLUGIN_CONFIG_DEFAULTS: WeixinPluginRuntimeConfig = {
  enabled: true,
  maxDownloadMb: 200,
  maxUploadMb: 200,
  uploadTimeoutSeconds: 300,
}

export function weixinConfigFromSection(
  section: unknown,
  defaults: Partial<WeixinPluginRuntimeConfig> = {},
): WeixinPluginRuntimeConfig {
  const seeded = { ...WEIXIN_PLUGIN_CONFIG_DEFAULTS, ...defaults }
  const rec =
    typeof section === 'object' && section !== null && !Array.isArray(section)
      ? (section as Record<string, unknown>)
      : {}
  return {
    enabled: rec['enabled'] !== undefined ? (rec['enabled'] as boolean) : seeded.enabled,
    maxDownloadMb:
      rec['max_download_mb'] !== undefined
        ? (rec['max_download_mb'] as number)
        : seeded.maxDownloadMb,
    maxUploadMb:
      rec['max_upload_mb'] !== undefined ? (rec['max_upload_mb'] as number) : seeded.maxUploadMb,
    uploadTimeoutSeconds:
      rec['upload_timeout_seconds'] !== undefined
        ? (rec['upload_timeout_seconds'] as number)
        : seeded.uploadTimeoutSeconds,
  }
}
