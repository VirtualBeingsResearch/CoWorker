import {
  signHopRequest,
  signPairingHopProof,
  validatePeerRelayFrame,
  verifyHopRequestSignature,
  type ImNodeIdentity,
  type ImNodeIdentityPublic,
  type PeerRelayFrame,
} from '@virtualbeings/im-proto/wire'
import { isRelaySafeToken } from '../relay/crypto.js'
import { relayImRequest, tryParseCoworkerRelayEndpoint } from '../relay/imClient.js'
import type { PeerRegistry } from './peers.js'
export interface ImHttpResponse {
  status: number
  text: string
}
export interface SendSignedFrameOptions {
  roomDm?: boolean
  pairInvite?: { tokenId: string; hopAuthKey: string }
}
export interface SendSignedFrameReceipt {
  status: string
  pairStatus?: 'paired' | 'pending'
}
export async function sendSignedFrame(
  identity: ImNodeIdentity,
  peers: PeerRegistry,
  frame: PeerRelayFrame,
  timeoutMs = 5000,
  options: SendSignedFrameOptions = {},
): Promise<SendSignedFrameReceipt | undefined> {
  let receipt: SendSignedFrameReceipt | undefined
  for (const nodeId of frame.target_node_ids) {
    const configured = await peers.outboundConfig(nodeId),
      peer = configured?.peer
    if (!peer?.enabled || (options.roomDm && !(await peers.getRoomDmPeer(nodeId))))
      throw new Error('IM_PEER_UNKNOWN')
    const relayToken = configured?.relayToken
    const candidates = [
      ...(peer.relay_url ? [{ url: peer.relay_url, exact: true }] : []),
      ...(peer.endpoint ? [{ url: peer.endpoint, exact: false }] : []),
      ...(peer.endpoints ?? []).map((url) => ({ url, exact: false })),
    ]
    let sent = false
    let last: unknown
    for (const candidate of candidates) {
      let url: URL
      try {
        url = new URL(candidate.url)
      } catch {
        continue
      }
      if (url.username || url.password) continue
      if (
        url.protocol !== 'https:' &&
        !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
      )
        continue
      const target =
        candidate.exact || url.pathname.endsWith('/a2a')
          ? url
          : url.pathname === '/'
            ? new URL('/a2a', url)
            : new URL(`${url.pathname.replace(/\/$/, '')}/a2a`, url)
      const body = new TextEncoder().encode(JSON.stringify(frame)),
        timestamp = new Date().toISOString(),
        signature = await signHopRequest(body, identity, timestamp),
        reqHeaders: Record<string, string> = {
          'content-type': 'application/json',
          'x-im-node-id': identity.node_id,
          'x-im-timestamp': timestamp,
          'x-im-signature': signature,
        },
        abort = new AbortController(),
        timer = setTimeout(() => abort.abort(), timeoutMs)
      if (options.pairInvite) {
        reqHeaders['x-im-pair-token-id'] = options.pairInvite.tokenId
        reqHeaders['x-im-pair-proof'] = await signPairingHopProof(
          body,
          options.pairInvite.tokenId,
          identity.node_id,
          timestamp,
          options.pairInvite.hopAuthKey,
        )
      }
      if (candidate.exact && relayToken) {
        const coworkerRelay = tryParseCoworkerRelayEndpoint(candidate.url)
        if (coworkerRelay && isRelaySafeToken(relayToken)) {
          try {
            const response = await relayImRequest(
              coworkerRelay,
              relayToken,
              'POST',
              '/a2a',
              Buffer.from(body),
              reqHeaders,
              abort.signal,
            )
            if (response.status < 200 || response.status >= 300) {
              throw new Error(`IM_HTTP_${response.status}`)
            }
            const parsedReceipt = parseAcceptedReceiptBytes(response.bytes, options.roomDm)
            if (!parsedReceipt) throw new Error('IM_INVALID_RECEIPT')
            receipt = parsedReceipt
            sent = true
            if (!options.pairInvite || parsedReceipt.pairStatus === 'paired') {
              await peers.markVerified(nodeId)
            }
            break
          } catch (error) {
            last = error
          } finally {
            clearTimeout(timer)
          }
          continue
        }
        reqHeaders['authorization'] = `Bearer ${relayToken}`
      }
      try {
        const response = await fetch(target, {
          method: 'POST',
          redirect: 'error',
          headers: reqHeaders,
          body,
          signal: abort.signal,
        })
        if (!response.ok) {
          await response.body?.cancel()
          throw new Error(`IM_HTTP_${response.status}`)
        }
        const parsedReceipt = await acceptedFrame(response, options.roomDm)
        if (!parsedReceipt) throw new Error('IM_INVALID_RECEIPT')
        receipt = parsedReceipt
        sent = true
        if (!options.pairInvite || parsedReceipt.pairStatus === 'paired') {
          await peers.markVerified(nodeId)
        }
        break
      } catch (error) {
        last = error
      } finally {
        clearTimeout(timer)
      }
    }
    if (!sent) throw last instanceof Error ? last : new Error('IM_TRANSPORT_UNAVAILABLE')
  }
  return receipt
}
export async function authenticateFrame(
  raw: Uint8Array,
  headers: Headers,
  peers: PeerRegistry,
  nowMs = Date.now(),
): Promise<{ frame: PeerRelayFrame; peer: ImNodeIdentityPublic }> {
  const nodeId = headers.get('x-im-node-id') ?? '',
    timestamp = headers.get('x-im-timestamp') ?? '',
    signature = headers.get('x-im-signature') ?? ''
  const peer = await peers.resolve(nodeId)
  if (!peer)
    throw Object.assign(new Error('IM_PEER_UNKNOWN'), { status: 401, code: 'IM_PEER_UNKNOWN' })
  if (!(await verifyHopRequestSignature(raw, nodeId, timestamp, signature, peer, { nowMs })))
    throw Object.assign(new Error('IM_SIGNATURE_INVALID'), {
      status: 401,
      code: 'IM_SIGNATURE_INVALID',
    })
  try {
    const frame = validatePeerRelayFrame(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)),
    )
    return { frame, peer }
  } catch {
    throw Object.assign(new Error('IM_FRAME_INVALID'), { status: 400, code: 'IM_FRAME_INVALID' })
  }
}

