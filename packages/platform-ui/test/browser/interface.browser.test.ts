/*
 * The interface in a real browser, against a real host: TC-UI-01, 02, 03,
 * 05, 06, 07, 08, 10, 11 and 12, and the page's side of TC-SEC-01. Chromium
 * opens the page the web client is, the host answers on a real port, and what
 * is checked is what a person would see.
 *
 * Every test makes what it changes, so that no test stands on another.
 *
 * Skipped, and said to be, where Chromium was not installed
 * (`pnpm browser:install`).
 */
import type { Browser, Page } from 'playwright'
import { expect as watching } from 'playwright/test'
import { actorOf, type AccountRecord } from '../../../platform-core/src/account.js'
import {
  openMoveHost,
  type Listening,
  type MoveHost,
} from '../../../platform-core/test/host/migration/harness.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { browser, hashOf, idOf, pageFor, picture, ready, show, type Shown } from './page.js'

type Locale = 'zh-CN' | 'en'
/** An action's answer, before anything is read out of it. */
type Word = Record<string, unknown>

const DESK = { width: 1440, height: 900 }
const LAPTOP = { width: 1280, height: 720 }
const PHONE = { width: 390, height: 844 }
/** Long enough for a page to have read what it reads; short enough to be told it did not. */
const IN_A_MOMENT = { timeout: 15_000 }

let shown: Shown
let running: Browser
/** Another platform than the one the page is served by; `null` where Chromium was not installed. */
let other: MoveHost | null = null
let otherAt: Listening | null = null
let otherOwner: AccountRecord
let otherPeer: AccountRecord
let otherSpaceId: string
/** What the pages said that no page should: an exception, a failed request. */
const problems: string[] = []

/** What a test's page keeps for the test, in the window of the page. */
interface Kept {
  /** What the page has asked of the host and is still waiting for. */
  pending: string[]
}

/** What the page handed to its host, as the test's page was asked to keep it. */
interface Handed {
  room?: string
  leftCall?: boolean
  /** How many times a sign-in was started again from the page, where the address lets it be. */
  signedInAgain?: number
  /** What the page asked of the call, in order, where the address says the host has it. */
  toggled?: string[]
  /** Whether the page asked for every other conversation, where the address says it may. */
  conversations?: boolean
  /** Where the browser was told to go to sign in to another platform, with the page it is to come back to. */
  leftFor?: string
}

const keptOf = (page: Page): Promise<Kept> =>
  page.evaluate(() => (window as unknown as { __pw: Kept }).__pw)

const handed = (page: Page): Promise<Handed> =>
  page.evaluate(() => {
    const own = window as unknown as Handed
    return {
      room: own.room,
      leftCall: own.leftCall,
      signedInAgain: own.signedInAgain,
      toggled: own.toggled,
      conversations: own.conversations,
      leftFor: own.leftFor,
    }
  })

/** How much of the page is still waiting to be shown. */
const waitingOn = async (page: Page): Promise<number> =>
  (await keptOf(page)).pending.length +
  (await page.evaluate(() => document.querySelectorAll('.pw-skeleton, .pw-spinner').length))

const space = (): string => shown.filled.spaceId
const docId = (): string => idOf(shown.filled.pageUri)
const projectId = (): string => idOf(shown.filled.projectUri)
const itemId = (): string => idOf(shown.filled.itemUri)

/** What an action answered under a name, when it is a string — which is all these tests read. */
function said(word: Word, key: string): string {
  const value = word[key]
  if (typeof value !== 'string') throw new Error(`"${key}" was not written in the answer`)
  return value
}

/** Asks the host for an action, as the page asks it. */
const run = (
  who: AccountRecord,
  target: string,
  action: string,
  input: unknown = {},
): Promise<Word> => shown.host.run(who, target, action, input)

/** Where a piece of work stands, as the host says of it. */
const statusOf = async (uri: string): Promise<string> =>
  said((await run(shown.owner, uri, 'work.read'))['frontmatter'] as Word, 'status')

/** Makes a piece of work in the Space's project, as its owner. */
async function freshWork(title: string): Promise<{ uri: string; item_id: string; key: string }> {
  const made = await run(shown.owner, shown.filled.projectUri, 'work.create', {
    title,
    type: 'task',
    priority: 'p2',
  })
  return {
    uri: said(made, 'uri'),
    item_id: said(made, 'item_id'),
    key: said(made, 'item_key'),
  }
}

/** Makes a page in the Space, as its owner. */
async function freshDoc(title: string, markdown: string): Promise<string> {
  const made = await shown.host.platform.modules.doc.docs.create(actorOf(shown.owner), {
    space_id: space(),
    title,
    markdown,
  })
  return `obj:doc:${space()}:${made.doc_id}`
}

/** Links one thing to another, as a member links them. */
function link(from: string, to: string, snippet: string): Promise<unknown> {
  return shown.host.platform.kernel.graph.link({
    space_id: space(),
    source_uri: from,
    target_uri: to,
    relation: 'relates_to',
    context_snippet: snippet,
    created_by: shown.owner.account_id,
  })
}

/** Puts an account in a Space as any member is put in it: asked, and the account says yes. */
async function putIn(
  on: Pick<MoveHost, 'host'>,
  spaceId: string,
  owner: AccountRecord,
  who: AccountRecord,
): Promise<void> {
  const host = on.host
  const node = host.node_id
  const invited = await host.rooms.issueInvite({
    room_id: spaceId,
    host_node_id: node,
    actor: owner.account_id,
    target_node_id: node,
    target_actor: who.account_id,
  })
  if (!('invite_id' in invited)) throw new Error('the invitation was refused')
  // As on a host whose store takes a moment: the invitation is out before it is answered.
  await new Promise((done) => setTimeout(done, 5))
  const answered = await host.rooms.respondInvite(
    said(invited as Word, 'invite_id'),
    who.account_id,
    'accept',
  )
  if (!('status' in answered) || answered.status !== 'joined')
    throw new Error('the invitation was not taken')
}

/** Puts the second account in the Space the page is shown of. */
const join = (who: AccountRecord): Promise<void> => putIn(shown.host, space(), shown.owner, who)

/** Another platform's session, as the page's browser kept it before the page was opened. */
interface Held {
  origin: string
  token: string
  /** How long the token has to live, in seconds. */
  seconds?: number
}

/** Opens the page for an account, counting what it asks of the host while it is open. */
async function open(
  who: AccountRecord,
  hash: string,
  locale: Locale = 'zh-CN',
  size: { width: number; height: number } = DESK,
  more: Record<string, string> = {},
  host: Shown = shown,
  /** A refusal this page is meant to be answered with, and that is no defect. */
  expected?: (status: number, where: string) => boolean,
  /** A session on another platform the page's browser kept: the page is connected on it too. */
  held?: Held,
): Promise<Page> {
  const context = await running.newContext({ viewport: size })
  await context.addInitScript(() => {
    const kept: { pending: string[] } = { pending: [] }
    ;(window as unknown as { __pw: unknown }).__pw = kept
    const send = window.fetch.bind(window)
    window.fetch = async (input, init) => {
      const where =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      kept.pending.push(where)
      try {
        return await send(input, init)
      } finally {
        kept.pending = kept.pending.filter((one) => one !== where)
      }
    }
  })
  if (held)
    // What a page of a server keeps where a browser keeps it: the platform, and its session under its own key.
    await context.addInitScript(
      ({ origin, token, seconds }) => {
        localStorage.setItem('coworker.platform.accounts', JSON.stringify([{ origin }]))
        localStorage.setItem(
          `coworker.platform.session:${origin}`,
          JSON.stringify({
            access_token: token,
            refresh_token: null,
            expires_at: Date.now() + seconds * 1000,
          }),
        )
      },
      { origin: held.origin, token: held.token, seconds: held.seconds ?? 3_600 },
    )
  const page = await context.newPage()
  const where = `${who.handle} at ${hash}`
  page.on('pageerror', (error) => problems.push(`${where}: ${error.message}`))
  page.on('console', (message) => {
    // A resource that failed is the browser's own report of a response, which is read above — and what a page
    // was meant to be refused is no defect however the browser reports it.
    if (
      message.type() === 'error' &&
      !(
        expected &&
        (message.text().startsWith('Failed to load resource') || expected(0, message.text()))
      )
    )
      problems.push(`${where}: ${message.text()}`)
  })
  page.on('response', (response) => {
    if (response.status() >= 400 && !expected?.(response.status(), response.url()))
      problems.push(`${where}: ${response.status()} ${response.url()}`)
  })
  await page.goto(await pageFor(host, who, hash, locale, more))
  return page
}

/** Waits until the page asked for is shown and has read what it reads before it shows anything. */
async function settle(page: Page, kind: string): Promise<void> {
  await page.locator(`[data-pw-page="${kind}"]`).waitFor(IN_A_MOMENT)
  const until = Date.now() + 15_000
  for (let calm = 0; calm < 3;) {
    if (Date.now() > until) {
      // Said, and kept, so that what was still being waited for can be seen.
      const seen = {
        asked: (await keptOf(page)).pending.map((one) => one.replace(shown.url, '')),
        waiting: await page.evaluate(() =>
          [...document.querySelectorAll('.pw-skeleton, .pw-spinner')].map(
            (one) => one.parentElement?.className ?? one.className,
          ),
        ),
      }
      await picture(page, `unsettled-${kind}`)
      throw new Error(`the ${kind} page did not settle: ${JSON.stringify(seen)}`)
    }
    calm = (await waitingOn(page)) === 0 ? calm + 1 : 0
    await page.waitForTimeout(80)
  }
}

