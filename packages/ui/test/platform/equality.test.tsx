/**
 * A person and a partner are the same to the interface (TC-UI-11): the same
 * account, the same permissions, the same operations, and — read here — the
 * same picture. Nothing in what is shown says which is which: no mark of a
 * kind, no badge, no border, no word.
 *
 * And what the account may not read is shown as a lock and nothing else.
 */
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderWithI18n } from './support/i18n.js'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { setLocale } from './support/i18n.js'
import type {
  AccountSaidView,
  CommentView,
  ObjectCardView,
  ThreadView,
} from '@coworker/ui/platform/types'
import { Avatar } from '@coworker/ui/primitives'
import { ObjectCard } from '@coworker/ui/platform'
import { Thread } from '@coworker/ui/platform'

/** Class names are styling detail; these tests assert the structure, data hooks, and content. */
const unclassed = (html: string): string => html.replace(/ class="[^"]*"/g, '')
const renderToStaticMarkup = (node: Parameters<typeof renderWithI18n>[0]) =>
  unclassed(renderWithI18n(node))

const src = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'platform-ui',
  'src',
)
const sharedSrc = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'src',
  'platform',
)

/** Everything the interface is made of, by name: its source and its styles, and not the words of the catalogs. */
async function sourcesOf(dir: string, base = src): Promise<[string, string][]> {
  const out: [string, string][] = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const at = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await sourcesOf(at, base)))
    else if (/\.(ts|tsx|css)$/.test(entry.name) && !entry.name.endsWith('.d.ts'))
      out.push([path.relative(base, at).split(path.sep).join('/'), await readFile(at, 'utf8')])
  }
  return out
}

const nick: AccountSaidView = {
  account_id: 'acc_1',
  handle: 'nick',
  home_domain: 'a.test',
  display_name: 'Nick',
  kind: 'human',
}
const coworker: AccountSaidView = {
  account_id: 'acc_2',
  handle: 'coworker',
  home_domain: 'a.test',
  display_name: 'coworker',
  kind: 'agent',
}

describe('what the interface says of a collaborator', () => {
  let sources: [string, string][]
  beforeAll(async () => {
    // `types.ts` says what the host answers — and the host does say of an
    // account whether it is a person or a partner. No page reads it, and
    // nothing else in the interface says it.
    sources = [
      ...(await sourcesOf(src)).map(([name, text]): [string, string] => [`platform:${name}`, text]),
      ...(await sourcesOf(sharedSrc, sharedSrc)).map(([name, text]): [string, string] => [
        `ui:${name}`,
        text,
      ]),
    ].filter(([name]) => name !== 'platform:types.ts' && name !== 'ui:types.ts')
  })

  it('is read from the interface itself, and not from nothing', () => {
    expect(sources.length).toBeGreaterThan(20)
    expect(sources.map(([name]) => name)).toContain('ui:ui/shell.tsx')
    expect(sources.map(([name]) => name)).toContain('ui:platform.module.css')
  })

  it.each([
    ['a robot', /robot|android|🤖|机器人/i],
    ['an AI', /\bAI\b|智能体/],
    ['an agent, or a human', /'agent'|'human'|\bagent\b|\bhuman\b/i],
  ])('is never that they are %s', (_, word) => {
    for (const [name, text] of sources) expect(text, name).not.toMatch(word)
  })

  it.each([
    [/data-pw-kind/],
    [/account\.kind|account[-_]kind/i],
    [/pw-(agent|human|bot|ai|robot)/i],
    [/\bis[-_](agent|human|bot)\b/i],
    [/\bkind[-_](agent|human)\b/i],
    [/\b(isAgent|isHuman|isBot|isAI|agentBadge|humanBadge)\b/],
  ])('carries no mark of it: %s', (mark) => {
    for (const [name, text] of sources) expect(text, name).not.toMatch(mark)
  })
})

