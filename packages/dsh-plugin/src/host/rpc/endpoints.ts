import type { CoworkerPluginConfig } from '../config.js'
import { configForRpc, normalizeConfig, validateCoworkerEntry } from '../config.js'
import type { DshContext, RpcHandler, RpcResult } from '../dsh/types.js'
import type { ConnectionPool } from '../bridge/connectionPool.js'
import type { CoworkerAgentOrchestrator } from '../bridge/agentOrchestrator.js'
import { TransportError } from '../transport/types.js'

export interface RpcDependencies {
  readonly ctx: DshContext
  /** Read through a getter so a hot save is visible to later RPC calls. */
  readonly getConfig: () => CoworkerPluginConfig
  readonly pool: ConnectionPool
  readonly orchestrator: CoworkerAgentOrchestrator
  /** Human IM is served only by the independent local human node. */
  readonly imRpc?: (endpoint: string, payload: Record<string, unknown>) => Promise<unknown>
  readonly tokenConfigured: (id: string) => boolean
  readonly adminTokenConfigured: (id: string) => boolean
  readonly saveConfig: (
    next: Record<string, unknown>,
  ) => Promise<{ persisted: boolean; restartRequired: boolean }>
  readonly saveToken: (id: string, token: string, kind: 'communication' | 'admin') => Promise<void>
  /** Re-read credential records before answering a request (plugin restart safety). */
  readonly refreshSecrets?: () => Promise<void>
  readonly logger?: {
    info(...args: unknown[]): void
    warn(...args: unknown[]): void
    error(...args: unknown[]): void
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function fail(code: string, message: string, details: object = {}): RpcResult {
  return { ok: false, error: { code, message, details } }
}

function ok<T>(value: T): RpcResult<T> {
  return { ok: true, value }
}

function connectionFor(payload: Record<string, unknown>): string {
  const id = str(payload['coworkerId'] ?? payload['coworker_id'] ?? payload['id']).trim()
  if (!id) throw new Error('coworkerId is required')
  return id
}

function coworkerListFrom(input: unknown): unknown[] {
  if (!Array.isArray(input)) return []
  return input
}

/** Never persist credential fields in the profile patch. */
function withoutSecrets(coworkers: unknown[]): Array<Record<string, unknown>> {
  return coworkers.map((candidate) => {
    const copy = { ...record(candidate) }
    delete copy['token']
    delete copy['adminToken']
    delete copy['admin_token']
    return copy
  })
}

/** Explain which entry would be dropped and why, for a visible UI error. */
function invalidCoworkerDetails(
  coworkers: readonly unknown[],
  developmentMode: boolean,
): Array<{ id: string; reason: string }> {
  const issues: Array<{ id: string; reason: string }> = []
  coworkers.forEach((candidate, index) => {
    const issue = validateCoworkerEntry(candidate, index, developmentMode)
    if (issue) issues.push(issue)
  })
  return issues
}

/** Drop credentials that belonged to teammates removed by this save. */
async function clearRemovedTokens(
  deps: RpcDependencies,
  previous: CoworkerPluginConfig,
  nextIds: ReadonlySet<string>,
): Promise<void> {
  for (const coworker of previous.coworkers) {
    if (nextIds.has(coworker.id)) continue
    await deps.saveToken(coworker.id, '', 'communication')
    await deps.saveToken(coworker.id, '', 'admin')
  }
}

function configInvalid(rawCoworkers: readonly unknown[], developmentMode: boolean): RpcResult {
  const invalid = invalidCoworkerDetails(rawCoworkers, developmentMode)
  const detail = invalid.map((issue) => `${issue.id}: ${issue.reason}`).join('; ')
  return fail(
    'coworker/config_invalid',
    detail
      ? `teammate address is invalid (${detail}); use HTTPS, a LAN/loopback address, or enable "allow plaintext HTTP" for this teammate`
      : 'one or more teammate entries are invalid or duplicated (check id and connection mode)',
    { invalid },
  )
}

async function baseline(deps: RpcDependencies): Promise<Record<string, unknown>> {
  const coworkers = deps.pool.list()
  const [capabilities, models] = await Promise.all([
    deps.orchestrator.capabilities().catch(() => ({ presets: [], subagents: [] })),
    deps.pool.listDshModels().catch(() => ({ defaultModel: null, providers: [] })),
  ])
  return {
    config: configForRpc(deps.getConfig()),
    coworkers: coworkers.map((coworker) => ({
      ...coworker,
      tokenConfigured: deps.tokenConfigured(coworker.id),
      adminTokenConfigured: deps.adminTokenConfigured(coworker.id),
    })),
    capabilities,
    models,
    generatedAt: new Date().toISOString(),
  }
}

/** Complete Client ↔ Host RPC surface mounted at `/coworker`. */
export function createRpcHandler(deps: RpcDependencies): RpcHandler {
  return async (endpoint, payloadValue, signal): Promise<RpcResult> => {
    const payload = record(payloadValue)
    try {
      if (endpoint.startsWith('im.') && deps.imRpc) return ok(await deps.imRpc(endpoint, payload))
      await deps.refreshSecrets?.()
      switch (endpoint) {
        case 'workbench.baseline':
          return ok(await baseline(deps))
        case 'workbench.coworkers.list':
          return ok({
            coworkers: deps.pool.list().map((coworker) => ({
              ...coworker,
              tokenConfigured: deps.tokenConfigured(coworker.id),
              adminTokenConfigured: deps.adminTokenConfigured(coworker.id),
            })),
          })
        case 'workbench.coworkers.status': {
          const id = connectionFor(payload)
          return ok(deps.pool.statusOf(id))
        }
        case 'workbench.coworkers.credentials': {
          const id = connectionFor(payload)
          const credentials = deps.pool.credentialsFor(id)
          if (!credentials) {
            return fail('coworker/not_found', `unknown coworker ${id}`, { coworkerId: id })
          }
          return ok(credentials)
        }
        case 'workbench.coworkers.connect': {
          const id = connectionFor(payload)
          return ok(await deps.pool.connect(id))
        }
        case 'workbench.coworkers.reconnect': {
          const id = connectionFor(payload)
          return ok(await deps.pool.reconnect(id))
        }
        case 'workbench.coworkers.disconnect': {
          const id = connectionFor(payload)
          return ok(await deps.pool.stop(id))
        }
        case 'workbench.coworkers.diagnose': {
          const id = connectionFor(payload)
          return ok({
            transport: await deps.pool.diagnose(id),
            local: deps.pool.localDiagnose(id),
            status: deps.pool.statusOf(id),
          })
        }
        case 'workbench.coworkers.upsert': {
          const rawCoworkers = coworkerListFrom(payload['coworkers'])
          const current = configForRpc(deps.getConfig())
          const next = {
            ...current,
            coworkers: withoutSecrets(rawCoworkers),
          }
          const normalized = normalizeConfig(next)
          if (normalized.coworkers.length !== rawCoworkers.length) {
            return configInvalid(rawCoworkers, normalized.developmentMode)
          }
          const previousConfig = deps.getConfig()
          for (const item of normalized.coworkers) {
            const source = rawCoworkers.find(
              (candidate) => str(record(candidate)['id']) === item.id,
            )
            const token = str(record(source)['token'])
            if (token) await deps.saveToken(item.id, token, 'communication')
            const adminToken = str(record(source)['adminToken'] ?? record(source)['admin_token'])
            if (adminToken) await deps.saveToken(item.id, adminToken, 'admin')
          }
          const result = await deps.saveConfig(next)
          await clearRemovedTokens(
            deps,
            previousConfig,
            new Set(normalized.coworkers.map((coworker) => coworker.id)),
          ).catch((error: unknown) => {
            deps.logger?.warn(`could not clear removed teammate tokens: ${String(error)}`)
          })
          return ok({ ...result, config: configForRpc(deps.getConfig()) })
        }
        case 'workbench.coworkers.remove': {
          const id = connectionFor(payload)
          await deps.pool.stop(id).catch(() => undefined)
          const current = configForRpc(deps.getConfig())
          const next = {
            ...current,
            coworkers: deps
              .getConfig()
              .coworkers.filter((coworker) => coworker.id !== id)
              .map((coworker) => ({
                ...coworker,
                exposedActors: [...coworker.exposedActors],
              })),
          }
          const result = await deps.saveConfig(next)
          await deps.saveToken(id, '', 'communication').catch((error: unknown) => {
            deps.logger?.warn(`could not clear teammate token: ${String(error)}`)
          })
          await deps.saveToken(id, '', 'admin').catch((error: unknown) => {
            deps.logger?.warn(`could not clear teammate admin token: ${String(error)}`)
          })
          return ok(result)
        }
        case 'workbench.local.start': {
          const id = connectionFor(payload)
          return ok(await deps.pool.startLocal(id))
        }
        case 'workbench.local.stop': {
          const id = connectionFor(payload)
          return ok(await deps.pool.stopLocal(id))
        }
        case 'workbench.local.diagnose': {
          const id = connectionFor(payload)
          return ok(deps.pool.localDiagnose(id))
        }
        case 'workbench.local.admin': {
          const id = connectionFor(payload)
          const admin = deps.pool.localAdmin(id)
          if (!admin) {
            return fail(
              'coworker/local_not_running',
              'the local teammate is not running yet; start it first',
            )
          }
          return ok(admin)
        }
        case 'workbench.models.list':
          return ok(await deps.pool.listDshModels())
        case 'workbench.attention.snapshot': {
          const id = connectionFor(payload)
          return ok(await deps.pool.attention(id))
        }
        case 'workbench.attention.setLock': {
          const id = connectionFor(payload)
          const ownerId = str(payload['ownerId'] ?? payload['owner_id'], 'main')
          const channelKey = str(payload['channelKey'] ?? payload['channel_key'])
          if (!channelKey) return fail('coworker/channel_required', 'channelKey is required')
          const mode = str(payload['mode'])
          const result = await deps.pool.adminAttention(id, ownerId, 'lock', {
            channel_key: channelKey,
            ...(mode ? { mode } : {}),
            ...(str(payload['reason']) ? { reason: str(payload['reason']) } : {}),
          })
          return ok(result)
        }
        case 'workbench.attention.setPolicy': {
          const id = connectionFor(payload)
          const ownerId = str(payload['ownerId'] ?? payload['owner_id'], 'main')
          const patch = record(payload['patch'])
          if (Object.keys(patch).length === 0) {
            return fail('coworker/policy_required', 'patch is required')
          }
          return ok(await deps.pool.adminAttention(id, ownerId, 'policy', patch))
        }
        case 'workbench.attention.rollback': {
          const id = connectionFor(payload)
          const ownerId = str(payload['ownerId'] ?? payload['owner_id'], 'main')
          const version = Number(payload['version'])
          if (!Number.isInteger(version) || version < 1) {
            return fail('coworker/version_required', 'version must be a positive integer')
          }
          return ok(await deps.pool.adminAttention(id, ownerId, 'rollback', { version }))
        }
        case 'workbench.agents.presets':
          return ok(await deps.orchestrator.capabilities())
        case 'workbench.agents.conversations': {
          const limit = Number(payload['limit'] ?? 50)
          return ok({
            conversations: await deps.orchestrator.listConversations(
              Number.isFinite(limit) ? limit : 50,
            ),
          })
        }
        case 'workbench.agents.config': {
          const config = deps.getConfig()
          return ok({
            exposeAgents: config.exposeAgents,
            coworkers: config.coworkers.map((coworker) => ({
              id: coworker.id,
              permissionsMode: coworker.permissionsMode,
              approvalsReviewer: coworker.approvalsReviewer,
              exposedActors: coworker.exposedActors,
              agentPreset: coworker.agentPreset,
            })),
          })
        }
        case 'workbench.agents.saveConfig': {
          const current = configForRpc(deps.getConfig())
          const exposeAgents = record(payload['exposeAgents'])
          const merged = {
            ...current,
            exposeAgents: { ...record(current['exposeAgents']), ...exposeAgents },
          }
          const result = await deps.saveConfig(merged)
          return ok(result)
        }
        case 'workbench.profile.setUserName': {
          const current = configForRpc(deps.getConfig())
          const previous = record(current['userProfile'])
          const nextName =
            payload['name'] === undefined
              ? str(previous['name']).trim()
              : str(payload['name']).trim()
          const nextPrompted =
            payload['prompted'] === undefined ? true : payload['prompted'] === true
          const nextChecklistDismissed =
            payload['checklistDismissed'] === undefined &&
            payload['checklist_dismissed'] === undefined
              ? previous['checklistDismissed'] === true
              : payload['checklistDismissed'] === true || payload['checklist_dismissed'] === true
          const userProfile = {
            name: nextName,
            prompted: nextPrompted,
            ...(nextChecklistDismissed ? { checklistDismissed: true } : {}),
          }
          await deps.saveConfig({ ...current, userProfile })
          return ok({ userProfile })
        }
        case 'workbench.settings.get':
          return ok({
            config: configForRpc(deps.getConfig()),
            capabilities: await deps.orchestrator.capabilities().catch(() => ({
              presets: [],
              subagents: [],
            })),
            models: await deps.pool
              .listDshModels()
              .catch(() => ({ defaultModel: null, providers: [] })),
            coworkers: deps.pool.list().map((coworker) => ({
              ...coworker,
              tokenConfigured: deps.tokenConfigured(coworker.id),
              adminTokenConfigured: deps.adminTokenConfigured(coworker.id),
            })),
          })
        case 'workbench.settings.save': {
          const previousConfig = deps.getConfig()
          const current = configForRpc(previousConfig)
          const incoming = record(payload['config'])
          const incomingCoworkers = coworkerListFrom(incoming['coworkers'])
          const merged = {
            ...current,
            ...incoming,
            coworkers:
              incoming['coworkers'] !== undefined
                ? withoutSecrets(incomingCoworkers)
                : current['coworkers'],
          }
          const normalized = normalizeConfig(merged)
          const requestedCoworkers = Array.isArray(merged['coworkers'])
            ? merged['coworkers'].length
            : 0
          if (requestedCoworkers !== normalized.coworkers.length) {
            return configInvalid(incomingCoworkers, normalized.developmentMode)
          }
          // Credentials first: the hot apply below reads the secret record when
          // it reconnects changed teammates.
          for (const raw of incomingCoworkers) {
            const item = record(raw)
            const id = str(item['id'])
            if (!id) continue
            if (typeof item['token'] === 'string') {
              await deps.saveToken(id, str(item['token']), 'communication')
            }
            if (typeof item['adminToken'] === 'string' || typeof item['admin_token'] === 'string') {
              await deps.saveToken(id, str(item['adminToken'] ?? item['admin_token']), 'admin')
            }
          }
          const result = await deps.saveConfig(merged)
          // Only after a successful persist/apply; a failed save keeps tokens.
          await clearRemovedTokens(
            deps,
            previousConfig,
            new Set(normalized.coworkers.map((coworker) => coworker.id)),
          ).catch((error: unknown) => {
            deps.logger?.warn(`could not clear removed teammate tokens: ${String(error)}`)
          })
          return ok({ ...result, config: configForRpc(deps.getConfig()) })
        }
        case 'workbench.settings.setToken': {
          const id = connectionFor(payload)
          const kind = str(payload['kind'], 'communication') === 'admin' ? 'admin' : 'communication'
          await deps.saveToken(id, str(payload['token']), kind)
          return ok({ saved: true })
        }
        default:
          return fail('coworker/unknown_endpoint', `unknown endpoint ${endpoint}`, { endpoint })
      }
    } catch (error) {
      const message =
        signal.aborted && (error as Error)?.name === 'AbortError'
          ? 'request aborted'
          : error instanceof Error
            ? error.message
            : String(error)
      deps.logger?.warn(`RPC ${endpoint} failed: ${message}`)
      const transportCode = error instanceof TransportError ? error.code : ''
      return fail(
        transportCode ? `coworker/${transportCode}` : 'coworker/rpc_failed',
        message,
        transportCode === 'unsupported' ? { unsupported: true } : {},
      )
    }
  }
}
