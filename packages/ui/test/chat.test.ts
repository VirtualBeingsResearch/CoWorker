import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { ChatComposer } from '../src/patterns/Chat.js'
import { ChatMessageText } from '../src/patterns/ChatMessageText.js'
import { composerDocumentFromText } from '../src/patterns/composerDocument.js'

it('renders bidirectional message text without interpreting user markup', () => {
  const html = renderToStaticMarkup(
    createElement(ChatMessageText, { as: 'span', children: 'שלום\n<tag>' }),
  )
  expect(html).toMatch(/<span[^>]*dir="auto">שלום\n&lt;tag&gt;<\/span>/)
})

it('renders composer header, rich inline editor, tools, and send button in order', () => {
  const html = renderToStaticMarkup(
    createElement(ChatComposer, {
      onSubmit: () => {},
      header: createElement('div', { className: 'composer-quote' }, '引用'),
      editor: {
        id: 'composer-editor',
        value: composerDocumentFromText('草稿'),
        onChange: () => {},
        'aria-label': '消息',
      },
      send: { children: '发送' },
      tools: createElement('span', null, '附件'),
    }),
  )
  expect(html).toContain('class="composer-quote"')
  expect(html).toContain('role="textbox"')
  expect(html).toContain('id="composer-editor"')
  expect(html).toMatch(
    /<div><span[^>]*>附件<\/span><button[^>]*type="submit"[^>]*>发送<\/button><\/div>/,
  )
})

it('keeps the send button bare when no tools or actions class are given', () => {
  const html = renderToStaticMarkup(
    createElement(ChatComposer, {
      onSubmit: () => {},
      editor: {
        value: composerDocumentFromText(''),
        onChange: () => {},
        'aria-label': '消息',
      },
      send: { children: '发送' },
    }),
  )
  expect(html).toMatch(/<button[^>]*type="submit"[^>]*>发送<\/button><\/form>/)
})

it('still wraps the actions when only an actions class is given', () => {
  const html = renderToStaticMarkup(
    createElement(ChatComposer, {
      onSubmit: () => {},
      actionsClassName: 'composer-actions',
      editor: {
        value: composerDocumentFromText(''),
        onChange: () => {},
        'aria-label': '消息',
      },
      send: { children: '发送' },
    }),
  )
  expect(html).toMatch(/<div class="composer-actions"><button[^>]*type="submit"/)
})