describe('what is shown of a collaborator', () => {
  afterEach(() => {
    setLocale('zh-CN')
  })

  it('is a letter on a ground, made of a name and an id and nothing else', () => {
    // A partner's picture is not asked for: there is nothing to give it but a name and an id.
    const person = renderToStaticMarkup(<Avatar name={nick.display_name} id={nick.account_id} />)
    const partner = renderToStaticMarkup(
      <Avatar name={coworker.display_name} id={coworker.account_id} />,
    )
    // The same picture — a size, a letter's size, and a ground out of the
    // design's own tokens — whoever it is; the letter is the name's and the
    // ground is chosen from the id.
    const picture = (html: string): string =>
      html
        .replace(/data-cw-avatar="[^"]*"/, 'data-cw-avatar="GROUND"')
        .replace(new RegExp('aria-hidden="true">.</span>$'), 'aria-hidden="true">L</span>')
    expect(partner).toMatch(
      /^<span [^>]*style="width:24px;height:24px;font-size:11px"[^>]*aria-hidden="true">C<\/span>$/,
    )
    expect(partner).toMatch(/data-cw-avatar="[a-z-]+"/)
    expect(partner).not.toMatch(/agent|human|robot|android/i)
    expect(picture(person)).toBe(picture(partner))
    expect(person.endsWith('aria-hidden="true">N</span>')).toBe(true)
    expect(partner.endsWith('aria-hidden="true">C</span>')).toBe(true)
  })

  it('is the same in a discussion, whoever said it, and whichever they are', () => {
    setLocale('zh-CN')
    const comment = (comment_id: string, author_id: string): CommentView => ({
      comment_id,
      thread_id: 'thr_1',
      author_id,
      body_md: '**done** by *Friday*, see [the doc](https://a.test/d)',
      created_at: '2026-01-10T12:00:00.000Z',
      deleted_at: null,
    })
    const thread: ThreadView = {
      thread: {
        thread_id: 'thr_1',
        status: 'open',
        created_by: nick.account_id,
        created_at: '2026-01-10T12:00:00.000Z',
      },
      comments: [comment('c_1', nick.account_id), comment('c_2', coworker.account_id)],
    }
    const named = (accounts: AccountSaidView[]): ((id: string) => string) => {
      const byId = new Map(accounts.map((one) => [one.account_id, one]))
      return (id) => byId.get(id)?.display_name ?? '…'
    }
    const html = renderToStaticMarkup(<Thread thread={thread} nameOf={named([nick, coworker])} />)
    // What is shown of a comment, without what is the account's own — its id,
    // its name, and the ground chosen from its id.
    const shapes = shapeOf(html)
    expect(shapes).toHaveLength(2)
    expect(shapes[1]).toBe(shapes[0])
    expect(html).not.toMatch(/robot|android|🤖|机器人|\bAI\b|human|agent|data-pw-kind/i)
    // The same words, read as they were written.
    expect(html).toContain('<span data-cw-comment-who="true">Nick</span>')
    expect(html).toContain('<span data-cw-comment-who="true">coworker</span>')
    expect(html).toContain('<strong>done</strong> by <em>Friday</em>, see ')
    // The same discussion with the kinds the other way around is the same page, to the letter.
    const turned = (one: AccountSaidView): AccountSaidView => ({
      ...one,
      kind: one.kind === 'human' ? 'agent' : 'human',
    })
    expect(
      renderToStaticMarkup(<Thread thread={thread} nameOf={named([nick, coworker].map(turned))} />),
    ).toBe(html)
  })
})

/** What is shown of each comment, without what is the account's own: its id, its name, its name's letter, and the ground chosen from its id. */
const shapeOf = (html: string): string[] =>
  [...html.matchAll(new RegExp('<article .*?</article>', 'g'))].map((one) =>
    one[0]
      .replace(/c_\d+|acc_\d+|Nick|coworker|style="[^"]*"/g, 'X')
      .replace(/data-cw-avatar="[^"]*"/g, 'data-cw-avatar="X"')
      .replace(new RegExp('aria-hidden="true">.</span>'), 'aria-hidden="true">L</span>'),
  )

