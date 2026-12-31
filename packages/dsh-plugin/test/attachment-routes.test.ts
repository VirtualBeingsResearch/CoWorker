import { describe, expect, it, vi } from 'vitest'
import { createDmAttachmentRoute, createRoomAttachmentRoute } from '../src/host/attachmentRoutes.js'
import {
  DM_DOWNLOAD_PATH,
  DM_UPLOAD_PATH,
  MAX_DM_FILE_BYTES,
  MAX_ROOM_FILE_BYTES,
  ROOM_DOWNLOAD_PATH,
  ROOM_UPLOAD_PATH,
} from '../src/wire.js'

const browser = { id: 'browser', principal: { kind: 'owner' } }
const bytes = new Uint8Array([0, 127, 255])
const filename = '文档.html'
const room = 'group'
const host = 'im_test'
const attachmentId = 'attachment'
const uploadUrl = `http://localhost${ROOM_UPLOAD_PATH}?${new URLSearchParams({
  roomId: room,
  hostNodeId: host,
  filename,
  mime: 'text/html',
})}`
const downloadUrl = `http://localhost${ROOM_DOWNLOAD_PATH}?${new URLSearchParams({
  roomId: room,
  hostNodeId: host,
  seq: '1',
  attachmentId,
})}`

function setup() {
  const prepareRoomAttachment = vi.fn(async () => ({
    attachment_id: attachmentId,
    filename,
    media_type: 'text/html',
    size: bytes.length,
  }))
  const openRoomAttachment = vi.fn(async () => ({ bytes, filename }))
  const roomAttachmentProgress = vi.fn(() => ({ cachedBytes: 1, size: bytes.length }))
  const open = vi.fn(async () => ({
    prepareRoomAttachment,
    openRoomAttachment,
    roomAttachmentProgress,
  }))
  const admit = () => ({ peer: browser })
  const post = createRoomAttachmentRoute({ method: 'POST', open, admit })
  const get = createRoomAttachmentRoute({ method: 'GET', open, admit })
  return { post, get, open, prepareRoomAttachment, openRoomAttachment }
}

describe('owner-browser attachment routes', () => {
  it('transfers binary without exposing the attachment key or serving active content', async () => {
    const { post, get, prepareRoomAttachment, openRoomAttachment } = setup()
    const upload = await post(new Request(uploadUrl, { method: 'POST', body: bytes }))
    expect(upload.status).toBe(200)
    expect(await upload.json()).toEqual({
      attachment_id: attachmentId,
      filename,
      media_type: 'text/html',
      size: 3,
    })
    expect(prepareRoomAttachment).toHaveBeenCalledWith(
      room,
      host,
      filename,
      'text/html',
      Buffer.from(bytes),
    )
    const download = await get(new Request(downloadUrl))
    expect(download.status).toBe(200)
    expect(download.headers.get('content-type')).toBe('application/octet-stream')
    expect(download.headers.get('content-disposition')).toMatch(
      /^attachment; filename\*=UTF-8''%E6/,
    )
    expect(download.headers.get('cache-control')).toBe('no-store')
    expect(download.headers.get('x-content-type-options')).toBe('nosniff')
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(bytes)
    expect(openRoomAttachment).toHaveBeenCalledWith(
      room,
      host,
      1,
      attachmentId,
      expect.any(AbortSignal),
    )
    const progress = await get(new Request(`${downloadUrl}&progress=1`))
    expect(progress.status).toBe(200)
    expect(await progress.json()).toEqual({ cachedBytes: 1, size: 3 })
    expect(openRoomAttachment).toHaveBeenCalledTimes(1)
  })

  it('rejects non-owner peers and oversized streams before opening the runtime', async () => {
    const { post, open } = setup()
    const forbidden = createRoomAttachmentRoute({
      method: 'GET',
      open,
      admit: () => ({ peer: { ...browser, principal: { kind: 'guest' } } }),
    })
    expect((await forbidden(new Request(downloadUrl))).status).toBe(403)
    const large = new Request(uploadUrl, {
      method: 'POST',
      headers: { 'content-length': String(MAX_ROOM_FILE_BYTES + 1) },
      body: bytes,
    })
    expect((await post(large)).status).toBe(413)
    expect(open).not.toHaveBeenCalled()
  })
})

