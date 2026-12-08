import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { ConnectionIndicator, StateDot, Tag } from '../src/primitives/Status.js'

it('renders a read-only tag with its visible label and semantic tone', () => {
  const html = renderToStaticMarkup(createElement(Tag, { tone: 'warning', children: 'Retiring' }))
  expect(html).toMatch(/^<span[^>]+data-cw-tone="warning">Retiring<\/span>$/)
  expect(html).not.toMatch(/\b(?:role|tabindex|aria-pressed)=/i)
})

it('names a standalone dot and hides the redundant marker within a connection label', () => {
  const standalone = renderToStaticMarkup(createElement(StateDot, { label: '休眠' }))
  expect(standalone).toContain('role="img" aria-label="休眠"')
  expect(standalone).not.toContain('aria-hidden')
  const connection = renderToStaticMarkup(
    createElement(ConnectionIndicator, { tone: 'success', label: 'Connected' }),
  )
  expect(connection).toContain('aria-hidden="true"></span>Connected</span>')
  expect(connection).not.toMatch(/(?:aria-live|aria-label|role)=/)
})
