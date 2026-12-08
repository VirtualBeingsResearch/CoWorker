import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { AttachmentItem, AttachmentStrip } from '../src/patterns/AttachmentStrip.js'
import { MessageBubble } from '../src/patterns/MessageBubble.js'

it('keeps message metadata, escaped bidirectional text, and native attachment links in order', () => {
  const html = renderToStaticMarkup(
    createElement(MessageBubble, {
      className: 'message',
      text: 'שלום\n<tag>',
      header: createElement('time', { dateTime: '2026-12-08' }, 'Today'),
      attachments: createElement(AttachmentStrip, {
        layout: 'grid',
        children: createElement(AttachmentItem, {
          children: createElement('a', { href: '/photo.png', download: 'photo.png' }, 'Photo'),
        }),
      }),
    }),
  )
  expect(html).toMatch(
    /^<article class="message"><time[^>]*>Today<\/time><span[^>]*dir="auto">שלום\n&lt;tag&gt;<\/span><ul role="list"[^>]*><li[^>]*><a href="\/photo\.png" download="photo\.png">Photo<\/a><\/li><\/ul><\/article>$/,
  )
})

it('allows inline room message text to render as a paragraph and omit empty bubbles', () => {
  expect(renderToStaticMarkup(createElement(MessageBubble, { as: 'p', text: '房间' }))).toMatch(
    /^<p[^>]*dir="auto">房间<\/p>$/,
  )
  expect(
    renderToStaticMarkup(createElement(MessageBubble, { as: 'p', text: '', hideEmpty: true })),
  ).toBe('')
})
