import { isRelaySafeToken } from '@coworker/im-runtime/relay/crypto'
import type { HumanCredentials } from './im/identity.js'
import type { PeerDeliveryErrorCode } from './im/store.js'
import { frameErrorCode, frameOutcome, framePairStatus, type SendOutcome } from './im/transport.js'
import { parseRelayEndpoint, relayImPost } from './relay.js'

type Credential = Awaited<ReturnType<HumanCredentials['modifyRecord']>>

export interface RelayCredentials extends HumanCredentials {
  readRecord(key: string): Promise<Credential>
  deleteRecord(key: string): Promise<void>
}

export class RelaySettingsError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

export class RelaySettings {
  constructor(
    private readonly credentials: RelayCredentials,
    private readonly profileId: string,
  ) {}

  private key(nodeId: string) {
    if (!/^im_[A-Za-z0-9_-]{12}$/.test(nodeId)) throw new RelaySettingsError('unknown_peer')
    return `coworker-im/relay-${this.profileId}-${nodeId}`
  }

  private async read(nodeId: string) {
    const record = await this.credentials.readRecord(this.key(nodeId))
    if (record === undefined) return undefined
    if (record.kind !== 'grant' || !record.payload || typeof record.payload !== 'object')
      throw new Error('relay_record_invalid')
    const { url, token } = record.payload as { url?: unknown; token?: unknown }
    if (typeof url !== 'string' || typeof token !== 'string' || !isRelaySafeToken(token))
      throw new Error('relay_record_invalid')
    return { endpoint: parseRelayEndpoint(url), token }
  }

  async status(nodeId: string) {
    return { url: (await this.read(nodeId))?.endpoint.publicUrl ?? null }
  }

  async save(nodeId: string, url: unknown, token: unknown) {
    const key = this.key(nodeId)
    if (typeof token !== 'string' || !isRelaySafeToken(token))
      throw new RelaySettingsError('invalid_relay_token')
    let canonical: string
    try {
      if (typeof url !== 'string' || url.length > 1024) throw new Error('invalid_relay_url')
      canonical = parseRelayEndpoint(url).publicUrl
    } catch {
      throw new RelaySettingsError('invalid_relay_url')
    }
    await this.credentials.modifyRecord(key, async () => ({
      kind: 'grant',
      payload: { url: canonical, token },
    }))
    return { url: canonical }
  }

  async remove(nodeId: string) {
    await this.credentials.deleteRecord(this.key(nodeId))
    return { url: null }
  }

  /** Delete one peer's relay grant if any record exists (valid or corrupt), reporting whether one was removed. */
  async removeIfPresent(nodeId: string): Promise<boolean> {
    const key = this.key(nodeId)
    const existed = (await this.credentials.readRecord(key)) !== undefined
    if (!existed) return false
    await this.credentials.deleteRecord(key)
    return true
  }

  post = async (
    nodeId: string,
    body: Buffer,
    headers: Record<string, string>,
    signal: AbortSignal,
    fallback: () => Promise<SendOutcome>,
    onError?: (code: PeerDeliveryErrorCode) => void,
    onPairStatus?: (status: 'paired' | 'pending' | undefined) => void,
  ): Promise<SendOutcome> => {
    try {
      const record = await this.read(nodeId)
      if (!record) return await fallback()
      const response = await relayImPost(record.endpoint, record.token, body, headers, signal)
      const code = frameErrorCode(response.status, response.bytes)
      if (code) onError?.(code)
      const outcome = frameOutcome(response.status, response.bytes)
      if (outcome === 'sent') onPairStatus?.(framePairStatus(response.bytes))
      return outcome
    } catch {
      // Once configured, never downgrade to a different carrier on relay failure.
      onError?.('relay_error')
      return 'retry'
    }
  }
}
