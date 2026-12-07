import { describe, expect, it, vi } from 'vitest'
import { createRoomAttachmentRoute } from '../src/host/attachmentRoutes.js'
import { MAX_ROOM_FILE_BYTES, ROOM_DOWNLOAD_PATH, ROOM_UPLOAD_PATH } from '../src/wire.js'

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
  const post = createRoomAttachmentRoute({ method: 'POST', browserPeerId: browser.id, open, admit })
  const get = createRoomAttachmentRoute({ method: 'GET', browserPeerId: browser.id, open, admit })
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

  it('rejects owner API peers and oversized streams before opening the runtime', async () => {
    const { post, open } = setup()
    const forbidden = createRoomAttachmentRoute({
      method: 'GET',
      browserPeerId: browser.id,
      open,
      admit: () => ({ peer: { ...browser, id: 'owner-api' } }),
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
