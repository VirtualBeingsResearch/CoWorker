import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { DshContext, DshCredentials } from './dsh/types.js'
import { serviceOf } from './dsh/service.js'

export type CoworkerMode = 'direct' | 'relay' | 'local'
export type PermissionsMode = 'user' | 'deny' | 'delegate'
export type ApprovalsReviewer = 'user' | 'coworker' | 'none'
export type ProactiveBridgeMode = 'none' | 'followup' | 'notice'
export type ProactiveBridgeTargetMode = 'coworker' | 'latest' | 'new' | 'fixed'

/** How much a channel may interrupt the human: everything, mentions only, or nothing. */
export type ChannelNotificationLevel = 'all' | 'mentions' | 'off'

export interface CoworkerConfig {
  readonly id: string
  readonly displayName: string
  readonly mode: CoworkerMode
  readonly baseUrl: string
  readonly enabled: boolean
  readonly permissionsMode: PermissionsMode
  readonly approvalsReviewer: ApprovalsReviewer
  readonly exposedActors: readonly string[]
  readonly autoStart: boolean
  readonly actorId: string
  /** DSH agent preset used when this teammate dispatches local work. */
  readonly agentPreset: string
  readonly developmentMode: boolean
  readonly dataDir?: string
  /** Preferred loopback port for a local child; omitted means stable auto. */
  readonly localPort?: number
  /**
   * DSH model for a local child in `<provider>/<model>` form (for example
   * `opencode-go/glm-5.3`). Empty, omitted, or `dsh-default` follows DSH's
   * global default model.
   */
  readonly localModel?: string
}

export interface AgentExposureConfig {
  /** `null` exposes every preset the Host reports. */
  readonly presets: readonly string[] | null
  /** `null` probes every known subagent provider. */
  readonly subagents: readonly string[] | null
  /** Whether plain partner messages may create a local agent. */
  readonly allowLocalAgents: boolean
}

export interface ProactiveBridgeConfig {
  readonly mode: ProactiveBridgeMode
  /**
   * How a proactive message chooses its DSH target session. `coworker` lets the
   * teammate pick between continuing an existing session and starting a new
   * one (through the message's `extra`), while `latest` / `new` / `fixed`
   * apply a Host-side policy.
   */
  readonly targetMode: ProactiveBridgeTargetMode
  readonly sessionId?: string
}

export interface NotificationConfig {
  readonly toast: boolean
  readonly browser: boolean
}

export interface UserProfileConfig {
  readonly name: string
  readonly prompted: boolean
  readonly checklistDismissed?: boolean
}

export interface CoworkerPluginConfig {
  readonly enabled: boolean
  readonly developmentMode: boolean
  readonly dshHome: string
  readonly localDataRoot: string
  readonly actorId: string
  readonly displayName: string
  readonly coworkers: readonly CoworkerConfig[]
  readonly exposeAgents: AgentExposureConfig
  readonly proactiveBridge: ProactiveBridgeConfig
  readonly notifications: NotificationConfig
  /** Human display name shared by every room and chat surface. */
  readonly userProfile: UserProfileConfig
  /** `${coworkerId}::${channelId}` -> notification level for human-facing alerts. */
  readonly channelNotifications: Readonly<Record<string, ChannelNotificationLevel>>
  /** `${coworkerId}::${channelId}` keys where `@所有人` is not treated as a mention. */
  readonly silentMentionAll: readonly string[]
  /** `${coworkerId}::${channelId}` -> user-defined remark. */
  readonly channelAliases: Readonly<Record<string, string>>
}

export interface CoworkerSecretRecord {
  readonly kind: 'grant'
  readonly payload: {
    readonly tokens: Record<string, string>
    readonly adminTokens: Record<string, string>
    readonly updatedAt?: number
  }
}

export const SECRET_RECORD_KEY = 'coworker/dsh-tokens'
const ACTOR_ID_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,63}$/
const PRESET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/
const COWORKER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const RELAY_INSTANCE_PATTERN = /^cw_[A-Za-z0-9_-]{8,80}$/

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value.trim() : fallback
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function textList(value: unknown): readonly string[] | null {
  if (value === null) return null
  if (!Array.isArray(value)) return null
  const items = value.map((item) => String(item).trim()).filter(Boolean)
  return [...new Set(items)]
}

