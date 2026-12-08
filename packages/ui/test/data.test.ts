import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { MetricCard, StatGrid, TimelineFeed } from '../src/patterns/Data.js'
import { DataList } from '../src/patterns/DataList.js'

it('renders named list items while preserving the caller’s native row controls', () => {
  const items = [
    { id: 'first', name: 'Ada', selected: false },
    { id: 'second', name: 'Lin 林', selected: true },
  ]
  const html = renderToStaticMarkup(
    createElement(DataList<(typeof items)[number]>, {
      'aria-label': 'Directory',
      className: 'directory',
      items,
      itemKey: (item) => item.id,
      renderItem: (item) =>
        createElement('button', { type: 'button', 'aria-pressed': item.selected }, item.name),
    }),
  )
  expect(html).toMatch(/<ul role="list" aria-label="Directory"[^>]*class="[^"]*directory"/)
  expect(html).toMatch(
    /<li[^>]*><button type="button" aria-pressed="false">Ada<\/button><\/li><li[^>]*><button type="button" aria-pressed="true">Lin 林<\/button><\/li><\/ul>/,
  )
})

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
