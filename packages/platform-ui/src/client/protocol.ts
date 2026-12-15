/*
 * Transport constants of the platform's HTTP and socket endpoints, plus the
 * failure protocol shared with the presentation layer.
 */
export {
  PlatformFailure,
  failureOf,
  isFailure,
  kindOf,
  type FailureKind,
} from '@coworker/ui/platform/failure'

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
