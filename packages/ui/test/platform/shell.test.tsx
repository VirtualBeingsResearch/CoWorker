/**
 * The interface as a page is first given it — the resource column, the page
 * and the drawer — read as markup before anything is asked of the host: three
 * columns on a page of a server, and the same three beside DeepSeek Harness's
 * own. Every place a person can be is shown in both languages, saying only
 * what the catalogs say.
 */
import { renderWithI18n } from './support/i18n.js'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ConnectedAccountRegistry,
  type ConnectedAccount,
  type Session,
} from '../../../platform-ui/src/client/accounts.js'
import { PlatformClient } from '../../../platform-ui/src/client/client.js'
import { PlatformFailure } from '../../../platform-ui/src/client/protocol.js'
import type { Bearer } from '../../../platform-ui/src/client/signIn.js'
import { PlatformInterface, type PlatformInterfaceProps } from '../../../platform-ui/src/index.js'
import { setLocale } from './support/i18n.js'
import type { HostCapabilities, MeView, SpaceView } from '../../../platform-ui/src/types.js'
import { HostMark } from '@coworker/ui/platform'

/** Class names are styling detail; these tests assert the structure, data hooks, and content. */
const unclassed = (html: string): string => html.replace(/ class="[^"]*"/g, '')
const renderToStaticMarkup = (node: Parameters<typeof renderWithI18n>[0]) =>
  unclassed(renderWithI18n(node))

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

/** Nothing is asked of the host to show a page: a page is shown, and then reads what it shows. */
const nothing: typeof fetch = async () => {
  throw new Error('a page was asked of the host before it was shown')
}
const bearer: Bearer = { origin: 'https://a.test', kind: 'web', token: async () => 'tok' }
const at = (hash: string): PlatformInterfaceProps['address'] => ({
  read: () => hash,
  write: () => undefined,
  listen: () => () => undefined,
})

/** The interface at a place, as markup. */
const shown = (props: Partial<PlatformInterfaceProps> = {}): string =>
  renderToStaticMarkup(
    <PlatformInterface
      client={new PlatformClient(bearer, { fetchImpl: nothing })}
      me={ME}
      capabilities={CAPABILITIES}
      mode="web"
      locale="zh-CN"
      address={at('#/space/spc_1')}
      {...props}
    />,
  )

/** Where a person can be. */
const PLACES = [
  '#/inbox',
  '#/settings',
  '#/space/spc_1',
  '#/space/spc_1/doc/doc_1',
  '#/space/spc_1/work/w_1',
  '#/space/spc_1/board/prj_1',
  '#/space/spc_1/drive',
  '#/space/spc_1/drive/folder_1',
  '#/space/spc_1/room/room_1',
  '#/space/spc_1/migration',
]