describe('the card of an address', () => {
  const uri = 'obj:work:spc_1:w_1'

  it('says everything the host said of what the account may read', () => {
    setLocale('zh-CN')
    const card: ObjectCardView = {
      object_uri: uri,
      state: 'ok',
      title: 'Ship it',
      subtitle: '**done** by Friday\n\nmore',
      status: { label: 'in_progress', tone: 'success' },
      badges: ['task', 'p2'],
    }
    const html = renderToStaticMarkup(<ObjectCard uri={uri} card={card} />)
    expect(html).toContain('data-pw-card="ok"')
    expect(html).toContain(
      '<button data-cw-card-body="true" data-pw-uri="obj:work:spc_1:w_1" type="button" data-cw-button="true" data-cw-variant="plain" data-cw-size="md">',
    )
    expect(html).toContain('<span data-cw-card-title="true">Ship it</span>')
    // The subtitle is its first line, as words.
    expect(html).toContain('>done by Friday<')
    expect(html).not.toContain('<strong>')
    // What the host calls things, in the page's own words.
    expect(html).toContain('>进行中<')
    expect(html).toContain('>任务<')
    expect(html).toContain('>P2<')
    expect(html).toContain('data-cw-tone="success"')
    expect(html).not.toContain('platform.ui.')
  })

  it('has no title where the host gave none', () => {
    const html = renderToStaticMarkup(
      <ObjectCard uri={uri} card={{ object_uri: uri, state: 'ok', subtitle: 'x' }} />,
    )
    expect(html).toContain('<span data-cw-card-title="true">未命名</span>')
  })

  it.each([
    ['forbidden', '无权查看', 'Not yours to see'],
    ['not_found', '不存在或已删除', 'Not here, or deleted'],
  ] as const)(
    'shows %s as a lock and nothing else — not one word of what the host said',
    (state, zh, en) => {
      // Even where the host said more than it should have.
      const secret = 'obj:doc:spc_1:d_secret'
      const card: ObjectCardView = {
        object_uri: secret,
        state,
        module: 'doc',
        title: 'The secret plan',
        subtitle: 'by Friday',
        badges: ['confidential'],
        status: { label: 'in_progress', tone: 'success' },
        security_tier: 'internal',
      }
      setLocale('zh-CN')
      const html = renderToStaticMarkup(<ObjectCard uri={secret} card={card} />)
      expect(html).toContain(`data-pw-card="${state}"`)
      expect(html).toContain('data-cw-locked')
      expect(html).toContain(`<span data-cw-card-title="true">${zh}</span>`)
      for (const word of [
        'The secret plan',
        'by Friday',
        'confidential',
        'in_progress',
        '进行中',
        'internal',
        'data-cw-tone',
        '<button',
      ])
        expect(html, word).not.toContain(word)
      setLocale('en')
      expect(renderToStaticMarkup(<ObjectCard uri={secret} card={card} />)).toContain(en)
      setLocale('zh-CN')
    },
  )

  it('shows what may not be read the same whatever it is, and does not say what it is', () => {
    setLocale('zh-CN')
    const locked = (at: string): string =>
      renderToStaticMarkup(
        <ObjectCard
          uri={at}
          card={{ object_uri: at, state: 'forbidden', title: at === uri ? 'w' : 'd' }}
        />,
      )
    // Not the mark of its module either: a page, a piece of work, a file and a chat are one lock.
    const of = [
      'obj:doc:spc_1:d_1',
      'obj:work:spc_1:w_1',
      'obj:drive:spc_1:n_1',
      'obj:im:spc_1:room_1',
    ]
      .map(locked)
      .map((html) => html.replace(/data-pw-uri="[^"]*"/, 'data-pw-uri="X"'))
    expect(new Set(of).size).toBe(1)
  })

  it('is shown as not there where the host said nothing of the address', () => {
    setLocale('zh-CN')
    const html = renderToStaticMarkup(<ObjectCard uri="obj:doc:spc_1:d_none" />)
    expect(html).toContain('data-pw-card="missing"')
    expect(html).toContain('data-cw-locked')
    expect(html).toContain('<span data-cw-card-title="true">不存在或已删除</span>')
  })
})
