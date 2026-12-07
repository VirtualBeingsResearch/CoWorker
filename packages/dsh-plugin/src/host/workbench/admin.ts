import { decodePairingBundle } from '@virtualbeings/im-proto/wire'
import type { HumanImRuntime } from '../im/runtime.js'
import { record, WorkbenchError } from './contracts.js'

export type OwnedEndpoint = { origin: string; adminToken: string }
export type RemoteIdentity = { nodeId: string; publicKey: string }
export type PairingOffer = RemoteIdentity & { code: string }
export type PairingIm = Pick<HumanImRuntime, 'identity' | 'addPairing' | 'hasPeerIdentity'>
const PAIR_LIMIT = 16 * 1024
const ADMIN_LIMIT = 96 * 1024
const PAIR_ROUTE = '/api/admin/im/pairing'
const PEER_ROUTE = '/api/admin/im/peers'

export function isLoopback(url: URL): boolean {
  return (
    url.hostname === 'localhost' ||
    url.hostname === '[::1]' ||
    (url.hostname.startsWith('127.') && /^127(?:\.\d{1,3}){3}$/.test(url.hostname))
  )
}

export function remoteOrigin(input: unknown): string {
  if (typeof input !== 'string' || input.length > 1024)
    throw new WorkbenchError('remote_url_invalid')
  try {
    const url = new URL(input.trim())
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash ||
      isLoopback(url)
    )
      throw new Error()
    return url.origin
  } catch {
    throw new WorkbenchError('remote_url_invalid')
  }
}

export function adminToken(input: unknown): string {
  if (typeof input !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(input)) {
    throw new WorkbenchError('invalid_request')
  }
  return input
}

async function adminCall(
  endpoint: OwnedEndpoint,
  route: typeof PAIR_ROUTE | typeof PEER_ROUTE,
  signal: AbortSignal,
  body?: { pairing_code: string },
): Promise<unknown> {
  try {
    const response = await fetch(new URL(route, endpoint.origin), {
      method: body ? 'POST' : 'GET',
      headers: {
        authorization: `Bearer ${endpoint.adminToken}`,
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: 'manual',
      signal: AbortSignal.any([signal, AbortSignal.timeout(6_000)]),
    })
    if (response.status === 303 && response.headers.get('location') === '/admin') {
      await response.body?.cancel()
      throw new WorkbenchError('setup_required')
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel()
      throw new WorkbenchError('admin_unauthorized')
    }
    if (
      !response.ok ||
      !response.headers.get('content-type')?.startsWith('application/json') ||
      !response.body
    ) {
      await response.body?.cancel()
      throw new WorkbenchError('admin_unreachable')
    }
    const reader = response.body.getReader()
    let total = 0
    const chunks: Uint8Array[] = []
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > ADMIN_LIMIT) {
          await reader.cancel()
          throw new WorkbenchError('admin_unreachable')
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch (error) {
    if (error instanceof WorkbenchError) throw error
    throw new WorkbenchError('admin_unreachable')
  }
}

function cardEndpoint(input: string): URL {
  const url = new URL(input)
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !['/', '/a2a'].includes(url.pathname)
  )
    throw new WorkbenchError('pairing_failed')
  return url
}

export async function getPairingOffer(
  endpoint: OwnedEndpoint,
  signal: AbortSignal,
): Promise<PairingOffer> {
  const result = await adminCall(endpoint, PAIR_ROUTE, signal)
  if (
    !record(result) ||
    typeof result.pairing_code !== 'string' ||
    Buffer.byteLength(result.pairing_code) > PAIR_LIMIT
  )
    throw new WorkbenchError('pairing_failed')
  try {
    const { card, peerExtension } = await decodePairingBundle(result.pairing_code)
    if (
      !peerExtension ||
      cardEndpoint(card.url || peerExtension.endpoints?.[0] || '').origin !== endpoint.origin
    )
      throw new Error()
    return {
      code: result.pairing_code,
      nodeId: peerExtension.node_id,
      publicKey: peerExtension.public_key,
    }
  } catch {
    throw new WorkbenchError('pairing_failed')
  }
}

export function canPairRemotely(im: PairingIm): boolean {
  try {
    const endpoint = cardEndpoint(im.identity().endpoint)
    return endpoint.protocol === 'https:' && !isLoopback(endpoint)
  } catch {
    return false
  }
}

export async function pairOwned(
  endpoint: OwnedEndpoint,
  im: PairingIm,
  signal: AbortSignal,
  code?: string,
): Promise<void> {
  const identity = im.identity()
  if (!isLoopback(new URL(endpoint.origin)) && !canPairRemotely(im))
    throw new WorkbenchError('pairing_unreachable')
  const pairingCode = code ?? (await getPairingOffer(endpoint, signal)).code
  signal.throwIfAborted()
  await adminCall(endpoint, PEER_ROUTE, signal, { pairing_code: identity.pairingCode })
  signal.throwIfAborted()
  try {
    await im.addPairing(pairingCode)
  } catch {
    throw new WorkbenchError('pairing_failed')
  }
}
