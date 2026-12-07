import {
  record,
  reviewedOperations,
  WORKBENCH_ERROR_CODES,
  WorkbenchError,
  type ModelSelection,
  type PairState,
  type WorkbenchInstanceStatus,
  type WorkbenchModelOptions,
  type WorkbenchStatus,
} from '../../host/workbench/contracts.js'

type Call = (method: string, payload: unknown, signal: AbortSignal) => Promise<unknown>
const states = ['stopped', 'starting', 'running', 'stopping', 'failed'] as const

function pairing(value: unknown): value is PairState {
  return (
    value === 'idle' || value === 'paired' || WORKBENCH_ERROR_CODES.some((code) => code === value)
  )
}

function model(value: unknown): value is ModelSelection {
  return record(value) && typeof value.provider === 'string' && typeof value.model === 'string'
}

function adminLink(value: unknown, local: boolean): value is string {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return (
      url.pathname === '/admin' &&
      !url.search &&
      !url.hash &&
      !url.username &&
      !url.password &&
      (local ? url.protocol === 'http:' && url.hostname === '127.0.0.1' : url.protocol === 'https:')
    )
  } catch {
    return false
  }
}

function commandBridge(value: unknown) {
  return (
    record(value) &&
    typeof value.active === 'boolean' &&
    Array.isArray(value.reviews) &&
    value.reviews.length <= 8 &&
    value.reviews.every(
      (review: unknown) =>
        record(review) &&
        typeof review.id === 'string' &&
        reviewedOperations.some((operation) => operation === review.operation) &&
        typeof review.ownerAccepted === 'boolean' &&
        typeof review.peerAccepted === 'boolean' &&
        typeof review.expiresAt === 'number' &&
        Number.isSafeInteger(review.expiresAt) &&
        review.expiresAt > 0 &&
        review.expiresAt <= 8.64e15 &&
        (review.sessionId === undefined || typeof review.sessionId === 'string') &&
        (review.prompt === undefined ||
          (typeof review.prompt === 'string' && review.prompt.length <= 8000)) &&
        (review.messages === undefined ||
          (Array.isArray(review.messages) &&
            review.messages.length <= 12 &&
            review.messages.every(
              (message: unknown) =>
                record(message) &&
                (message.role === 'user' || message.role === 'assistant') &&
                typeof message.text === 'string' &&
                message.text.length <= 2000,
            ))),
    )
  )
}

const entrySources = ['manual', 'environment', 'bundled', 'workspace', 'installed'] as const

export type LocalStatus = WorkbenchStatus['local'] & {
  entrySource?: (typeof entrySources)[number]
  resolvedEntryPoint?: string
}

function localStatus(value: unknown): value is LocalStatus {
  return (
    record(value) &&
    typeof value.configured === 'boolean' &&
    states.some((state) => state === value.state) &&
    (value.failure === undefined || WORKBENCH_ERROR_CODES.some((code) => code === value.failure)) &&
    pairing(value.pairing) &&
    (value.model === undefined || model(value.model)) &&
    (value.adminUrl === undefined || adminLink(value.adminUrl, true)) &&
    (value.commandBridge === undefined || commandBridge(value.commandBridge)) &&
    (value.entrySource === undefined ||
      entrySources.some((source) => source === value.entrySource)) &&
    (value.resolvedEntryPoint === undefined || typeof value.resolvedEntryPoint === 'string')
  )
}

function remoteStatus(value: unknown): value is NonNullable<WorkbenchStatus['remote']> {
  return (
    record(value) &&
    adminLink(value.adminUrl, false) &&
    typeof value.canPair === 'boolean' &&
    (value.nodeId === undefined ||
      (typeof value.nodeId === 'string' && /^im_[A-Za-z0-9_-]{12}$/.test(value.nodeId))) &&
    (value.savedPeer === undefined || (value.savedPeer === true && value.nodeId !== undefined)) &&
    pairing(value.pairing)
  )
}

function instanceStatus(value: unknown): value is WorkbenchInstanceStatus {
  if (
    !record(value) ||
    typeof value.id !== 'string' ||
    typeof value.name !== 'string' ||
    !value.name.trim() ||
    value.name.length > 80
  )
    return false
  if (
    value.id !== 'local-default' &&
    value.id !== 'remote-default' &&
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.id)
  )
    return false
  if (value.kind === 'local') {
    return (
      value.id !== 'remote-default' &&
      localStatus(value.local) &&
      value.remote === undefined &&
      value.bindingUnavailable === undefined &&
      (value.entryPoint === undefined || typeof value.entryPoint === 'string')
    )
  }
  return (
    value.kind === 'remote' &&
    value.id !== 'local-default' &&
    value.local === undefined &&
    value.entryPoint === undefined &&
    (value.bindingUnavailable === true
      ? value.remote === undefined
      : value.bindingUnavailable === undefined &&
        (value.remote === undefined || remoteStatus(value.remote)))
  )
}