function userProfileOf(raw: Record<string, unknown>): UserProfileConfig {
  const profile = record(raw['userProfile'] ?? raw['user_profile'])
  const checklistDismissed = bool(
    profile['checklistDismissed'] ?? profile['checklist_dismissed'],
    false,
  )
  return {
    name: text(profile['name']),
    prompted: bool(profile['prompted'], false),
    ...(checklistDismissed ? { checklistDismissed: true } : {}),
  }
}

function mutedChannelsOf(raw: Record<string, unknown>): readonly string[] {
  const list = raw['mutedChannels'] ?? raw['muted_channels']
  if (!Array.isArray(list)) return []
  const keys = list.map((item) => String(item).trim()).filter(Boolean)
  return [...new Set(keys)]
}

function notificationLevelOf(value: unknown): ChannelNotificationLevel | null {
  return value === 'all' || value === 'mentions' || value === 'off' ? value : null
}

/**
 * Per-channel notification levels. A pre-existing `mutedChannels` list is the
 * legacy boolean mute, which now means "mentions only".
 */
function channelNotificationsOf(
  raw: Record<string, unknown>,
): Readonly<Record<string, ChannelNotificationLevel>> {
  const source = record(raw['channelNotifications'] ?? raw['channel_notifications'])
  const levels: Record<string, ChannelNotificationLevel> = {}
  for (const [rawKey, rawValue] of Object.entries(source)) {
    const key = rawKey.trim()
    const level = notificationLevelOf(rawValue)
    if (key && level) levels[key] = level
  }
  for (const key of mutedChannelsOf(raw)) {
    if (!(key in levels)) levels[key] = 'mentions'
  }
  return levels
}

function silentMentionAllOf(raw: Record<string, unknown>): readonly string[] {
  const list = raw['silentMentionAll'] ?? raw['silent_mention_all']
  if (!Array.isArray(list)) return []
  const keys = list.map((item) => String(item).trim()).filter(Boolean)
  return [...new Set(keys)]
}

function channelAliasesOf(raw: Record<string, unknown>): Readonly<Record<string, string>> {
  const source = record(raw['channelAliases'] ?? raw['channel_aliases'])
  const aliases: Record<string, string> = {}
  for (const [rawKey, rawValue] of Object.entries(source)) {
    const key = rawKey.trim()
    const alias = text(rawValue)
    if (key && alias) aliases[key] = alias
  }
  return aliases
}

function sanitizeId(value: string, fallback: string): string {
  const cleaned = value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
  return cleaned || fallback
}

function envDshHome(env: NodeJS.ProcessEnv): string {
  const configured = env['DSH_HOME']?.trim()
  if (configured) return configured
  return path.join(os.homedir(), '.dsh')
}

/**
 * Detect the exact Relay instance URL shape: `http(s)://host/i/<instance_id>`.
 * Any extra path segment, query, hash, or credentials disqualify the URL, so
 * a normal HTTPS endpoint that happens to contain `/i/` is never misclassified.
 */
export function parseRelayBaseUrl(value: string): { instanceId: string } | null {
  const raw = value.trim().replace(/\/+$/, '')
  if (!raw) return null
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null
  const segments = parsed.pathname.split('/').filter(Boolean)
  if (segments.length !== 2 || segments[0] !== 'i') return null
  const instanceId = segments[1] ?? ''
  if (!RELAY_INSTANCE_PATTERN.test(instanceId)) return null
  return { instanceId }
}

function unbracketHost(hostname: string): string {
  const raw = hostname.trim().toLowerCase()
  return raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw
}

export function isLoopbackHost(hostname: string): boolean {
  const host = unbracketHost(hostname)
  return (
    host === '127.0.0.1' ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '::1' ||
    host === '0:0:0:0:0:0:0:1'
  )
}

/**
 * Whether a plaintext (`http://`) connection to this host stays on the
 * machine or a local network: loopback, RFC 1918 private IPv4, IPv4
 * link-local, IPv6 ULA/link-local, and the mDNS `.local` namespace.
 *
 * Public hostnames are deliberately excluded: they need an HTTPS URL or the
 * explicit per-teammate "allow plaintext HTTP" opt-in.
 */
