/**
 * The search as a page is first given it — the palette, as markup, before
 * anything is asked of the host — and the row that opens it for whoever does
 * not know the keys. What it does with keys and what it shows of an answer is
 * watched in a real browser (`test/browser`).
 */
import { renderWithI18n as renderToStaticMarkup } from './support/i18n.js'
import { afterEach, describe, expect, it } from 'vitest'
import { PlatformClient } from '../../../platform-ui/src/client/client.js'
import type { Bearer } from '../../../platform-ui/src/client/signIn.js'
import { PlatformInterface } from '../../../platform-ui/src/index.js'
import { setLocale } from './support/i18n.js'
import type { HostCapabilities, MeView, SpaceView } from '../../../platform-ui/src/types.js'
import { Palette } from '@coworker/ui/platform'
import { SurfaceProvider } from '../../../platform-ui/src/ui/surface.js'

const SPACE: SpaceView = {
  uri: 'space:spc_1',
  space_id: 'spc_1',
  name: '设计',
  host_node_id: 'node_a',
  host_domain: 'a.test',
  role: 'member',
  enabled_modules: ['im', 'doc', 'work', 'drive'],
}
const ME: MeView = {
  account: {
    account_id: 'acc_1',
    handle: 'nick',
    home_domain: 'a.test',
    kind: 'human',
    display_name: 'Nick',
    avatar_url: null,
    status: 'active',
  },
  identities: [],
  devices: [],
  spaces: [SPACE],
}
const CAPABILITIES: HostCapabilities = {
  kind: 'standalone',
  public_webhooks: false,
  oauth_issuer: 'https://a.test/oauth',
  external_login: true,
  storage: { dialect: 'postgres', blob: 's3' },
  limits: { maxFileBytes: 1, maxSpaceBytes: 2 },
}

/** Nothing is asked of the host before a question is typed. */
const nothing: typeof fetch = async () => {
  throw new Error('the host was asked before anything was typed')
}
const bearer: Bearer = { origin: 'https://a.test', kind: 'web', token: async () => 'tok' }
const address = {
  read: () => '#/space/spc_1',
  write: () => undefined,
  listen: () => () => undefined,
}

/** The palette alone, on the surface the interface gives it. */
const palette = (): string =>
  renderToStaticMarkup(
    <SurfaceProvider
      client={new PlatformClient(bearer, { fetchImpl: nothing })}
      me={ME}
      capabilities={CAPABILITIES}
      mode="web"
      locale="zh-CN"
      address={address}
    >
      <Palette close={() => undefined} open={() => undefined} />
    </SurfaceProvider>,
  )

/** The interface, with the row that opens the palette. */
const shell = (): string =>
  renderToStaticMarkup(
    <PlatformInterface
      client={new PlatformClient(bearer, { fetchImpl: nothing })}
      me={ME}
      capabilities={CAPABILITIES}
      mode="desktop"
      locale="zh-CN"
      address={address}
    />,
  )

const between = (html: string, from: string, to: string): string =>
  html.slice(html.indexOf(from), html.indexOf(to, html.indexOf(from)))

afterEach(() => {
  setLocale('zh-CN')
})

describe('the search palette', () => {
  it('is a dialog with one field to write in, focused on nothing but the question, and says how it goes away', () => {
    setLocale('zh-CN')
    const html = palette()
    expect(html).toContain('role="dialog"')
    expect(html).toContain('aria-modal="true"')
    const field = between(html, '<input', '/>')
    expect(field).toContain('role="combobox"')
    expect(field).toContain('aria-autocomplete="list"')
    expect(field).toContain('placeholder="搜索工作项、文档、消息…"')
    expect(field).toContain('data-pw-search-text')
    // Escape is written as the keyboard writes it, and said to no one twice.
    expect(html).toMatch(/<kbd[^>]*data-cw-shortcut="true"[^>]*aria-hidden="true">ESC<\/kbd>/u)
    expect(html).toContain('data-pw-search-body="idle"')
  })

  it('says what to do before anything is typed, asks nothing yet, and shows nothing found', () => {
    setLocale('zh-CN')
    const html = palette()
    expect(html).toContain('输入要找的内容：每个 Space 的所有模块都会找一遍。')
    expect(html).not.toContain('role="listbox"')
    expect(html).not.toContain('没有找到')
    setLocale('en')
    const english = palette()
    expect(english).toContain(
      'Type what you are looking for: every module of every Space is looked through.',
    )
    expect(english).toContain('placeholder="Search work items, documents, messages…"')
  })

  it('has a row in the column that opens it, saying the keys it opens with', () => {
    setLocale('zh-CN')
    const row = between(shell(), 'data-pw-tool="search"', '</button>')
    expect(row).toContain('搜索')
    // The keys as the keyboard at hand writes them: ⌘ on a Mac, Ctrl elsewhere.
    expect(row).toMatch(/(⌘K|Ctrl K)/)
    expect(row).toContain('aria-keyshortcuts="Meta+K Control+K"')
  })
})