/** Waits until an editor on the page is writing with the host. */
const live = (page: Page): Promise<void> =>
  page.locator('[data-pw-editor-state="live"]').first().waitFor(IN_A_MOMENT)

const read = (page: Page): Promise<string> => page.evaluate(() => document.body.innerText)

/** Whether anything is drawn beyond the right edge of the page. */
const fits = (page: Page): Promise<boolean> =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)

/** Goes to a row of the resource column — opening the column first where it is drawn over the page. */
async function byRow(page: Page, kind: string, row: string): Promise<void> {
  if (await page.locator('.pw-menu').isVisible())
    await page.locator('[data-pw-menu-toggle]').click()
  await page.locator('.pw-tree-row', { hasText: row }).click()
  await settle(page, kind)
}

/** Writes in the open editor, at the end of the document. */
async function writeAtEnd(page: Page, text: string): Promise<void> {
  await page.locator('.ProseMirror').click()
  await page.keyboard.press('Control+End')
  await page.keyboard.insertText(text)
}

/** The block the host wrote just before these words, in a document as a page reads it. */
async function blockBefore(uri: string, words: string): Promise<{ id: string; version: number }> {
  // What was typed is kept a moment after it was typed: read until the host's version stands still.
  let answer = await run(shown.owner, uri, 'doc.read')
  for (let still = 0; still < 2;) {
    await new Promise((done) => setTimeout(done, 250))
    const again = await run(shown.owner, uri, 'doc.read')
    still = again['version'] === answer['version'] ? still + 1 : 0
    answer = again
  }
  const body = said(answer, 'body_markdown')
  // The nearest mark the host wrote before these words is the block they are in.
  const at = body.indexOf(words)
  const marks = at === -1 ? [] : [...body.slice(0, at).matchAll(/<!-- blk:([^ >]+) -->/g)]
  const id = marks.at(-1)?.[1]
  if (!id) throw new Error(`no block was written before "${words}"`)
  return { id, version: answer['version'] as number }
}

/** The card of an address, wherever cards are shown on the page. */
const cardOf = (page: Page, uri: string): ReturnType<Page['locator']> =>
  page.locator('li.pw-card').filter({ has: page.locator(`[data-pw-uri="${uri}"]`) })

beforeAll(async () => {
  if (!ready()) return
  shown = await show()
  // Another platform, answering the page of the first: a page connected on it
  // holds that account beside its own. A second member is put in its Space, to
  // give the account something to be told of.
  other = await openMoveHost({ corsOrigins: [shown.url], domain: 'oss.test' })
  otherOwner = await other.account('nick')
  otherPeer = await other.account('alex')
  otherSpaceId = (await other.openSpace(otherOwner, '开源协作')).space_id
  await putIn(other, otherSpaceId, otherOwner, otherPeer)
  // As the second member of a Space is made on a real host: one who administers it.
  await other.node.governSpace(actorOf(otherOwner), otherSpaceId, 'space.members.set_role', {
    member_id: `${otherPeer.account_id}@${other.host.node_id}`,
    role: 'admin',
  })
  // A page in that Space, for the page of the other platform to open.
  await other.platform.modules.doc.docs.create(actorOf(otherOwner), {
    space_id: otherSpaceId,
    title: '发布清单',
    markdown: ['# 发布清单', '', '- 版本号', '- 镜像签名', ''].join('\n'),
  })
  otherAt = await other.listen()
  running = await browser().launch()
}, 60_000)

afterAll(async () => {
  if (running) await running.close()
  if (otherAt) await otherAt.close()
  if (other) await other.close()
  if (shown) await shown.close()
  // Said at the end, once for every page: a page that threw, or asked for what
  // was refused, is a defect wherever it happened.
  expect(problems, 'what the pages said').toEqual([])
})

