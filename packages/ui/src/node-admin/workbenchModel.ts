export const reviewedOperations = [
  'start_local_agent',
  'resume_local_agent',
  'cancel_local_agent',
  'read_conversation',
] as const

export type ReviewedOperation = (typeof reviewedOperations)[number]
export interface CommandReview {
  id: string
  operation: ReviewedOperation
  sessionId?: string
  prompt?: string
  messages?: { role: 'user' | 'assistant'; text: string }[]
  ownerAccepted: boolean
  peerAccepted: boolean
  expiresAt: number
}

export const WORKBENCH_ERROR_CODES = [
  'invalid_request',
  'unavailable',
  'local_unconfigured',
  'local_start_failed',
  'local_busy',
  'remote_unconfigured',
  'remote_url_invalid',
  'remote_identity_changed',
  'remote_binding_changed',
  'admin_unauthorized',
  'admin_unreachable',
  'setup_required',
  'pairing_unreachable',
  'pairing_failed',
  'model_unavailable',
  'command_bridge_unavailable',
  'command_request_expired',
] as const

export type WorkbenchErrorCode = (typeof WORKBENCH_ERROR_CODES)[number]
export type PairState = 'idle' | 'paired' | WorkbenchErrorCode

export interface ModelSelection {
  provider: string
  model: string
}
export interface WorkbenchModelOptions {
  providers: { id: string; name: string }[]
  models: { id: string; name: string }[]
}

export interface WorkbenchStatus {
  local: {
    configured: boolean
    entrySource?: 'manual' | 'environment' | 'bundled' | 'workspace' | 'installed'
    resolvedEntryPoint?: string
    failure?: WorkbenchErrorCode
    state: 'stopped' | 'starting' | 'running' | 'stopping' | 'failed'
    adminUrl?: string
    model?: ModelSelection
    pairing: PairState
    commandBridge?: { active: boolean; reviews: CommandReview[] }
  }
  remote?: {
    adminUrl: string
    pairing: PairState
    canPair: boolean
    nodeId?: string
    /** The local IM roster contains the pinned identity. */
    savedPeer?: true
  }
  llmAvailable: boolean
  instances?: WorkbenchInstanceStatus[]
  /** Present only on a successful addInstance response. */
  createdInstanceId?: string
}

export type WorkbenchInstanceStatus = {
  id: string
  name: string
} & (
  | { kind: 'local'; entryPoint?: string; local: WorkbenchStatus['local'] }
  | { kind: 'remote'; remote?: NonNullable<WorkbenchStatus['remote']>; bindingUnavailable?: true }
)

export class WorkbenchError extends Error {
  constructor(readonly code: WorkbenchErrorCode) {
    super(code)
  }
}

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export type LocalStatus = WorkbenchStatus['local'] & {
  entrySource?: 'manual' | 'environment' | 'bundled' | 'workspace' | 'installed'
  resolvedEntryPoint?: string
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

export interface WorkbenchAdminApi {
  status(signal: AbortSignal): Promise<WorkbenchStatus>
  reviewCount(signal: AbortSignal): Promise<number>
  addInstance(
    payload: { kind: 'local' | 'remote'; name: string },
    signal: AbortSignal,
  ): Promise<WorkbenchStatus>
  updateInstance(
    instanceId: string,
    change: { name?: string; entryPoint?: string | null },
    signal: AbortSignal,
  ): Promise<WorkbenchStatus>
  removeInstance(instanceId: string, signal: AbortSignal): Promise<WorkbenchStatus>
  localAdminToken(adminUrl: string, signal: AbortSignal, instanceId?: string): Promise<string>
  start(
    payload: { adminToken?: string; model?: ModelSelection; background?: boolean },
    signal: AbortSignal,
    instanceId?: string,
  ): Promise<WorkbenchStatus>
  stop(signal: AbortSignal, instanceId?: string): Promise<WorkbenchStatus>
  enableCommands(signal: AbortSignal, instanceId?: string): Promise<WorkbenchStatus>
  disableCommands(signal: AbortSignal, instanceId?: string): Promise<WorkbenchStatus>
  reviewCommand(
    id: string,
    decision: 'accept' | 'decline',
    signal: AbortSignal,
    instanceId?: string,
  ): Promise<WorkbenchStatus>
  saveRemote(
    payload: { url: string; adminToken: string },
    signal: AbortSignal,
    instanceId?: string,
  ): Promise<WorkbenchStatus>
  removeRemote(
    signal: AbortSignal,
    instanceId?: string,
    expected?: { origin: string; nodeId: string | null },
  ): Promise<WorkbenchStatus>
  pair(
    target: 'local' | 'remote',
    signal: AbortSignal,
    instanceId?: string,
  ): Promise<WorkbenchStatus>
  models(provider: string, signal: AbortSignal): Promise<WorkbenchModelOptions>
}

export type StatusReaderFactory = (
  signal: AbortSignal,
  read: (signal: AbortSignal) => Promise<WorkbenchStatus>,
  publish: (status: WorkbenchStatus) => void,
  reportError: (error: unknown) => void,
) => (fresh?: boolean) => Promise<void>
