import { afterAll, afterEach, beforeAll, describe, expect } from 'vitest'
import type { Browser, BrowserContextOptions, Page } from 'playwright'
import { actorOf, type AccountRecord } from '../../../platform-core/src/account.js'
import type { MoveHost } from '../../../platform-core/test/host/migration/harness.js'
import { browser, idOf, pageFor, picture, ready, show, type Shown } from './page.js'

type Locale = 'zh-CN' | 'en'
/** An action's answer, before anything is read out of it. */
export type Word = Record<string, unknown>

export const DESK = { width: 1440, height: 900 }
export const LAPTOP = { width: 1280, height: 720 }
export const PHONE = { width: 390, height: 844 }
/** Long enough for a page to have read what it reads; short enough to be told it did not. */
export const IN_A_MOMENT = { timeout: 15_000 }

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

export const handed = (page: Page): Promise<Handed> =>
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

/** What an action answered under a name, when it is a string — which is all these tests read. */
export function said(word: Word, key: string): string {
  const value = word[key]
  if (typeof value !== 'string') throw new Error(`"${key}" was not written in the answer`)
  return value
}

/** Puts an account in a Space as any member is put in it: asked, and the account says yes. */
export async function putIn(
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

/** Waits until an editor on the page is writing with the host. */
export const live = (page: Page): Promise<void> =>
  page.locator('[data-pw-editor-state="live"]').first().waitFor(IN_A_MOMENT)

export const read = (page: Page): Promise<string> => page.evaluate(() => document.body.innerText)

/** Whether anything is drawn beyond the right edge of the page. */
export const fits = (page: Page): Promise<boolean> =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)

/** Goes to a row of the resource column — opening the column first where it is drawn over the page. */
export async function byRow(page: Page, kind: string, row: string): Promise<void> {
  if (await page.locator('[data-cw-menu]').isVisible())
    await page.locator('[data-pw-menu-toggle]').click()
  await page.locator('[data-cw-tree-row]', { hasText: row }).click()
  await settle(page, kind)
}

/** Writes in the open editor, at the end of the document. */
export async function writeAtEnd(page: Page, text: string): Promise<void> {
  await page.locator('.ProseMirror').click()
  await page.keyboard.press('Control+End')
  await page.keyboard.insertText(text)
}

/** Opens a shared Select and chooses the option with this value. */
export async function pickOption(
  select: ReturnType<Page['locator']>,
  value: string,
): Promise<void> {
  await select.getByRole('combobox').click()
  const escaped = value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
  await select
    .page()
    .locator(`[data-cw-select-popup] [role="option"][data-value="${escaped}"]`)
    .click()
}

/** Opens a shared Select, reads its option texts in order, and closes it again. */
export async function optionTexts(select: ReturnType<Page['locator']>): Promise<string[]> {
  await select.getByRole('combobox').click()
  const texts = await select
    .page()
    .locator('[data-cw-select-popup] [role="option"]')
    .allInnerTexts()
  await select.page().keyboard.press('Escape')
  await select.page().locator('[data-cw-select-popup]').waitFor({ state: 'hidden' })
  return texts
}

/** Opens a shared Select, reads its option values in order, and closes it again. */
export async function optionValues(select: ReturnType<Page['locator']>): Promise<string[]> {
  await select.getByRole('combobox').click()
  const values = await select
    .page()
    .locator('[data-cw-select-popup] [role="option"]')
    .evaluateAll((ones) => ones.map((one) => one.getAttribute('data-value') ?? ''))
  await select.page().keyboard.press('Escape')
  await select.page().locator('[data-cw-select-popup]').waitFor({ state: 'hidden' })
  return values
}

