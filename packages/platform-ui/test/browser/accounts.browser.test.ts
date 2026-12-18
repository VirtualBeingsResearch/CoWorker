import { expect as watching } from 'playwright/test'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { actorOf, type AccountRecord } from '../../../platform-core/src/account.js'
import {
  openMoveHost,
  type Listening,
  type MoveHost,
} from '../../../platform-core/test/host/migration/harness.js'
import {
  byRow,
  describeBrowser,
  handed,
  IN_A_MOMENT,
  live,
  pickOption,
  putIn,
  said,
  settle,
  type Held,
  type Word,
} from './fixture.js'
import { hashOf, picture } from './page.js'

describeBrowser('platform UI accounts', ({ host, open, space }) => {
  let other: MoveHost | undefined
  let otherAt: Listening | undefined
  let otherOwner: AccountRecord
  let otherPeer: AccountRecord
  let otherSpaceId: string

  beforeAll(async () => {
    other = await openMoveHost({ corsOrigins: [host().url], domain: 'oss.test' })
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
  }, 60_000)

  afterAll(async () => {
    try {
      await otherAt?.close()
    } finally {
      await other?.close()
    }
  })

  it('starts another sign-in where the page can, and offers none where it cannot', async () => {
    const hash = hashOf.overview(space())
    // The page of a server, which signs its account in: the way to another
    // account is there, and starts a sign-in.
    const nick = await open(host().owner, hash, { more: { session: 'yes' } })
    await settle(nick, 'overview')
    await nick.locator('[data-cw-account-switch]').click()
    await nick.locator('[data-pw-switch-account]').click()
    await watching.poll(async () => (await handed(nick)).signedInAgain, IN_A_MOMENT).toBe(1)
    // A page whose host owns the session — a desktop's — offers no such way.
    const alex = await open(host().peer, hash)
    await settle(alex, 'overview')
    await alex.locator('[data-cw-account-switch]').click()
    await watching(alex.locator('[data-pw-switch-account]')).toHaveCount(0)
    await watching(alex.locator('[data-cw-account-switch][aria-expanded="true"]')).toHaveCount(1)
  }, 60_000)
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
  ) => open(host().owner, hash, { more: { accounts: 'yes' }, expected, held })

  it('lists the Spaces of the page’s own account and of another platform’s under their own accounts, and goes to either’s', async () => {
    const page = await connected(hashOf.overview(space()), await keptOn())
    await settle(page, 'overview')
    await page.locator('[data-cw-account-switch]').click()
    await watching(page.locator('[data-pw-account]')).toHaveCount(2, IN_A_MOMENT)
    // Who the account is on each: the page's own host's — a node's own, here — and the other platform's.
    await watching(page.locator('[data-pw-account="page"] [data-pw-account-name]')).toHaveText(
      `${host().owner.handle}@${host().owner.home_domain}`,
    )
    await watching(page.locator('[data-pw-account="remote"]')).toHaveAttribute(
      'data-pw-account-state',
      'live',
      IN_A_MOMENT,
    )
    await watching(page.locator('[data-pw-account="remote"] [data-pw-account-name]')).toHaveText(
      `${otherOwner.handle}@${otherOwner.home_domain}`,
    )
    await watching(page.locator('[data-pw-account="remote"] [data-cw-space]')).toHaveText(
      /开源协作/,
    )
    await watching(page.locator('[data-pw-account="page"] [data-cw-space]')).toHaveText(
      /Core Engineering Space/,
    )
    await watching(page.locator('[data-pw-switch-account]')).toHaveText('连接平台')
    await picture(page, '13-two-platforms')
    // The list closes on the Space gone to, which is the other platform's — read with that account.
    await page.locator('[data-pw-account="remote"] [data-cw-space]').click()
    await settle(page, 'overview')
    await watching(page.locator('[data-cw-account-switch][aria-expanded="false"]')).toHaveCount(1)
    await watching(page.locator('[data-cw-switch-name]')).toHaveText('开源协作')
    await watching(page.locator('[data-cw-account-switch-host]')).toHaveText('oss.test')
    await watching(page.locator('[data-cw-tree-row]', { hasText: '发布清单' })).toHaveCount(
      1,
      IN_A_MOMENT,
    )
    // A page of that Space is written with that platform's session.
    const fold = page.locator('[data-pw-group="doc"]')
    await fold.click()
    await watching(page.locator('[data-cw-tree-row]', { hasText: '发布清单' })).toHaveCount(0)
    await fold.click()
    await byRow(page, 'doc', '发布清单')
    await watching(page.locator('[data-cw-tree-row][aria-current="page"]')).toHaveCount(1)
    await live(page)
    // …and the page's own host's Space is where it was.
    await page.locator('[data-cw-account-switch]').click()
    await page.locator('[data-pw-account="page"] [data-cw-space]').click()
    await settle(page, 'overview')
    await watching(page.locator('[data-cw-account-switch-host]')).toHaveText('a.test')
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
      const mine = await host().host.call('GET', '/platform/v1/inbox?limit=200', {
        token: await host().host.token(host().owner),
      })
      return Number(((mine.body as Word)['unread'] as Word)['total'])
    }
    const here = await unreadHere()
    expect(await unreadThere()).toBe(1)
    const page = await connected(hashOf.inbox(), await keptOn())
    await settle(page, 'inbox')
    // The count beside the inbox is every account's.
    const badge = page.locator('[data-pw-tool="inbox"] [data-cw-badge]')
    await watching(badge).toHaveText(String(here + 1), IN_A_MOMENT)
    const told = ((await on.call('GET', '/platform/v1/inbox?limit=200', { token })).body as Word)[
      'items'
    ] as Word[]
    const noticeOfIt = told.find((one) => one['object_uri'] === said(made, 'uri'))
    const notice = page.locator(`[data-pw-inbox-id="${said(noticeOfIt ?? {}, 'inbox_id')}"]`)
    await watching(notice).toHaveAttribute('data-pw-read', 'false')
    // Opened, it is read where it came from — and nowhere else.
    await notice.locator('[data-cw-notice-body]').click()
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
      page.locator('[data-cw-drawer] [data-pw-uri]').filter({ hasText: '发布清单' }),
    ).toHaveCount(1)
    await watching(box).toHaveValue('')
    expect(on.host.rooms.peek(room, node, otherOwner.account_id)?.messages.at(-1)).toMatchObject({
      speaker_actor: otherOwner.account_id,
      content: draft,
    })
    await page.locator('[data-pw-tool="inbox"]').click()
    await pickOption(page.locator('[data-pw-inbox-account]'), thereAt())
    const list = (
      await on.call('GET', '/platform/v1/inbox?limit=200', { token: await on.token(otherOwner) })
    ).body as Word
    const notice = (list['items'] as Word[]).find(
      (one) =>
        (one['payload'] as Word)?.['proposal_uri'] ===
        `proposal:${otherSpaceId}:${said(proposal, 'proposal_id')}`,
    )
    await page
      .locator(`[data-pw-inbox-id="${said(notice ?? {}, 'inbox_id')}"] [data-cw-notice-body]`)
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
    await pickOption(page.locator('[data-pw-settings-account]'), thereAt())
    await watching(page.locator('[data-cw-profile]')).toContainText(otherOwner.home_domain)
    await picture(page, '16-remote-account')
  }, 90000)

  it('says of an account whose session runs out while the page is open, keeps its Spaces from being gone to, and signs it in again from its own platform', async () => {
    // A token with three seconds to stand, and nothing to renew it with.
    const now = new Date()
    const page = await open(host().owner, hashOf.overview(space()), {
      more: { accounts: 'yes' },
      held: await keptOn(63),
      clock: now,
    })
    await settle(page, 'overview')
    await page.locator('[data-cw-account-switch]').click()
    await watching(page.locator('[data-pw-account="remote"]')).toHaveAttribute(
      'data-pw-account-state',
      'live',
      IN_A_MOMENT,
    )
    await watching(page.locator('[data-pw-account="remote"] [data-cw-space]')).toHaveCount(1)
    // The list reads again as it is opened: by then the session has run out, and it is said of where the account is listed.
    await page.clock.setFixedTime(new Date(now.getTime() + 4_000))
    await page.locator('[data-cw-account-switch]').click()
    await page.locator('[data-cw-account-switch]').click()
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
      redirect_uri: `${host().url}/`,
      resource: `${thereAt()}/platform/v1`,
    })
    // Nothing was left to sign in to on the page's own host.
    expect(await page.locator('[data-cw-account-switch-host]').textContent()).toBe('a.test')
  }, 90_000)

  it('says of a platform that is not reached while the page is open, and reads it again when asked', async () => {
    // Offline, nothing is reached and the browser says so of every request: no defect of the page's.
    const page = await connected(hashOf.overview(space()), await keptOn(), (status) => status === 0)
    await settle(page, 'overview')
    await page.context().setOffline(true)
    await page.locator('[data-cw-account-switch]').click()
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
    await account.locator('[data-cw-space]').click()
    await settle(page, 'overview')
    await watching(page.locator('[data-cw-account-switch-host]')).toHaveText('oss.test')
  }, 90_000)

  it('starts a remote sign-in with the selected client and this page as the return address', async () => {
    const page = await connected(hashOf.overview(space()))
    await settle(page, 'overview')
    await page.locator('[data-cw-account-switch]').click()
    await page.locator('[data-pw-switch-account]').click()
    // What that platform has to have taken is said in the dialog: this page, to come back to.
    await watching(page.locator('[data-cw-account-needs]')).toContainText(`${host().url}/`)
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
      redirect_uri: `${host().url}/`,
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