describe.skipIf(!ready())('the interface in a browser', () => {
  it('keeps its column, and its call, wherever the person goes (TC-UI-01)', async () => {
    const page = await open(shown.owner, hashOf.doc(space(), docId()), 'zh-CN', DESK, {
      call: '设计评审',
    })
    await settle(page, 'doc')
    // A page of its own: three columns filling the page, and nothing of the desktop's about it.
    await watching(page.locator('.pw')).toHaveAttribute('data-pw-mode', 'web')
    await watching(page.locator('.pw-menu')).toBeHidden()
    expect((await page.locator('.pw').boundingBox())?.height).toBe(DESK.height)

    const column = page.locator('.pw-column')
    await column.evaluate((node) => node.setAttribute('data-pw-kept', 'yes'))
    const before = await column.boundingBox()
    const call = page.locator('.pw-call')
    await watching(call).toContainText('设计评审')
    const callBefore = await call.boundingBox()
    // The inbox and the rest are at the foot of the column, on the page's last row.
    const tools = await page.locator('.pw-tools').boundingBox()
    expect(tools ? tools.y + tools.height : 0).toBeCloseTo(DESK.height, 0)

    // 文档 → 看板 → 收件箱 → 账号设置 → 群聊 → 文档. The column is the same
    // element, where it was, and so is the call. A chat is a page of the
    // shell like every other thing in the Space, and is not handed away.
    const steps: [string, () => Promise<void>][] = [
      ['board', () => byRow(page, 'board', 'Core')],
      [
        'inbox',
        async () => {
          await page.locator('[data-pw-tool="inbox"]').click()
          await settle(page, 'inbox')
        },
      ],
      [
        'settings',
        async () => {
          await page.locator('[data-pw-tool="settings"]').click()
          await settle(page, 'settings')
          await page.locator('[data-pw-back]').click()
          await settle(page, 'overview')
        },
      ],
      ['room', () => byRow(page, 'room', '设计评审')],
      ['doc', () => byRow(page, 'doc', 'im-proto 网络规范')],
    ]
    for (const [kind, step] of steps) {
      await step()
      expect(await column.getAttribute('data-pw-kept'), kind).toBe('yes')
      expect(await column.boundingBox(), kind).toEqual(before)
      expect(await call.boundingBox(), kind).toEqual(callBefore)
    }
    expect((await handed(page)).room).toBeUndefined()
    await picture(page, '01-shell')

    // Hanging up takes the call down, and moves nothing.
    await page.locator('.pw-call-hang').click()
    await watching(page.locator('.pw-call')).toHaveCount(0)
    expect((await handed(page)).leftCall).toBe(true)
    expect(await column.boundingBox()).toEqual(before)
  }, 60_000)

  it('shows a chat of the Space on its own page, and says something in it as the person (TC-UI-01)', async () => {
    const rooms = shown.host.host.rooms
    const saidIn = (by: AccountRecord, content: string): Promise<unknown> =>
      rooms.post({
        host_node_id: shown.node,
        room_id: 'design',
        speaker_actor: by.account_id,
        speaker_name: by.handle,
        content,
      })
    // Said in the room as anybody on another device is, before the chat is opened.
    await saidIn(shown.peer, 'Is the review still on at three?')
    const page = await open(shown.owner, hashOf.overview(space()))
    await byRow(page, 'room', '设计评审')
    const timeline = page.locator('.pw-chat-timeline')
    await watching(timeline).toContainText('Is the review still on at three?')
    // Who said it, as the host calls them.
    await watching(timeline).toContainText(shown.peer.handle)
    expect(new URL(page.url()).hash).toBe(hashOf.room(space(), 'design'))

    // Enter says it, as in a chat; Shift+Enter starts a line inside what is said.
    const box = page.locator('[data-pw-chat-text]')
    await box.fill('Yes.')
    await box.press('Shift+Enter')
    await box.pressSequentially('Bring the notes.')
    await box.press('Enter')
    await watching(timeline).toContainText('Yes. Bring the notes.')
    await watching(box).toHaveValue('')
    // …and it is the room itself that keeps it, said by the person, after what was said before.
    const kept = rooms.peek('design', shown.node, shown.owner.account_id)?.messages ?? []
    expect(kept.map(({ speaker_actor, content }) => [speaker_actor, content])).toEqual([
      [shown.peer.account_id, 'Is the review still on at three?'],
      // On the two lines the person wrote.
      [shown.owner.account_id, 'Yes.\nBring the notes.'],
    ])
    // What the person said is theirs, and what anybody else said is not shown as theirs.
    expect(await page.locator('[data-pw-chat-message][data-pw-mine="true"]').count()).toBe(1)
    await picture(page, '01-room')

    // What somebody else says afterwards is found without the page being read again by hand.
    await saidIn(shown.peer, 'Good — see you there.')
    await watching(timeline).toContainText('Good — see you there.', IN_A_MOMENT)

    // The panel that shows chats has everything a chat has: the person may go there, to this chat.
    await page.locator('[data-pw-room-elsewhere]').click()
    expect((await handed(page)).room).toBe(`obj:im:${space()}:design`)
  }, 60_000)

  it('creates work and a document suggestion from chat, and keeps a draft when acknowledgement is lost', async () => {
    const title = '从聊天摘录到规范'
    const doc = await freshDoc(title, '原始段落。')
    const page = await open(
      shown.owner,
      hashOf.room(space(), 'design'),
      'zh-CN',
      DESK,
      {},
      shown,
      (status) => status === 0,
    )
    const box = page.locator('[data-pw-chat-text]')
    const words = '核对引用归属，再向协作者确认。'
    await box.fill(words)
    await box.press('Enter')
    await watching(box).toHaveValue('')
    const row = page.locator('[data-pw-chat-seq]').filter({ hasText: words })
    await row.hover()
    await row.getByRole('button', { name: '摘录到文档' }).click()
    await page.getByRole('dialog').getByRole('button', { name: title, exact: true }).click()
    await watching(page.getByRole('dialog')).toHaveCount(0)
    const suggestions = await run(shown.owner, doc, 'doc.suggestion.list', { status: 'open' })
    expect(suggestions['suggestions']).toMatchObject([{ linked_uri: `obj:im:${space()}:design` }])
    await row.hover()
    await row.getByRole('button', { name: '转为工作项' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Core', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: '创建', exact: true }).click()
    await settle(page, 'work')
    await watching(page.locator('.pw-item-head')).toContainText(words)
    await watching(cardOf(page, `obj:im:${space()}:design`)).toHaveCount(1)

    await byRow(page, 'room', '设计评审')
    await page.route('**/platform/v1/actions', async (route) => {
      const request = route.request()
      if (request.method() === 'POST' && (request.postDataJSON() as Word)['action'] === 'im.send') {
        const accepted = await route.fetch()
        expect(accepted.ok()).toBe(true)
        await route.abort('connectionreset')
      } else await route.continue()
    })
    await box.fill('先核对结果，不重发。')
    await box.press('Enter')
    await watching(page.locator('.pw-chat-say [role="alert"]')).toContainText('结果未知')
    await watching(box).toHaveValue('先核对结果，不重发。')
    await watching(page.locator('[data-pw-chat-send]')).toBeDisabled()
    expect(
      shown.host.host.rooms
        .peek('design', shown.node, shown.owner.account_id)
        ?.messages.filter((message) => message.content === '先核对结果，不重发。'),
    ).toHaveLength(1)
    await page.context().close()
  }, 60000)

  it('gives a chat it cannot read to the panel that shows chats, by its address', async () => {
    // A host that keeps no plain words of its chats, as one whose chats are sealed end to end is: the page has nothing to show.
    const sealed = await show({ chats: false })
    try {
      const page = await open(
        sealed.owner,
        hashOf.room(sealed.filled.spaceId, 'design'),
        'zh-CN',
        DESK,
        {},
        sealed,
        (status, where) => status === 501 && where.endsWith('/platform/v1/actions'),
      )
      await settle(page, 'room')
      expect((await handed(page)).room).toBe(`obj:im:${sealed.filled.spaceId}:design`)
      // …and the page under it says where the chat went, and offers no box to say nothing into.
      const shown = page.locator('[data-pw-page="room"]')
      await watching(shown).toContainText('会话面板里')
      await watching(page.locator('[data-pw-chat-text]')).toHaveCount(0)
      // The page goes before its host does, so that it is not left asking a closed port.
      await page.context().close()
    } finally {
      await sealed.close()
    }
  }, 60_000)

  it('keeps the call’s own controls at the foot of the column, and the way to every other conversation beside the inbox (TC-UI-01)', async () => {
    const page = await open(shown.owner, hashOf.overview(space()), 'zh-CN', DESK, {
      call: '设计评审',
      controls: '1',
      conversations: '1',
    })
    await settle(page, 'overview')
    // Nothing is being sent at first.
    const mic = page.locator('[data-pw-call-toggle="microphone"]')
    await watching(mic).toHaveAttribute('aria-pressed', 'false')
    await mic.click()
    await watching(mic).toHaveAttribute('aria-pressed', 'true')
    await watching(mic).toHaveClass(/is-on/)
    await page.locator('[data-pw-call-toggle="camera"]').click()
    expect((await handed(page)).toggled).toEqual(['microphone', 'camera'])
    // …and the microphone off again is the same question asked again.
    await mic.click()
    expect((await handed(page)).toggled).toEqual(['microphone', 'camera', 'microphone'])
    await watching(mic).toHaveAttribute('aria-pressed', 'false')
    // Everything the column holds stays inside it.
    expect(await fits(page)).toBe(true)
    await picture(page, '01-call')

    // Every other conversation is one row away, beside the inbox.
    await page.locator('[data-pw-conversations]').click()
    expect((await handed(page)).conversations).toBe(true)
  }, 60_000)

  it('finds something in any module of the Space from wherever the person is, and opens it (TC-UI-01)', async () => {
    // Something to find, in more than one module, that nothing else made before is called.
    const made = await freshDoc('星图巡检手册', '巡检的步骤。')
    await freshWork('星图巡检：校准透镜')
    const page = await open(shown.owner, hashOf.doc(space(), docId()), 'zh-CN', DESK)
    await settle(page, 'doc')
    const palette = page.locator('[data-pw-search]')
    const found = palette.locator('[data-pw-search-hit]')
    // The keys open it from inside a document, and the question is what is being written the moment after.
    await page.keyboard.press('ControlOrMeta+K')
    await palette.waitFor()
    await watching(palette.locator('[data-pw-search-text]')).toBeFocused()
    await page.keyboard.type('星图')
    await watching(found).toHaveCount(2)
    // …across more than one module, each said by its own name, and the words looked for marked where they are.
    const modules = await found.evaluateAll((ones) =>
      ones.map((one) => one.getAttribute('data-pw-search-hit')),
    )
    expect([...modules].sort()).toEqual(['doc', 'work'])
    const titles = modules.map((module) =>
      module === 'doc' ? '星图巡检手册' : '星图巡检：校准透镜',
    )
    await watching(found).toContainText(titles)
    expect(await palette.locator('mark.pw-palette-word').allTextContents()).toEqual([
      '星图',
      '星图',
    ])
    expect(await palette.locator('.pw-chip').allTextContents()).toEqual(
      modules.map((module) => (module === 'doc' ? '协同文档' : '工作项')),
    )
    // The first is what Enter opens; a key down marks the next, until the document is the one marked…
    const document = modules.indexOf('doc')
    await watching(found.nth(0)).toHaveAttribute('aria-selected', 'true')
    for (let step = 0; step < document; step++) await page.keyboard.press('ArrowDown')
    await watching(found.nth(document)).toHaveAttribute('aria-selected', 'true')
    if (document > 0) await watching(found.nth(0)).toHaveAttribute('aria-selected', 'false')
    await picture(page, '01-search')
    // …and Enter opens it: the page of that document.
    await page.keyboard.press('Enter')
    await palette.waitFor({ state: 'detached' })
    await settle(page, 'doc')
    const opened = hashOf.doc(space(), idOf(made))
    expect(page.url()).toContain(opened)
    await watching(page.locator('[data-pw-page="doc"]')).toContainText('星图巡检手册')

    // Escape puts it away without going anywhere.
    await page.keyboard.press('ControlOrMeta+K')
    await palette.waitFor()
    await page.keyboard.press('Escape')
    await palette.waitFor({ state: 'detached' })
    expect(page.url()).toContain(opened)

    // The row opens it for whoever does not know the keys. A question nothing answers says so…
    await page.locator('[data-pw-tool="search"]').click()
    await palette.waitFor()
    await page.keyboard.type('没有这个词组')
    await watching(palette).toContainText('没有找到「没有这个词组」')
    expect(await found.count()).toBe(0)
    // …and the shade puts it away.
    await page.mouse.click(4, 4)
    await palette.waitFor({ state: 'detached' })
    expect(page.url()).toContain(opened)
  }, 60_000)

  it('is three columns on a desk and one on a phone (TC-UI-02)', async () => {
    const see: [string, (page: Page) => Promise<void>][] = [
      ['doc', async () => undefined],
      [
        'board',
        async (page) => {
          await byRow(page, 'board', 'Core')
          // The board's columns are side by side, and none is over another.
          const edges = await page.locator('[data-pw-column]').evaluateAll((nodes) =>
            nodes.map((node) => {
              const box = node.getBoundingClientRect()
              return [box.left, box.right] as const
            }),
          )
          expect(edges.length).toBeGreaterThan(3)
          for (let at = 1; at < edges.length; at++)
            expect(edges[at - 1]![1], 'a column over another').toBeLessThanOrEqual(
              edges[at]![0] + 0.5,
            )
        },
      ],
      [
        'work',
        async (page) => {
          await page.locator('.pw-work-card', { hasText: '修复多跳' }).click()
          await settle(page, 'work')
        },
      ],
    ]
    for (const size of [DESK, LAPTOP, PHONE]) {
      const page = await open(shown.owner, hashOf.doc(space(), docId()), 'zh-CN', size)
      for (const [kind, look] of see) {
        await look(page)
        await settle(page, kind)
        // A wide reading surface opens the context panel; the board keeps every lane available.
        await watching(page.locator('.pw-drawer')).toHaveCount(
          size !== PHONE && kind !== 'board' ? 1 : 0,
        )
        expect(await fits(page), `${kind} at ${size.width}`).toBe(true)
      }
      if (size === PHONE) {
        // One column. The resource column is drawn over the page when asked
        // for, and goes away when the person goes somewhere.
        await watching(page.locator('.pw-menu')).toBeVisible()
        await watching(page.locator('.pw-column')).toBeHidden()
        await page.locator('[data-pw-menu-toggle]').click()
        await watching(page.locator('.pw-column')).toBeVisible()
        await page.locator('[data-pw-tool="inbox"]').click()
        await settle(page, 'inbox')
        await watching(page.locator('.pw-column')).toBeHidden()
      } else {
        // The drawer opens beside the page, and shuts again.
        await page.locator('[data-pw-open-drawer]').click()
        await watching(page.locator('.pw-drawer')).toBeVisible()
        await watching(page.locator('.pw-drawer-body')).toBeVisible()
        await page.locator('.pw-drawer-head button').click()
        await watching(page.locator('.pw-drawer')).toHaveCount(0)
      }
      await picture(page, `02-${size.width}`)
      await page.close()
    }
  }, 120_000)

  it('adapts the collaboration area to a narrow desktop host without resizing the window', async () => {
    const page = await open(shown.owner, hashOf.doc(space(), docId()), 'en', DESK)
    try {
      await settle(page, 'doc')
      const menu = page.locator('[data-pw-menu-toggle]')
      const column = page.locator('.pw-column')
      await watching(menu).toBeHidden()
      await watching(column).toBeVisible()
      await page.locator('[data-pw-open-drawer]').click()
      const drawer = page.locator('.pw-drawer')
      await watching(drawer).toBeVisible()
      expect((await drawer.boundingBox())?.width).toBeLessThanOrEqual(360)
      await page.locator('.pw-drawer-head button').click()

      // DSH's own sidebar and other panels can leave a small slot inside a wide window.
      const shell = page.locator('.pw')
      await shell.evaluate((node) => {
        node.setAttribute('data-pw-mode', 'desktop')
        node.style.width = '680px'
      })
      expect(await page.evaluate(() => innerWidth)).toBe(DESK.width)
      await watching(menu).toBeVisible()
      await watching(column).toBeHidden()
      await menu.click()
      await watching(column).toBeVisible()
      await shell.evaluate((node) => {
        node.style.width = ''
      })
      await watching(column).toBeVisible()
      await watching(page.locator('[data-pw-menu-shade]')).toBeHidden()
    } finally {
      await page.close()
    }
  }, 60_000)

  it('lets two people write one document at once, and decides suggestions (TC-UI-03)', async () => {
    const uri = await freshDoc('一起写的页面', '第一段。\n\n第二段。\n\n第三段。')
    const hash = `#/space/${space()}/doc/${idOf(uri)}`
    const nick = await open(shown.owner, hash)
    const alex = await open(shown.peer, hash)
    await Promise.all([live(nick), live(alex)])

    // What one writes, the other reads, with nobody asking.
    await writeAtEnd(alex, 'Alex 补的一句。')
    await watching(nick.locator('.ProseMirror')).toContainText('Alex 补的一句。', IN_A_MOMENT)
    await writeAtEnd(nick, 'Nick 补的一句。')
    await watching(alex.locator('.ProseMirror')).toContainText('Nick 补的一句。', IN_A_MOMENT)
    // The host keeps what was typed a moment after it is typed, and numbers it.
    const kept = (): Promise<string> =>
      run(shown.owner, uri, 'doc.read').then((answer) => said(answer, 'body_markdown'))
    await expect.poll(kept, IN_A_MOMENT).toContain('Alex 补的一句。')
    await expect.poll(kept, IN_A_MOMENT).toContain('Nick 补的一句。')

    // A block the page makes is named from the moment it is made — by the page
    // itself, and not by the next change made to the document — so that the
    // host reads it under an id at once, and never as one that has none.
    await alex.locator('.ProseMirror').click()
    await alex.keyboard.press('Control+End')
    await alex.keyboard.press('Enter')
    await alex.keyboard.insertText('Alex 新起的一段。')
    await expect.poll(kept, IN_A_MOMENT).toMatch(/<!-- blk:blk_[A-Za-z0-9]+ -->\nAlex 新起的一段。/)
    expect(await kept()).not.toContain('blk:null')

    // A suggestion the host pushes into the document: what is there in red,
    // what would be there in green.
    const third = await blockBefore(uri, '第三段。')
    await run(shown.peer, uri, 'doc.patch_blocks', {
      mode: 'suggestion',
      ops: [{ op: 'replace', block_id: third.id, markdown: '改写后的第三段。' }],
      expected_version: third.version,
    })
    const card = nick.locator('[data-pw-suggestion]').first()
    await card.waitFor(IN_A_MOMENT)
    await watching(card.locator('[data-pw-diff="del"]')).toContainText('第三段。')
    await watching(card.locator('[data-pw-diff="add"]')).toContainText('改写后的第三段。')
    await picture(nick, '03-suggestion')
    // Nick takes it: the text is fixed on both sides at once.
    await card.locator('[data-pw-decide="accept"]').click()
    for (const page of [nick, alex])
      await watching(page.locator('.ProseMirror')).toContainText('改写后的第三段。', IN_A_MOMENT)
    await watching(nick.locator('[data-pw-suggestion]')).toHaveCount(0, IN_A_MOMENT)

    // Alex is asked about a second one, and turns it down: the text stays as it was.
    const again = await blockBefore(uri, '改写后的第三段。')
    await run(shown.peer, uri, 'doc.patch_blocks', {
      mode: 'suggestion',
      ops: [{ op: 'replace', block_id: again.id, markdown: '不该出现的一句。' }],
      expected_version: again.version,
    })
    const refused = alex.locator('[data-pw-suggestion]').first()
    await refused.waitFor(IN_A_MOMENT)
    await refused.locator('[data-pw-decide="reject"]').click()
    for (const page of [nick, alex])
      await watching(page.locator('[data-pw-suggestion]')).toHaveCount(0, IN_A_MOMENT)
    for (const page of [nick, alex]) {
      const text = await page.locator('.ProseMirror').innerText()
      expect(text).toContain('改写后的第三段。')
      expect(text).not.toContain('不该出现的一句。')
    }
  }, 90_000)

  it("writes a piece of work's body where it is shown, and closes it by a decision (TC-UI-05)", async () => {
    const made = await freshWork('发布前检查')
    await run(shown.owner, made.uri, 'work.progress.upsert', {
      title: '检查清单',
      status: 'in_progress',
      step: { label: '核对依赖', status: 'completed' },
    })
    await link(made.uri, shown.filled.pageUri, '按这份规范检查')
    // The change is asked from the item's own page, and what it moves the item
    // to is read by the host: the item is named as the host reads an action of
    // a proposal, and "完成" is where an item goes unless another state is chosen.
    const alex = await open(shown.peer, hashOf.work(space(), made.item_id))
    await settle(alex, 'work')
    await alex.locator('[data-pw-ask]').click()
    const dialog = alex.locator('[role="dialog"]')
    await dialog.waitFor(IN_A_MOMENT)
    await dialog.locator('[data-pw-proposal-title]').fill('关闭发布前检查')
    await dialog.locator('textarea').fill('都核对过了。')
    await watching(dialog.locator('[data-pw-proposal-status]')).toHaveValue('done')
    await dialog.locator('label.pw-check', { hasText: shown.owner.handle }).locator('input').check()
    await dialog.locator('[data-pw-proposal-ask]').click()
    await watching(dialog).toHaveCount(0, IN_A_MOMENT)
    await alex.close()

    const page = await open(shown.owner, hashOf.work(space(), made.item_id))
    await settle(page, 'work')
    // The body is written on this page, and is no page of the Space's own.
    const body = said(
      (await run(shown.owner, made.uri, 'work.read'))['frontmatter'] as Word,
      'body_doc',
    )
    const tree = await run(shown.owner, `space:${space()}`, 'space.tree')
    expect((tree['pages'] as Word[]).map((one) => one['uri'])).not.toContain(body)
    await live(page)
    await writeAtEnd(page, '\n\n发布之前要先核对依赖。')
    await expect
      .poll(
        () => run(shown.owner, body, 'doc.read').then((answer) => said(answer, 'body_markdown')),
        IN_A_MOMENT,
      )
      .toContain('发布之前要先核对依赖。')

    // The decision is asked at the top of the page. Taken there, the work is done.
    const asking = page.locator('[data-pw-approval]').first()
    await asking.waitFor(IN_A_MOMENT)
    await watching(asking).toContainText('关闭发布前检查')
    await asking.locator('[data-pw-decision="approve"]').click()
    await expect.poll(() => statusOf(made.uri), IN_A_MOMENT).toBe('done')
    await watching(page.locator('[data-pw-approval]')).toHaveCount(0, IN_A_MOMENT)
    const done = await page
      .locator('.pw-item-props select[data-pw-change="status"] option[value="done"]')
      .innerText()
    await watching(page.locator('.pw-item-head .pw-chip').first()).toHaveText(done, IN_A_MOMENT)
    await picture(page, '05-work-done')

    // The document it is linked to is a card on the page, and the card goes to it.
    await cardOf(page, shown.filled.pageUri).locator('.pw-card-body').click()
    await settle(page, 'doc')
    expect(await page.locator('[data-pw-page="doc"]').getAttribute('data-pw-uri')).toBe(
      shown.filled.pageUri,
    )

    // The progress is in the drawer, and is told of a further step while it is open.
    await page.goBack()
    await settle(page, 'work')
    await page.locator('[data-pw-open-drawer]').click()
    await watching(page.locator('[data-pw-progress]')).toContainText('核对依赖')
    await run(shown.owner, made.uri, 'work.progress.upsert', {
      title: '检查清单',
      status: 'completed',
      step: { label: '签字确认', status: 'completed' },
    })
    await watching(page.locator('[data-pw-progress]')).toContainText('签字确认', IN_A_MOMENT)
  }, 90_000)

  it('moves work by dropping it, seen at once on another page (TC-UI-06)', async () => {
    const made = await freshWork('拖到另一列')
    const hash = hashOf.board(space(), projectId())
    const nick = await open(shown.owner, hash)
    const alex = await open(shown.peer, hash)
    await Promise.all([settle(nick, 'board'), settle(alex, 'board')])
    await nick.locator('.pw-work-card').first().waitFor()

    // The same work in four layouts.
    expect((await nick.locator('.pw-work-card-top').allInnerTexts()).join(' ')).toContain('CORE-1')
    for (const layout of ['list', 'table', 'timeline', 'board']) {
      await nick.locator(`[data-pw-layout-pick="${layout}"]`).click()
      await watching(nick.locator(`[data-pw-layout="${layout}"]`)).toBeVisible()
    }

    // Dropped on another column, as a person drops it.
    const inColumn = (page: Page, column: string): ReturnType<Page['locator']> =>
      page.locator(`[data-pw-column="${column}"] .pw-work-card[data-pw-uri="${made.uri}"]`)
    await watching(inColumn(nick, 'backlog')).toBeVisible()
    const transfer = await nick.evaluateHandle(() => new DataTransfer())
    await inColumn(nick, 'backlog').dispatchEvent('dragstart', { dataTransfer: transfer })
    const column = nick.locator('[data-pw-column="todo"]')
    await column.dispatchEvent('dragover', { dataTransfer: transfer })
    const dropped = Date.now()
    await column.dispatchEvent('drop', { dataTransfer: transfer })
    // The other page sees it without being asked.
    await inColumn(alex, 'todo').waitFor(IN_A_MOMENT)
    expect(Date.now() - dropped, 'the other page saw it after').toBeLessThan(1500)
    expect(await statusOf(made.uri)).toBe('todo')
    await picture(alex, '06-dropped')

    // A state chosen does not take the others away with it: every state of the
    // project's workflow stays one to choose, and not only those on the page.
    const filter = alex.locator('[data-pw-status-filter]')
    const offered = (): Promise<string[]> =>
      filter
        .locator('option')
        .evaluateAll((ones) => ones.map((one) => (one as HTMLOptionElement).value))
    const every = ['', 'backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled']
    expect(await offered()).toEqual(every)
    await filter.selectOption('in_review')
    await watching(inColumn(alex, 'todo')).toHaveCount(0)
    expect(await offered()).toEqual(every)
    await filter.selectOption('')
    await watching(inColumn(alex, 'todo')).toBeVisible()

    // It is where it was put when the page is opened again, and in the same order.
    const order = async (): Promise<string[]> => {
      await alex.locator('[data-pw-layout-pick="list"]').click()
      return alex.locator('.pw-row-key').allInnerTexts()
    }
    await alex.reload()
    await settle(alex, 'board')
    await watching(inColumn(alex, 'todo')).toBeVisible()
    const before = await order()
    expect(before).toContain(made.key)
    await alex.reload()
    await settle(alex, 'board')
    expect(await order()).toEqual(before)

    // A view is saved with what it shows, and shows it again on a page opened anew.
    await alex.locator('.pw-toolbar input[type="checkbox"]').check()
    await alex.locator('[data-pw-save-view]').click()
    await alex.locator('.pw-toolbar input:not([type="checkbox"])').fill('我的')
    await alex.locator('.pw-toolbar form button[type="submit"]').click()
    await watching(alex.locator('[data-pw-view]', { hasText: '我的' })).toBeVisible()
    await alex.reload()
    await settle(alex, 'board')
    await alex.locator('[data-pw-view]', { hasText: '我的' }).click()
    await watching(alex.locator('.pw-toolbar input[type="checkbox"]')).toBeChecked()
  }, 90_000)

  it('shows a card to whoever may open it, and says only that there is one to whoever may not (TC-UI-07)', async () => {
    const sam = await shown.host.account('sam')
    await join(sam)
    // A page only the owner may read, linked from a piece of work.
    const kept = await freshDoc('只有主人能看', '不外传。\n')
    await run(shown.owner, `space:${space()}`, 'space.grant.set', {
      object_uri: kept,
      principal_type: 'account',
      principal_id: shown.owner.account_id,
      permission: 'admin',
      override_mode: 'restrict',
    })
    const made = await freshWork('带着一张受限卡片')
    await link(made.uri, kept, '')

    const nick = await open(shown.owner, hashOf.work(space(), made.item_id))
    await settle(nick, 'work')
    await watching(cardOf(nick, kept)).toHaveAttribute('data-pw-card', 'ok')
    await watching(cardOf(nick, kept).locator('.pw-card-title')).toHaveText('只有主人能看')

    // The member who may not read it is not told of the link at all: the host
    // leaves such a link out, and no card that would name it ever comes.
    const theirs = await open(sam, hashOf.work(space(), made.item_id))
    await settle(theirs, 'work')
    await watching(cardOf(theirs, kept)).toHaveCount(0)
    expect(await theirs.locator('.pw-main').innerText()).not.toContain('只有主人能看')
    await watching(theirs.locator('.pw-tree-row', { hasText: '只有主人能看' })).toHaveCount(0)
    // Asked about the page itself, the host says only that it may not be seen.
    const asked = await shown.host.call('POST', '/platform/v1/objects/resolve-cards', {
      token: await shown.host.token(sam),
      json: { uris: [kept] },
    })
    expect(asked.body).toMatchObject({ cards: [{ object_uri: kept, state: 'forbidden' }] })
    expect(JSON.stringify(asked.body)).not.toContain('只有主人能看')

    // The drawer's two tabs are one panel at a time.
    await theirs.locator('[data-pw-open-drawer]').click()
    await watching(theirs.locator('[data-pw-drawer-tab]')).toHaveCount(2)
    for (const tab of ['discussion', 'backrefs']) {
      await theirs.locator(`[data-pw-drawer-tab="${tab}"]`).click()
      await watching(theirs.locator('[data-pw-drawer-panel]')).toHaveCount(1)
      await watching(theirs.locator('[data-pw-drawer-panel]')).toHaveAttribute(
        'data-pw-drawer-panel',
        tab,
      )
      expect(
        await theirs.locator(`[data-pw-drawer-tab="${tab}"]`).getAttribute('aria-selected'),
      ).toBe('true')
    }
    await picture(theirs, '07-locked')
  }, 90_000)

  it('brings the notices together, reads them as read, and decides one (TC-UI-08)', async () => {
    const made = await freshWork('等一个人点头')
    const doc = await freshDoc('发布核对清单', '先核对构建产物。')
    const block = await blockBefore(doc, '先核对构建产物。')
    await run(shown.peer, doc, 'doc.patch_blocks', {
      mode: 'suggestion',
      ops: [{ op: 'replace', block_id: block.id, markdown: '先核对构建产物和签名。' }],
    })
    const suggestions = await run(shown.peer, doc, 'doc.suggestion.list', { status: 'open' })
    const suggestionId = said((suggestions['suggestions'] as Word[])[0]!, 'suggestion_id')
    const proposal = await run(shown.peer, made.uri, 'proposal.create', {
      title: '把这件事挪到待办',
      summary: '可以先排进去。',
      actions: [
        { type: 'work.transition', item_uri: made.uri, status: 'todo' },
        { type: 'doc.accept_suggestion', suggestion_id: suggestionId },
      ],
      reviewer_ids: [shown.owner.account_id],
    })
    const proposalUri = `proposal:${space()}:${said(proposal, 'proposal_id')}`
    const token = await shown.host.token(shown.owner)
    const inbox = async (): Promise<Word> =>
      (await shown.host.call('GET', '/platform/v1/inbox?limit=200', { token })).body as Word
    const unread = async (): Promise<number> => Number(((await inbox())['unread'] as Word)['total'])

    const page = await open(shown.owner, hashOf.overview(space()))
    await settle(page, 'overview')
    const badge = page.locator('[data-pw-tool="inbox"] .pw-badge')
    const before = await unread()
    expect(before).toBeGreaterThan(0)
    await watching(badge).toHaveText(String(before), IN_A_MOMENT)

    await page.locator('[data-pw-tool="inbox"]').click()
    await settle(page, 'inbox')
    // Each filter shows the notices of its category, as many as the host has.
    const all = (await inbox())['items'] as Word[]
    for (const category of ['approval', 'assign_mention', 'invite_system']) {
      await page.locator(`[data-pw-inbox-filter="${category}"]`).click()
      expect(await page.locator('[data-pw-inbox-id]').count(), category).toBe(
        all.filter((one) => one['category'] === category).length,
      )
    }
    // The notice of the decision is under the filter that waits for one.
    await page.locator('[data-pw-inbox-filter="approval"]').click()
    const noticeId = said(
      all.find((one) => (one['payload'] as Word | undefined)?.['proposal_uri'] === proposalUri) ??
        {},
      'inbox_id',
    )
    const notice = page.locator(`[data-pw-inbox-id="${noticeId}"]`)
    await watching(notice).toHaveAttribute('data-pw-read', 'false')
    // Opened, it is read: here, and the count beside it says so.
    await notice.locator('.pw-notice-body').click()
    await watching(notice).toHaveAttribute('data-pw-read', 'true', IN_A_MOMENT)
    await watching(badge).toHaveText(String(before - 1), IN_A_MOMENT)
    expect(await unread()).toBe(before - 1)
    await watching(page.locator('[data-pw-preview] [data-pw-diff="add"]')).toContainText(
      '先核对构建产物和签名。',
    )
    // Decided from the preview: the proposal is closed, and the work has moved.
    await page.locator('[data-pw-decision="approve"]').click()
    await expect.poll(() => statusOf(made.uri), IN_A_MOMENT).toBe('todo')
    await watching(page.locator('[data-pw-preview]')).toHaveCount(0, IN_A_MOMENT)
    const result = await run(shown.owner, doc, 'doc.suggestion.list', { status: 'accepted' })
    expect(result['suggestions']).toMatchObject([{ suggestion_id: suggestionId }])
    await picture(page, '08-inbox')
  }, 90_000)

  it('shows the Space as a Tag sees it, and hides what only an administrator has (TC-UI-10)', async () => {
    // A second chat, for a second Tag, as a Space's governance makes them.
    const { host } = shown.host
    const node = host.node_id
    const govern = (action: string, params: Record<string, unknown>): Promise<unknown> =>
      host.rooms.action({
        room_id: space(),
        host_node_id: node,
        actor: shown.owner.account_id,
        action,
        params,
      })
    await govern('space.tag.create', { tag_id: 'backend', name: '后端', color: '#33AA66' })
    await govern('space.room.create', {
      room_id: 'backend-sync',
      host_node_id: node,
      kind: 'group',
      name: '后端同步',
      access_tags: ['backend'],
      tag_match_mode: 'any',
    })
    await host.rooms.create({
      kind: 'group',
      room_id: 'backend-sync',
      name: '后端同步',
      actor: shown.owner.account_id,
      parent_space: { room_id: space(), host_node_id: node },
    })

    const nick = await open(shown.owner, hashOf.overview(space()))
    await settle(nick, 'overview')
    const tile = (page: Page, name: string): ReturnType<Page['locator']> =>
      page.locator('.pw-tile .pw-tile-title', { hasText: name })
    for (const name of ['设计评审', '后端同步', 'im-proto 网络规范', '多跳中继', 'Core', 'specs'])
      await watching(tile(nick, name), name).toHaveCount(1)
    // As the 前端 Tag sees it: its chat is there and the other Tag's is not;
    // the other three modules still are.
    await nick.locator('.pw-head select').selectOption('frontend')
    await watching(tile(nick, '后端同步')).toHaveCount(0)
    for (const name of ['设计评审', 'im-proto 网络规范', 'Core', 'specs'])
      await watching(tile(nick, name), name).toHaveCount(1)
    await watching(nick.locator('[data-pw-open-tags]')).toHaveCount(1)
    await picture(nick, '10-preview')

    // A member who is not an administrator has no Tag management at all.
    const sam = await shown.host.account('sam')
    await join(sam)
    const member = await open(sam, hashOf.overview(space()))
    await settle(member, 'overview')
    await watching(member.locator('[data-pw-open-tags]')).toHaveCount(0)
    expect(await read(member)).not.toContain('Tag 管理')
  }, 90_000)

  it('says whose it is in the open, and shows a person and a partner the same way (TC-UI-11)', async () => {
    const domain = shown.host.domain
    // On every page of the Space: kept by a host, and said to be — and never
    // said to be what it is not.
    const page = await open(shown.owner, hashOf.overview(space()))
    for (const [kind, hash] of [
      ['overview', hashOf.overview(space())],
      ['doc', hashOf.doc(space(), docId())],
      ['board', hashOf.board(space(), projectId())],
      ['work', hashOf.work(space(), itemId())],
      ['drive', hashOf.drive(space())],
    ] as const) {
      await page.goto(await pageFor(shown, shown.owner, hash))
      await settle(page, kind)
      await watching(page.locator('.pw-head .pw-trust')).toContainText(`Host: ${domain}`)
      expect(await read(page)).not.toContain('E2EE')
    }

    // The partner is in the Space, and says something under a piece of work;
    // so does the person.
    await join(shown.partner)
    const made = await freshWork('人和搭档一起看')
    await run(shown.partner, made.uri, 'work.comment', { text: '这一步我来。' })
    await run(shown.owner, made.uri, 'work.comment', { text: '好，我来核对。' })
    await page.goto(await pageFor(shown, shown.owner, hashOf.work(space(), made.item_id)))
    await settle(page, 'work')
    await page.locator('[data-pw-open-discussion]').click()
    await watching(page.locator('[data-pw-comment]')).toHaveCount(2, IN_A_MOMENT)
    // The same shape for both — every element, its class, its line, its
    // corner, its shadow — ...
    const shape = (): Promise<string[]> =>
      page.evaluate(() =>
        [...document.querySelectorAll('[data-pw-comment]')].map((comment) =>
          [...comment.querySelectorAll('*')]
            .map((one) => {
              const style = getComputedStyle(one)
              return [
                one.tagName,
                one.className,
                style.border,
                style.outline,
                style.boxShadow,
                style.borderRadius,
                style.fontWeight,
                style.textDecoration,
              ].join('~')
            })
            .join('|'),
        ),
      )
    const [person, partner] = await shape()
    expect(person).toBe(partner)
    expect(
      (await page.locator('[data-pw-comment] .pw-comment-who').allInnerTexts()).sort(),
    ).toEqual(['coworker', 'nick'])
    // ... and no mark anywhere in the page that would tell the two apart.
    const html = await page.content()
    expect(html).not.toMatch(/robot|android|🤖|\bAI\b|机器人/i)
    expect(html).not.toMatch(/data-pw-kind|data-pw-account-kind|pw-is-agent|pw-kind-agent/)
    await picture(page, '11-equal')
  }, 90_000)

  it('reads in both languages, and leaves no word as a key (TC-UI-12)', async () => {
    const pages: [string, string][] = [
      ['overview', hashOf.overview(space())],
      ['doc', hashOf.doc(space(), docId())],
      ['board', hashOf.board(space(), projectId())],
      ['work', hashOf.work(space(), itemId())],
      ['drive', hashOf.drive(space())],
      ['inbox', hashOf.inbox()],
      ['settings', hashOf.settings()],
    ]
    for (const locale of ['zh-CN', 'en'] as const) {
      const page = await open(shown.owner, pages[0]![1], locale)
      for (const [kind, hash] of pages) {
        await page.evaluate((to) => {
          location.hash = to
        }, hash)
        await settle(page, kind)
        const read = await page.evaluate(() => document.body.innerText)
        // No word left as a key, and no placeholder left unfilled.
        expect(read, `${locale} at ${kind}`).not.toMatch(/platform\.ui\.|\{\{/)
        // The language is the one asked for, on every page.
        expect(read.includes('统一收件箱'), `${locale} at ${kind}`).toBe(locale === 'zh-CN')
        expect(read.includes('Inbox'), `${locale} at ${kind}`).toBe(locale === 'en')
        expect(await fits(page), `${kind} in ${locale}`).toBe(true)
      }
      // Handles keep what they are, in both.
      expect(await read(page)).toContain(`${shown.owner.handle}@${shown.owner.home_domain}`)
      await picture(page, `12-${locale}`)
    }
  }, 120_000)

  it("says a project's states as the project says them, and asks for none but them", async () => {
    // A project with a workflow of its own: states that are not the page's
    // six, two of them called something by the project and one called nothing.
    const made = await run(shown.owner, `space:${space()}`, 'space.project.create', {
      project_key: 'qa',
      name: '质检',
      workflow: {
        initial: 'intake',
        states: [
          { id: 'intake', category: 'todo' },
          { id: 'in_qa', category: 'in_progress', name: '质检中' },
          { id: 'shipped', category: 'done', name: '已上线' },
        ],
        transitions: { intake: ['in_qa'], in_qa: ['shipped'], shipped: [] },
      },
    })
    const project = said(made, 'uri')
    const work = await run(shown.owner, project, 'work.create', {
      title: '检查镜头',
      type: 'task',
      priority: 'p2',
    })
    const uri = said(work, 'uri')

    // On the board, every state is one to filter by — and not only those with
    // work in them — called as the project calls it: one the project calls
    // nothing by its id, and never by the name of a word or by a key.
    const alex = await open(shown.peer, hashOf.board(space(), idOf(project)))
    await settle(alex, 'board')
    const filter = alex.locator('[data-pw-status-filter]')
    const words = ['全部状态', 'intake', '质检中', '已上线']
    await watching(filter.locator('option')).toHaveText(words)
    await alex.locator('[data-pw-layout-pick="table"]').click()
    const table = alex.locator('[data-pw-layout="table"]')
    await watching(table).toContainText('检查镜头')
    await watching(table).toContainText('intake')
    expect(await table.innerText()).not.toMatch(/platform\.ui\.|待办/)
    // Chosen, a state leaves the others to be chosen — with no work in it, as
    // the page says of a list that has nothing.
    await filter.selectOption('in_qa')
    await watching(alex.locator('[data-pw-page="board"]')).not.toContainText('检查镜头')
    await watching(filter.locator('option')).toHaveText(words)
    await filter.selectOption('')
    await watching(table).toContainText('检查镜头')
    await picture(alex, '13-own-states')

    // On the item, where it may be moved to is the workflow's own; and a
    // change for somebody else to approve moves it to a state of that workflow
    // too — one the workflow does not have is a state the host refuses.
    const nick = await open(shown.owner, hashOf.work(space(), idOf(uri)))
    await settle(nick, 'work')
    const own = ['intake', '质检中', '已上线']
    await watching(nick.locator('select[data-pw-change="status"] option')).toHaveText(own)
    await nick.locator('[data-pw-ask]').click()
    const dialog = nick.locator('[role="dialog"]')
    await watching(dialog.locator('[data-pw-proposal-status] option')).toHaveText(own)
    // Where the item goes unless another is chosen: the state that ends it.
    await watching(dialog.locator('[data-pw-proposal-status]')).toHaveValue('shipped')
    await dialog.locator('[data-pw-proposal-title]').fill('镜头都检查过了')
    await dialog.locator('label.pw-check', { hasText: shown.peer.handle }).locator('input').check()
    await dialog.locator('[data-pw-proposal-ask]').click()
    await watching(dialog).toHaveCount(0, IN_A_MOMENT)
    const waiting = (
      await run(shown.peer, `space:${space()}`, 'space.proposal.list', {
        status: 'pending',
      })
    )['proposals'] as Word[]
    expect(waiting.find((one) => one['primary_uri'] === uri)?.['actions']).toMatchObject([
      { type: 'work.transition', item_uri: uri, status: 'shipped' },
    ])
  }, 90_000)

  it('lets whoever may only suggest write in the box under the page, and in no part of it', async () => {
    const uri = await freshDoc('只能建议的页面', '原来的那一句。')
    // Whatever the member may do in the Space at large, here they may no more than suggest.
    await run(shown.owner, `space:${space()}`, 'space.grant.set', {
      object_uri: uri,
      principal_type: 'account',
      principal_id: shown.peer.account_id,
      permission: 'suggest',
      override_mode: 'restrict',
    })
    const alex = await open(shown.peer, hashOf.doc(space(), idOf(uri)))
    await settle(alex, 'doc')
    const kept = (): Promise<string> =>
      run(shown.owner, uri, 'doc.read').then((answer) => said(answer, 'body_markdown'))

    // The page is one that is read, with nothing to write it with: what the
    // keyboard sends it changes nothing, and costs no connection — a change of
    // theirs that is not a suggestion is one the host shuts a connection for.
    const editor = alex.locator('.pw-editor')
    await watching(editor).toHaveAttribute('data-pw-editor-state', 'read-only')
    await watching(alex.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'false')
    await watching(alex.locator('.pw-editor-tools')).toHaveCount(0)
    await alex.locator('.ProseMirror').click()
    await alex.keyboard.insertText('这一句不该进去。')
    await alex.waitForTimeout(500)
    await watching(editor).toHaveAttribute('data-pw-editor-state', 'read-only')
    expect(await kept()).not.toContain('这一句不该进去。')

    // The box under it takes what they would have written, as a suggestion.
    const box = alex.locator('[data-pw-suggest-box]')
    await box.locator('textarea').fill('建议加上的一句。')
    await box.locator('button[type="submit"]').click()
    await expect.poll(kept, IN_A_MOMENT).toContain('建议加上的一句。')
    expect(await kept()).toContain('~~~suggestion')
    await watching(alex.locator('[data-pw-suggestion]')).toHaveCount(1, IN_A_MOMENT)
    // The page reads on as it did, and was never refused.
    await watching(editor).toHaveAttribute('data-pw-editor-state', 'read-only')
    await watching(alex.locator('[data-pw-suggest-box] textarea')).toHaveValue('')
    await picture(alex, '14-suggest-only')
  }, 60_000)

  it('starts another sign-in where the page can, and offers none where it cannot', async () => {
    const hash = hashOf.overview(space())
    // The page of a server, which signs its account in: the way to another
    // account is there, and starts a sign-in.
    const nick = await open(shown.owner, hash, 'zh-CN', DESK, { session: 'yes' })
    await settle(nick, 'overview')
    await nick.locator('.pw-switch').click()
    await nick.locator('[data-pw-switch-account]').click()
    await watching.poll(async () => (await handed(nick)).signedInAgain, IN_A_MOMENT).toBe(1)
    // A page whose host owns the session — a desktop's — offers no such way.
    const alex = await open(shown.peer, hash)
    await settle(alex, 'overview')
    await alex.locator('.pw-switch').click()
    await watching(alex.locator('[data-pw-switch-account]')).toHaveCount(0)
    await watching(alex.locator('.pw-switch[aria-expanded="true"]')).toHaveCount(1)
  }, 60_000)

  describe('connected on another platform at the same time', () => {
    /** The other platform, which answers this page's origin; the suite is skipped where it was not opened. */
    const there = (): MoveHost => {
      if (!other) throw new Error('the other platform was not opened')
      return other
    }
    const thereAt = (): string => {
      if (!otherAt) throw new Error('the other platform is not answering')
      return otherAt.url
    }

    /** The other platform's session for its account, as the page's browser kept it before; `seconds` is how long it has to live. */
    const keptOn = async (seconds?: number): Promise<Held> => ({
      origin: thereAt(),
      token: await there().token(otherOwner),
      ...(seconds === undefined ? {} : { seconds }),
    })

    /** How many notices of its account are unread on the other platform. */
    const unreadThere = async (): Promise<number> => {
      const token = await there().token(otherOwner)
      const inbox = (await there().call('GET', '/platform/v1/inbox?limit=200', { token }))
        .body as Word
      return Number((inbox['unread'] as Word)['total'])
    }

    /** The page of its own host's account, connected on the other platform too. */
    const connected = (
      hash: string,
      held?: Held,
      expected?: (status: number, where: string) => boolean,
    ) => open(shown.owner, hash, 'zh-CN', DESK, { accounts: 'yes' }, shown, expected, held)

    it('lists the Spaces of the page’s own account and of another platform’s under their own accounts, and goes to either’s', async () => {
      const page = await connected(hashOf.overview(space()), await keptOn())
      await settle(page, 'overview')
      await page.locator('.pw-switch').click()
      await watching(page.locator('[data-pw-account]')).toHaveCount(2, IN_A_MOMENT)
      // Who the account is on each: the page's own host's — a node's own, here — and the other platform's.
      await watching(page.locator('[data-pw-account="page"] [data-pw-account-name]')).toHaveText(
        `${shown.owner.handle}@${shown.owner.home_domain}`,
      )
      await watching(page.locator('[data-pw-account="remote"]')).toHaveAttribute(
        'data-pw-account-state',
        'live',
        IN_A_MOMENT,
      )
      await watching(page.locator('[data-pw-account="remote"] [data-pw-account-name]')).toHaveText(
        `${otherOwner.handle}@${otherOwner.home_domain}`,
      )
      await watching(page.locator('[data-pw-account="remote"] .pw-space')).toHaveText(/开源协作/)
      await watching(page.locator('[data-pw-account="page"] .pw-space')).toHaveText(
        /Core Engineering Space/,
      )
      await watching(page.locator('[data-pw-switch-account]')).toHaveText('连接平台')
      await picture(page, '13-two-platforms')
      // The list closes on the Space gone to, which is the other platform's — read with that account.
      await page.locator('[data-pw-account="remote"] .pw-space').click()
      await settle(page, 'overview')
      await watching(page.locator('.pw-switch[aria-expanded="false"]')).toHaveCount(1)
      await watching(page.locator('.pw-switch-name')).toHaveText('开源协作')
      await watching(page.locator('.pw-switch-host')).toHaveText('oss.test')
      await watching(page.locator('.pw-tree-row', { hasText: '发布清单' })).toHaveCount(
        1,
        IN_A_MOMENT,
      )
      // A page of that Space is written with that platform's session.
      const fold = page.locator('[data-pw-group="doc"]')
      await fold.click()
      await watching(page.locator('.pw-tree-row', { hasText: '发布清单' })).toHaveCount(0)
      await fold.click()
      await byRow(page, 'doc', '发布清单')
      await watching(page.locator('.pw-tree-row[aria-current="page"]')).toHaveCount(1)
      await live(page)
      // …and the page's own host's Space is where it was.
      await page.locator('.pw-switch').click()
      await page.locator('[data-pw-account="page"] .pw-space').click()
      await settle(page, 'overview')
      await watching(page.locator('.pw-switch-host')).toHaveText('a.test')
    }, 90_000)

    it('brings the notices of both platforms together, and marks one where it came from', async () => {
      const on = there()
      const token = await on.token(otherOwner)
      // Everything the account was told of there is read first: what is unread there is then one notice.
      await on.call('POST', '/platform/v1/inbox/read', { token })
      const project = await on.run(otherOwner, `space:${otherSpaceId}`, 'space.project.create', {
        project_key: 'oss',
        name: 'OSS',
      })
      const made = await on.run(otherPeer, said(project, 'uri'), 'work.create', {
        title: '核对镜像签名',
        type: 'task',
        priority: 'p2',
        assignee_ids: [otherOwner.account_id],
      })
      const unreadHere = async (): Promise<number> => {
        const mine = await shown.host.call('GET', '/platform/v1/inbox?limit=200', {
          token: await shown.host.token(shown.owner),
        })
        return Number(((mine.body as Word)['unread'] as Word)['total'])
      }
      const here = await unreadHere()
      expect(await unreadThere()).toBe(1)
      const page = await connected(hashOf.inbox(), await keptOn())
      await settle(page, 'inbox')
      // The count beside the inbox is every account's.
      const badge = page.locator('[data-pw-tool="inbox"] .pw-badge')
      await watching(badge).toHaveText(String(here + 1), IN_A_MOMENT)
      const told = ((await on.call('GET', '/platform/v1/inbox?limit=200', { token })).body as Word)[
        'items'
      ] as Word[]
      const noticeOfIt = told.find((one) => one['object_uri'] === said(made, 'uri'))
      const notice = page.locator(`[data-pw-inbox-id="${said(noticeOfIt ?? {}, 'inbox_id')}"]`)
      await watching(notice).toHaveAttribute('data-pw-read', 'false')
      // Opened, it is read where it came from — and nowhere else.
      await notice.locator('.pw-notice-body').click()
      await watching(notice).toHaveAttribute('data-pw-read', 'true', IN_A_MOMENT)
      await watching(badge).toHaveText(String(here), IN_A_MOMENT)
      expect(await unreadThere()).toBe(0)
      expect(await unreadHere()).toBe(here)
      await picture(page, '14-two-inboxes')
    }, 90_000)

    it('sends and reviews on the selected remote host, not through the page account', async () => {
      const on = there()
      const node = on.host.node_id
      const room = 'release-chat'
      await on.node.governSpace(actorOf(otherOwner), otherSpaceId, 'space.room.create', {
        room_id: room,
        host_node_id: node,
        kind: 'group',
        name: '发布讨论',
        access_tags: [],
        tag_match_mode: 'any',
      })
      await on.host.rooms.create({
        kind: 'group',
        room_id: room,
        name: '发布讨论',
        actor: otherOwner.account_id,
        parent_space: { room_id: otherSpaceId, host_node_id: node },
      })
      const project = await on.run(otherOwner, `space:${otherSpaceId}`, 'space.project.create', {
        project_key: 'ship',
        name: 'Ship',
      })
      const made = await on.run(otherPeer, said(project, 'uri'), 'work.create', {
        title: '审核发布流程',
        type: 'task',
        priority: 'p2',
      })
      const uri = said(made, 'uri')
      const proposal = await on.run(otherPeer, uri, 'proposal.create', {
        title: '批准发布排期',
        actions: [{ type: 'work.transition', item_uri: uri, status: 'todo' }],
        reviewer_ids: [otherOwner.account_id],
      })
      const page = await connected(hashOf.room(otherSpaceId, room), await keptOn())
      const writes: string[] = []
      page.on('request', (req) => {
        if (req.method() !== 'POST' || !req.url().endsWith('/platform/v1/actions')) return
        const action = (req.postDataJSON() as Word)['action']
        if (action === 'im.send' || action === 'proposal.approve')
          writes.push(`${new URL(req.url()).origin}:${action}`)
      })
      await settle(page, 'room')
      await watching(page.locator('[data-pw-actor]')).toHaveAttribute(
        'data-pw-actor',
        otherOwner.account_id,
      )
      await watching(page.locator('[data-pw-room-elsewhere]')).toHaveCount(0)
      await page.locator('[data-pw-insert]').click()
      await page.getByRole('dialog').getByText('发布清单').click()
      const box = page.locator('[data-pw-chat-text]')
      const draft = await box.inputValue()
      expect(draft).toContain(`obj:doc:${otherSpaceId}:`)
      await box.press('Enter')
      await watching(
        page.locator('.pw-drawer [data-pw-uri]').filter({ hasText: '发布清单' }),
      ).toHaveCount(1)
      await watching(box).toHaveValue('')
      expect(on.host.rooms.peek(room, node, otherOwner.account_id)?.messages.at(-1)).toMatchObject({
        speaker_actor: otherOwner.account_id,
        content: draft,
      })
      await page.locator('[data-pw-tool="inbox"]').click()
      await page.locator('[data-pw-inbox-account]').selectOption(thereAt())
      const list = (
        await on.call('GET', '/platform/v1/inbox?limit=200', { token: await on.token(otherOwner) })
      ).body as Word
      const notice = (list['items'] as Word[]).find(
        (one) =>
          (one['payload'] as Word)?.['proposal_uri'] ===
          `proposal:${otherSpaceId}:${said(proposal, 'proposal_id')}`,
      )
      await page
        .locator(`[data-pw-inbox-id="${said(notice ?? {}, 'inbox_id')}"] .pw-notice-body`)
        .click()
      await watching(page.locator('[data-pw-reviewer]')).toHaveAttribute(
        'data-pw-reviewer',
        otherOwner.account_id,
      )
      await watching(page.locator('[data-pw-change-preview]')).toContainText('待办')
      await page.locator('[data-pw-decision="approve"]').click()
      await expect
        .poll(
          async () =>
            said((await on.run(otherOwner, uri, 'work.read'))['frontmatter'] as Word, 'status'),
          IN_A_MOMENT,
        )
        .toBe('todo')
      expect(writes).toEqual([`${thereAt()}:im.send`, `${thereAt()}:proposal.approve`])
      await page.locator('[data-pw-tool="settings"]').click()
      await page.locator('[data-pw-settings-account]').selectOption(thereAt())
      await watching(page.locator('.pw-profile')).toContainText(otherOwner.home_domain)
      await picture(page, '16-remote-account')
    }, 90000)

    it('says of an account whose session runs out while the page is open, keeps its Spaces from being gone to, and signs it in again from its own platform', async () => {
      // A token with three seconds to stand, and nothing to renew it with.
      const page = await connected(hashOf.overview(space()), await keptOn(63))
      await settle(page, 'overview')
      await page.locator('.pw-switch').click()
      await watching(page.locator('[data-pw-account="remote"]')).toHaveAttribute(
        'data-pw-account-state',
        'live',
        IN_A_MOMENT,
      )
      await watching(page.locator('[data-pw-account="remote"] .pw-space')).toHaveCount(1)
      // The list reads again as it is opened: by then the session has run out, and it is said of where the account is listed.
      await page.waitForTimeout(4_000)
      await page.locator('.pw-switch').click()
      await page.locator('.pw-switch').click()
      const account = page.locator('[data-pw-account="remote"]')
      await watching(account).toHaveAttribute('data-pw-account-state', 'expired', IN_A_MOMENT)
      await watching(account.locator('[data-pw-account-expired]')).toHaveText('会话已失效')
      // Named, and not gone to until the session stands again.
      const away = account.locator('[data-pw-space-away]')
      await watching(away).toHaveAttribute('aria-disabled', 'true')
      const before = page.url()
      await away.click({ force: true })
      expect(page.url()).toBe(before)
      // The page's own account is not held up: its Spaces are gone to as they were.
      await watching(page.locator('[data-pw-account="page"]')).toHaveAttribute(
        'data-pw-account-state',
        'live',
      )
      await picture(page, '15-account-run-out')
      await account.locator('[data-pw-account-again]').click()
      // Left for that platform's provider, asked to send the browser back to this page.
      await watching.poll(async () => (await handed(page)).leftFor, IN_A_MOMENT).toBeTruthy()
      const left = new URL((await handed(page)).leftFor ?? '')
      expect(`${left.origin}${left.pathname}`).toBe(`${thereAt()}/oauth/authorize`)
      expect(Object.fromEntries(left.searchParams)).toMatchObject({
        client_id: 'platform-web',
        redirect_uri: `${shown.url}/`,
        resource: `${thereAt()}/platform/v1`,
      })
      // Nothing was left to sign in to on the page's own host.
      expect(await page.locator('.pw-switch-host').textContent()).toBe('a.test')
    }, 90_000)

    it('says of a platform that is not reached while the page is open, and reads it again when asked', async () => {
      // Offline, nothing is reached and the browser says so of every request: no defect of the page's.
      const page = await connected(hashOf.overview(space()), await keptOn(), () => true)
      await settle(page, 'overview')
      await page.context().setOffline(true)
      await page.locator('.pw-switch').click()
      const account = page.locator('[data-pw-account="remote"]')
      await watching(account).toHaveAttribute('data-pw-account-state', 'failed', IN_A_MOMENT)
      await watching(account.locator('[data-pw-account-failed]')).toHaveText('连不上')
      // Its Spaces are still within reach: the platform may answer the next ask.
      await watching(account.locator('[data-pw-space-away]')).toHaveCount(0)
      await watching(account.locator('[data-pw-account-retry]')).toHaveCount(1)
      await page.context().setOffline(false)
      await account.locator('[data-pw-account-retry]').click()
      await watching(account).toHaveAttribute('data-pw-account-state', 'live', IN_A_MOMENT)
      await watching(account.locator('[data-pw-account-retry]')).toHaveCount(0)
      await account.locator('.pw-space').click()
      await settle(page, 'overview')
      await watching(page.locator('.pw-switch-host')).toHaveText('oss.test')
    }, 90_000)

    it('connects another platform from the list of Spaces, sending the browser to that platform to sign in and back to this page', async () => {
      const page = await connected(hashOf.overview(space()))
      await settle(page, 'overview')
      await page.locator('.pw-switch').click()
      await page.locator('[data-pw-switch-account]').click()
      // What that platform has to have taken is said in the dialog: this page, to come back to.
      await watching(page.locator('.pw-account-needs')).toContainText(`${shown.url}/`)
      // An address a token could be sent elsewhere than to the platform is refused here, and said so.
      const address = page.locator('[data-pw-account-address]')
      await address.fill('http://oss.org')
      await page.locator('[data-pw-account-connect]').click()
      await watching(page.locator('[data-pw-account-refused="address"]')).toHaveText(
        '这不是一个平台地址：只接受 https://，或本机的 http://127.0.0.1。',
      )
      expect((await handed(page)).leftFor).toBeUndefined()
      await address.fill('https://oss.org')
      await page.locator('[data-pw-account-client]').fill('oss-web')
      await page.locator('[data-pw-account-connect]').click()
      await watching.poll(async () => (await handed(page)).leftFor, IN_A_MOMENT).toBeTruthy()
      const left = new URL((await handed(page)).leftFor ?? '')
      expect(`${left.origin}${left.pathname}`).toBe('https://oss.org/oauth/authorize')
      expect(Object.fromEntries(left.searchParams)).toMatchObject({
        client_id: 'oss-web',
        redirect_uri: `${shown.url}/`,
        resource: 'https://oss.org/platform/v1',
      })
      // Kept by this browser for the page it comes back to, with the sign-in it is waiting on.
      const kept = await page.evaluate(() => ({
        hosts: localStorage.getItem('coworker.platform.accounts'),
        begun: Object.keys(sessionStorage).sort(),
      }))
      expect(JSON.parse(kept.hosts ?? 'null')).toEqual([
        { origin: 'https://oss.org', client_id: 'oss-web' },
      ])
      expect(kept.begun).toEqual(['coworker.platform.signin:https://oss.org'])
    }, 60_000)
  })
})
