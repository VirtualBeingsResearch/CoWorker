export interface RelayPluginConfig {
  enabled: boolean
  url: string
  instance_id: string
  instance_private_key: string
  relay_public_key: string
  auth_epoch: number
}

export const RELAY_PLUGIN_CONFIG_DEFAULTS: RelayPluginConfig = {
  enabled: false,
  url: '',
  instance_id: '',
  instance_private_key: '',
  relay_public_key: '',
  auth_epoch: 0,
}

function parseBoolEnv(raw: string | undefined, fallback: boolean): boolean {
  const v = raw?.trim().toLowerCase()
  if (v === 'true' || v === '1' || v === 'yes') return true
  if (v === 'false' || v === '0' || v === 'no') return false
  return fallback
}

function parseOptionalInt(
  raw: string | undefined,
  fallback: number,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (!raw?.trim()) return fallback
  const n = Number(raw.trim())
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/** Maps the legacy top-level `relay.*` admin-config section onto the plugin's SDK v2 config. */
export function relayConfigFromSection(
  section: unknown,
  defaults: Partial<RelayPluginConfig> = {},
): RelayPluginConfig {
  const rec = asRecord(section)
  const seeded = { ...RELAY_PLUGIN_CONFIG_DEFAULTS, ...defaults }
  const str = (key: string, fallback: string): string =>
    rec[key] !== undefined ? (rec[key] as string) : fallback
  return {
    enabled: rec['enabled'] !== undefined ? (rec['enabled'] as boolean) : seeded.enabled,
    url: str('url', seeded.url),
    instance_id: str('instance_id', seeded.instance_id),
    instance_private_key: str('instance_private_key', seeded.instance_private_key),
    relay_public_key: str('relay_public_key', seeded.relay_public_key),
    auth_epoch: rec['auth_epoch'] !== undefined ? (rec['auth_epoch'] as number) : seeded.auth_epoch,
  }
}

/** The legacy `relay` section folded from `RELAY__*` environment variables. */
export function relayInheritedSection(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  return {
    enabled: parseBoolEnv(env['RELAY__ENABLED'], false),
    url: env['RELAY__URL']?.trim().replace(/\/+$/, '') || '',
    instance_id: env['RELAY__INSTANCE_ID']?.trim() || '',
    instance_private_key: env['RELAY__INSTANCE_PRIVATE_KEY']?.trim() || '',
    relay_public_key: env['RELAY__RELAY_PUBLIC_KEY']?.trim() || '',
    auth_epoch: parseOptionalInt(env['RELAY__AUTH_EPOCH'], 0, 0),
  }
}
