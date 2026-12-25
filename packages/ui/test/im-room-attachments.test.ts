import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  DmAttachments,
  RoomAttachments,
  attachmentStripLayout,
} from '../src/im/rooms/attachments.js'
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

  it('grids batches of images but keeps lone images and files on the list', () => {
    const png = { ...image, attachmentId: 'att-3', filename: 'shot.png', mime: 'image/png' }
    expect(attachmentStripLayout([image])).toBe('list')
    expect(attachmentStripLayout([image, png])).toBe('grid')
    expect(attachmentStripLayout([image, pdf])).toBe('list')
    expect(attachmentStripLayout([])).toBe('list')
  })
})
