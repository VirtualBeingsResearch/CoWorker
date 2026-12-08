import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { MetricCard, StatGrid, TimelineFeed } from '../src/patterns/Data.js'

it('renders linked metrics as native links with the displayed values', () => {
  const metric = createElement(MetricCard, {
    className: 'operation',
    href: '?section=runtime',
    icon: createElement('svg', { 'aria-hidden': true }),
    label: 'Active tasks',
    value: 0,
    note: 'All tasks',
  })
  const html = renderToStaticMarkup(createElement(StatGrid, { children: metric }))
  expect(html).toMatch(/<a[^>]*class="[^"]*operation"[^>]*href="\?section=runtime"/)
  expect(html).toContain('<span>Active tasks</span><strong>0</strong><small>All tasks</small>')
})

it('renders a live log with the caller’s accessible label and children', () => {
  const html = renderToStaticMarkup(
    createElement(TimelineFeed, {
      'aria-labelledby': 'runtime-log-title',
      'aria-relevant': 'additions text',
      tabIndex: 0,
      children: createElement('div', null, 'Job complete'),
    }),
  )
  expect(html).toContain('role="log"')
  expect(html).toContain('aria-live="polite"')
  expect(html).toContain('aria-labelledby="runtime-log-title"')
  expect(html).toContain('aria-relevant="additions text"')
  expect(html).toContain('<div>Job complete</div>')
})