/** Opens a shared Select, reads the labelled text of one value, and closes it again. */
export async function optionTextOf(
  select: ReturnType<Page['locator']>,
  value: string,
): Promise<string> {
  await select.getByRole('combobox').click()
  const text = await select
    .page()
    .locator('[data-cw-select-popup] [role="option"]')
    .evaluateAll(
      (ones, wanted) =>
        ones.find((one) => one.getAttribute('data-value') === wanted)?.textContent ?? '',
      value,
    )
  await select.page().keyboard.press('Escape')
  await select.page().locator('[data-cw-select-popup]').waitFor({ state: 'hidden' })
  return text.trim()
}

/** The card of an address, wherever cards are shown on the page. */
export const cardOf = (page: Page, uri: string): ReturnType<Page['locator']> =>
  page.locator('li[data-cw-card]').filter({ has: page.locator(`[data-pw-uri="${uri}"]`) })

/** Another platform's session, as the page's browser kept it before the page was opened. */
export interface Held {
  origin: string
  token: string
  /** How long the token has to live, in seconds. */
  seconds?: number
}

type ExpectedFailure = (status: number, url: string) => boolean
interface OpenOptions {
  locale?: Locale
  size?: { width: number; height: number }
  more?: Record<string, string>
  host?: Shown
  expected?: ExpectedFailure
  held?: Held
  clock?: Date
}

const chromiumInstalled = ready()
if (!chromiumInstalled && process.env['PLATFORM_UI_BROWSER_REQUIRED'] === '1')
  throw new Error(
    'Chromium is required for platform UI acceptance; run pnpm run browser:install chromium',
  )

async function trackRequests(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const pending = new Set<string[]>()
    Object.defineProperty(window, '__pwPending', { get: () => [...pending].flat() })
    const fetch = window.fetch.bind(window)
    window.fetch = async (input, init) => {
      const request = [
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
      ]
      pending.add(request)
      try {
        return await fetch(input, init)
      } finally {
        pending.delete(request)
      }
    }
  })
}

/** Waits for the intended route and loading indicators, not a fixed grace period. */
export async function settle(page: Page, kind: string): Promise<void> {
  await page.locator(`[data-pw-page="${kind}"]`).waitFor(IN_A_MOMENT)
  try {
    await page.waitForFunction(
      () =>
        !(window as unknown as { __pwPending: string[] }).__pwPending.length &&
        !document.querySelector('[data-cw-skeleton], [data-cw-spinner]'),
      undefined,
      IN_A_MOMENT,
    )
  } catch (cause) {
    const loading = await page.evaluate(() => ({
      requests: (window as unknown as { __pwPending: string[] }).__pwPending.map(
        (url) => new URL(url, location.href).pathname,
      ),
      indicators: [...document.querySelectorAll('[data-cw-skeleton], [data-cw-spinner]')].map(
        (one) => one.parentElement?.className ?? one.className,
      ),
    }))
    throw new Error(`the ${kind} page did not settle: ${JSON.stringify(loading)}`, { cause })
  }
}

