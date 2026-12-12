/*
 * The addresses of the platform on whatever host answers it, and the ways of
 * telling one kind of failure from another. They are written here, and not
 * imported from the host's own modules, because those run on Node and this
 * runs in a page; a test holds the two to be the same.
 */

/** The API, under `/platform` on every host. */
export const API = '/platform/v1'
/** Where the built-in provider of a server answers. */
export const OAUTH = '/oauth'
/** The two channels. */
export const EVENTS_PATH = '/ws/events'
export const COLLAB_PATH = '/ws/collab'
/** The subprotocol a desktop host's channels are offered, beside the one carrying the token. */
export const PLATFORM_PROTOCOL = 'coworker-platform'
/** The subprotocol that carries a session token on a desktop host. */
export const bearerProtocol = (token: string): string => `bearer.${token}`

/** The resource a token of a server is issued for. */
export const resourceOf = (origin: string): string => `${origin}${API}`

/** What a failure is, as far as a page shows it. */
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

/** A refusal, as the host said it: `{ error: { code, message, details? } }`. */
export class PlatformFailure extends Error {
  readonly kind: FailureKind

  constructor(
    /** The status it was answered with; `0` when nothing answered. */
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

/** What a failure means to the person reading it. */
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

/** Anything that went wrong, as a failure is read: one that was already one, or a page's own reading of anything else. */
export const failureOf = (error: unknown): PlatformFailure =>
  isFailure(error)
    ? error
    : new PlatformFailure(0, 'not_read', error instanceof Error ? error.message : String(error))