export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = unbracketHost(hostname)
  if (!host) return false
  if (isLoopbackHost(host)) return true
  if (host.endsWith('.local')) return true
  const octets = host.split('.')
  if (octets.length === 4 && octets.every((octet) => /^\d{1,3}$/.test(octet))) {
    const values = octets.map(Number)
    if (values.some((value) => value > 255)) return false
    const first = values[0]!
    const second = values[1]!
    return (
      first === 10 ||
      first === 127 ||
      (first === 192 && second === 168) ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 169 && second === 254) ||
      // Carrier-grade NAT shared address space is still not the public internet.
      (first === 100 && second >= 64 && second <= 127)
    )
  }
  // IPv6 unique-local (fc00::/7) and link-local (fe80::/10).
  if (/^f[cd][0-9a-f]{2}:/.test(host)) return true
  if (/^fe[89ab][0-9a-f]:/.test(host)) return true
  return false
}

export function validateBaseUrl(value: string, developmentMode: boolean): string | null {
  const raw = value.trim().replace(/\/+$/, '')
  if (!raw) return null
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return 'invalid_url'
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return 'unsupported_protocol'
  if (parsed.username || parsed.password) return 'credentials_in_url'
  if (
    parsed.protocol === 'http:' &&
    !developmentMode &&
    !isPrivateOrLoopbackHost(parsed.hostname)
  ) {
    return 'plaintext_remote_forbidden'
  }
  if (parsed.search || parsed.hash) return 'query_not_allowed'
  return null
}

function developmentModeOf(raw: Record<string, unknown>, fallback: boolean): boolean {
  return bool(raw['developmentMode'] ?? raw['development_mode'], fallback)
}

/** Optional fixed loopback port (`1024..65535`); anything else means auto. */
function localPortOf(raw: Record<string, unknown>): number | undefined {
  const value = raw['localPort'] ?? raw['local_port']
  if (value === undefined || value === null || value === '') return undefined
  const port = Number(value)
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : undefined
}

/**
 * Optional DSH model of a local child. Empty means "follow the global default";
 * non-empty values are preserved verbatim so a future DSH provider can be used
 * before this process has listed it.
 */
function localModelOf(raw: Record<string, unknown>): string | undefined {
  const value = text(raw['localModel'] ?? raw['local_model'])
  return value ? value : undefined
}

function proactiveTargetModeOf(
  raw: Record<string, unknown>,
  sessionId: string,
): ProactiveBridgeTargetMode {
  const value = text(raw['targetMode'] ?? raw['target_mode'])
  if (value === 'coworker' || value === 'latest' || value === 'new' || value === 'fixed') {
    return value
  }
  // Backwards compatibility: a saved fixed session predates targetMode, so
  // keep writing there until the user explicitly picks another routing mode.
  return sessionId ? 'fixed' : 'coworker'
}

function modeOf(raw: Record<string, unknown>): CoworkerMode {
  const baseUrl = text(raw['baseUrl'] ?? raw['base_url'])
  const explicitMode = text(raw['mode'])
  const relay = parseRelayBaseUrl(baseUrl)
  if (explicitMode === 'local') return 'local'
  if (explicitMode === 'relay' || (!explicitMode && relay !== null)) return 'relay'
  return 'direct'
}

/**
 * Explain why one raw teammate entry would be dropped by `normalizeConfig`.
 * Returns `null` when the entry is acceptable; otherwise a stable reason code
 * that the Client localizes and the RPC layer can report as details.
 */
export function validateCoworkerEntry(
  value: unknown,
  index: number,
  developmentMode: boolean,
): { id: string; reason: string } | null {
  const raw = record(value)
  const id =
    text(raw['id']).trim() ||
    sanitizeId(text(raw['id']), `coworker-${index + 1}`) ||
    `coworker-${index + 1}`
  if (modeOf(raw) === 'local') return null
  const baseUrl = text(raw['baseUrl'] ?? raw['base_url'])
  const reason = validateBaseUrl(baseUrl, developmentModeOf(raw, developmentMode))
  return reason === null ? null : { id, reason }
}