describe('owner-browser DM attachment routes', () => {
  const peerNodeId = 'im_peer_dm_123'
  const actorId = 'main'
  const messageId = 'dm-msg-1'
  const dmUploadUrl = `http://localhost${DM_UPLOAD_PATH}?${new URLSearchParams({
    peerNodeId,
    filename,
    mime: 'text/plain',
  })}`
  const dmDownloadUrl = `http://localhost${DM_DOWNLOAD_PATH}?${new URLSearchParams({
    peerNodeId,
    actorId,
    messageId,
    attachmentId,
  })}`

  function setupDm() {
    const prepareDmAttachment = vi.fn(async () => ({
      attachment_id: attachmentId,
      filename,
      media_type: 'text/plain',
      size: bytes.length,
    }))
    const openDmAttachment = vi.fn(async () => ({ bytes, filename }))
    const dmAttachmentProgress = vi.fn(() => ({ cachedBytes: 2, size: bytes.length }))
    const open = vi.fn(async () => ({
      prepareDmAttachment,
      openDmAttachment,
      dmAttachmentProgress,
    }))
    const admit = () => ({ peer: browser })
    return {
      post: createDmAttachmentRoute({ method: 'POST', open, admit }),
      get: createDmAttachmentRoute({ method: 'GET', open, admit }),
      open,
      prepareDmAttachment,
      openDmAttachment,
    }
  }

  it('uploads, downloads with sandboxed headers, and reports progress for DM attachments', async () => {
    const { post, get, prepareDmAttachment, openDmAttachment } = setupDm()
    const upload = await post(new Request(dmUploadUrl, { method: 'POST', body: bytes }))
    expect(upload.status).toBe(200)
    expect(await upload.json()).toEqual({
      attachment_id: attachmentId,
      filename,
      media_type: 'text/plain',
      size: 3,
    })
    expect(prepareDmAttachment).toHaveBeenCalledWith(
      peerNodeId,
      filename,
      'text/plain',
      Buffer.from(bytes),
    )

    const download = await get(new Request(dmDownloadUrl))
    expect(download.status).toBe(200)
    expect(download.headers.get('content-type')).toBe('application/octet-stream')
    expect(download.headers.get('content-disposition')).toMatch(
      /^attachment; filename\*=UTF-8''%E6/,
    )
    expect(download.headers.get('cache-control')).toBe('no-store')
    expect(download.headers.get('x-content-type-options')).toBe('nosniff')
    expect(download.headers.get('content-security-policy')).toContain('sandbox')
    expect(new Uint8Array(await download.arrayBuffer())).toEqual(bytes)
    expect(openDmAttachment).toHaveBeenCalledWith(
      peerNodeId,
      actorId,
      messageId,
      attachmentId,
      expect.any(AbortSignal),
    )

    const progress = await get(new Request(`${dmDownloadUrl}&progress=1`))
    expect(progress.status).toBe(200)
    expect(await progress.json()).toEqual({ cachedBytes: 2, size: 3 })
  })

  it('enforces owner admission, query validation, and byte limits on DM routes', async () => {
    const { post, get, open } = setupDm()
    const forbidden = createDmAttachmentRoute({
      method: 'POST',
      open,
      admit: () => ({ peer: { ...browser, principal: { kind: 'guest' } } }),
    })
    expect(
      (await forbidden(new Request(dmUploadUrl, { method: 'POST', body: bytes }))).status,
    ).toBe(403)
    expect(
      (await get(new Request(`http://localhost${DM_DOWNLOAD_PATH}?peerNodeId=${peerNodeId}`)))
        .status,
    ).toBe(400)
    const large = new Request(dmUploadUrl, {
      method: 'POST',
      headers: { 'content-length': String(MAX_DM_FILE_BYTES + 1) },
      body: bytes,
    })
    expect((await post(large)).status).toBe(413)
    expect(open).not.toHaveBeenCalled()
  })
})