function suite(options: Parameters<typeof show>[0]) {
  // Host and Chromium are amortized across one spec; each test gets fresh browser contexts.
  let shown: Shown | undefined
  let running: Browser | undefined
  const problems: string[] = []

  beforeAll(async () => {
    shown = await show(options)
    running = await browser().launch()
  }, 60_000)

  afterEach(async ({ task }) => {
    const contexts = running?.contexts() ?? []
    try {
      if (task.result?.state === 'fail' || problems.length) {
        const name = task.name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .slice(0, 100)
        await Promise.allSettled(
          contexts.flatMap((context, i) =>
            context.pages().map((page, j) => picture(page, `failed-${name}-${i}-${j}`)),
          ),
        )
      }
    } finally {
      await Promise.all(contexts.map((context) => context.close()))
    }
    expect(problems.splice(0), 'unexpected browser errors in this test').toEqual([])
  })

  afterAll(async () => {
    try {
      await running?.close()
    } finally {
      await shown?.close()
    }
  })

  const host = (): Shown => {
    if (!shown) throw new Error('the browser fixture has no host')
    return shown
  }
  const space = (): string => host().filled.spaceId
  /** Asks the host for an action, as the page asks it. */
  const run = (
    who: AccountRecord,
    target: string,
    action: string,
    input: unknown = {},
  ): Promise<Word> => host().host.run(who, target, action, input)

  /** Where a piece of work stands, as the host says of it. */
  const statusOf = async (uri: string): Promise<string> =>
    said((await run(host().owner, uri, 'work.read'))['frontmatter'] as Word, 'status')

  /** Makes a piece of work in the Space's project, as its owner. */
  async function freshWork(title: string): Promise<{ uri: string; item_id: string; key: string }> {
    const made = await run(host().owner, host().filled.projectUri, 'work.create', {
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
    const made = await host().host.platform.modules.doc.docs.create(actorOf(host().owner), {
      space_id: space(),
      title,
      markdown,
    })
    return `obj:doc:${space()}:${made.doc_id}`
  }

  /** Links one thing to another, as a member links them. */
  function link(from: string, to: string, snippet: string): Promise<unknown> {
    return host().host.platform.kernel.graph.link({
      space_id: space(),
      source_uri: from,
      target_uri: to,
      relation: 'relates_to',
      context_snippet: snippet,
      created_by: host().owner.account_id,
    })
  }

  async function blockBefore(uri: string, words: string): Promise<{ id: string; version: number }> {
    let block: { id: string; version: number } | undefined
    await expect
      .poll(async () => {
        const answer = await run(host().owner, uri, 'doc.read')
        const body = said(answer, 'body_markdown')
        const at = body.indexOf(words)
        const marks = at === -1 ? [] : [...body.slice(0, at).matchAll(/<!-- blk:([^ >]+) -->/g)]
        const id = marks.at(-1)?.[1]
        if (id && typeof answer['version'] === 'number') block = { id, version: answer['version'] }
        return block
      }, IN_A_MOMENT)
      .toBeDefined()
    return block!
  }

  async function newPage(
    where: string,
    options?: BrowserContextOptions,
    expected?: ExpectedFailure,
  ): Promise<Page> {
    if (!running) throw new Error('the browser fixture has no Chromium instance')
    const context = await running.newContext(options)
    const page = await context.newPage()
    await trackRequests(page)
    page.on('pageerror', (error) => problems.push(`${where}: ${error.message}`))
    page.on('console', (message) => {
      // Expected HTTP failures are checked on the response rather than Chromium's generic resource log.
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
        problems.push(`${where}: ${response.status()} ${new URL(response.url()).pathname}`)
    })
    page.on('requestfailed', (request) => {
      const failure = request.failure()?.errorText
      if (failure !== 'net::ERR_ABORTED' && !expected?.(0, request.url()))
        problems.push(`${where}: ${failure} ${new URL(request.url()).pathname}`)
    })
    return page
  }

  async function open(who: AccountRecord, hash: string, options: OpenOptions = {}): Promise<Page> {
    const {
      locale = 'zh-CN',
      size = DESK,
      more,
      host: target = host(),
      expected,
      held,
      clock,
    } = options
    const page = await newPage(`${who.handle} at ${hash}`, { viewport: size }, expected)
    if (clock) await page.clock.setFixedTime(clock)
    if (held)
      await page.addInitScript(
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
    await page.goto(await pageFor(target, who, hash, locale, more))
    return page
  }

  return {
    host,
    space,
    newPage,
    open,
    run,
    statusOf,
    freshWork,
    freshDoc,
    link,
    blockBefore,
    docId: () => idOf(host().filled.pageUri),
    projectId: () => idOf(host().filled.projectUri),
    itemId: () => idOf(host().filled.itemUri),
    join: (who: AccountRecord) => putIn(host().host, space(), host().owner, who),
  }
}

/** Real Chromium + localhost HTTP/WebSocket fixture. No dependency on a developer account. */
export function describeBrowser(
  name: string,
  cases: (fixture: ReturnType<typeof suite>) => void,
  options?: Parameters<typeof show>[0],
): void {
  describe.skipIf(!chromiumInstalled)(name, () => cases(suite(options)))
}
