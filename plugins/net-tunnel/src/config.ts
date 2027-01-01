export type TunnelPluginMode = 'off' | 'quick' | 'named'
export type TunnelPluginProtocol = 'auto' | 'http2' | 'quic'

export interface TunnelPluginConfig {
  mode: TunnelPluginMode
  token: string
  public_url: string
  protocol: TunnelPluginProtocol
  binary: string
  quick_allowed_emails: string[]
}

export const TUNNEL_PLUGIN_CONFIG_DEFAULTS: TunnelPluginConfig = {
  mode: 'off',
  token: '',
  public_url: '',
  protocol: 'http2',
  binary: '',
  quick_allowed_emails: [],
}

function parseStringList(raw: string | undefined): string[] {
  const trimmed = raw?.trim() ?? ''
  if (!trimmed) return []
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (Array.isArray(parsed)) {
        return parsed.map((item) => String(item).trim()).filter(Boolean)
      }
    } catch {
      // fall through to comma-separated parsing
    }
  }
  return trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/** Maps the legacy top-level `tunnel.*` admin-config section onto the plugin's SDK v2 config. */
export function tunnelConfigFromSection(
  section: unknown,
  defaults: Partial<TunnelPluginConfig> = {},
): TunnelPluginConfig {
  const rec = asRecord(section)
  const seeded = { ...TUNNEL_PLUGIN_CONFIG_DEFAULTS, ...defaults }
  const str = (key: string, fallback: string): string =>
    rec[key] !== undefined ? (rec[key] as string) : fallback
  return {
    mode: rec['mode'] !== undefined ? (rec['mode'] as TunnelPluginMode) : seeded.mode,
    token: str('token', seeded.token),
    public_url: str('public_url', seeded.public_url),
    protocol:
      rec['protocol'] !== undefined ? (rec['protocol'] as TunnelPluginProtocol) : seeded.protocol,
    binary: str('binary', seeded.binary),
    quick_allowed_emails:
      rec['quick_allowed_emails'] !== undefined
        ? (rec['quick_allowed_emails'] as string[])
        : seeded.quick_allowed_emails,
  }
}

/** The legacy `tunnel` section folded from `TUNNEL__*` environment variables. */
export function tunnelInheritedSection(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  const rawMode = env['TUNNEL__MODE']?.trim().toLowerCase() ?? 'off'
  const mode: TunnelPluginMode = rawMode === 'quick' || rawMode === 'named' ? rawMode : 'off'
  const rawProto = env['TUNNEL__PROTOCOL']?.trim().toLowerCase() ?? 'http2'
  const protocol: TunnelPluginProtocol =
    rawProto === 'auto' || rawProto === 'quic' ? rawProto : 'http2'
  return {
    mode,
    token: env['TUNNEL__TOKEN']?.trim() || '',
    public_url: env['TUNNEL__PUBLIC_URL']?.trim().replace(/\/+$/, '') || '',
    protocol,
    binary: env['TUNNEL__BINARY']?.trim() || '',
    quick_allowed_emails: parseStringList(env['TUNNEL__QUICK_ALLOWED_EMAILS']),
  }
}