function normalizeCoworker(
  value: unknown,
  index: number,
  developmentMode: boolean,
): CoworkerConfig | null {
  const raw = record(value)
  const slug = sanitizeId(text(raw['id']), `coworker-${index + 1}`)
  const id = COWORKER_ID_PATTERN.test(slug) ? slug : `coworker-${index + 1}`
  const baseUrl = text(raw['baseUrl'] ?? raw['base_url'])
  const mode = modeOf(raw)
  const coworkerDevelopmentMode = developmentModeOf(raw, developmentMode)
  if (mode !== 'local') {
    const invalid = validateBaseUrl(baseUrl, coworkerDevelopmentMode)
    if (invalid !== null) return null
  }
  const rawPermissions = text(raw['permissionsMode'] ?? raw['permissions_mode'], 'user')
  const permissionsMode: PermissionsMode =
    rawPermissions === 'deny' || rawPermissions === 'delegate' ? rawPermissions : 'user'
  const rawReviewer = text(raw['approvalsReviewer'] ?? raw['approvals_reviewer'])
  const approvalsReviewer: ApprovalsReviewer =
    rawReviewer === 'coworker' || rawReviewer === 'none'
      ? rawReviewer
      : permissionsMode === 'delegate'
        ? 'coworker'
        : 'user'
  const rawActor = text(raw['actorId'] ?? raw['actor_id'], 'standard')
  const actorId = ACTOR_ID_PATTERN.test(rawActor) ? rawActor : 'standard'
  const rawPreset = text(raw['agentPreset'] ?? raw['agent_preset'], 'standard')
  const agentPreset = PRESET_ID_PATTERN.test(rawPreset) ? rawPreset : 'standard'
  const exposed = textList(raw['exposedActors'] ?? raw['exposed_actors']) ?? ['main', 'sprites']
  const localPort = localPortOf(raw)
  const localModel = localModelOf(raw)
  return {
    id,
    displayName: text(raw['displayName'] ?? raw['display_name'], id),
    mode,
    baseUrl: mode === 'local' ? '' : baseUrl,
    enabled: bool(raw['enabled'], true),
    permissionsMode,
    approvalsReviewer,
    exposedActors: exposed,
    autoStart: bool(raw['autoStart'] ?? raw['auto_start'], true),
    actorId,
    agentPreset,
    developmentMode: coworkerDevelopmentMode,
    ...(text(raw['dataDir'] ?? raw['data_dir'])
      ? { dataDir: text(raw['dataDir'] ?? raw['data_dir']) }
      : {}),
    ...(localPort !== undefined ? { localPort } : {}),
    // A remote teammate does not run a local child, so its model is dropped.
    ...(mode === 'local' && localModel !== undefined ? { localModel } : {}),
  }
}

/** Normalize untrusted patch/config data into the runtime shape with defaults. */
export function normalizeConfig(
  input: unknown,
  env: NodeJS.ProcessEnv = process.env,
): CoworkerPluginConfig {
  const raw = record(input)
  const developmentMode = bool(raw['developmentMode'] ?? raw['development_mode'], false)
  const explicitHome = text(raw['dshHome'] ?? raw['dsh_home'])
  const dshHome = explicitHome ? path.resolve(explicitHome) : envDshHome(env)
  const actor = text(raw['actorId'] ?? raw['actor_id'], 'standard')
  const coworkersRaw = Array.isArray(raw['coworkers']) ? raw['coworkers'] : []
  const coworkers: CoworkerConfig[] = []
  const seen = new Set<string>()
  coworkersRaw.forEach((item, index) => {
    const normalized = normalizeCoworker(item, index, developmentMode)
    if (!normalized || seen.has(normalized.id)) return
    seen.add(normalized.id)
    coworkers.push(normalized)
  })
  const expose = record(raw['exposeAgents'] ?? raw['expose_agents'])
  const bridge = record(raw['proactiveBridge'] ?? raw['proactive_bridge'])
  const notifications = record(raw['notifications'])
  const bridgeModeRaw = text(bridge['mode'], 'none')
  const bridgeMode: ProactiveBridgeMode =
    bridgeModeRaw === 'followup' || bridgeModeRaw === 'notice' ? bridgeModeRaw : 'none'
  const bridgeSessionId = text(bridge['sessionId'] ?? bridge['session_id'])
  const targetMode = proactiveTargetModeOf(bridge, bridgeSessionId)
  return {
    enabled: bool(raw['enabled'], true),
    developmentMode,
    dshHome,
    localDataRoot: path.join(dshHome, 'coworker'),
    actorId: ACTOR_ID_PATTERN.test(actor) ? actor : 'standard',
    displayName: text(raw['displayName'] ?? raw['display_name'], 'DeepSeek Harness'),
    coworkers,
    exposeAgents: {
      presets: textList(expose['presets']) ?? null,
      subagents: textList(expose['subagents']) ?? null,
      allowLocalAgents: bool(expose['allowLocalAgents'] ?? expose['allow_local_agents'], true),
    },
    proactiveBridge: {
      mode: bridgeMode,
      targetMode,
      ...(bridgeSessionId ? { sessionId: bridgeSessionId } : {}),
    },
    notifications: {
      toast: bool(notifications['toast'], true),
      browser: bool(notifications['browser'], false),
    },
    userProfile: userProfileOf(raw),
    channelNotifications: channelNotificationsOf(raw),
    silentMentionAll: silentMentionAllOf(raw),
    channelAliases: channelAliasesOf(raw),
  }
}

