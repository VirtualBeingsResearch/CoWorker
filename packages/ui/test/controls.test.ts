import { Fragment, createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { SegmentedTabs, SegmentedTabPanel } from '../src/primitives/SegmentedTabs.js'
import { Tabs, TabPanel } from '../src/primitives/Tabs.js'
import { Chip } from '../src/primitives/Chip.js'
import { ProgressBar } from '../src/primitives/ProgressBar.js'
import { SecretInput } from '../src/primitives/SecretInput.js'
import { SearchField } from '../src/primitives/SearchField.js'
import { SettingsRow } from '../src/patterns/Settings.js'
import { SectionCard } from '../src/patterns/SectionCard.js'
import { CopyButton } from '../src/patterns/CopyButton.js'
import { TagInput } from '../src/patterns/TagInput.js'
import { Pagination } from '../src/patterns/Pagination.js'
import { Drawer } from '../src/patterns/Drawer.js'
import { CommandPalette } from '../src/patterns/CommandPalette.js'
import { FloatingCapsule } from '../src/patterns/FloatingCapsule.js'
import { InspectorHeader } from '../src/patterns/InspectorHeader.js'
import { observeComposition } from '../src/hooks/keyboard-composition.js'
import { observeOutsideDismiss } from '../src/hooks/outsideDismiss.js'

type Handler = (event: never) => void

describe('shared overlays', () => {
  it('renders inspector context and delegates the close action to the host', () => {
    const markup = renderToStaticMarkup(
      createElement(InspectorHeader, {
        title: 'Room',
        eyebrow: 'Read-only',
        description: 'Transcript',
        close: createElement('button', { type: 'button' }, 'Close'),
      }),
    )
    expect(markup).toContain('<h2>Room</h2>')
    expect(markup).toContain('<span>Read-only</span>')
    expect(markup).toContain('<p>Transcript</p>')
    expect(markup).toContain('<button type="button">Close</button>')
  })
  it('labels the command dialog and search, and renders caller-provided commands', () => {
    const markup = renderToStaticMarkup(
      createElement(CommandPalette, {
        title: 'Palette',
        searchLabel: 'Find a command',
        closeLabel: 'Close',
        emptyLabel: 'Nothing found',
        commands: [{ id: 'settings', label: 'Settings', hint: 'Workspace', run: vi.fn() }],
        onDismiss: vi.fn(),
      }),
    )
    expect(markup).toMatch(/<dialog[^>]*aria-labelledby=/)
    expect(markup).toContain('aria-label="Find a command"')
    expect(markup).toContain('Settings')
    expect(markup).toContain('Workspace')
    expect(markup).not.toContain('Nothing found')
  })

  it('allows the host to hide and place the capsule', () => {
    const markup = renderToStaticMarkup(
      createElement(FloatingCapsule, { hidden: true, className: 'host-placement' }, 'Content'),
    )
    expect(markup).toMatch(/<div hidden="" class="[^"]*host-placement">Content<\/div>/)
  })
})

function fakeDocument() {
  const listeners = new Map<string, Set<Handler>>()
  return {
    addEventListener(type: string, handler: Handler) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)?.add(handler)
    },
    removeEventListener(type: string, handler: Handler) {
      listeners.get(type)?.delete(handler)
    },
    dispatch(type: string, event: unknown) {
      listeners.get(type)?.forEach((handler) => (handler as (event: unknown) => void)(event))
    },
    defaultView: undefined,
  }
}