describe('the shell of the interface', () => {
  afterEach(() => {
    setLocale('zh-CN')
  })

  it('is the resource column, the page, and the drawer — which is closed', () => {
    setLocale('zh-CN')
    const html = shown()
    expect(
      html.startsWith(
        '<div data-cw-shell="true" data-pw-mode="web" data-pw-drawer="closed" data-pw-menu="closed">',
      ),
    ).toBe(true)
    expect(html).toContain('<nav data-cw-column')
    expect(html).toContain('<main data-cw-main')
    expect(html).not.toContain('data-cw-drawer')
    // The resource column is the same element for as long as the interface is shown.
    expect(html.match(/<nav data-cw-column/g)).toHaveLength(1)
  })

  it('ends the resource column in the global tools: the inbox, the settings, what can be created, and the account', () => {
    setLocale('zh-CN')
    const html = shown()
    const column = html.slice(html.indexOf('<nav data-cw-column'), html.indexOf('</nav>'))
    const tools = column.slice(column.indexOf('<div data-cw-tools'))
    const foot = [
      'data-pw-tool="inbox"',
      'data-pw-tool="settings"',
      'data-pw-tool="create"',
      'data-cw-tool-account',
    ].map((mark) => tools.indexOf(mark))
    expect(foot.every((at) => at >= 0)).toBe(true)
    expect(foot).toEqual([...foot].sort((a, b) => a - b))
    // After what the Space holds, and after a call, which comes before all of them.
    expect(column.indexOf('data-cw-tree')).toBeLessThan(column.indexOf('<div data-cw-tools'))
    expect(tools).toContain('统一收件箱')
    expect(tools).toContain('账号与节点设置')
    expect(html.match(/data-pw-tool="inbox"/g)).toHaveLength(1)
  })

  it('is the same three columns beside another sidebar, with a call kept at the foot of the first', () => {
    setLocale('zh-CN')
    const html = shown({
      mode: 'desktop',
      address: undefined,
      capabilities: { ...CAPABILITIES, kind: 'desktop' },
      call: { room: '设计评审', participants: 3 },
      onLeaveCall: () => undefined,
    })
    expect(
      html.startsWith(
        '<div data-cw-shell="true" data-pw-mode="desktop" data-pw-drawer="closed" data-pw-menu="closed">',
      ),
    ).toBe(true)
    expect(html).toContain('<nav data-cw-column')
    expect(html).toContain('<main data-cw-main')
    expect(html.match(/<nav data-cw-column/g)).toHaveLength(1)
    const column = html.slice(html.indexOf('<nav data-cw-column'), html.indexOf('</nav>'))
    const tools = column.slice(column.indexOf('<div data-cw-tools'))
    // The call is above every tool, and the tools are the same ones.
    expect(tools.indexOf('data-cw-call')).toBeLessThan(tools.indexOf('data-pw-tool="inbox"'))
    expect(tools).toContain('设计评审')
    expect(tools).toContain('3 人')
    expect(tools).toContain('data-cw-call-hang')
    expect(column).toContain('data-pw-tool="settings"')
    expect(column).toContain('data-cw-tool-account')
    // With no address to be read from, it opens at the first Space.
    expect(html).toContain('data-pw-page="overview"')
  })

  /** The tools at the foot of the column, of the interface shown beside another sidebar with a call going on. */
  const toolsOf = (call: NonNullable<PlatformInterfaceProps['call']>): string => {
    setLocale('zh-CN')
    const html = shown({ mode: 'desktop', address: undefined, call, onLeaveCall: () => undefined })
    const column = html.slice(html.indexOf('<nav data-cw-column'), html.indexOf('</nav>'))
    return column.slice(column.indexOf('<div data-cw-tools'))
  }
  const toggles = (tools: string): string[] =>
    [...tools.matchAll(/data-pw-call-toggle="(\w+)"/g)].map((found) => found[1]!)
  const pressing = (tools: string, kind: string): string | undefined =>
    tools.match(new RegExp(`aria-pressed="(true|false)"[^>]*data-pw-call-toggle="${kind}"`))?.[1] ??
    tools.match(new RegExp(`data-pw-call-toggle="${kind}"[^>]*aria-pressed="(true|false)"`))?.[1]

  it('offers the call’s own controls where the host has the call, each saying whether it is on', () => {
    const tools = toolsOf({
      room: '设计评审',
      participants: 2,
      controls: {
        on: { microphone: true, camera: false, screen: false },
        mayShare: true,
        toggle: () => undefined,
      },
    })
    // The microphone, the camera and the screen, in that order, and the way out after them.
    expect(toggles(tools)).toEqual(['microphone', 'camera', 'screen'])
    expect(tools.indexOf('data-pw-call-toggle="screen"')).toBeLessThan(
      tools.indexOf('data-cw-call-hang'),
    )
    for (const kind of ['microphone', 'camera', 'screen']) {
      expect(tools, kind).toContain(`data-pw-call-toggle="${kind}"`)
      expect(tools, kind).toContain('aria-pressed=')
    }
    expect(pressing(tools, 'microphone')).toBe('true')
    expect(pressing(tools, 'camera')).toBe('false')
    expect(pressing(tools, 'screen')).toBe('false')
    // …and only the one that is on is drawn as on.
    expect(tools.match(/data-cw-on="true"/g)).toEqual(['data-cw-on="true"'])
    for (const word of ['麦克风', '摄像头', '共享屏幕']) expect(tools).toContain(word)
  })

  it('offers no control that would do nothing: where the host has not the call, or the person may send nothing in it', () => {
    // A host that only says there is a call.
    const said = toolsOf({ room: '设计评审', participants: 2 })
    expect(toggles(said)).toEqual([])
    expect(said).toContain('data-cw-call-hang')
    expect(said).not.toContain('麦克风')
    // …and a call the person may listen to and send nothing in.
    const listening = toolsOf({
      room: '设计评审',
      participants: 2,
      controls: {
        on: { microphone: false, camera: false, screen: false },
        mayShare: false,
        toggle: () => undefined,
      },
    })
    expect(toggles(listening)).toEqual([])
    expect(listening).toContain('data-cw-call-hang')
  })

  it('shows, beside the inbox and whatever Space is shown, the way to every conversation the host has — and no way where it has none', () => {
    setLocale('zh-CN')
    const withThem = shown({
      mode: 'desktop',
      address: undefined,
      openConversations: () => undefined,
    })
    const column = withThem.slice(
      withThem.indexOf('<nav data-cw-column'),
      withThem.indexOf('</nav>'),
    )
    expect(column).toContain('data-pw-conversations')
    expect(column).toContain('全部会话')
    // With the tools at the foot, right after the inbox — not among the rows of one Space, which not everyone has.
    const tools = column.indexOf('data-cw-tools')
    expect(tools).toBeGreaterThan(column.indexOf('data-cw-tree-row'))
    expect(column.indexOf('data-pw-conversations')).toBeGreaterThan(
      column.indexOf('data-pw-tool="inbox"'),
    )
    expect(tools).toBeLessThan(column.indexOf('data-pw-conversations'))
    expect(shown()).not.toContain('data-pw-conversations')
    setLocale('en')
    expect(
      shown({ mode: 'desktop', address: undefined, openConversations: () => undefined }),
    ).toContain('All conversations')
  })

  it('says whose page it is, on trust: the host that keeps it', () => {
    setLocale('zh-CN')
    expect(shown()).toContain('Host: a.test')
    expect(renderToStaticMarkup(<HostMark domain="a.test" />)).toBe(
      '<span data-cw-trust="true" title="这里显示内容所倚靠的安全级别：空间自己的端到端加密，或保管它的宿主。"><span data-cw-trust-mark="true" aria-hidden="true">◌</span>Host: a.test</span>',
    )
    // Said in the open only where a Space is locked by its own end-to-end encryption.
    expect(renderToStaticMarkup(<HostMark domain="a.test" encrypted />)).toContain('✓')
    expect(renderToStaticMarkup(<HostMark domain="a.test" encrypted />)).toContain('E2EE 已保护')
    expect(renderToStaticMarkup(<HostMark domain="a.test" />)).not.toContain('E2EE')
  })

  it('says there is no Space yet, and offers to make one', () => {
    setLocale('zh-CN')
    const html = shown({ me: { ...ME, spaces: [] }, address: undefined })
    expect(html).toContain('还没有空间')
    expect(html).toContain('创建协作空间')
    expect(html).toContain('data-pw-page="inbox"')
    expect(html).not.toContain('data-cw-tree')
    // With no Space to show a tree of, the host's conversations are still one row away.
    const withThem = shown({
      me: { ...ME, spaces: [] },
      address: undefined,
      openConversations: () => undefined,
    })
    expect(withThem).toContain('data-pw-conversations')
    expect(withThem).toContain('全部会话')
  })
})