/** Directory owned by one local teammate child process. */
export function localDataDir(config: CoworkerPluginConfig, coworker: CoworkerConfig): string {
  if (coworker.dataDir) return path.resolve(coworker.dataDir)
  return path.join(config.localDataRoot, sanitizeId(coworker.id, 'coworker'))
}

export function configForRpc(config: CoworkerPluginConfig): Record<string, unknown> {
  return {
    enabled: config.enabled,
    developmentMode: config.developmentMode,
    actorId: config.actorId,
    displayName: config.displayName,
    coworkers: config.coworkers.map((item) => ({
      id: item.id,
      displayName: item.displayName,
      mode: item.mode,
      baseUrl: item.baseUrl,
      enabled: item.enabled,
      permissionsMode: item.permissionsMode,
      approvalsReviewer: item.approvalsReviewer,
      exposedActors: [...item.exposedActors],
      autoStart: item.autoStart,
      actorId: item.actorId,
      agentPreset: item.agentPreset,
      developmentMode: item.developmentMode,
      ...(item.dataDir ? { dataDir: item.dataDir } : {}),
      ...(item.localPort !== undefined ? { localPort: item.localPort } : {}),
      ...(item.localModel ? { localModel: item.localModel } : {}),
    })),
    exposeAgents: { ...config.exposeAgents },
    proactiveBridge: {
      mode: config.proactiveBridge.mode,
      targetMode: config.proactiveBridge.targetMode,
      ...(config.proactiveBridge.sessionId ? { sessionId: config.proactiveBridge.sessionId } : {}),
    },
    notifications: { ...config.notifications },
    userProfile: { ...config.userProfile },
    channelNotifications: { ...config.channelNotifications },
    silentMentionAll: [...config.silentMentionAll],
    channelAliases: { ...config.channelAliases },
  }
}

export interface CoworkerSecrets {
  tokens: Record<string, string>
  adminTokens: Record<string, string>
}

function emptySecrets(): CoworkerSecrets {
  return { tokens: {}, adminTokens: {} }
}

export function credentialsOf(ctx: DshContext): DshCredentials | undefined {
  return serviceOf<DshCredentials>(ctx, 'credentials')
}

export async function loadSecrets(ctx: DshContext): Promise<CoworkerSecrets> {
  const credentials = credentialsOf(ctx)
  if (!credentials) return emptySecrets()
  const recordValue = await credentials.readRecord(SECRET_RECORD_KEY)
  const payload = record(recordValue?.payload)
  const tokens = record(payload['tokens'])
  const adminTokens = record(payload['adminTokens'] ?? payload['admin_tokens'])
  const read = (source: Record<string, unknown>): Record<string, string> => {
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(source)) {
      if (typeof value === 'string' && value) out[key] = value
    }
    return out
  }
  return { tokens: read(tokens), adminTokens: read(adminTokens) }
}