function status(value: unknown): value is WorkbenchStatus {
  if (
    !record(value) ||
    !localStatus(value.local) ||
    typeof value.llmAvailable !== 'boolean' ||
    (value.remote !== undefined && !remoteStatus(value.remote))
  )
    return false
  if (value.instances === undefined) return value.createdInstanceId === undefined
  if (!Array.isArray(value.instances)) return false
  const ids = new Set<string>()
  for (const instance of value.instances as unknown[]) {
    if (!instanceStatus(instance) || ids.has(instance.id)) return false
    ids.add(instance.id)
  }
  return (
    value.createdInstanceId === undefined ||
    (typeof value.createdInstanceId === 'string' && ids.has(value.createdInstanceId))
  )
}

function options(value: unknown): value is WorkbenchModelOptions {
  const isCatalog = (list: unknown) =>
    Array.isArray(list) &&
    list.every(
      (item: unknown) =>
        record(item) && typeof item.id === 'string' && typeof item.name === 'string',
    )
  return record(value) && isCatalog(value.providers) && isCatalog(value.models)
}

export type RemoteCredentialDraft = {
  origin: string | undefined
  nodeId: string | undefined
  token: string
}

export function reconcileRemoteCredential(
  draft: RemoteCredentialDraft | undefined,
  binding: { unavailable: boolean; origin: string | undefined; nodeId: string | undefined },
): RemoteCredentialDraft | undefined {
  if (binding.unavailable) return draft
  return draft?.origin === binding.origin && draft?.nodeId === binding.nodeId ? draft : undefined
}

type InstanceSettingsDraft = { name?: string; entryPoint?: string }

export function instanceSettingsPatch(
  stored: { name: string; entryPoint?: string },
  draft: InstanceSettingsDraft,
): { name?: string; entryPoint?: string | null } {
  const name = draft.name?.trim()
  const entryPoint = draft.entryPoint?.trim()
  return {
    ...(name !== undefined && name !== stored.name ? { name } : {}),
    ...(stored.entryPoint !== undefined &&
    entryPoint !== undefined &&
    entryPoint !== stored.entryPoint
      ? { entryPoint: entryPoint || null }
      : {}),
  }
}

export function createWorkbenchApi(call: Call) {
  const action = async (
    method: string,
    payload: unknown,
    signal: AbortSignal,
  ): Promise<WorkbenchStatus> => {
    const response = await call(`workbench.${method}`, payload, signal)
    if (!status(response)) throw new WorkbenchError('unavailable')
    return response
  }
  const targeted = (payload: object, instanceId?: string) =>
    instanceId === undefined ? payload : { ...payload, instanceId }
  return {
    status: (signal: AbortSignal) => action('status', {}, signal),
    async reviewCount(signal: AbortSignal): Promise<number> {
      const count = await call('workbench.reviewCount', {}, signal)
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0)
        throw new WorkbenchError('unavailable')
      return count
    },
    addInstance: (payload: { kind: 'local' | 'remote'; name: string }, signal: AbortSignal) =>
      action('addInstance', payload, signal),
    updateInstance: (
      instanceId: string,
      change: { name?: string; entryPoint?: string | null },
      signal: AbortSignal,
    ) => action('updateInstance', { ...change, instanceId }, signal),
    removeInstance: (instanceId: string, signal: AbortSignal) =>
      action('removeInstance', { instanceId }, signal),
    async localAdminToken(adminUrl: string, signal: AbortSignal, instanceId?: string) {
      const token = await call(
        'workbench.localAdminToken',
        targeted({ adminUrl }, instanceId),
        signal,
      )
      if (typeof token !== 'string' || token.length < 16 || token.length > 4096)
        throw new WorkbenchError('unavailable')
      return token
    },
    start: (
      payload: { adminToken?: string; model?: ModelSelection; background?: boolean },
      signal: AbortSignal,
      instanceId?: string,
    ) => action('start', targeted(payload, instanceId), signal),
    stop: (signal: AbortSignal, instanceId?: string) =>
      action('stop', targeted({}, instanceId), signal),
    enableCommands: (signal: AbortSignal, instanceId?: string) =>
      action('enableCommands', targeted({}, instanceId), signal),
    disableCommands: (signal: AbortSignal, instanceId?: string) =>
      action('disableCommands', targeted({}, instanceId), signal),
    reviewCommand: (
      id: string,
      decision: 'accept' | 'decline',
      signal: AbortSignal,
      instanceId?: string,
    ) => action('reviewCommand', targeted({ id, decision }, instanceId), signal),
    saveRemote: (
      payload: { url: string; adminToken: string },
      signal: AbortSignal,
      instanceId?: string,
    ) => action('saveRemote', targeted(payload, instanceId), signal),
    removeRemote: (
      signal: AbortSignal,
      instanceId?: string,
      expected?: { origin: string; nodeId: string | null },
    ) => action('removeRemote', targeted(expected ? { expected } : {}, instanceId), signal),
    pair: (target: 'local' | 'remote', signal: AbortSignal, instanceId?: string) =>
      action('pair', targeted({ target }, instanceId), signal),
    async models(provider: string, signal: AbortSignal): Promise<WorkbenchModelOptions> {
      const response = await call('workbench.models', provider ? { provider } : {}, signal)
      if (!options(response)) throw new WorkbenchError('model_unavailable')
      return response
    },
  }
}
