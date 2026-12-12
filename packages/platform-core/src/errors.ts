import { randomUUID } from 'node:crypto'
import { tr } from '@coworker/i18n'

/** Every `platform_error.code`, with the HTTP status it is answered with. */
export const PLATFORM_ERROR_STATUS = {
  auth_token_expired: 401,
  auth_token_family_revoked: 401,
  oauth_jti_replayed: 401,
  unauthorized: 401,
  oauth_email_unverified_merge_blocked: 403,
  permission_denied: 403,
  ssrf_target_blocked: 400,
  block_or_version_conflict: 409,
  oauth_identity_conflict: 409,
  space_host_mismatch: 409,
  space_migration_pending: 409,
  invalid_params: 400,
  space_migration_bundle_invalid: 400,
  not_found: 404,
  space_route_unknown: 404,
  payload_too_large: 413,
  rate_limited: 429,
  host_capability_unavailable: 501,
  upstream_unreachable: 502,
  internal_error: 500,
} as const

export type PlatformErrorCode = keyof typeof PLATFORM_ERROR_STATUS

export const X_REQUEST_ID = 'x-request-id'

export interface PlatformErrorBody {
  code: PlatformErrorCode
  message: string
  details?: Readonly<Record<string, unknown>>
}

/** The one failure shape of every `/platform/v1/*` response. */
export interface PlatformErrorEnvelope {
  error: PlatformErrorBody
}

export class PlatformError extends Error {
  readonly code: PlatformErrorCode
  /** Shaped like `{ [parameter]: reason }` so a client can point at the field that failed. */
  readonly details: Readonly<Record<string, unknown>> | undefined

  constructor(
    code: PlatformErrorCode,
    options: {
      message?: string
      params?: Record<string, unknown>
      details?: Record<string, unknown>
      cause?: unknown
    } = {},
  ) {
    // A refusal names the missing capability in its details; its message says so too.
    const missing = code === 'permission_denied' ? options.details?.['action'] : undefined
    super(
      options.message ??
        tr(`platform.error.${code}`, {
          ...(typeof missing === 'string' ? { action: missing } : {}),
          ...options.params,
        }),
      { cause: options.cause },
    )
    this.name = 'PlatformError'
    this.code = code
    this.details = options.details
  }

  get status(): number {
    return PLATFORM_ERROR_STATUS[this.code]
  }

  /** A refusal that names the missing action and nothing about the object. */
  static denied(action: string): PlatformError {
    return new PlatformError('permission_denied', { params: { action }, details: { action } })
  }

  static invalid(parameter: string, reason: string): PlatformError {
    return new PlatformError('invalid_params', { details: { [parameter]: reason } })
  }
}

/** A rejection that names a parameter, for request validation. */
export function isPlatformError(value: unknown): value is PlatformError {
  return value instanceof PlatformError
}

/**
 * Folds any thrown value into the platform error envelope. A failure the platform
 * did not raise itself is reported without its text: driver errors and stack
 * traces carry internals a remote caller must not read.
 */
export function errorEnvelope(error: unknown): PlatformErrorEnvelope {
  if (isPlatformError(error)) {
    return {
      error: {
        code: error.code,
        message: error.message,
        ...(error.details ? { details: error.details } : {}),
      },
    }
  }
  return { error: { code: 'internal_error', message: tr('platform.error.internal_error') } }
}

/** The HTTP status an error envelope is sent with. */
export function errorStatus(error: unknown): number {
  return isPlatformError(error) ? error.status : PLATFORM_ERROR_STATUS.internal_error
}

export function newRequestId(): string {
  return randomUUID()
}
