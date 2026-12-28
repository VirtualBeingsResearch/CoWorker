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

function pickNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/**
 * Maps the legacy `weixin.*` section (snake_case, as persisted in
 * `admin_config.json` and surfaced by the Web Hub) onto the plugin's SDK v2
 * configuration. `defaults` seeds values that the section omits.
 */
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
    enabled: typeof rec['enabled'] === 'boolean' ? rec['enabled'] : seeded.enabled,
    maxDownloadMb: pickNumber(rec['max_download_mb'], seeded.maxDownloadMb),
    maxUploadMb: pickNumber(rec['max_upload_mb'], seeded.maxUploadMb),
    uploadTimeoutSeconds: pickNumber(rec['upload_timeout_seconds'], seeded.uploadTimeoutSeconds),
  }
}