describe('every place a person can be', () => {
  afterEach(() => {
    setLocale('zh-CN')
  })

  it.each(PLACES)(
    'is shown at %s, in both languages and on both kinds of host, saying only what the catalogs say',
    (hash) => {
      for (const locale of ['zh-CN', 'en'] as const) {
        setLocale(locale)
        for (const mode of ['web', 'desktop'] as const) {
          const html = shown({ locale, mode, address: at(hash) })
          // Not a key, not a name left to be filled, and no mark of what a collaborator is.
          expect(html, `${mode} ${locale} ${hash}`).not.toContain('platform.ui.')
          expect(html, `${mode} ${locale} ${hash}`).not.toContain('{{')
          expect(html, `${mode} ${locale} ${hash}`).not.toMatch(
            /robot|android|🤖|机器人|\bAI\b|data-pw-kind/i,
          )
          expect(html, `${mode} ${locale} ${hash}`).not.toContain('sign_in_begun')
        }
      }
    },
  )

  it('is the page for it', () => {
    setLocale('zh-CN')
    const page = (hash: string): string | null =>
      shown({ address: at(hash) }).match(/data-pw-page="([a-z-]+)"/)?.[1] ?? null
    expect(PLACES.map(page)).toEqual([
      'inbox',
      'settings',
      'overview',
      'doc',
      'work',
      'board',
      'drive',
      'drive',
      'room',
      'migration',
    ])
  })

  it('is read in the language the person reads', () => {
    setLocale('zh-CN')
    expect(shown({ address: at('#/inbox') })).toContain('统一收件箱')
    setLocale('en')
    const english = shown({ address: at('#/inbox') })
    expect(english).toContain('Inbox')
    expect(english).not.toContain('统一收件箱')
  })
})

