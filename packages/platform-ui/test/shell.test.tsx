/**
 * The interface as a page is first given it — the resource column, the page
 * and the drawer — read as markup before anything is asked of the host: three
 * columns on a page of a server, and the same three beside DeepSeek Harness's
 * own. Every place a person can be is shown in both languages, saying only
 * what the catalogs say.
 */
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { PlatformClient } from '../src/client/client.js'
import type { Bearer } from '../src/client/signIn.js'
import { PlatformInterface, type PlatformInterfaceProps } from '../src/index.js'
import { setLocale } from '../src/strings.js'
import type { HostCapabilities, MeView, SpaceView } from '../src/types.js'
import { HostMark } from '../src/ui/shell.js'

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
        '<div class="pw" data-pw-mode="web" data-pw-drawer="closed" data-pw-menu="closed">',
      ),
    ).toBe(true)
    expect(html).toContain('<nav class="pw-column"')
    expect(html).toContain('<main class="pw-main"')
    expect(html).not.toContain('class="pw-drawer"')
    // The resource column is the same element for as long as the interface is shown.
    expect(html.match(/<nav class="pw-column"/g)).toHaveLength(1)
  })

  it('ends the resource column in the global tools: the inbox, the settings, what can be created, and the account', () => {
    setLocale('zh-CN')
    const html = shown()
    const column = html.slice(html.indexOf('<nav class="pw-column"'), html.indexOf('</nav>'))
    const tools = column.slice(column.indexOf('<div class="pw-tools">'))
    const foot = [
      'data-pw-tool="inbox"',
      'data-pw-tool="settings"',
      'data-pw-tool="create"',
      'pw-tool-account',
    ].map((mark) => tools.indexOf(mark))
    expect(foot.every((at) => at >= 0)).toBe(true)
    expect(foot).toEqual([...foot].sort((a, b) => a - b))
    // After what the Space holds, and after a call, which comes before all of them.
    expect(column.indexOf('class="pw-tree"')).toBeLessThan(column.indexOf('<div class="pw-tools">'))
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
        '<div class="pw" data-pw-mode="desktop" data-pw-drawer="closed" data-pw-menu="closed">',
      ),
    ).toBe(true)
    expect(html).toContain('<nav class="pw-column"')
    expect(html).toContain('<main class="pw-main"')
    expect(html.match(/<nav class="pw-column"/g)).toHaveLength(1)
    const column = html.slice(html.indexOf('<nav class="pw-column"'), html.indexOf('</nav>'))
    const tools = column.slice(column.indexOf('<div class="pw-tools">'))
    // The call is above every tool, and the tools are the same ones.
    expect(tools.indexOf('class="pw-call"')).toBeLessThan(tools.indexOf('data-pw-tool="inbox"'))
    expect(tools).toContain('设计评审')
    expect(tools).toContain('3 人')
    expect(tools).toContain('pw-call-hang')
    expect(column).toContain('data-pw-tool="settings"')
    expect(column).toContain('pw-tool-account')
    // With no address to be read from, it opens at the first Space.
    expect(html).toContain('data-pw-page="overview"')
  })

  /** The tools at the foot of the column, of the interface shown beside another sidebar with a call going on. */
  const toolsOf = (call: NonNullable<PlatformInterfaceProps['call']>): string => {
    setLocale('zh-CN')
    const html = shown({ mode: 'desktop', address: undefined, call, onLeaveCall: () => undefined })
    const column = html.slice(html.indexOf('<nav class="pw-column"'), html.indexOf('</nav>'))
    return column.slice(column.indexOf('<div class="pw-tools">'))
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
      tools.indexOf('pw-call-hang'),
    )
    for (const kind of ['microphone', 'camera', 'screen']) {
      expect(tools, kind).toContain(`data-pw-call-toggle="${kind}"`)
      expect(tools, kind).toContain('aria-pressed=')
    }
    expect(pressing(tools, 'microphone')).toBe('true')
    expect(pressing(tools, 'camera')).toBe('false')
    expect(pressing(tools, 'screen')).toBe('false')
    // …and only the one that is on is drawn as on.
    expect(tools.match(/class="pw-call-\w+ is-on"/g)).toEqual(['class="pw-call-microphone is-on"'])
    for (const word of ['麦克风', '摄像头', '共享屏幕']) expect(tools).toContain(word)
  })

  it('offers no control that would do nothing: where the host has not the call, or the person may send nothing in it', () => {
    // A host that only says there is a call.
    const said = toolsOf({ room: '设计评审', participants: 2 })
    expect(toggles(said)).toEqual([])
    expect(said).toContain('pw-call-hang')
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
    expect(listening).toContain('pw-call-hang')
  })

  it('shows, beside the inbox and whatever Space is shown, the way to every conversation the host has — and no way where it has none', () => {
    setLocale('zh-CN')
    const withThem = shown({
      mode: 'desktop',
      address: undefined,
      openConversations: () => undefined,
    })
    const column = withThem.slice(
      withThem.indexOf('<nav class="pw-column"'),
      withThem.indexOf('</nav>'),
    )
    expect(column).toContain('data-pw-conversations')
    expect(column).toContain('全部会话')
    // With the tools at the foot, right after the inbox — not among the rows of one Space, which not everyone has.
    const tools = column.indexOf('class="pw-tools"')
    expect(tools).toBeGreaterThan(column.indexOf('pw-tree-row'))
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
      '<span class="pw-trust" title="这里显示内容所倚靠的安全级别：空间自己的端到端加密，或保管它的宿主。"><span class="pw-trust-mark" aria-hidden="true">◌</span>Host: a.test</span>',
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
    expect(html).not.toContain('class="pw-tree"')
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
