import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { DmAttachments, RoomAttachments, isImageAttachment } from '../src/im/rooms/attachments.js'
import type { Translate } from '../src/im/model.js'

const t: Translate = (key) => key

const image = {
  attachmentId: 'att-1',
  filename: 'photo.jpeg',
  size: 2_077_158,
  mime: 'image/jpeg',
}
const pdf = {
  attachmentId: 'att-2',
  filename: '连分数.pdf',
  size: 3_593_076,
  mime: 'application/pdf',
}

describe('IM attachment cards', () => {
  it('offers image previews as an explicit view action, without eager fetching', () => {
    const html = renderToStaticMarkup(
      createElement(DmAttachments, {
        peerNodeId: 'n1',
        actorId: 'a1',
        messageId: 'm1',
        attachments: [image],
        t,
        downloadPath: 'dm-download',
      }),
    )
    expect(html).toContain('title="photo.jpeg"')
    expect(html).toContain('>JPEG</span>')
    expect(html).toContain('2 MB')
    expect(html).toContain('>attachment.viewImage<')
    expect(html).not.toContain('>attachment.download<')
    expect(html).not.toContain('<img')
    expect(html).not.toContain('<progress')
  })

  it('keeps non-image attachments on the download card', () => {
    const html = renderToStaticMarkup(
      createElement(DmAttachments, {
        peerNodeId: 'n1',
        actorId: 'a1',
        messageId: 'm1',
        attachments: [pdf],
        t,
        downloadPath: 'dm-download',
      }),
    )
    expect(html).toContain('title="连分数.pdf"')
    expect(html).toContain('>PDF</span>')
    expect(html).toContain('3.4 MB')
    expect(html).toContain('>attachment.download<')
    expect(html).not.toContain('attachment.viewImage')
    expect(html).not.toContain('<img')
  })

  it('renders room strips through the same card for every attachment', () => {
    const html = renderToStaticMarkup(
      createElement(RoomAttachments, {
        roomId: 'room-1',
        hostNodeId: 'host-1',
        seq: 7,
        attachments: [image, pdf],
        t,
        downloadPath: 'room-download',
      }),
    )
    expect(html).toContain('<ul role="list"')
    expect(html).toContain('title="photo.jpeg"')
    expect(html).toContain('title="连分数.pdf"')
    expect((html.match(/data-cw-button/g) ?? []).length).toBe(2)
  })

  it('detects images by mime with the filename extension as fallback', () => {
    const pngNoMime = { ...image, attachmentId: 'att-3', filename: 'shot.png', mime: '' }
    const storedGeneric = {
      ...image,
      attachmentId: 'att-4',
      filename: 'shot.png',
      mime: 'application/octet-stream',
    }
    expect(isImageAttachment(image)).toBe(true)
    expect(isImageAttachment(pngNoMime)).toBe(true)
    expect(isImageAttachment(storedGeneric)).toBe(true)
    expect(isImageAttachment(pdf)).toBe(false)
  })

  it('renders image thumbnails and file chips as separate strips in mixed batches', () => {
    const png = { ...image, attachmentId: 'att-3', filename: 'shot.png', mime: 'image/png' }
    const html = renderToStaticMarkup(
      createElement(RoomAttachments, {
        roomId: 'room-1',
        hostNodeId: 'host-1',
        seq: 7,
        attachments: [image, png, pdf],
        t,
        downloadPath: 'room-download',
      }),
    )
    expect((html.match(/<ul role="list"/g) ?? []).length).toBe(2)
    expect(html).toContain('cwr-msg-files')
    expect((html.match(/data-cw-button/g) ?? []).length).toBe(3)
  })
})