describe('the composition guard state machine', () => {
  it('guards keys during a composition and the closing IME-coded key', () => {
    const document = fakeDocument()
    const observer = observeComposition(document as unknown as Document)
    const start = { isComposing: false, keyCode: 0, key: 'compositionstart' }
    document.dispatch('compositionstart', start)

    const during = { isComposing: true, keyCode: 229, key: 'a', preventDefault: vi.fn() }
    document.dispatch('keydown', during)
    expect(observer.guards(during as never)).toBe(true)
    // A live composition can still be cancelled by Escape.
    expect(observer.guardsCancel()).toBe(true)

    document.dispatch('compositionend', start)
    const closing = { isComposing: false, keyCode: 229, key: 'Enter', preventDefault: vi.fn() }
    document.dispatch('keydown', closing)
    expect(observer.guards(closing as never)).toBe(true)

    document.dispatch('keyup', closing)
    const plain = { isComposing: false, keyCode: 13, key: 'Enter', preventDefault: vi.fn() }
    document.dispatch('keydown', plain)
    expect(observer.guards(plain as never)).toBe(false)
    expect(plain.preventDefault).not.toHaveBeenCalled()
    observer.dispose()
  })

  it('guards and prevents the late Enter that immediately follows compositionend', () => {
    const document = fakeDocument()
    const observer = observeComposition(document as unknown as Document)
    document.dispatch('compositionstart', {
      isComposing: false,
      keyCode: 0,
      key: 'compositionstart',
    })
    document.dispatch('compositionend', { isComposing: false, keyCode: 0, key: 'compositionend' })

    const late = { isComposing: false, keyCode: 13, key: 'Enter', preventDefault: vi.fn() }
    document.dispatch('keydown', late)
    // The trail right after compositionend still counts as composition: the
    // guard answer is true, and the browser's submit default is prevented.
    expect(observer.guards(late as never)).toBe(true)
    expect(late.preventDefault).toHaveBeenCalled()

    document.dispatch('keyup', late)
    const after = { isComposing: false, keyCode: 13, key: 'Enter', preventDefault: vi.fn() }
    document.dispatch('keydown', after)
    expect(observer.guards(after as never)).toBe(false)
    expect(after.preventDefault).not.toHaveBeenCalled()
    observer.dispose()
  })

  it('stops guarding once pointer or focus activity breaks the composition trail', () => {
    const document = fakeDocument()
    const observer = observeComposition(document as unknown as Document)
    document.dispatch('compositionstart', {
      isComposing: false,
      keyCode: 0,
      key: 'compositionstart',
    })
    document.dispatch('compositionend', { isComposing: false, keyCode: 0, key: 'compositionend' })
    const pointer = { isComposing: false, keyCode: 0, key: 'Enter', preventDefault: vi.fn() }
    document.dispatch('pointerdown', pointer)
    document.dispatch('keydown', pointer)
    expect(observer.guards(pointer as never)).toBe(false)
    expect(pointer.preventDefault).not.toHaveBeenCalled()
    observer.dispose()
  })
})

describe('SettingsRow markup', () => {
  it('renders a div row, never a nested label, and associates a bare control automatically', () => {
    const html = renderToStaticMarkup(
      createElement(SettingsRow, {
        label: '显示名称',
        hint: '出现在状态页',
        children: createElement('input', { defaultValue: '' }),
      }),
    )
    expect(html).toMatch(/^<div[^>]*data-cw-settings-row[^>]*>/)
    expect(html).not.toContain('<label')
    const labelId = /<span id="([^"]+)">/.exec(html)?.[1]
    const controlId = /<input[^>]*id="([^"]+)"/.exec(html)?.[1]
    expect(labelId).toBeTruthy()
    expect(controlId).toBeTruthy()
    expect(html).toContain(`aria-labelledby="${labelId}"`)
    expect(labelId).not.toBe(controlId)
    expect(html).toContain('<small>出现在状态页</small>')
  })

  it('keeps caller-provided ids, htmlFor associations, and aria names', () => {
    const html = renderToStaticMarkup(
      createElement(SettingsRow, {
        label: '默认通道',
        htmlFor: 'demo-channel',
        children: createElement('input', { id: 'demo-channel', 'aria-label': '默认回复通道' }),
      }),
    )
    expect(html).toContain('id="demo-channel"')
    expect(html).not.toContain('aria-labelledby')
    expect(html).toContain('aria-label="默认回复通道"')
    expect(html).not.toMatch(/<span id=/)
  })
})

