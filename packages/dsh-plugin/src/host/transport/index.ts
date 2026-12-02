import type { CoworkerTransport } from './types.js'
import { DirectTransport } from './direct.js'
import { RelayE2eeTransport } from './relayE2ee.js'
import { parseRelayBaseUrl } from '../config.js'

export { DirectTransport, type DirectTransportOptions } from './direct.js'
export {
  RelayE2eeTransport,
  relayEndpoint,
  type RelayEndpoint,
  type RelayTransportOptions,
} from './relayE2ee.js'
export type { CoworkerTransport } from './types.js'

export interface CreateTransportOptions {
  readonly baseUrl: string
  readonly token: string
  readonly mode?: 'direct' | 'relay' | 'local'
  readonly developmentMode?: boolean
}

/** Select Relay for an exact instance URL, direct HTTP otherwise. */
export function createTransport(options: CreateTransportOptions): CoworkerTransport {
  const relay = parseRelayBaseUrl(options.baseUrl)
  if (options.mode === 'relay' || (options.mode !== 'local' && relay !== null)) {
    return new RelayE2eeTransport({
      baseUrl: options.baseUrl,
      token: options.token,
      developmentMode: options.developmentMode,
    })
  }
  return new DirectTransport({
    baseUrl: options.baseUrl,
    token: options.token,
    developmentMode: options.developmentMode,
  })
}
