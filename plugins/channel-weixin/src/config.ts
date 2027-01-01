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

function parseBoolEnv(raw: string | undefined, fallback: boolean): boolean {
  const v = raw?.trim().toLowerCase()
  if (v === 'true' || v === '1' || v === 'yes') return true
  if (v === 'false' || v === '0' || v === 'no') return false
  return fallback
}

function parseIntEnv(
  raw: string | undefined,
  fallback: number,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (!raw?.trim()) return fallback
  const n = Number(raw.trim())
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback
}

/** Parse the `WEIXIN__*` environment variables into the plugin runtime config. */
export function weixinEnvRuntimeConfig(
  env: NodeJS.ProcessEnv = process.env,
): WeixinPluginRuntimeConfig {
  return {
    enabled: parseBoolEnv(env['WEIXIN__ENABLED'], true),
    maxDownloadMb: parseIntEnv(env['WEIXIN__MAX_DOWNLOAD_MB'], 200, 1, 10000),
    maxUploadMb: parseIntEnv(env['WEIXIN__MAX_UPLOAD_MB'], 200, 1, 10000),
    uploadTimeoutSeconds: parseIntEnv(env['WEIXIN__UPLOAD_TIMEOUT_SECONDS'], 300, 1, 3600),
  }
}

/** The legacy `weixin` section as folded from `WEIXIN__*` environment variables. */
export function weixinInheritedSection(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  const config = weixinEnvRuntimeConfig(env)
  return {
    enabled: config.enabled,
    max_download_mb: config.maxDownloadMb,
    max_upload_mb: config.maxUploadMb,
    upload_timeout_seconds: config.uploadTimeoutSeconds,
  }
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