describe('SegmentedTabs markup', () => {
  it('merges caller classes and marks the selected tab with the active class', () => {
    const html = renderToStaticMarkup(
      createElement(SegmentedTabs, {
        tabsId: 'demo',
        label: '模式',
        value: 'write',
        onChange: () => {},
        className: 'demo-pill-tabs',
        options: [
          { value: 'write', label: '编辑' },
          { value: 'preview', label: '预览' },
        ],
      }),
    )
    expect(html).toContain('demo-pill-tabs')
    expect(html).toMatch(/class="[^"]*\bactive\b/)
    expect(html).toContain('aria-selected="true"')
  })

  it('keeps a Tab stop on the selected tab even when every option is disabled', () => {
    const html = renderToStaticMarkup(
      createElement(SegmentedTabs, {
        tabsId: 'demo',
        label: '模式',
        value: 'only',
        onChange: () => {},
        options: [{ value: 'only', label: '仅此一项', disabled: true }],
      }),
    )
    expect(html).toContain('tabindex="0"')
    expect(html).toContain('disabled=""')
    expect(html).toContain('aria-selected="true"')
  })

  it('associates panels with their tabs and hides inactive content', () => {
    const html = renderToStaticMarkup(
      createElement(
        Fragment,
        null,
        createElement(SegmentedTabs, {
          tabsId: 'panel-demo',
          label: '面板',
          value: 'one',
          onChange: () => {},
          options: [
            { value: 'one', label: 'One' },
            { value: 'two', label: 'Two' },
          ],
        }),
        createElement(SegmentedTabPanel, {
          tabsId: 'panel-demo',
          value: 'one',
          active: true,
          focusable: true,
          children: 'one',
        }),
        createElement(SegmentedTabPanel, {
          tabsId: 'panel-demo',
          value: 'two',
          active: false,
          children: 'two',
        }),
      ),
    )
    expect(html).toContain('id="panel-demo-tab-one"')
    expect(html).toContain('aria-controls="panel-demo-panel-one"')
    expect(html).toMatch(/id="panel-demo-panel-one"[^>]*tabindex="0"/)
    expect(html).toMatch(/id="panel-demo-panel-two"[^>]*hidden/)
  })
})

describe('decorated SearchField markup', () => {
  it('wraps the shared field in the framed search box with the caller decoration', () => {
    const html = renderToStaticMarkup(
      createElement(SearchField, {
        value: '',
        onChange: () => {},
        placeholder: '搜索',
        'aria-label': '搜索',
        decoration: {
          className: 'demo-search',
          icon: createElement('i', {}),
          clear: { label: '清除', className: 'demo-search-clear', icon: createElement('b', {}) },
        },
      }),
    )
    expect(html).toMatch(/^<div class="[^"]*search[^"]* demo-search">/)
    expect(html).toContain('data-cw-field')
    expect(html).toContain('type="search"')
    expect(html).toContain('searchIcon')
    expect(html).not.toContain('<button')
  })

  it('omits the clear button while the field is empty even when decoration provides one', () => {
    const html = renderToStaticMarkup(
      createElement(SearchField, {
        value: 'query',
        onChange: () => {},
        'aria-label': '搜索',
        decoration: {
          className: 'demo-search',
          clear: { label: '清除', className: 'demo-search-clear', icon: createElement('b', {}) },
        },
      }),
    )
    expect(html).toContain('<button')
  })
})

describe('outside dismissal', () => {
  it('dismisses when a press or focus lands outside the surfaces only', () => {
    const document = fakeDocument()
    const menu = {} as Node
    const anchor = {} as Node
    const onDismiss = vi.fn()
    const observer = observeOutsideDismiss(document as unknown as Document, {
      surfaces: () => [menu, anchor],
      onDismiss,
    })
    document.dispatch('pointerdown', { composedPath: () => [anchor, menu] })
    document.dispatch('focusin', { composedPath: () => [menu] })
    expect(onDismiss).not.toHaveBeenCalled()
    document.dispatch('pointerdown', { composedPath: () => [{}, document] })
    expect(onDismiss).toHaveBeenCalledTimes(1)
    document.dispatch('focusin', { composedPath: () => [{}, document] })
    expect(onDismiss).toHaveBeenCalledTimes(2)
    observer.dispose()
    document.dispatch('pointerdown', { composedPath: () => [{}, document] })
    expect(onDismiss).toHaveBeenCalledTimes(2)
  })

  it('dismisses when no surface exists, such as an inline menu without an anchor', () => {
    const document = fakeDocument()
    const onDismiss = vi.fn()
    const observer = observeOutsideDismiss(document as unknown as Document, {
      surfaces: () => [null, undefined],
      onDismiss,
    })
    document.dispatch('pointerdown', { composedPath: () => [{}, document] })
    expect(onDismiss).toHaveBeenCalledTimes(1)
    observer.dispose()
  })
})

