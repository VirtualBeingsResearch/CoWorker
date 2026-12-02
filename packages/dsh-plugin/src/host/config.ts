import os from 'node:os'
import path from 'node:path'
import type { DshConfigEditor, DshContext, DshCredentials } from './dsh/types.js'
import { serviceOf } from './dsh/service.js'

export type CoworkerMode = 'direct' | 'relay' | 'local'
export type PermissionsMode = 'user' | 'deny' | 'delegate'
export type ApprovalsReviewer = 'user' | 'coworker' | 'none'
export type ProactiveBridgeMode = 'none' | 'followup' | 'notice'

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
  readonly developmentMode: boolean
  readonly dataDir?: string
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
  readonly sessionId?: string
}

export interface NotificationConfig {
  readonly toast: boolean
  readonly browser: boolean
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

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase()
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1'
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
  if (parsed.protocol === 'http:' && !developmentMode && !isLoopbackHost(parsed.hostname)) {
    return 'plaintext_remote_forbidden'
  }
  if (parsed.search || parsed.hash) return 'query_not_allowed'
  return null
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
  const explicitMode = text(raw['mode'])
  const relay = parseRelayBaseUrl(baseUrl)
  const mode: CoworkerMode =
    explicitMode === 'local'
      ? 'local'
      : explicitMode === 'relay' || (!explicitMode && relay !== null)
        ? 'relay'
        : 'direct'
  if (mode !== 'local') {
    const invalid = validateBaseUrl(baseUrl, developmentMode)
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
  const exposed = textList(raw['exposedActors'] ?? raw['exposed_actors']) ?? ['main', 'sprites']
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
    developmentMode: bool(raw['developmentMode'] ?? raw['development_mode'], developmentMode),
    ...(text(raw['dataDir'] ?? raw['data_dir'])
      ? { dataDir: text(raw['dataDir'] ?? raw['data_dir']) }
      : {}),
  }
}

/** Normalize untrusted patch/config data into the runtime shape with defaults. */
export function normalizeConfig(
  input: unknown,
  env: NodeJS.ProcessEnv = process.env,
): CoworkerPluginConfig {
  const raw = record(input)
  const developmentMode = bool(raw['developmentMode'] ?? raw['development_mode'], false)
  const dshHome = envDshHome(env)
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
      ...(text(bridge['sessionId'] ?? bridge['session_id'])
        ? { sessionId: text(bridge['sessionId'] ?? bridge['session_id']) }
        : {}),
    },
    notifications: {
      toast: bool(notifications['toast'], true),
      browser: bool(notifications['browser'], false),
    },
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
      developmentMode: item.developmentMode,
      ...(item.dataDir ? { dataDir: item.dataDir } : {}),
    })),
    exposeAgents: { ...config.exposeAgents },
    proactiveBridge: { ...config.proactiveBridge },
    notifications: { ...config.notifications },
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

/**
 * Persist non-sensitive configuration through the profile config editor.
 * Credentials of the entry live in `ctx.credentials`; this only writes the
 * plugin row's config and therefore keeps tokens out of the YAML patch.
 */
export async function persistConfig(
  ctx: DshContext,
  next: Record<string, unknown>,
): Promise<PersistConfigResult> {
  const editor = serviceOf<DshConfigEditor>(ctx, 'configEditor')
  const entry = ctx.fiber?.entry
  if (!editor || entry === undefined) return { persisted: false, restartRequired: false }
  await editor.edit(entry, () => next)
  return { persisted: true, restartRequired: true }
}
