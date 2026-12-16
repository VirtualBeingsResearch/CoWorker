/**
 * A chat of a Space, as markup: what was said, by whom and when, in the order
 * it was said — and a message's words as words, never as markup.
 */
import { renderWithI18n as renderToStaticMarkup } from './support/i18n.js'
import { afterEach, describe, expect, it } from 'vitest'
import { extractObjectUris } from '@coworker/ui/platform/uri'
import { chatOpened, type ChatStream } from '@coworker/ui/platform/models'
import { setLocale } from './support/i18n.js'
import type { ChatMessageView, ChatPageView } from '@coworker/ui/platform/types'
import { ObjectCard } from '@coworker/ui/platform'
import { Timeline } from '@coworker/ui/platform'

const said = (
  seq: number,
  actor_id: string,
  text: string,
  at = `2026-01-10T12:0${seq}:00.000Z`,
) => ({
  seq,
  at,
  actor_id,
  text,
  ...(actor_id === 'acc_1' ? { actor_name: 'Nick' } : {}),
})

const opened = (messages: ChatMessageView[], latest_seq: number | null = null): ChatStream =>
  chatOpened({
    uri: 'obj:im:spc_1:room_1',
    room: {
      kind: 'group',
      name: 'general',
      host_node_id: 'node_a',
      security_tier: 'tier1_workspace',
    },
    latest_seq: latest_seq ?? messages.at(-1)?.seq ?? null,
    messages,
  } satisfies ChatPageView)

const shown = (stream: ChatStream): string =>
  renderToStaticMarkup(
    <Timeline stream={stream} nameOf={(id) => `…${id.slice(-4)}`} mine="acc_1" locale="en" />,
  )

describe('what was said in a chat', () => {
  afterEach(() => {
    setLocale('zh-CN')
  })

  it('is said in the order it was said, each with who said it and when', () => {
    setLocale('en')
    const html = shown(opened([said(1, 'acc_1', 'First.'), said(2, 'acc_2', 'Second.')]))
    const first = html.indexOf('data-pw-chat-seq="1"')
    const second = html.indexOf('data-pw-chat-seq="2"')
    expect(first).toBeGreaterThan(-1)
    expect(first).toBeLessThan(second)
    expect(html).toContain('Nick')
    expect(html).toContain('First.')
    expect(html).toContain('…cc_2')
    expect(html).toContain('Second.')
    // Said in the person's own hours, and named as the host named the moment.
    expect(html).toContain('dateTime="2026-01-10T12:01:00.000Z"')
  })

  it('names a speaker once for as long as they go on speaking', () => {
    setLocale('en')
    const together = shown(
      opened([said(1, 'acc_1', 'One.'), said(2, 'acc_1', 'Two.', '2026-01-10T12:03:00.000Z')]),
    )
    expect(together.match(/pw-chat-name/g)).toHaveLength(1)
    expect(together.match(/pw-chat-text/g)).toHaveLength(2)
    // …and again once they were quiet for a while.
    const apart = shown(
      opened([said(1, 'acc_1', 'One.'), said(2, 'acc_1', 'Two.', '2026-01-10T13:00:00.000Z')]),
    )
    expect(apart.match(/pw-chat-name/g)).toHaveLength(2)
  })

  it('marks what the person themselves said, and not what anybody else did', () => {
    setLocale('en')
    const html = shown(opened([said(1, 'acc_1', 'Mine.'), said(2, 'acc_2', 'Theirs.')]))
    expect(html.match(/data-pw-mine="true"/g)).toHaveLength(1)
    expect(html).toContain('You')
    expect(html.indexOf('You')).toBeLessThan(html.indexOf('Mine.'))
    expect(html.indexOf('Mine.')).toBeLessThan(html.indexOf('Theirs.'))
  })

  it('keeps its line breaks, and shows on which day something was said', () => {
    setLocale('en')
    const html = shown(
      opened([
        said(1, 'acc_1', 'Over\ntwo lines.'),
        said(2, 'acc_1', 'Next day.', '2026-01-11T09:00:00.000Z'),
      ]),
    )
    expect(html).toContain('Over\ntwo lines.')
    // Each day is named where it begins.
    expect(html.match(/pw-chat-day/g)).toHaveLength(2)
    expect(html).toContain('1/10/2026')
    expect(html).toContain('1/11/2026')
  })

  it('is words, and never markup', () => {
    setLocale('en')
    const html = shown(
      opened([said(1, 'acc_2', '<img src=x onerror=alert(1)> **bold** <script>y()</script>')]),
    )
    expect(html).not.toContain('<img')
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<strong>')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt; **bold**')
  })

  it('says when nothing was said yet', () => {
    setLocale('en')
    const html = shown(opened([]))
    expect(html).toContain('Nobody has said anything yet.')
    setLocale('zh-CN')
    expect(shown(opened([]))).toContain('还没有人说过话。')
  })

  it('says that what is shown is not all of it, when the chat stood before', () => {
    setLocale('en')
    // The host answers the newest; a first message that is not the first said says there was more.
    expect(shown(opened([said(4, 'acc_1', 'Four.')]))).toContain(
      'Earlier messages are not shown here.',
    )
    expect(shown(opened([said(1, 'acc_1', 'One.')]))).not.toContain('Earlier messages')
  })

  it('extracts canonical object URIs and renders inline object cards (including redacted cards)', () => {
    setLocale('en')
    const text =
      'Please check obj:doc:spc_1:doc_1., obj:work:spc_1:wrk_2 and duplicate obj:doc:spc_1:doc_1!'
    expect(extractObjectUris(text)).toEqual(['obj:doc:spc_1:doc_1', 'obj:work:spc_1:wrk_2'])

    const html = renderToStaticMarkup(
      <Timeline
        stream={opened([said(1, 'acc_1', text)])}
        nameOf={() => 'Nick'}
        mine="acc_1"
        locale="en"
        renderCards={(uris) => (
          <ul className="pw-cards pw-cards-compact">
            {uris.map((u) => (
              <ObjectCard
                key={u}
                uri={u}
                card={
                  u === 'obj:doc:spc_1:doc_1'
                    ? { object_uri: u, state: 'ok', title: 'im-proto Network Spec' }
                    : { object_uri: u, state: 'forbidden' }
                }
              />
            ))}
          </ul>
        )}
      />,
    )
    expect(html).toContain('data-pw-chat-cards')
    expect(html).toContain('im-proto Network Spec')
    expect(html).toContain('data-pw-card="forbidden"')
  })
})
