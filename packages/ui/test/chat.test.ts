import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { ChatComposer, ChatMessageText } from '../src/patterns/Chat.js'

it('keeps the chat label associated with the input and blocks unavailable sends', () => {
  const html = renderToStaticMarkup(
    createElement(ChatComposer, {
      onSubmit: () => {},
      input: { id: 'message', value: 'draft', readOnly: true, 'aria-describedby': 'hint' },
      label: createElement('label', { htmlFor: 'message' }, 'Message'),
      send: { disabled: true, children: 'Send' },
      children: createElement('p', { id: 'hint' }, 'Delivery info'),
    }),
  )
  expect(html).toMatch(/<label for="message">Message<\/label>/)
  expect(html).toMatch(
    /<textarea[^>]*id="message"[^>]*aria-describedby="hint"[^>]*>draft<\/textarea>/,
  )
  expect(html).toMatch(/<button[^>]*disabled=""[^>]*type="submit"[^>]*>Send<\/button>/)
  expect(html).toContain('<p id="hint">Delivery info</p>')
})

it('renders bidirectional message text without interpreting user markup', () => {
  const html = renderToStaticMarkup(
    createElement(ChatMessageText, { as: 'span', children: 'שלום\n<tag>' }),
  )
  expect(html).toMatch(/<span[^>]*dir="auto">שלום\n&lt;tag&gt;<\/span>/)
})
