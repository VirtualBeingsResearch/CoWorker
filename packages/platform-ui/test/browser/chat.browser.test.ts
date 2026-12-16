import { expect as watching } from 'playwright/test'
import { expect, it } from 'vitest'
import { actorOf, type AccountRecord } from '../../../platform-core/src/account.js'
import {
  byRow,
  cardOf,
  describeBrowser,
  handed,
  IN_A_MOMENT,
  settle,
  type Word,
} from './fixture.js'
import { hashOf, picture, show } from './page.js'

describeBrowser('platform UI chat', ({ host, open, space, freshDoc, run }) => {
  async function createRoom(roomId: string, name: string): Promise<void> {
    const { host: fixture, node, owner } = host()
    await fixture.node.governSpace(actorOf(owner), space(), 'space.room.create', {
      room_id: roomId,
      host_node_id: node,
      kind: 'group',
      name,
      access_tags: [],
      tag_match_mode: 'any',
    })
    await fixture.host.rooms.create({
      kind: 'group',
      room_id: roomId,
      name,
      actor: owner.account_id,
      parent_space: { room_id: space(), host_node_id: node },
    })
  }

  it('shows a chat of the Space on its own page, and says something in it as the person (TC-UI-01)', async () => {
    const rooms = host().host.host.rooms
    const saidIn = (by: AccountRecord, content: string): Promise<unknown> =>
      rooms.post({
        host_node_id: host().node,
        room_id: 'design',
        speaker_actor: by.account_id,
        speaker_name: by.handle,
        content,
      })
    // Said in the room as anybody on another device is, before the chat is opened.
    await saidIn(host().peer, 'Is the review still on at three?')
    const page = await open(host().owner, hashOf.overview(space()))
    await page.clock.install()
    await byRow(page, 'room', '设计评审')
    const timeline = page.locator('[data-cw-chat-timeline]')
    await watching(timeline).toContainText('Is the review still on at three?')
    // Who said it, as the host calls them.
    await watching(timeline).toContainText(host().peer.handle)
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
    const kept = rooms.peek('design', host().node, host().owner.account_id)?.messages ?? []
    expect(kept.map(({ speaker_actor, content }) => [speaker_actor, content])).toEqual([
      [host().peer.account_id, 'Is the review still on at three?'],
      // On the two lines the person wrote.
      [host().owner.account_id, 'Yes.\nBring the notes.'],
    ])
    // What the person said is theirs, and what anybody else said is not shown as theirs.
    expect(await page.locator('[data-pw-chat-message][data-pw-mine="true"]').count()).toBe(1)
    await picture(page, '01-room')

    // What somebody else says afterwards is found without the page being read again by hand.
    await saidIn(host().peer, 'Good — see you there.')
    await page.clock.fastForward(5_000)
    await watching(timeline).toContainText('Good — see you there.', IN_A_MOMENT)

    // The panel that shows chats has everything a chat has: the person may go there, to this chat.
    await page.locator('[data-pw-room-elsewhere]').click()
    expect((await handed(page)).room).toBe(`obj:im:${space()}:design`)
  }, 60_000)

  it('creates work and a linked document suggestion from a chat message', async () => {
    const room = 'chat-actions'
    await createRoom(room, '消息联动')
    const title = '从聊天摘录到规范'
    const doc = await freshDoc(title, '原始段落。')
    const page = await open(host().owner, hashOf.room(space(), room))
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
    const suggestions = await run(host().owner, doc, 'doc.suggestion.list', { status: 'open' })
    expect(suggestions['suggestions']).toMatchObject([{ linked_uri: `obj:im:${space()}:${room}` }])
    await row.hover()
    await row.getByRole('button', { name: '转为工作项' }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Core', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: '创建', exact: true }).click()
    await settle(page, 'work')
    await watching(page.locator('[data-cw-item-head]')).toContainText(words)
    await watching(cardOf(page, `obj:im:${space()}:${room}`)).toHaveCount(1)
  }, 60_000)

  it('keeps the draft and prevents duplicate send after the host lost its acknowledgement', async () => {
    const room = 'lost-ack'
    const words = '先核对结果，不重发。'
    await createRoom(room, '测试丢失回执')
    const page = await open(host().owner, hashOf.room(space(), room), {
      expected: (status, url) => status === 0 && url.endsWith('/platform/v1/actions'),
    })
    const box = page.locator('[data-pw-chat-text]')
    await page.route('**/platform/v1/actions', async (route) => {
      const request = route.request()
      if (request.method() === 'POST' && (request.postDataJSON() as Word)['action'] === 'im.send') {
        const accepted = await route.fetch()
        expect(accepted.ok()).toBe(true)
        await route.abort('connectionreset')
      } else await route.continue()
    })
    await box.fill(words)
    await box.press('Enter')
    await watching(page.locator('[data-cw-chat-say] [role="alert"]')).toContainText('结果未知')
    await watching(box).toHaveValue(words)
    await watching(page.locator('[data-pw-chat-send]')).toBeDisabled()
    expect(
      host()
        .host.host.rooms.peek(room, host().node, host().owner.account_id)
        ?.messages.filter((message) => message.content === words),
    ).toHaveLength(1)
  }, 60000)

  it('gives a chat it cannot read to the panel that shows chats, by its address', async () => {
    // A host that keeps no plain words of its chats, as one whose chats are sealed end to end is: the page has nothing to show.
    const sealed = await show({ chats: false })
    let close: (() => Promise<void>) | undefined
    try {
      const page = await open(sealed.owner, hashOf.room(sealed.filled.spaceId, 'design'), {
        host: sealed,
        expected: (status, where) => status === 501 && where.endsWith('/platform/v1/actions'),
      })
      close = () => page.context().close()
      await settle(page, 'room')
      expect((await handed(page)).room).toBe(`obj:im:${sealed.filled.spaceId}:design`)
      // …and the page under it says where the chat went, and offers no box to say nothing into.
      const shown = page.locator('[data-pw-page="room"]')
      await watching(shown).toContainText('会话面板里')
      await watching(page.locator('[data-pw-chat-text]')).toHaveCount(0)
    } finally {
      try {
        await close?.()
      } finally {
        await sealed.close()
      }
    }
  }, 60_000)
})