describe('Phase 4 shared controls markup', () => {
  it('paints Chip tones via data-cw-tone and avoids nested buttons when both clickable and removable', () => {
    const simple = renderToStaticMarkup(
      createElement(Chip, { tone: 'warning', onClick: vi.fn() }, 'Override'),
    )
    expect(simple).toContain('data-cw-chip=""')
    expect(simple).toContain('data-cw-tone="warning"')
    expect(simple).toMatch(/^<button[^>]*type="button"/)

    const split = renderToStaticMarkup(
      createElement(
        Chip,
        { tone: 'danger', onClick: vi.fn(), onRemove: vi.fn(), removeLabel: 'Remove' },
        'Rule',
      ),
    )
    expect(split).toMatch(/^<span[^>]*data-cw-chip-split=""/)
    expect(split).toContain('data-cw-tone="danger"')
    expect(split).not.toMatch(/<button[^>]*>(?:(?!<\/button>)[\s\S])*<button/)
    expect(split.match(/<button /g)?.length).toBe(2)
  })

  it('renders TagInput without an inner form and preserves duplicate keys cleanly', () => {
    const html = renderToStaticMarkup(
      createElement(TagInput, {
        values: ['alpha', 'alpha'],
        onChange: vi.fn(),
        addLabel: 'Add tag',
        removeLabel: (v) => `Remove ${v}`,
        allowDuplicates: true,
      }),
    )
    expect(html).not.toContain('<form')
    expect(html.match(/Remove alpha/g)?.length).toBe(4)
  })

  it('marks SecretInput frame invalid and hides clear when controlled value is empty', () => {
    const empty = renderToStaticMarkup(
      createElement(SecretInput, {
        value: '',
        onChange: vi.fn(),
        showLabel: 'Show',
        hideLabel: 'Hide',
        clearLabel: 'Clear',
        'aria-invalid': true,
      }),
    )
    expect(empty).toContain('data-cw-invalid="true"')
    expect(empty).not.toContain('aria-label="Clear"')
  })

  it('omits dangling aria-controls on standalone Tabs and wires them when tabsId is given', () => {
    const standalone = renderToStaticMarkup(
      createElement(Tabs, {
        label: 'Sections',
        value: 'a',
        onChange: vi.fn(),
        options: [
          { value: 'a', label: 'Alpha', count: 3 },
          { value: 'b', label: 'Beta' },
        ],
      }),
    )
    expect(standalone).not.toContain('aria-controls=')
    expect(standalone).toContain('>3<')

    const paired = renderToStaticMarkup(
      createElement(
        Fragment,
        null,
        createElement(Tabs, {
          tabsId: 'view',
          label: 'Sections',
          value: 'a',
          onChange: vi.fn(),
          options: [{ value: 'a', label: 'Alpha' }],
        }),
        createElement(TabPanel, { tabsId: 'view', value: 'a', active: true, children: 'Body' }),
      ),
    )
    expect(paired).toContain('aria-controls="view-panel-a"')
    expect(paired).toContain('id="view-panel-a"')
  })

  it('renders ProgressBar, SectionCard, CopyButton, Pagination, and Drawer accessibility hooks', () => {
    const bar = renderToStaticMarkup(
      createElement(ProgressBar, { value: Number.NaN, max: 100, label: 'Quota', tone: 'danger' }),
    )
    expect(bar).toContain('aria-valuenow="0"')
    expect(bar).toContain('data-cw-progress-tone="danger"')

    const card = renderToStaticMarkup(
      createElement(SectionCard, {
        title: 'Providers',
        description: 'Model endpoints',
        badge: { label: 'Hot', tone: 'success' },
        footer: createElement('span', null, 'Footer'),
        children: 'Content',
      }),
    )
    expect(card).toContain('Providers')
    expect(card).toContain('Hot')
    expect(card).toContain('Footer')

    const copyIcon = renderToStaticMarkup(
      createElement(CopyButton, {
        value: 'abc',
        label: 'Copy',
        copiedLabel: 'Copied',
        iconOnly: true,
      }),
    )
    expect(copyIcon).toContain('aria-label="Copy"')

    const pager = renderToStaticMarkup(
      createElement(Pagination, {
        mode: 'loadMore',
        hasMore: true,
        loading: false,
        onLoadMore: vi.fn(),
        loadMoreLabel: 'Load more',
        loadingLabel: 'Loading',
        summary: '10 shown',
      }),
    )
    expect(pager).toContain('Load more')
    expect(pager).toContain('10 shown')

    const drawer = renderToStaticMarkup(
      createElement(Drawer, {
        title: createElement('span', null, 'Inspect'),
        description: 'Read-only view',
        closeLabel: 'Close',
        onDismiss: vi.fn(),
        children: 'Details',
      }),
    )
    expect(drawer).toMatch(/<dialog[^>]*aria-labelledby="([^"]+)"[^>]*aria-describedby="([^"]+)"/)
  })
})