async function acceptedFrame(
  response: Response,
  roomDm = false,
): Promise<SendSignedFrameReceipt | null> {
  const reader = response.body?.getReader()
  if (!reader) return null
  const bytes = new Uint8Array(2048)
  let offset = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value || offset + value.byteLength > bytes.length) return null
      bytes.set(value, offset)
      offset += value.byteLength
    }
    return parseAcceptedReceiptBytes(bytes.subarray(0, offset), roomDm)
  } catch {
    return null
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

function parseAcceptedReceiptBytes(
  bytes: Uint8Array,
  roomDm = false,
): SendSignedFrameReceipt | null {
  try {
    const receipt: unknown = JSON.parse(new TextDecoder().decode(bytes))
    if (
      receipt === null ||
      typeof receipt !== 'object' ||
      !('accepted' in receipt) ||
      receipt.accepted !== true ||
      !('status' in receipt) ||
      typeof receipt.status !== 'string' ||
      !(
        roomDm
          ? ['delivered', 'duplicate']
          : ['delivered', 'forwarded', 'delivered-and-forwarded', 'duplicate']
      ).includes(receipt.status)
    ) {
      return null
    }
    const rawPairStatus =
      'pair_status' in receipt &&
      (receipt.pair_status === 'paired' || receipt.pair_status === 'pending')
        ? receipt.pair_status
        : undefined
    return {
      status: receipt.status,
      ...(rawPairStatus ? { pairStatus: rawPairStatus } : {}),
    }
  } catch {
    return null
  }
}
