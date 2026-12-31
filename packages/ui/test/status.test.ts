import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { NoticeBanner } from '../src/patterns/NoticeBanner.js'
import { StepFlow, StepItem } from '../src/patterns/StepFlow.js'
import { ConnectionIndicator, StateDot, Tag } from '../src/primitives/Status.js'

it('renders a read-only tag with its visible label, semantic tone, and data hooks', () => {
  const html = renderToStaticMarkup(
    createElement(Tag, { tone: 'warning', 'data-pw-tag': 'retiring', children: 'Retiring' }),
  )
  expect(html).toMatch(
    /^<span[^>]+data-pw-tag="retiring"[^>]+data-cw-tone="warning"[^>]*>Retiring<\/span>$/,
  )
  expect(html).toContain('data-cw-shape="tag"')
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

it('renders StepFlow variants with step status semantics and decorative markers', () => {
  const inline = renderToStaticMarkup(
    createElement(
      StepFlow,
      { label: 'Migration steps', variant: 'inline' },
      createElement(StepItem, { status: 'done', marker: '✓' }, 'Export'),
      createElement(StepItem, { status: 'current', marker: '●' }, 'Verify'),
      createElement(StepItem, { status: 'pending', marker: 3 }, 'Switch'),
    ),
  )
  expect(inline).toContain('data-cw-step-flow="inline"')
  expect(inline).toContain('data-cw-step-status="done"')
  expect(inline).toContain('data-cw-step-status="current" aria-current="step"')
  expect(inline).toContain('aria-hidden="true">✓</span>')

  const cards = renderToStaticMarkup(
    createElement(StepFlow, { variant: 'cards' }, createElement(StepItem, null, 'Step 1')),
  )
  expect(cards).toContain('data-cw-step-flow="cards"')
})

it('renders NoticeBanner tones, optional heading, and trailing actions', () => {
  const simple = renderToStaticMarkup(
    createElement(NoticeBanner, { tone: 'info', role: 'note' }, 'Read-only preview'),
  )
  expect(simple).toContain('data-cw-banner="info"')
  expect(simple).toContain('role="note"')
  expect(simple).toContain('Read-only preview')

  const structured = renderToStaticMarkup(
    createElement(
      NoticeBanner,
      {
        as: 'aside',
        tone: 'warning',
        title: 'Host retiring',
        'aria-label': 'Host retiring',
        actions: createElement('button', { type: 'button' }, 'Open'),
      },
      'Move soon',
    ),
  )
  expect(structured).toMatch(/^<aside[^>]+data-cw-banner="warning"/)
  expect(structured).toContain('Host retiring')
  expect(structured).toContain('Move soon')
  expect(structured).toContain('<button type="button">Open</button>')
})
