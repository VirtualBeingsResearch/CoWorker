export const WORKBENCH_ERROR_CODES = [
  'invalid_request',
  'unavailable',
  'local_unconfigured',
  'local_start_failed',
  'local_busy',
  'remote_unconfigured',
  'remote_url_invalid',
  'admin_unauthorized',
  'admin_unreachable',
  'setup_required',
  'pairing_unreachable',
  'pairing_failed',
  'model_unavailable',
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
    state: 'stopped' | 'starting' | 'running' | 'stopping' | 'failed'
    adminUrl?: string
    model?: ModelSelection
    pairing: PairState
  }
  remote?: { adminUrl: string; pairing: PairState; canPair: boolean }
  llmAvailable: boolean
}

export class WorkbenchError extends Error {
  constructor(readonly code: WorkbenchErrorCode) {
    super(code)
  }
}

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
