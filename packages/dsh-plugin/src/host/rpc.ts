import { HumanImError, type HumanImRuntime } from './im/runtime.js'

const prefix = 'coworkerIm.'
export const matchesImRpc = (endpoint: string) => endpoint.startsWith(prefix)

type ImOperations = Pick<
  HumanImRuntime,
  | 'identity'
  | 'listPeers'
  | 'addPairing'
  | 'listChatPreviews'
  | 'listMessages'
  | 'deleteDm'
  | 'sendDm'
>

/**
 * Optional host-level projections. The DSH plugin aggregates relay credentials
 * and room backlog outside the runtime, while existing callers and test mocks
 * keep using the plain runtime operations.
 */
export interface ImRpcOptions {
  listPeers?: () => Promise<unknown>
  identity?: () => Promise<unknown>
  addPairing?: (
    code: string,
    expectedNodeId?: string,
    options?: { note?: string },
  ) => Promise<unknown>
}

export interface RpcPeer {
  readonly id: string
  readonly principal: { readonly kind: string }
}

/** Where a request came from, as its headers say: nothing a client decides is read from its body. */
export interface RpcContext {
  /** The `Origin` the request was sent with, when it was sent with one. */
  origin: string | null
}

const NO_CONTEXT: RpcContext = { origin: null }

function failure(code: string) {
  return { ok: false as const, error: { code, message: code, details: {} } }
}

function success(value: unknown) {
  return { ok: true as const, value: value ?? null }
}

export class ExtensionRpcError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

function record(payload: unknown): Record<string, unknown> | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined
  return payload as Record<string, unknown>
}

export function createImRpc(
  getRuntime: () => Promise<ImOperations>,
  extension?: (
    method: string,
    fields: Record<string, unknown>,
    signal: AbortSignal,
    context: RpcContext,
  ) => Promise<unknown>,
  options?: ImRpcOptions,
) {
  return async (
    endpoint: string,
    payload: unknown,
    signal: AbortSignal,
    peer: RpcPeer,
    context: RpcContext = NO_CONTEXT,
  ) => {
    // The caller's source and credentials were checked by connection.admit.
    // DSH gives its browser page its own authenticated owner Peer, not connection.browserPeer.
    if (peer.principal.kind !== 'owner') return failure('forbidden')
    if (signal.aborted) return failure('unavailable')
    const fields = record(payload)
    if (!fields) return failure('invalid_request')
    const { peerNodeId, actorId, code, text } = fields
    const action = endpoint.slice(prefix.length)
    try {
      switch (action) {
        case 'identity':
          return success(
            options?.identity ? await options.identity() : (await getRuntime()).identity(),
          )
        case 'listPeers':
          return success(
            options?.listPeers ? await options.listPeers() : (await getRuntime()).listPeers(),
          )
        case 'listChatPreviews':
          return success((await getRuntime()).listChatPreviews())
        case 'deleteDm': {
          if (typeof peerNodeId !== 'string' || peerNodeId.length > 64)
            return failure('unknown_peer')
          if (typeof actorId !== 'string' || actorId.length > 64) return failure('unknown_actor')
          return success((await getRuntime()).deleteDm(peerNodeId, actorId))
        }
        case 'addPairing': {
          if (typeof code !== 'string' || code.length > 32_768) return failure('invalid_pairing')
          const { expectedNodeId, note } = fields
          if (expectedNodeId !== undefined && typeof expectedNodeId !== 'string')
            return failure('invalid_request')
          if (typeof expectedNodeId === 'string' && expectedNodeId.length > 64)
            return failure('invalid_request')
          if (note !== undefined && (typeof note !== 'string' || note.length > 512))
            return failure('invalid_note')
          const expected = typeof expectedNodeId === 'string' ? expectedNodeId : undefined
          const pairOpts = typeof note === 'string' ? { note } : {}
          return success(
            options?.addPairing
              ? await options.addPairing(code, expected, pairOpts)
              : await (await getRuntime()).addPairing(code, expected, pairOpts),
          )
        }
        case 'listMessages':
        case 'sendDm': {
          if (typeof peerNodeId !== 'string' || peerNodeId.length > 64)
            return failure('unknown_peer')
          if (typeof actorId !== 'string' || actorId.length > 64) return failure('unknown_actor')
          if (action === 'listMessages')
            return success((await getRuntime()).listMessages(peerNodeId, actorId))
          if (typeof text !== 'string' || text.length > 8_000) return failure('invalid_message')
          const rawAttachmentIds = fields.attachmentIds
          if (
            rawAttachmentIds !== undefined &&
            (!Array.isArray(rawAttachmentIds) ||
              rawAttachmentIds.length > 8 ||
              rawAttachmentIds.some((id) => typeof id !== 'string' || !id || id.length > 128))
          )
            return failure('invalid_request')
          const attachmentIds = rawAttachmentIds as string[] | undefined
          return success(
            attachmentIds?.length
              ? await (await getRuntime()).sendDm(peerNodeId, actorId, text, attachmentIds)
              : await (await getRuntime()).sendDm(peerNodeId, actorId, text),
          )
        }
        default:
          return extension
            ? success(await extension(action, fields, signal, context))
            : failure('invalid_request')
      }
    } catch (error) {
      return failure(
        error instanceof HumanImError || error instanceof ExtensionRpcError
          ? error.code
          : 'unavailable',
      )
    }
  }
}
