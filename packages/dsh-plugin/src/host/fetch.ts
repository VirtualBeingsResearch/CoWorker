import type { createImRpc, RpcPeer } from './rpc.js'
import { IM_ENDPOINT } from '../wire.js'

const MAX_REQUEST_BYTES = 112 * 1024

type Admit = (request: Request) => { peer: RpcPeer } | { rejection: 401 | 403 }

async function readJson(request: Request): Promise<unknown> {
  if (!request.body) throw new SyntaxError('missing_body')
  const reader = request.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let body = ''
  let bytes = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > MAX_REQUEST_BYTES) throw new RangeError('body_limit')
      body += decoder.decode(chunk.value, { stream: true })
    }
    return JSON.parse(body + decoder.decode()) as unknown
  } finally {
    reader.releaseLock()
  }
}

export function createImFetch(admit: Admit, rpc: ReturnType<typeof createImRpc>) {
  return async (request: Request): Promise<Response> => {
    // The shared Fetch route admits owner capabilities. Recheck the original
    // headers so the RPC can distinguish the browser from owner API peers.
    const admission = admit(request)
    if ('rejection' in admission) return new Response(null, { status: admission.rejection })
    const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
    if (mediaType !== 'application/json') return new Response(null, { status: 415 })
    if (Number(request.headers.get('content-length')) > MAX_REQUEST_BYTES)
      return new Response(null, { status: 413 })
    let body: unknown
    try {
      body = await readJson(request)
    } catch (error) {
      return new Response(null, { status: error instanceof RangeError ? 413 : 400 })
    }
    if (typeof body !== 'object' || body === null) return new Response(null, { status: 400 })
    const { type, rpcId, method, payload } = body as Record<string, unknown>
    if (
      type !== 'client-request' ||
      typeof rpcId !== 'string' ||
      rpcId.length > 128 ||
      method !== IM_ENDPOINT ||
      typeof payload !== 'object' ||
      payload === null
    ) {
      return new Response(null, { status: 400 })
    }
    const input = payload as Record<string, unknown>
    if (typeof input.method !== 'string' || input.method.length > 64)
      return new Response(null, { status: 400 })
    const result = await rpc(
      `coworkerIm.${input.method}`,
      input.payload,
      request.signal,
      admission.peer,
      {
        origin: request.headers.get('origin'),
      },
    )
    return Response.json(
      { type: 'server-response', rpcId, result },
      {
        headers: { 'cache-control': 'no-store' },
      },
    )
  }
}
