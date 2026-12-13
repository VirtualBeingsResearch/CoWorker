import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { AttachmentItem, AttachmentStrip } from '../src/patterns/AttachmentStrip.js'
import { MessageBubble } from '../src/patterns/MessageBubble.js'

it('renders message metadata, quote, escaped markdown content, copy action, and attachments in order', () => {
  const html = renderToStaticMarkup(
    createElement(MessageBubble, {
      className: 'message',
      text: 'שלום\n<tag> **粗体**',
      header: createElement('time', { dateTime: '2026-12-08' }, 'Today'),
      quote: createElement('blockquote', null, '上一条消息'),
      copyLabel: '复制消息',
      attachments: createElement(AttachmentStrip, {
        layout: 'grid',
        children: createElement(AttachmentItem, {
          children: createElement('a', { href: '/photo.png', download: 'photo.png' }, 'Photo'),
        }),
      }),
    }),
  )
  expect(html).toMatch(/^<article class="[^"]*\bmessage\b[^"]*"[^>]*>/)
  expect(html).toContain('<time dateTime="2026-12-08">Today</time>')
  expect(html).toContain('<blockquote>上一条消息</blockquote>')
  expect(html).toContain('dir="auto"')
  expect(html).toContain('שלום')
  expect(html).toContain('&lt;tag&gt;')
  expect(html).toMatch(/<strong[^>]*>粗体<\/strong>/)
  expect(html).toContain('aria-label="复制消息"')
  expect(html).toContain('<a href="/photo.png" download="photo.png">Photo</a>')
})

it('omits empty message bubbles when hideEmpty is set and no extra content exists', () => {
  expect(renderToStaticMarkup(createElement(MessageBubble, { text: '', hideEmpty: true }))).toBe('')
})