const OSS = 'https://oss.org'
const OLD = 'https://old.example'
/** A Space on another platform, as the account there is in it. */
const SPACE_OSS: SpaceView = {
  ...SPACE,
  uri: 'space:spc_oss',
  space_id: 'spc_oss',
  name: '开源',
  host_node_id: 'node_oss',
  host_domain: 'oss.org',
}

/**
 * A page connected on two other platforms, as the registry holds it once
 * every account is read: the page's own, standing; one other, standing; and
 * one whose session ran out and was never read. Nothing is asked of anything
 * to show it.
 */
function connected(desktop = false): {
  registry: ConnectedAccountRegistry
  home: ConnectedAccount
  oss: ConnectedAccount
  old: ConnectedAccount
} {
  const session = (origin: string, kind: 'web' | 'desktop' = 'web'): Session => ({
    bearer: { origin, kind, token: async () => `tok@${origin}` },
    // A desktop's session is its host's to begin again and to end.
    ...(kind === 'desktop'
      ? { signOut: () => Promise.resolve() }
      : { signInAgain: () => Promise.resolve(), signOut: () => Promise.resolve() }),
  })
  const registry = new ConnectedAccountRegistry({
    keep: {
      getItem: () => JSON.stringify([{ origin: OSS }, { origin: OLD }]),
      setItem: () => undefined,
      removeItem: () => undefined,
    },
    home: desktop ? session('http://127.0.0.1:51234', 'desktop') : session('https://a.test'),
    remote: (host) => session(host.origin),
  })
  const [home, oss, old] = registry.all()
  if (!home || !oss || !old) throw new Error('the page was not connected as it was made')
  home.me = ME
  home.state = 'live'
  oss.me = {
    ...ME,
    account: { ...ME.account, account_id: 'acc_oss', home_domain: 'oss.org' },
    spaces: [SPACE_OSS],
  }
  oss.state = 'live'
  old.me = null
  old.state = 'expired'
  return { registry, home, oss, old }
}