export async function saveSecrets(
  ctx: DshContext,
  change: (current: CoworkerSecrets) => CoworkerSecrets,
): Promise<CoworkerSecrets> {
  const credentials = credentialsOf(ctx)
  if (!credentials) return change(emptySecrets())
  const next = change(await loadSecrets(ctx))
  await credentials.modifyRecord(SECRET_RECORD_KEY, async () => ({
    kind: 'grant',
    payload: {
      tokens: next.tokens,
      adminTokens: next.adminTokens,
      updatedAt: Date.now(),
    },
  }))
  return next
}

export async function setCoworkerToken(
  ctx: DshContext,
  coworkerId: string,
  token: string,
  kind: 'communication' | 'admin' = 'communication',
): Promise<void> {
  await saveSecrets(ctx, (current) => {
    const tokens = { ...current.tokens }
    const adminTokens = { ...current.adminTokens }
    const target = kind === 'admin' ? adminTokens : tokens
    if (token.trim()) target[coworkerId] = token.trim()
    else delete target[coworkerId]
    return { tokens, adminTokens }
  })
}

export interface PersistConfigResult {
  persisted: boolean
  restartRequired: boolean
}

/** Path of the plugin's own runtime settings file under `<dshHome>/coworker/`. */
export function settingsFilePath(dshHome: string): string {
  return path.join(path.resolve(dshHome), 'coworker', 'settings.json')
}

/**
 * Strip secret fields defensively before writing settings to disk.
 * Tokens belong exclusively in `ctx.credentials`.
 */
function sanitizePersistedPayload(next: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...next }
  if (Array.isArray(copy['coworkers'])) {
    copy['coworkers'] = (copy['coworkers'] as unknown[]).map((entry) => {
      const item = { ...record(entry) }
      delete item['token']
      delete item['adminToken']
      delete item['admin_token']
      return item
    })
  }
  return copy
}

/** Load previously persisted UI settings from `<dshHome>/coworker/settings.json`. */
export function loadPersistedConfig(dshHome: string): Record<string, unknown> | null {
  const filePath = settingsFilePath(dshHome)
  if (!existsSync(filePath)) return null
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/**
 * Resolve startup config by merging static profile patch values with runtime
 * settings persisted in `<dshHome>/coworker/settings.json`.
 */
export function resolveInitialConfig(
  rawConfig: unknown,
  env: NodeJS.ProcessEnv = process.env,
): CoworkerPluginConfig {
  const raw = record(rawConfig)
  const explicitHome = text(raw['dshHome'] ?? raw['dsh_home'])
  const dshHome = explicitHome ? path.resolve(explicitHome) : envDshHome(env)
  const persisted = loadPersistedConfig(dshHome)
  if (!persisted) return normalizeConfig(raw, env)
  return normalizeConfig(
    {
      ...raw,
      ...persisted,
      ...(explicitHome ? { dshHome: explicitHome } : {}),
    },
    env,
  )
}

/**
 * Persist non-sensitive runtime settings atomically to `<dshHome>/coworker/settings.json`.
 *
 * Unlike `configEditor.edit()`, writing to the plugin's own state file never
 * triggers a Cordis fiber reload, so live SSE streams, `/coworker/*` routes,
 * and running local Coworker child processes stay uninterrupted while settings
 * still survive full DSH restarts.
 */
export async function persistConfig(
  _ctx: DshContext,
  next: Record<string, unknown>,
  dshHome?: string,
): Promise<PersistConfigResult> {
  const targetHome = dshHome?.trim() ? path.resolve(dshHome) : envDshHome(process.env)
  const filePath = settingsFilePath(targetHome)
  const dir = path.dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const sanitized = sanitizePersistedPayload(next)
  const tmpPath = path.join(dir, `.settings.${randomBytes(6).toString('hex')}.tmp`)
  try {
    writeFileSync(tmpPath, `${JSON.stringify(sanitized, null, 2)}\n`, 'utf8')
    renameSync(tmpPath, filePath)
  } catch (error) {
    rmSync(tmpPath, { force: true })
    throw error
  }
  return { persisted: true, restartRequired: false }
}
