import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { ChatMessageText } from '../src/patterns/ChatMessageText.js'

it('renders bidirectional message text without interpreting user markup', () => {
  const html = renderToStaticMarkup(
    createElement(ChatMessageText, { as: 'span', children: 'שלום\n<tag>' }),
  )
  expect(html).toMatch(/<span[^>]*dir="auto">שלום\n&lt;tag&gt;<\/span>/)
})