describe('connected as several accounts at once', () => {
  afterEach(() => {
    setLocale('zh-CN')
  })

  it('lists every platform the page is connected on in the settings, each with what can be done about it', () => {
    const { registry } = connected()
    const html = shown({ accounts: registry, address: at('#/settings') })
    expect(html).toContain('data-pw-settings="platforms"')
    expect(html).toContain('已连接的平台')
    const listed = [...html.matchAll(/data-pw-connected="([^"]+)"/g)].map((found) => found[1])
    expect(listed).toEqual(['https://a.test', OSS, OLD])
    // Who the account is where that was read; where it is where it was not.
    expect(html).toContain('nick@a.test')
    expect(html).toContain('nick@oss.org')
    /** What is said of one account, from its own row to the next one's. */
    const rowOf = (id: string): string => {
      const from = html.indexOf(`data-pw-connected="${id}"`)
      const next = html.indexOf('data-pw-connected=', from + 1)
      return html.slice(from, next > 0 ? next : html.indexOf('</ul>', from))
    }
    // An account whose session ran out says so, and is signed in again by itself.
    expect(rowOf(OLD)).toContain('会话已失效')
    expect(rowOf(OLD)).toContain('data-pw-account-again')
    expect(rowOf(OLD)).toContain('重新登录')
    // Only a platform the page signed in to is forgotten by the page; the page's own host's is not.
    expect(rowOf('https://a.test')).not.toContain('data-pw-account-forget')
    expect(rowOf('https://a.test')).not.toContain('data-pw-account-again')
    expect(rowOf(OSS)).toContain('data-pw-account-forget')
    expect(html.match(/data-pw-account-forget/g)).toHaveLength(2)
    expect(html.match(/data-pw-account-again/g)).toHaveLength(1)
    setLocale('en')
    const english = shown({ accounts: registry, address: at('#/settings') })
    expect(english).toContain('Connected platforms')
    expect(english).toContain('Sign in again')
    expect(english).toContain('Forget this account')
    expect(english).not.toContain('重新登录')
  })

  it('adds another platform from the list of Spaces where several can be held, and not from the settings again', () => {
    const { registry } = connected()
    const session = { signOut: () => Promise.resolve(), signInAgain: () => Promise.resolve() }
    // With one account, the settings offer to sign in to this host again, as the same account or as another.
    expect(shown({ address: at('#/settings'), session })).toContain('data-pw-add-account')
    // With several held, another platform is added from the list of Spaces.
    const html = shown({ address: at('#/settings'), session, accounts: registry })
    expect(html).not.toContain('data-pw-add-account')
    expect(html).toContain('data-pw-settings="platforms"')
  })

  it('calls the account a desktop handed out the device’s own, which nothing here can begin again', () => {
    const { registry } = connected(true)
    expect(registry.home().source).toBe('desktop')
    const html = shown({ accounts: registry, mode: 'desktop', address: at('#/settings') })
    expect(html).toContain('data-pw-connected="http://127.0.0.1:51234"')
    expect(html).toContain('本机托管')
    expect(html).not.toContain('当前账号')
    setLocale('en')
    expect(shown({ accounts: registry, mode: 'desktop', address: at('#/settings') })).toContain(
      'on this device',
    )
  })

  it('says in the inbox which account’s could not be read, and says nothing where every one was', () => {
    const { registry, oss, old } = connected()
    expect(shown({ accounts: registry, address: at('#/inbox') })).not.toContain(
      'data-pw-inbox-unread',
    )
    // An account that was not read is named by where it is.
    registry.unreadable = [
      { account: oss, failure: new PlatformFailure(403, 'forbidden', 'no') },
      { account: old, failure: new PlatformFailure(0, 'offline', 'offline') },
    ]
    const banner = (html: string): string =>
      html.slice(html.indexOf('data-pw-inbox-unread'), html.indexOf('role="tablist"'))
    const html = shown({ accounts: registry, address: at('#/inbox') })
    expect(banner(html)).toContain('nick@oss.org 的收件箱没有读到。')
    expect(banner(html)).toContain(`${OLD} 的收件箱没有读到。`)
    setLocale('en')
    expect(banner(shown({ accounts: registry, address: at('#/inbox') }))).toContain(
      'The inbox of nick@oss.org could not be read.',
    )
  })

  it('shows every place, in both languages and on both kinds of host, saying only what the catalogs say', () => {
    const { registry, oss } = connected()
    registry.unreadable = [{ account: oss, failure: new PlatformFailure(0, 'offline', 'offline') }]
    for (const locale of ['zh-CN', 'en'] as const) {
      setLocale(locale)
      for (const mode of ['web', 'desktop'] as const) {
        for (const hash of [...PLACES, `#/space/${SPACE_OSS.space_id}`]) {
          const html = shown({ accounts: registry, locale, mode, address: at(hash) })
          expect(html, `${mode} ${locale} ${hash}`).not.toContain('platform.ui.')
          expect(html, `${mode} ${locale} ${hash}`).not.toContain('{{')
          expect(html, `${mode} ${locale} ${hash}`).not.toMatch(
            /robot|android|🤖|机器人|\bAI\b|data-pw-kind/i,
          )
        }
      }
    }
    // The Space of the other platform is a page like any other.
    setLocale('zh-CN')
    const html = shown({ accounts: registry, address: at(`#/space/${SPACE_OSS.space_id}`) })
    expect(html).toContain('data-pw-page="overview"')
    expect(html).toContain('oss.org')
  })

  it('is drawn with the design’s own tokens, with several accounts, as with one', () => {
    const { registry } = connected()
    for (const hash of PLACES) {
      const html = shown({ accounts: registry, address: at(hash) })
      for (const [, style] of html.matchAll(/ style="([^"]*)"/g))
        expect(style, hash).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i)
    }
  })
})

describe('a person and a partner', () => {
  afterEach(() => {
    setLocale('zh-CN')
  })

  it('are shown the same page', () => {
    setLocale('zh-CN')
    for (const hash of PLACES) {
      const html = shown({ address: at(hash) })
      // The same account, read by the host as a partner instead of a person.
      const partner = shown({
        address: at(hash),
        me: { ...ME, account: { ...ME.account, kind: 'agent' } },
      })
      expect(partner, hash).toBe(html)
      expect(html, hash).not.toMatch(/human|agent/i)
    }
  })
})

describe('how it is drawn', () => {
  it('is drawn with the design’s own tokens, and with no colour of its own', () => {
    setLocale('zh-CN')
    for (const hash of PLACES) {
      const html = shown({ address: at(hash) })
      for (const [, style] of html.matchAll(/ style="([^"]*)"/g))
        expect(style, hash).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i)
    }
  })
})
