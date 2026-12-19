import { expect as watching } from 'playwright/test'
import { expect, it } from 'vitest'
import type { Page } from 'playwright'
import {
  cardOf,
  describeBrowser,
  live,
  optionTextOf,
  optionTexts,
  optionValues,
  pickOption,
  read,
  writeAtEnd,
  IN_A_MOMENT,
  settle,
  said,
  type Word,
} from './fixture.js'
import { hashOf, idOf, picture } from './page.js'

describeBrowser(
  'platform UI collaboration',
  ({
    host,
    open,
    space,
    projectId,
    join,
    freshDoc,
    freshWork,
    run,
    blockBefore,
    statusOf,
    link,
  }) => {
    it('lets two people write one document at once, and decides suggestions (TC-UI-03)', async () => {
      const uri = await freshDoc('一起写的页面', '第一段。\n\n第二段。\n\n第三段。')
      const hash = `#/space/${space()}/doc/${idOf(uri)}`
      const nick = await open(host().owner, hash)
      const alex = await open(host().peer, hash)
      await Promise.all([live(nick), live(alex)])

      // What one writes, the other reads, with nobody asking.
      await writeAtEnd(alex, 'Alex 补的一句。')
      await watching(nick.locator('.ProseMirror')).toContainText('Alex 补的一句。', IN_A_MOMENT)
      await writeAtEnd(nick, 'Nick 补的一句。')
      await watching(alex.locator('.ProseMirror')).toContainText('Nick 补的一句。', IN_A_MOMENT)
      // The host keeps what was typed a moment after it is typed, and numbers it.
      const kept = (): Promise<string> =>
        run(host().owner, uri, 'doc.read').then((answer) => said(answer, 'body_markdown'))
      await expect.poll(kept, IN_A_MOMENT).toContain('Alex 补的一句。')
      await expect.poll(kept, IN_A_MOMENT).toContain('Nick 补的一句。')

      // A block the page makes is named from the moment it is made — by the page
      // itself, and not by the next change made to the document — so that the
      // host reads it under an id at once, and never as one that has none.
      await alex.locator('.ProseMirror').click()
      await alex.keyboard.press('Control+End')
      await alex.keyboard.press('Enter')
      await alex.keyboard.insertText('Alex 新起的一段。')
      await expect
        .poll(kept, IN_A_MOMENT)
        .toMatch(/<!-- blk:blk_[A-Za-z0-9]+ -->\nAlex 新起的一段。/)
      expect(await kept()).not.toContain('blk:null')

      // A suggestion the host pushes into the document: what is there in red,
      // what would be there in green.
      const third = await blockBefore(uri, '第三段。')
      await run(host().peer, uri, 'doc.patch_blocks', {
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
      await run(host().peer, uri, 'doc.patch_blocks', {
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
      await run(host().owner, made.uri, 'work.progress.upsert', {
        title: '检查清单',
        status: 'in_progress',
        step: { label: '核对依赖', status: 'completed' },
      })
      await link(made.uri, host().filled.pageUri, '按这份规范检查')
      // The change is asked from the item's own page, and what it moves the item
      // to is read by the host: the item is named as the host reads an action of
      // a proposal, and "完成" is where an item goes unless another state is chosen.
      const alex = await open(host().peer, hashOf.work(space(), made.item_id))
      await settle(alex, 'work')
      await alex.locator('[data-pw-ask]').click()
      const dialog = alex.locator('[role="dialog"]')
      await dialog.waitFor(IN_A_MOMENT)
      await dialog.locator('[data-pw-proposal-title]').fill('关闭发布前检查')
      await dialog.locator('textarea').fill('都核对过了。')
      await watching(dialog.locator('[data-pw-proposal-status]')).toHaveAttribute(
        'data-cw-value',
        'done',
      )
      await dialog
        .locator('label[data-cw-check]', { hasText: host().owner.handle })
        .locator('input')
        .check()
      await dialog.locator('[data-pw-proposal-ask]').click()
      await watching(dialog).toHaveCount(0, IN_A_MOMENT)
      await alex.close()

      const page = await open(host().owner, hashOf.work(space(), made.item_id))
      await settle(page, 'work')
      // The body is written on this page, and is no page of the Space's own.
      const body = said(
        (await run(host().owner, made.uri, 'work.read'))['frontmatter'] as Word,
        'body_doc',
      )
      const tree = await run(host().owner, `space:${space()}`, 'space.tree')
      expect((tree['pages'] as Word[]).map((one) => one['uri'])).not.toContain(body)
      await live(page)
      await writeAtEnd(page, '\n\n发布之前要先核对依赖。')
      await expect
        .poll(
          () => run(host().owner, body, 'doc.read').then((answer) => said(answer, 'body_markdown')),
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
      const done = await optionTextOf(
        page.locator('[data-cw-item-props] [data-pw-change="status"]'),
        'done',
      )
      await watching(page.locator('[data-cw-item-head] [data-cw-tone]').first()).toHaveText(
        done,
        IN_A_MOMENT,
      )
      await picture(page, '05-work-done')

      // The document it is linked to is a card on the page, and the card goes to it.
      await cardOf(page, host().filled.pageUri).locator('[data-cw-card-body]').click()
      await settle(page, 'doc')
      expect(await page.locator('[data-pw-page="doc"]').getAttribute('data-pw-uri')).toBe(
        host().filled.pageUri,
      )

      // The progress is in the drawer, and is told of a further step while it is open.
      await page.goBack()
      await settle(page, 'work')
      await page.locator('[data-pw-open-drawer]').click()
      await watching(page.locator('[data-pw-progress]')).toContainText('核对依赖')
      await run(host().owner, made.uri, 'work.progress.upsert', {
        title: '检查清单',
        status: 'completed',
        step: { label: '签字确认', status: 'completed' },
      })
      await watching(page.locator('[data-pw-progress]')).toContainText('签字确认', IN_A_MOMENT)
    }, 90_000)

    it('moves work by dropping it, seen at once on another page (TC-UI-06)', async () => {
      const made = await freshWork('拖到另一列')
      const hash = hashOf.board(space(), projectId())
      const nick = await open(host().owner, hash)
      const alex = await open(host().peer, hash)
      await Promise.all([settle(nick, 'board'), settle(alex, 'board')])
      await nick.locator('[data-cw-work-card]').first().waitFor()

      // The same work in four layouts.
      expect((await nick.locator('[data-cw-work-card-top]').allInnerTexts()).join(' ')).toContain(
        'CORE-1',
      )
      for (const layout of ['list', 'table', 'timeline', 'board']) {
        await nick.locator(`[data-pw-layout-pick="${layout}"]`).click()
        await watching(nick.locator(`[data-pw-layout="${layout}"]`)).toBeVisible()
      }

      // Dropped on another column, as a person drops it.
      const inColumn = (page: Page, column: string): ReturnType<Page['locator']> =>
        page.locator(`[data-pw-column="${column}"] [data-cw-work-card][data-pw-uri="${made.uri}"]`)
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
      const offered = (): Promise<string[]> => optionValues(filter)
      const every = ['', 'backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled']
      expect(await offered()).toEqual(every)
      await pickOption(filter, 'in_review')
      await watching(inColumn(alex, 'todo')).toHaveCount(0)
      expect(await offered()).toEqual(every)
      await pickOption(filter, '')
      await watching(inColumn(alex, 'todo')).toBeVisible()

      // It is where it was put when the page is opened again, and in the same order.
      const order = async (): Promise<string[]> => {
        await alex.locator('[data-pw-layout-pick="list"]').click()
        return alex.locator('[data-cw-row-key]').allInnerTexts()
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
      await alex.locator('[data-cw-toolbar] input[type="checkbox"]').check()
      await alex.locator('[data-pw-save-view]').click()
      await alex.locator('[data-cw-toolbar] input[data-cw-field]').fill('我的')
      await alex.locator('[data-cw-toolbar] form button[type="submit"]').click()
      await watching(alex.locator('[data-pw-view]', { hasText: '我的' })).toBeVisible()
      await alex.reload()
      await settle(alex, 'board')
      await alex.locator('[data-pw-view]', { hasText: '我的' }).click()
      await watching(alex.locator('[data-cw-toolbar] input[type="checkbox"]')).toBeChecked()
    }, 90_000)

    it('shows a card to whoever may open it, and says only that there is one to whoever may not (TC-UI-07)', async () => {
      const sam = await host().host.account('sam')
      await join(sam)
      // A page only the owner may read, linked from a piece of work.
      const kept = await freshDoc('只有主人能看', '不外传。\n')
      await run(host().owner, `space:${space()}`, 'space.grant.set', {
        object_uri: kept,
        principal_type: 'account',
        principal_id: host().owner.account_id,
        permission: 'admin',
        override_mode: 'restrict',
      })
      const made = await freshWork('带着一张受限卡片')
      await link(made.uri, kept, '')

      const nick = await open(host().owner, hashOf.work(space(), made.item_id))
      await settle(nick, 'work')
      await watching(cardOf(nick, kept)).toHaveAttribute('data-pw-card', 'ok')
      await watching(cardOf(nick, kept).locator('[data-cw-card-title]')).toHaveText('只有主人能看')

      // The member who may not read it is not told of the link at all: the host
      // leaves such a link out, and no card that would name it ever comes.
      const theirs = await open(sam, hashOf.work(space(), made.item_id))
      await settle(theirs, 'work')
      await watching(cardOf(theirs, kept)).toHaveCount(0)
      expect(await theirs.locator('[data-cw-main]').innerText()).not.toContain('只有主人能看')
      await watching(theirs.locator('[data-cw-tree-row]', { hasText: '只有主人能看' })).toHaveCount(
        0,
      )
      // Asked about the page itself, the host says only that it may not be seen.
      const asked = await host().host.call('POST', '/platform/v1/objects/resolve-cards', {
        token: await host().host.token(sam),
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
      await run(host().peer, doc, 'doc.patch_blocks', {
        mode: 'suggestion',
        ops: [{ op: 'replace', block_id: block.id, markdown: '先核对构建产物和签名。' }],
      })
      const suggestions = await run(host().peer, doc, 'doc.suggestion.list', { status: 'open' })
      const suggestionId = said((suggestions['suggestions'] as Word[])[0]!, 'suggestion_id')
      const proposal = await run(host().peer, made.uri, 'proposal.create', {
        title: '把这件事挪到待办',
        summary: '可以先排进去。',
        actions: [
          { type: 'work.transition', item_uri: made.uri, status: 'todo' },
          { type: 'doc.accept_suggestion', suggestion_id: suggestionId },
        ],
        reviewer_ids: [host().owner.account_id],
      })
      const proposalUri = `proposal:${space()}:${said(proposal, 'proposal_id')}`
      const token = await host().host.token(host().owner)
      const inbox = async (): Promise<Word> =>
        (await host().host.call('GET', '/platform/v1/inbox?limit=200', { token })).body as Word
      const unread = async (): Promise<number> =>
        Number(((await inbox())['unread'] as Word)['total'])

      const page = await open(host().owner, hashOf.overview(space()))
      await settle(page, 'overview')
      const badge = page.locator('[data-pw-tool="inbox"] [data-cw-badge]')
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
      await notice.locator('[data-cw-notice-body]').click()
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
      const result = await run(host().owner, doc, 'doc.suggestion.list', { status: 'accepted' })
      expect(result['suggestions']).toMatchObject([{ suggestion_id: suggestionId }])
      await picture(page, '08-inbox')
    }, 90_000)

    it('shows the Space as a Tag sees it, and hides what only an administrator has (TC-UI-10)', async () => {
      // A second chat, for a second Tag, as a Space's governance makes them.
      const { host: spaceHost } = host().host
      const node = spaceHost.node_id
      const govern = (action: string, params: Record<string, unknown>): Promise<unknown> =>
        spaceHost.rooms.action({
          room_id: space(),
          host_node_id: node,
          actor: host().owner.account_id,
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
      await spaceHost.rooms.create({
        kind: 'group',
        room_id: 'backend-sync',
        name: '后端同步',
        actor: host().owner.account_id,
        parent_space: { room_id: space(), host_node_id: node },
      })

      const nick = await open(host().owner, hashOf.overview(space()))
      await settle(nick, 'overview')
      const tile = (page: Page, name: string): ReturnType<Page['locator']> =>
        page.locator('[data-cw-tile] [data-cw-tile-title]', { hasText: name })
      for (const name of ['设计评审', '后端同步', 'im-proto 网络规范', '多跳中继', 'Core', 'specs'])
        await watching(tile(nick, name), name).toHaveCount(1)
      // As the 前端 Tag sees it: its chat is there and the other Tag's is not;
      // the other three modules still are.
      await pickOption(nick.locator('[data-cw-head] [data-pw-preview-as]'), 'frontend')
      await watching(tile(nick, '后端同步')).toHaveCount(0)
      for (const name of ['设计评审', 'im-proto 网络规范', 'Core', 'specs'])
        await watching(tile(nick, name), name).toHaveCount(1)
      await watching(nick.locator('[data-pw-open-tags]')).toHaveCount(1)
      await picture(nick, '10-preview')

      // A member who is not an administrator has no Tag management at all.
      const sam = await host().host.account('sam')
      await join(sam)
      const member = await open(sam, hashOf.overview(space()))
      await settle(member, 'overview')
      await watching(member.locator('[data-pw-open-tags]')).toHaveCount(0)
      expect(await read(member)).not.toContain('Tag 管理')
    }, 90_000)

    it("says a project's states as the project says them, and asks for none but them", async () => {
      // A project with a workflow of its own: states that are not the page's
      // six, two of them called something by the project and one called nothing.
      const made = await run(host().owner, `space:${space()}`, 'space.project.create', {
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
      const work = await run(host().owner, project, 'work.create', {
        title: '检查镜头',
        type: 'task',
        priority: 'p2',
      })
      const uri = said(work, 'uri')

      // On the board, every state is one to filter by — and not only those with
      // work in them — called as the project calls it: one the project calls
      // nothing by its id, and never by the name of a word or by a key.
      const alex = await open(host().peer, hashOf.board(space(), idOf(project)))
      await settle(alex, 'board')
      const filter = alex.locator('[data-pw-status-filter]')
      const words = ['全部状态', 'intake', '质检中', '已上线']
      expect(await optionTexts(filter)).toEqual(words)
      await alex.locator('[data-pw-layout-pick="table"]').click()
      const table = alex.locator('[data-pw-layout="table"]')
      await watching(table).toContainText('检查镜头')
      await watching(table).toContainText('intake')
      expect(await table.innerText()).not.toMatch(/platform\.ui\.|待办/)
      // Chosen, a state leaves the others to be chosen — with no work in it, as
      // the page says of a list that has nothing.
      await pickOption(filter, 'in_qa')
      await watching(alex.locator('[data-pw-page="board"]')).not.toContainText('检查镜头')
      expect(await optionTexts(filter)).toEqual(words)
      await pickOption(filter, '')
      await watching(table).toContainText('检查镜头')
      await picture(alex, '13-own-states')

      // On the item, where it may be moved to is the workflow's own; and a
      // change for somebody else to approve moves it to a state of that workflow
      // too — one the workflow does not have is a state the host refuses.
      const nick = await open(host().owner, hashOf.work(space(), idOf(uri)))
      await settle(nick, 'work')
      const own = ['intake', '质检中', '已上线']
      expect(await optionTexts(nick.locator('[data-pw-change="status"]'))).toEqual(own)
      await nick.locator('[data-pw-ask]').click()
      const dialog = nick.locator('[role="dialog"]')
      expect(await optionTexts(dialog.locator('[data-pw-proposal-status]'))).toEqual(own)
      // Where the item goes unless another is chosen: the state that ends it.
      await watching(dialog.locator('[data-pw-proposal-status]')).toHaveAttribute(
        'data-cw-value',
        'shipped',
      )
      await dialog.locator('[data-pw-proposal-title]').fill('镜头都检查过了')
      await dialog
        .locator('label[data-cw-check]', { hasText: host().peer.handle })
        .locator('input')
        .check()
      await dialog.locator('[data-pw-proposal-ask]').click()
      await watching(dialog).toHaveCount(0, IN_A_MOMENT)
      const waiting = (
        await run(host().peer, `space:${space()}`, 'space.proposal.list', {
          status: 'pending',
        })
      )['proposals'] as Word[]
      expect(waiting.find((one) => one['primary_uri'] === uri)?.['actions']).toMatchObject([
        { type: 'work.transition', item_uri: uri, status: 'shipped' },
      ])
    }, 90_000)

    it('opens a document without writing a change of its own, and formats with the keyboard', async () => {
      const uri = await freshDoc('快捷键与只读打开', '起点')
      const versionOf = (): Promise<number> =>
        run(host().owner, uri, 'doc.read').then(
          (answer) => (answer['frontmatter'] as Word)['version'] as number,
        )
      const before = await versionOf()
      const nick = await open(host().owner, hashOf.doc(space(), idOf(uri)))
      await settle(nick, 'doc')
      await live(nick)
      const editor = nick.locator('.ProseMirror')
      await watching(editor).toContainText('起点')
      // Opening the page and reading the document writes nothing to it.
      await new Promise((done) => setTimeout(done, 1200))
      expect(await versionOf()).toBe(before)
      expect(await nick.locator('[data-cw-editor-unsaved]').count()).toBe(0)

      // The base formats answer their own shortcuts without the toolbar.
      await editor.click()
      await nick.keyboard.press('Control+End')
      await nick.keyboard.press('Control+b')
      await nick.keyboard.insertText('粗体')
      await watching(editor.locator('strong')).toContainText('粗体')
      await nick.keyboard.press('Control+b')
      await nick.keyboard.press('Control+i')
      await nick.keyboard.insertText('斜体')
      await watching(editor.locator('em')).toContainText('斜体')
      await nick.keyboard.press('Control+i')
      await nick.keyboard.press('Control+e')
      await nick.keyboard.insertText('代码')
      await watching(editor.locator('code')).toContainText('代码')
    }, 60_000)

    it('shows the sticky formatting bar and selection menu, and takes Markdown shortcuts', async () => {
      const uri = await freshDoc('工具栏与气泡', '格式测试')
      const nick = await open(host().owner, hashOf.doc(space(), idOf(uri)))
      await settle(nick, 'doc')
      await live(nick)
      const editor = nick.locator('.ProseMirror')
      const toolbar = nick.locator('[data-cw-editor-tools]')
      await watching(toolbar).toHaveAttribute('role', 'toolbar')
      await watching(nick.locator('[data-cw-doc-toolbar] [data-cw-editor-tools]')).toHaveCount(1)
      for (const id of [
        'undo',
        'redo',
        'bold',
        'italic',
        'strike',
        'code',
        'bullet',
        'ordered',
        'quote',
        'codeBlock',
      ])
        await watching(toolbar.locator(`[data-pw-tool-id="${id}"]`)).toHaveCount(1)
      const blockType = toolbar.locator('[data-pw-block-type]')
      await watching(blockType).toHaveCount(1)
      await watching(blockType).toHaveValue('paragraph')

      // A text selection raises the floating menu, and formatting from either
      // menu keeps the selection and the editor's focus.
      await editor.click({ position: { x: 2, y: 12 } })
      await nick.keyboard.press('Shift+End')
      const bubble = nick.locator('[data-cw-portal] [data-cw-bubble-menu]')
      await watching(bubble).toBeVisible()
      await bubble.locator('[data-pw-bubble-tool-id="bold"]').click()
      await watching(editor.locator('strong')).toContainText('格式测试')
      await watching(toolbar.locator('[data-pw-tool-id="bold"]')).toHaveAttribute(
        'aria-pressed',
        'true',
      )
      await watching(bubble.locator('[data-pw-bubble-tool-id="bold"]')).toHaveAttribute(
        'aria-pressed',
        'true',
      )
      await watching(bubble.locator('[data-pw-bubble-block-type]')).toHaveCount(1)
      await toolbar.locator('[data-pw-tool-id="italic"]').click()
      await watching(editor.locator('em')).toContainText('格式测试')
      await blockType.selectOption('h1')
      await watching(editor.locator('h1')).toContainText('格式测试')
      await blockType.selectOption('paragraph')
      await watching(editor.locator('h1')).toHaveCount(0)
      expect(
        await nick.evaluate(() => document.activeElement?.classList.contains('ProseMirror')),
      ).toBe(true)
      // The arrow keys walk the bar's buttons.
      await toolbar.locator('[data-pw-tool-id="bold"]').focus()
      await nick.keyboard.press('ArrowRight')
      expect(
        await nick.evaluate(
          () => (document.activeElement as HTMLElement | null)?.dataset['pwToolId'],
        ),
      ).toBe('italic')

      // Typing Markdown starts a heading and a list; Tab nests a list item.
      const typed = await freshDoc('Markdown 快捷输入', '')
      const writing = await open(host().owner, hashOf.doc(space(), idOf(typed)))
      await settle(writing, 'doc')
      await live(writing)
      const content = writing.locator('.ProseMirror')
      await content.click()
      await writing.keyboard.type('# 新标题')
      await watching(content.locator('h1')).toContainText('新标题')
      await writing.keyboard.press('Enter')
      await writing.keyboard.type('- 项目一')
      await watching(content.locator('li')).toContainText('项目一')
      await writing.keyboard.press('Enter')
      await writing.keyboard.type('项目二')
      await writing.keyboard.press('Tab')
      await watching(content.locator('ul ul li')).toContainText('项目二')

      // An empty page says how to begin, without writing anything.
      const blank = await freshDoc('空文档', '')
      const other = await open(host().owner, hashOf.doc(space(), idOf(blank)))
      await settle(other, 'doc')
      await live(other)
      await watching(other.locator('.ProseMirror p.is-editor-empty')).toHaveAttribute(
        'data-placeholder',
        '开始写作，或键入 / 插入标题、表格、待办清单与代码块…',
      )
    }, 90_000)

    it('styles the document page to the editor draft', async () => {
      const uri = await freshDoc(
        '样式对齐',
        [
          '## 章节',
          '',
          '正文 `obj:doc:space_01:doc_9f` 段落。',
          '',
          '> 引用提示块。',
          '',
          '| 传输通道 | 触发条件 |',
          '| --- | --- |',
          '| Direct HTTPS | 默认优先通道 |',
          '',
          '### 参考实现',
          '',
          '```typescript',
          'const backoffMs = 1',
          '```',
          '',
          '- [x] 已完成',
          '- [ ] 未完成',
        ].join('\n'),
      )
      const page = await open(host().owner, hashOf.doc(space(), idOf(uri)))
      await settle(page, 'doc')
      await live(page)
      const styles = (await page.evaluate(`(() => {
        const read = (selector, properties) => {
          const element = document.querySelector(selector)
          if (!element) return null
          const style = getComputedStyle(element)
          const out = {}
          for (const property of properties) out[property] = style[property]
          return out
        }
        return {
          title: read('[data-pw-doc-title]', ['fontSize', 'fontWeight', 'letterSpacing', 'borderTopWidth', 'backgroundColor']),
          toolbar: read('[data-cw-doc-toolbar] [data-cw-editor-tools]', ['height', 'position', 'backgroundColor']),
          tool: read('[data-cw-editor-tool]', ['width', 'height']),
          block: read('[data-pw-block-type]', ['height', 'borderRadius']),
          inlineCode: read('.ProseMirror code', ['fontSize', 'padding', 'borderRadius']),
          quote: read('.ProseMirror blockquote', ['borderLeftWidth', 'borderRadius', 'padding']),
          tableHeader: read('.ProseMirror th', ['fontSize', 'padding']),
          codeHead: read('[data-cw-code-block-head]', ['height', 'padding']),
          codeFilename: read('[data-cw-code-filename]', ['width', 'height', 'borderRadius', 'fontSize']),
          codePre: read('[data-cw-code-block] pre', ['fontSize', 'padding']),
          taskBox: read('.ProseMirror ul[data-type="taskList"] input[type="checkbox"]', ['width', 'height', 'borderRadius']),
          gutter: document.querySelector('[data-cw-code-gutter]'),
        }
      })()`)) as Record<string, Record<string, string> | null>
      expect(styles['title']).toMatchObject({
        fontSize: '30px',
        fontWeight: '500',
        letterSpacing: '-0.5px',
        borderTopWidth: '0px',
      })
      expect(styles['title']?.['backgroundColor']).toMatch(/rgba\(0, 0, 0, 0\)|transparent/)
      expect(styles['toolbar']).toMatchObject({ height: '42px', position: 'static' })
      expect(styles['tool']).toMatchObject({ width: '28px', height: '28px' })
      expect(styles['block']).toMatchObject({ height: '28px', borderRadius: '8px' })
      expect(styles['inlineCode']).toMatchObject({
        fontSize: '12.5px',
        padding: '1px 6px',
        borderRadius: '4px',
      })
      expect(styles['quote']).toMatchObject({
        borderLeftWidth: '3px',
        borderRadius: '8px',
        padding: '10px 14px',
      })
      expect(styles['tableHeader']).toMatchObject({ fontSize: '12px', padding: '9px 12px' })
      expect(styles['codeHead']).toMatchObject({ height: '36px', padding: '0px 12px' })
      expect(styles['codeFilename']).toMatchObject({
        width: '260px',
        height: '24px',
        borderRadius: '8px',
        fontSize: '11px',
      })
      expect(styles['codePre']).toMatchObject({ fontSize: '12.5px', padding: '12px 16px' })
      expect(styles['taskBox']).toMatchObject({
        width: '16px',
        height: '16px',
        borderRadius: '4px',
      })
      expect(styles['gutter']).toBeNull()
    }, 90_000)

    it('renames a document in place without moving its version, and saves on a pause or Enter', async () => {
      const uri = await freshDoc('原标题', '正文第一行。')
      const titleOf = (): Promise<string> =>
        run(host().owner, uri, 'doc.read').then(
          (answer) => (answer['frontmatter'] as Word)['title'] as string,
        )
      const versionOf = (): Promise<number> =>
        run(host().owner, uri, 'doc.read').then(
          (answer) => (answer['frontmatter'] as Word)['version'] as number,
        )
      const nick = await open(host().owner, hashOf.doc(space(), idOf(uri)))
      await settle(nick, 'doc')
      await live(nick)
      const title = nick.locator('[data-pw-doc-title]')
      await watching(title).toHaveValue('原标题')

      // A pause in writing keeps the title; the version stays the history's.
      await title.fill('暂停保存的标题')
      await expect.poll(titleOf, IN_A_MOMENT).toBe('暂停保存的标题')
      expect(await versionOf()).toBe(1)

      // Enter keeps it and moves the keyboard into the first line of the text.
      await title.fill('回车保存的标题')
      await title.press('Enter')
      await expect.poll(titleOf, IN_A_MOMENT).toBe('回车保存的标题')
      await watching(nick.locator('.ProseMirror')).toBeFocused()
      expect(await versionOf()).toBe(1)

      // Another account's rename is taken while this field is not being written in.
      await run(host().peer, uri, 'doc.rename', { title: '别人改的名' })
      await watching(title).toHaveValue('别人改的名')
      // While the field has the focus, the remote name does not overwrite it; leaving takes the newer name.
      await title.focus()
      await run(host().peer, uri, 'doc.rename', { title: '聚焦时远端改名' })
      await new Promise((done) => setTimeout(done, 500))
      expect(await title.inputValue()).toBe('别人改的名')
      await title.blur()
      await watching(title).toHaveValue('聚焦时远端改名')

      // An empty title shows only the placeholder and goes back to the last valid one.
      await watching(title).toHaveAttribute('placeholder', '无标题文档')
      await title.fill('')
      await title.blur()
      await watching(title).toHaveValue('聚焦时远端改名')

      // A rename the host refuses goes back to the last kept title and says why inline.
      const alex = await open(host().peer, hashOf.doc(space(), idOf(uri)), {
        expected: (status) => status === 403,
      })
      await settle(alex, 'doc')
      const theirs = alex.locator('[data-pw-doc-title]')
      await watching(theirs).toHaveValue('聚焦时远端改名')
      await run(host().owner, `space:${space()}`, 'space.grant.set', {
        object_uri: uri,
        principal_type: 'account',
        principal_id: host().peer.account_id,
        permission: 'view',
        override_mode: 'restrict',
      })
      await theirs.fill('改不动的标题')
      await theirs.blur()
      await watching(theirs).toHaveValue('聚焦时远端改名')
      await watching(alex.locator('[data-cw-title-error]')).toHaveCount(1)
    }, 90_000)

    it('inserts blocks from the slash menu and adds, checks and follows a link', async () => {
      const target = await freshDoc('链接目标', '目标正文')
      const source = await freshDoc('链接来源', '')
      const nick = await open(host().owner, hashOf.doc(space(), idOf(source)))
      await settle(nick, 'doc')
      await live(nick)
      const editor = nick.locator('.ProseMirror')

      await editor.click()
      await nick.keyboard.type('/')
      const slash = nick.locator('[data-cw-slash-menu]')
      await watching(slash).toBeVisible()
      await watching(slash.locator('[data-cw-slash-item]')).toHaveCount(11)
      await nick.keyboard.type('标题')
      await watching(slash.locator('[data-cw-slash-item]')).toHaveCount(3)
      await nick.keyboard.press('Enter')
      await watching(editor.locator('h1')).toHaveCount(1)
      await nick.keyboard.type('新标题')
      await watching(editor.locator('h1')).toContainText('新标题')

      await nick.keyboard.press('Enter')
      await nick.keyboard.type('打开目标')
      for (let at = 0; at < 4; at += 1) await nick.keyboard.press('Shift+ArrowLeft')
      await nick.keyboard.press('Control+k')
      const linkBox = nick.locator('[data-cw-link-editor]')
      await watching(linkBox).toBeVisible()
      const canonical = `obj:doc:${space()}:${idOf(target)}`
      await linkBox.locator('[data-cw-link-input]').fill(canonical)
      await linkBox.locator('[data-pw-link-apply]').click()
      await watching(editor.locator('a')).toHaveAttribute('href', canonical)
      await watching(nick.locator('[data-pw-tool-id="link"]')).toHaveAttribute(
        'aria-pressed',
        'true',
      )
      // An address outside the allowed protocols is refused inline.
      await nick.locator('[data-pw-tool-id="link"]').click()
      await watching(linkBox).toBeVisible()
      await linkBox.locator('[data-cw-link-input]').fill('javascript:alert(1)')
      await linkBox.locator('[data-pw-link-apply]').click()
      await watching(linkBox.locator('[data-cw-link-error]')).toContainText('不能作为链接')
      await watching(editor.locator('a')).toHaveAttribute('href', canonical)
      await nick.keyboard.press('Escape')
      await watching(linkBox).toHaveCount(0)
      // A click on a canonical platform link opens that page inside the interface.
      await editor.locator('a').click()
      await settle(nick, 'doc')
      expect(await nick.locator('[data-pw-page="doc"]').getAttribute('data-pw-uri')).toBe(target)
    }, 90_000)

    it('adds task lists, tables, dividers and highlighted code blocks', async () => {
      const first = await freshDoc('富文本块', '')
      const page = await open(host().owner, hashOf.doc(space(), idOf(first)))
      await settle(page, 'doc')
      await live(page)
      const editor = page.locator('.ProseMirror')
      const toolbar = page.locator('[data-cw-editor-tools]')
      await editor.click()
      await toolbar.locator('[data-pw-tool-id="taskList"]').click()
      await watching(editor.locator('ul[data-type="taskList"] li')).toHaveCount(1)
      await page.keyboard.type('待办一')
      const item = editor.locator('ul[data-type="taskList"] li').first()
      await watching(item).toContainText('待办一')
      await item.locator('input[type="checkbox"]').check()
      await watching(item).toHaveAttribute('data-checked', 'true')

      const second = await freshDoc('表格与分割线', '')
      const tablePage = await open(host().owner, hashOf.doc(space(), idOf(second)))
      await settle(tablePage, 'doc')
      await live(tablePage)
      const tableEditor = tablePage.locator('.ProseMirror')
      const tableBar = tablePage.locator('[data-cw-editor-tools]')
      await tableEditor.click()
      await tableBar.locator('[data-pw-tool-id="table"]').click()
      await watching(tableEditor.locator('table')).toHaveCount(1)
      await watching(tablePage.locator('[data-pw-table-tools]')).toBeVisible()
      const rows = await tableEditor.locator('table tr').count()
      await tablePage.locator('[data-pw-table-action="addRowAfter"]').click()
      await expect.poll(() => tableEditor.locator('table tr').count()).toBe(rows + 1)
      await tablePage.locator('[data-pw-table-action="deleteTable"]').click()
      await watching(tableEditor.locator('table')).toHaveCount(0)
      await tableEditor.click()
      await tablePage.keyboard.press('Control+End')
      await tablePage.keyboard.press('Enter')
      await tableBar.locator('[data-pw-tool-id="hr"]').click()
      await watching(tableEditor.locator('hr')).toHaveCount(1)

      const third = await freshDoc('代码块', '')
      const codePage = await open(host().owner, hashOf.doc(space(), idOf(third)))
      await settle(codePage, 'doc')
      await live(codePage)
      const codeEditor = codePage.locator('.ProseMirror')
      await codeEditor.click()
      expect(
        await codeEditor.evaluate((element: Element) => getComputedStyle(element).outlineStyle),
      ).toBe('none')
      await codePage.keyboard.type('/代码')
      await watching(codePage.locator('[data-cw-slash-item]')).toHaveCount(1)
      await codePage.keyboard.press('Enter')
      await watching(codeEditor.locator('pre code')).toHaveCount(1)
      await codePage.keyboard.type('const value = 1')
      const language = codePage.locator('[data-pw-code-language]')
      await watching(language).toBeVisible()
      await language.click()
      await expect
        .poll(() =>
          codePage.evaluate(
            () => document.activeElement?.getAttribute('data-pw-code-language') !== null,
          ),
        )
        .toBe(true)
      await watching(codeEditor.locator('[data-cw-code-block-head]')).toBeVisible()
      await watching(language).toHaveAttribute('data-cw-value', '')
      await watching(codePage.locator('[data-cw-code-language-menu]')).toHaveAttribute(
        'data-cw-scroll',
        'overlay',
      )
      const languageOptions = codePage.locator('.pw-code-language-options')
      await languageOptions.hover()
      await codePage.mouse.wheel(0, 180)
      await expect
        .poll(() => languageOptions.evaluate((element: HTMLElement) => element.scrollTop))
        .toBeGreaterThan(0)
      await watching(language).toHaveAttribute('aria-expanded', 'true')
      await watching(
        codePage.locator('[data-cw-code-language-menu] [role="option"][aria-selected="true"]'),
      ).toHaveText(/纯文本|Plain text/)
      await watching(codeEditor.locator('[data-cw-code-gutter]')).toHaveCount(0)
      const filename = codePage.locator('[data-pw-code-filename]')
      await watching(filename).toBeVisible()
      await filename.fill('retry-backoff.ts')
      await expect
        .poll(
          async () => said(await run(host().owner, third, 'doc.read'), 'body_markdown'),
          IN_A_MOMENT,
        )
        .toContain('filename="retry-backoff.ts"')
      await watching(language).toHaveAttribute('aria-expanded', 'false')
      await language.click()
      await codePage
        .locator('[data-cw-code-language-menu] [role="option"][data-value="javascript"]')
        .click()
      await watching(codeEditor.locator('.hljs-keyword')).toContainText('const')
      await watching(language).toHaveAttribute('data-cw-value', 'javascript')
      await watching(language).toHaveText('JavaScript')
      await watching(filename).toHaveValue('retry-backoff.ts')
      await watching(codePage.locator('[data-pw-code-copy]')).toHaveCount(1)
      await picture(codePage, 'code-block-style')
    }, 120_000)

    it('pastes block Markdown from plain text and strips active content from HTML', async () => {
      const uri = await freshDoc('粘贴', '')
      const page = await open(host().owner, hashOf.doc(space(), idOf(uri)))
      await settle(page, 'doc')
      await live(page)
      const editor = page.locator('.ProseMirror')
      await editor.click()
      const paste = (text: string, html?: string): Promise<void> =>
        editor.evaluate(
          (element, payload) => {
            const data = new DataTransfer()
            data.setData('text/plain', payload.text)
            if (payload.html !== undefined) data.setData('text/html', payload.html)
            element.dispatchEvent(
              new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
            )
          },
          { text, html },
        )
      await paste('# 粘贴标题\n\n- 项目一\n- 项目二')
      await watching(editor.locator('h1')).toContainText('粘贴标题')
      await watching(editor.locator('li')).toHaveCount(2)
      await paste('普通的一行')
      await watching(editor).toContainText('普通的一行')

      await editor.click()
      await page.keyboard.press('Control+End')
      await paste(
        '安全',
        '<p>安全<script>window.__pwPasted = 1</script></p><img src="x" onerror="window.__pwPasted = 2"><a href="javascript:alert(1)" onclick="window.__pwPasted = 3">坏链接</a><style>p{color:red}</style>',
      )
      await watching(editor).toContainText('安全')
      await watching(editor).toContainText('坏链接')
      expect(await editor.locator('script, img, style').count()).toBe(0)
      expect(await editor.locator('a[href^="javascript"]').count()).toBe(0)
      expect(
        await page.evaluate(() => (window as unknown as { __pwPasted?: number }).__pwPasted),
      ).toBe(undefined)
    }, 90_000)

    it('shows a live outline and inserts a drive image from the toolbar', async () => {
      const uri = await freshDoc('大纲与图片', '# 一级标题\n\n## 二级标题\n\n正文一段。')
      const page = await open(host().owner, hashOf.doc(space(), idOf(uri)))
      await settle(page, 'doc')
      await live(page)
      await page.locator('[data-pw-page="doc"] [data-pw-outline]').click()
      const items = page.locator('[data-pw-outline-nav] [data-cw-outline-item]')
      await watching(items).toHaveCount(2)
      await watching(items.nth(0)).toContainText('一级标题')
      await watching(items.nth(1)).toContainText('二级标题')
      await watching(items.nth(0)).toHaveAttribute('aria-current', 'location')

      const editor = page.locator('.ProseMirror')
      await editor.click()
      await page.keyboard.press('Control+End')
      await page.keyboard.press('Enter')
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZlY8AAAAASUVORK5CYII=',
        'base64',
      )
      await page.locator('[data-pw-image-input]').setInputFiles({
        name: 'tiny.png',
        mimeType: 'image/png',
        buffer: png,
      })
      const figure = editor.locator('figure[data-platform-image]')
      await watching(figure).toHaveCount(1)
      await watching(figure.locator('img')).toHaveAttribute('src', /^blob:/)
      await watching(figure.locator('img')).toHaveAttribute('alt', 'tiny')
    }, 90_000)

    it('anchors a comment to a selection, highlights it and moves the highlight with the words', async () => {
      const uri = await freshDoc('批注', '第一段文字。\n\n第二段文字。')
      const page = await open(host().owner, hashOf.doc(space(), idOf(uri)))
      await settle(page, 'doc')
      await live(page)
      const paragraph = page.locator('.ProseMirror p').first()
      await paragraph.click({ position: { x: 4, y: 10 } })
      for (let at = 0; at < 3; at += 1) await page.keyboard.press('Shift+ArrowRight')
      await watching(page.locator('[data-pw-annotate]')).toBeVisible()
      await page.locator('[data-pw-annotate]').click()
      const drawer = page.locator('[data-cw-discussion] textarea')
      await watching(drawer).toBeVisible()
      await drawer.fill('这里需要补充。')
      await page.locator('[data-cw-discussion] [data-pw-comment-send]').click()
      await watching(page.locator('[data-cw-comment-anchor]')).toHaveCount(1)
      await watching(page.locator('[data-cw-comment-anchor]')).toContainText('第一段')
      await watching(page.locator('[data-pw-thread-anchor]')).toContainText('第一段')

      await paragraph.click()
      await page.keyboard.press('Control+Home')
      await page.keyboard.type('开头')
      await watching(paragraph).toContainText('开头第一段文字。')
      await watching(page.locator('[data-cw-comment-anchor]')).toContainText('第一段')
    }, 90_000)

    it('switches the page into suggest mode by hand and reviews suggestions where they are', async () => {
      const uri = await freshDoc('就地审阅', '一句原文。')
      const page = await open(host().owner, hashOf.doc(space(), idOf(uri)))
      await settle(page, 'doc')
      await live(page)
      const editor = page.locator('.ProseMirror')
      await page.locator('[data-pw-suggest-toggle]').click()
      await watching(page.locator('[data-pw-suggest-banner]')).toBeVisible()
      await watching(page.locator('[data-pw-tool-id="bold"]')).toHaveCount(0)
      await editor.click()
      await page.keyboard.press('Control+End')
      await page.keyboard.insertText('建议句。')
      await watching(page.locator('[data-cw-suggest-insert]')).toContainText('建议句。')
      await page.locator('[data-cw-suggest-insert]').click()
      const review = page.locator('[data-pw-suggest-review]')
      await watching(review).toBeVisible()
      await watching(review.locator('[data-pw-suggest-accept]')).toBeVisible()
      await watching(review.locator('[data-pw-suggest-discuss]')).toBeVisible()
      await watching(review.locator('[data-pw-suggest-accept]')).toBeEnabled()
      await review.locator('[data-pw-suggest-accept]').click()
      await watching(page.locator('[data-cw-suggest-insert]')).toHaveCount(0, IN_A_MOMENT)
      await watching(editor).toContainText('一句原文。建议句。')
      // A proposal turned down is gone again, and the text as it was stands.
      await editor.click()
      await page.keyboard.press('Control+End')
      await page.keyboard.insertText('不采纳的建议。')
      await watching(page.locator('[data-cw-suggest-insert]')).toContainText('不采纳的建议。')
      await page.locator('[data-cw-suggest-insert]').click()
      await watching(review.locator('[data-pw-suggest-reject]')).toBeVisible()
      await watching(review.locator('[data-pw-suggest-reject]')).toBeEnabled()
      await review.locator('[data-pw-suggest-reject]').click()
      await watching(page.locator('[data-cw-suggest-insert]')).toHaveCount(0, IN_A_MOMENT)
      await watching(editor).not.toContainText('不采纳的建议。')
      await picture(page, '15-suggest-in-place')
    }, 90_000)

    it('lets whoever may only suggest make plain-text suggestions in place, reviewed where they are made', async () => {
      const uri = await freshDoc('只能建议的页面', '原来的那一句。')
      // Whatever the member may do in the Space at large, here they may no more than suggest.
      await run(host().owner, `space:${space()}`, 'space.grant.set', {
        object_uri: uri,
        principal_type: 'account',
        principal_id: host().peer.account_id,
        permission: 'suggest',
        override_mode: 'restrict',
      })
      const alex = await open(host().peer, hashOf.doc(space(), idOf(uri)))
      await settle(alex, 'doc')
      await live(alex)
      const kept = (): Promise<string> =>
        run(host().owner, uri, 'doc.read').then((answer) => said(answer, 'body_markdown'))

      const editor = alex.locator('[data-cw-editor]')
      await watching(editor).toHaveAttribute('data-pw-editor-state', 'live')
      await watching(alex.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true')
      await watching(alex.locator('[data-pw-suggest-banner]')).toBeVisible()
      await watching(alex.locator('[data-pw-suggest-box]')).toHaveCount(0)
      await watching(alex.locator('[data-cw-editor-tools]')).not.toHaveCount(0)
      await watching(alex.locator('[data-pw-tool-id="bold"]')).toHaveCount(0)

      // What they type goes into the page as proposed words, not into the text as it stands.
      await alex.locator('.ProseMirror').click()
      await alex.keyboard.press('Control+End')
      await alex.keyboard.insertText('建议加上的一句。')
      await watching(alex.locator('[data-cw-suggest-insert]')).toContainText('建议加上的一句。')
      await expect.poll(kept, IN_A_MOMENT).toContain('建议加上的一句。')
      const saved = await kept()
      expect(saved).toContain('~~~suggestion')
      await watching(alex.locator('[data-pw-suggestion]')).toHaveCount(1, IN_A_MOMENT)
      // The suggestion is reviewed where it was made; its author may take it back.
      await alex.locator('[data-cw-suggest-insert]').click()
      await watching(alex.locator('[data-pw-suggest-review]')).toBeVisible()
      await watching(alex.locator('[data-pw-suggest-withdraw]')).toBeVisible()
      await watching(alex.locator('[data-pw-suggest-withdraw]')).toBeEnabled()
      await picture(alex, '14-suggest-only')
      await alex.locator('[data-pw-suggest-withdraw]').click()
      await watching(alex.locator('[data-cw-suggest-insert]')).toHaveCount(0, IN_A_MOMENT)
      await expect.poll(kept, IN_A_MOMENT).not.toContain('~~~suggestion')
    }, 60_000)

    it('keeps each permission level to what it may do in the editor', async () => {
      for (const role of ['view', 'comment', 'suggest', 'edit', 'approve'] as const) {
        const uri = await freshDoc(`权限：${role}`, '一句话。')
        await run(host().owner, `space:${space()}`, 'space.grant.set', {
          object_uri: uri,
          principal_type: 'account',
          principal_id: host().peer.account_id,
          permission: role,
          override_mode: 'restrict',
        })
        const page = await open(host().peer, hashOf.doc(space(), idOf(uri)))
        await settle(page, 'doc')
        const editor = page.locator('[data-cw-editor]')
        const readOnly = role === 'view' || role === 'comment' || role === 'approve'
        if (readOnly) {
          await watching(editor).toHaveAttribute('data-pw-editor-state', 'read-only')
          await watching(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'false')
          await watching(page.locator('[data-cw-editor-tools]')).toHaveCount(0)
        } else {
          await live(page)
          await watching(editor).toHaveAttribute('data-pw-editor-state', 'live')
          await watching(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true')
        }
        await watching(page.locator('[data-pw-suggest-box]')).toHaveCount(0)
        await watching(page.locator('[data-pw-suggest-banner]')).toHaveCount(
          role === 'suggest' ? 1 : 0,
        )
        if (role === 'suggest') {
          await watching(page.locator('[data-pw-suggest-toggle]')).toHaveCount(0)
          await watching(page.locator('[data-pw-tool-id="bold"]')).toHaveCount(0)
        }
        if (role === 'edit') {
          await watching(page.locator('[data-pw-suggest-toggle]')).toHaveCount(1)
          await watching(page.locator('[data-pw-tool-id="bold"]')).toHaveCount(1)
        }
        await page.close()
      }
    }, 120_000)

    it('marks a deletion as a suggestion and pastes Markdown as plain suggested text', async () => {
      const uri = await freshDoc('建议的边界', '原文两个词。')
      const page = await open(host().owner, hashOf.doc(space(), idOf(uri)))
      await settle(page, 'doc')
      await live(page)
      await page.locator('[data-pw-suggest-toggle]').click()
      await watching(page.locator('[data-pw-suggest-banner]')).toBeVisible()
      const paragraph = page.locator('.ProseMirror p').first()
      await paragraph.click({ position: { x: 4, y: 10 } })
      await page.keyboard.press('Shift+ArrowRight')
      await page.keyboard.press('Shift+ArrowRight')
      await page.keyboard.press('Backspace')
      await watching(page.locator('[data-cw-suggest-delete]')).toContainText('原文')
      await watching(paragraph).toContainText('原文两个词。')

      await page.keyboard.press('Control+End')
      await paragraph.evaluate((element) => {
        const data = new DataTransfer()
        data.setData('text/plain', '# 标题\n- 项')
        element.dispatchEvent(
          new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
        )
      })
      await watching(page.locator('.ProseMirror h1')).toHaveCount(0)
      await watching(page.locator('.ProseMirror ul')).toHaveCount(0)
      await watching(page.locator('[data-cw-suggest-insert]')).toContainText('# 标题 - 项')
      const saved = await run(host().owner, uri, 'doc.read').then((answer) =>
        said(answer, 'body_markdown'),
      )
      await expect
        .poll(async () => {
          return run(host().owner, uri, 'doc.read').then((answer) => said(answer, 'body_markdown'))
        }, IN_A_MOMENT)
        .toContain('~~~suggestion')
      expect(saved).toContain('原文两个词。')
    }, 90_000)
  },
)
