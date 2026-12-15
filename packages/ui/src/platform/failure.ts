/** A failure as far as the interface shows it, independent of the transport that produced it. */
export type FailureKind =
  | 'offline'
  | 'auth'
  | 'forbidden'
  | 'missing'
  | 'moving'
  | 'gone'
  | 'conflict'
  | 'invalid'
  | 'refused'
  | 'network'

export class PlatformFailure extends Error {
  readonly kind: FailureKind

  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
    readonly requestId: string | null = null,
  ) {
    super(message)
    this.name = 'PlatformFailure'
    this.kind = kindOf(status, code)
  }
}

export function kindOf(status: number, code: string): FailureKind {
  if (status === 0) return 'offline'
  if (status === 401) return 'auth'
  if (status === 403) return 'forbidden'
  if (status === 404) return 'missing'
  if (code === 'space_migration_pending') return 'moving'
  if (code === 'space_host_mismatch') return 'gone'
  if (status === 409 || status === 412 || status === 428) return 'conflict'
  if (status === 400 || status === 413 || status === 422) return 'invalid'
  return 'refused'
}

export const isFailure = (error: unknown): error is PlatformFailure =>
  error instanceof PlatformFailure

export const failureOf = (error: unknown): PlatformFailure =>
  isFailure(error)
    ? error
    : new PlatformFailure(0, 'not_read', error instanceof Error ? error.message : String(error))
