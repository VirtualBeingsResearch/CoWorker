import type { RpcPeer } from './rpc.js'
import { MAX_DM_FILE_BYTES, MAX_ROOM_FILE_BYTES } from '../wire.js'

interface AttachmentView {
  attachment_id: string
  filename: string
  media_type: string
  size: number
}

interface AttachmentOperations {
  prepareRoomAttachment(
    roomId: string,
    hostNodeId: string,
    filename: string,
    mime: string,
    bytes: Uint8Array,
  ): Promise<AttachmentView>
  openRoomAttachment(
    roomId: string,
    hostNodeId: string,
    seq: number,
    attachmentId: string,
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; filename: string }>
  roomAttachmentProgress(
    roomId: string,
    hostNodeId: string,
    seq: number,
    attachmentId: string,
  ): { cachedBytes: number; size: number }
}

interface DmAttachmentOperations {
  prepareDmAttachment(
    peerNodeId: string,
    filename: string,
    mime: string,
    bytes: Uint8Array,
  ): Promise<AttachmentView>
  openDmAttachment(
    peerNodeId: string,
    actorId: string,
    messageId: string,
    attachmentId: string,
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; filename: string }>
  dmAttachmentProgress(
    peerNodeId: string,
    actorId: string,
    messageId: string,
    attachmentId: string,
  ): { cachedBytes: number; size: number }
}

type Admission = { peer: RpcPeer } | { rejection: 401 | 403 }
const responseHeaders = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }

function reject(status: number) {
  return new Response(null, { status, headers: responseHeaders })
}

async function uploadBytes(
  request: Request,
  maxBytes = MAX_ROOM_FILE_BYTES,
): Promise<Uint8Array | undefined> {
  if (!request.body || Number(request.headers.get('content-length')) > maxBytes) return undefined
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > maxBytes) return undefined
      chunks.push(chunk.value)
    }
    if (!size) return undefined
    return Buffer.concat(chunks, size)
  } finally {
    reader.releaseLock()
  }
}

function disposition(filename: string): string {
  const encoded = encodeURIComponent(filename.toWellFormed()).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  )
  return `attachment; filename*=UTF-8''${encoded}`
}

export function createRoomAttachmentRoute(options: {
  admit: (request: Request) => Admission
  open: () => Promise<AttachmentOperations>
  method: 'GET' | 'POST'
}) {
  let pending = 0
  return async (request: Request): Promise<Response> => {
    const admission = options.admit(request)
    if ('rejection' in admission) return reject(admission.rejection)
    if (admission.peer.principal.kind !== 'owner') return reject(403)
    if (request.method !== options.method) return reject(405)
    const { searchParams } = new URL(request.url)
    const roomId = searchParams.get('roomId')
    const hostNodeId = searchParams.get('hostNodeId')
    if (!roomId || roomId.length > 128 || !hostNodeId || hostNodeId.length > 64) return reject(400)
    const seq = Number(searchParams.get('seq'))
    const id = searchParams.get('attachmentId')
    if (
      options.method === 'GET' &&
      (!id || id.length > 128 || !Number.isSafeInteger(seq) || seq < 1)
    )
      return reject(400)
    if (options.method === 'GET' && id && searchParams.get('progress') === '1') {
      try {
        const runtime = await options.open()
        return Response.json(runtime.roomAttachmentProgress(roomId, hostNodeId, seq, id), {
          headers: responseHeaders,
        })
      } catch {
        return reject(422)
      }
    }
    if (pending >= 2)
      return new Response(null, {
        status: 429,
        headers: { ...responseHeaders, 'retry-after': '2' },
      })
    pending++
    try {
      if (options.method === 'POST') {
        const filename = searchParams.get('filename')
        const mime = searchParams.get('mime') || 'application/octet-stream'
        if (!filename || filename.length > 512 || mime.length > 128) return reject(400)
        const bytes = await uploadBytes(request)
        if (!bytes) return reject(413)
        const runtime = await options.open()
        return Response.json(
          await runtime.prepareRoomAttachment(roomId, hostNodeId, filename, mime, bytes),
          {
            headers: responseHeaders,
          },
        )
      }
      if (!id) return reject(400)
      const runtime = await options.open()
      const { bytes, filename } = await runtime.openRoomAttachment(
        roomId,
        hostNodeId,
        seq,
        id,
        request.signal,
      )
      return new Response(new Uint8Array(bytes), {
        headers: {
          ...responseHeaders,
          'content-type': 'application/octet-stream',
          'content-disposition': disposition(filename),
          'content-security-policy': "default-src 'none'; sandbox",
        },
      })
    } catch {
      return reject(422)
    } finally {
      pending--
    }
  }
}

export function createDmAttachmentRoute(options: {
  admit: (request: Request) => Admission
  open: () => Promise<DmAttachmentOperations>
  method: 'GET' | 'POST'
}) {
  let pending = 0
  return async (request: Request): Promise<Response> => {
    const admission = options.admit(request)
    if ('rejection' in admission) return reject(admission.rejection)
    if (admission.peer.principal.kind !== 'owner') return reject(403)
    if (request.method !== options.method) return reject(405)
    const { searchParams } = new URL(request.url)
    const peerNodeId = searchParams.get('peerNodeId')
    if (!peerNodeId || peerNodeId.length > 64) return reject(400)
    const actorId = searchParams.get('actorId')
    const messageId = searchParams.get('messageId')
    const id = searchParams.get('attachmentId')
    if (
      options.method === 'GET' &&
      (!actorId ||
        actorId.length > 64 ||
        !messageId ||
        messageId.length > 128 ||
        !id ||
        id.length > 128)
    )
      return reject(400)
    if (
      options.method === 'GET' &&
      actorId &&
      messageId &&
      id &&
      searchParams.get('progress') === '1'
    ) {
      try {
        const runtime = await options.open()
        return Response.json(runtime.dmAttachmentProgress(peerNodeId, actorId, messageId, id), {
          headers: responseHeaders,
        })
      } catch {
        return reject(422)
      }
    }
    if (pending >= 2)
      return new Response(null, {
        status: 429,
        headers: { ...responseHeaders, 'retry-after': '2' },
      })
    pending++
    try {
      if (options.method === 'POST') {
        const filename = searchParams.get('filename')
        const mime = searchParams.get('mime') || 'application/octet-stream'
        if (!filename || filename.length > 512 || mime.length > 128) return reject(400)
        const bytes = await uploadBytes(request, MAX_DM_FILE_BYTES)
        if (!bytes) return reject(413)
        const runtime = await options.open()
        return Response.json(await runtime.prepareDmAttachment(peerNodeId, filename, mime, bytes), {
          headers: responseHeaders,
        })
      }
      if (!actorId || !messageId || !id) return reject(400)
      const runtime = await options.open()
      const { bytes, filename } = await runtime.openDmAttachment(
        peerNodeId,
        actorId,
        messageId,
        id,
        request.signal,
      )
      return new Response(new Uint8Array(bytes), {
        headers: {
          ...responseHeaders,
          'content-type': 'application/octet-stream',
          'content-disposition': disposition(filename),
          'content-security-policy': "default-src 'none'; sandbox",
        },
      })
    } catch {
      return reject(422)
    } finally {
      pending--
    }
  }
}
