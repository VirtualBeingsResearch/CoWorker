/**
 * The unified inbox: what is waiting for an account, from every module.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PLATFORM_EVENT } from '../../src/events.js'
import { InboxService, governorAccountIds, type InboxChange } from '../../src/kernel/index.js'
import {
  ADMIN,
  DOC,
  ITEM,
  NICK,
  OTHER,
  OUTSIDER,
  SPACE,
  openHarness,
  type Harness,
} from './harness.js'

let h: Harness
beforeEach(async () => {
  h = await openHarness()
})
afterEach(async () => {
  await h.close()
})

describe('the inbox', () => {
  it('leaves a notice for each account told, and once for each', async () => {
    const delivery = {
      recipient_ids: [
        OTHER.account_id,
        NICK.account_id,
        OTHER.account_id,
        'acc_01HZX0GHST00000000000000',
      ],
      event_type: PLATFORM_EVENT.DOC_SUGGESTION_CREATED,
      space_id: SPACE,
      source_domain: 'doc',
      object_uri: DOC,
      dedup_key: `${PLATFORM_EVENT.DOC_SUGGESTION_CREATED}:sug_01HZX0FIRST0000000000`,
      title: 'im-proto 网络规范',
      summary: '改为指数退避',
      actor_id: NICK.account_id,
      payload: { suggestion_id: 'sug_01HZX0FIRST0000000000' },
    }
    // An account that is not of this host has no inbox here, and is said so.
    expect(await h.kernel.inbox.deliver(delivery)).toEqual({
      delivered: [OTHER.account_id, NICK.account_id],
      already_told: [],
      unknown: ['acc_01HZX0GHST00000000000000'],
    })
    // The same notice again is nothing new.
    expect(await h.kernel.inbox.deliver(delivery)).toEqual({
      delivered: [],
      already_told: [OTHER.account_id, NICK.account_id],
      unknown: ['acc_01HZX0GHST00000000000000'],
    })
    const [notice] = await h.kernel.inbox.list({ recipient_id: OTHER.account_id })
    expect(notice).toMatchObject({
      recipient_id: OTHER.account_id,
      category: 'assign_mention',
      event_type: PLATFORM_EVENT.DOC_SUGGESTION_CREATED,
      source_domain: 'doc',
      space_id: SPACE,
      object_uri: DOC,
      // The row keeps what happened. The words to show it are the client's.
      title: 'im-proto 网络规范',
      summary: '改为指数退避',
      actor_id: NICK.account_id,
      payload: { suggestion_id: 'sug_01HZX0FIRST0000000000' },
      read_at: null,
      archived_at: null,
    })
    expect(await h.kernel.inbox.list({ recipient_id: OUTSIDER.account_id })).toEqual([])
  })

  it('puts each kind of notice in its group, and counts what is unread by group', async () => {
    const { inbox } = h.kernel
    const notices: Array<[string, string | null]> = [
      [PLATFORM_EVENT.PROPOSAL_REQUESTED, SPACE],
      [PLATFORM_EVENT.WORK_ASSIGNED, SPACE],
      [PLATFORM_EVENT.OBJECT_MENTIONED, SPACE],
      [PLATFORM_EVENT.IM_INVITE_RECEIVED, null],
    ]
    for (const [eventType, spaceId] of notices)
      await inbox.deliver({
        recipient_ids: [OTHER.account_id],
        event_type: eventType,
        space_id: spaceId,
        source_domain: 'test',
        object_uri: eventType === PLATFORM_EVENT.WORK_ASSIGNED ? ITEM : DOC,
        dedup_key: eventType,
        title: 'something',
        actor_id: NICK.account_id,
      })
    expect(await inbox.unreadCount(OTHER.account_id)).toEqual({
      total: 4,
      approval: 1,
      assign_mention: 2,
      invite_system: 1,
    })
    expect(
      (await inbox.list({ recipient_id: OTHER.account_id, category: 'approval' })).map(
        ({ event_type }) => event_type,
      ),
    ).toEqual([PLATFORM_EVENT.PROPOSAL_REQUESTED])
    expect(await inbox.unreadCount(NICK.account_id)).toEqual({
      total: 0,
      approval: 0,
      assign_mention: 0,
      invite_system: 0,
    })
  })

  it('tells every tray of the account when notices are read, and only when something changed', async () => {
    const changes: InboxChange[] = []
    const inbox = new InboxService(h.kernel.repos, {
      onChange: (change) => void changes.push(change),
    })
    for (const suffix of ['ONE', 'TWO'])
      await inbox.deliver({
        recipient_ids: [OTHER.account_id, NICK.account_id],
        event_type: PLATFORM_EVENT.WORK_ASSIGNED,
        space_id: SPACE,
        source_domain: 'work',
        object_uri: ITEM,
        dedup_key: `assigned:${suffix}`,
        title: 'CORE-108',
        actor_id: NICK.account_id,
      })
    const [first, second] = await inbox.list({ recipient_id: OTHER.account_id })

    expect(await inbox.markRead(OTHER.account_id, [first!.inbox_id])).toBe(1)
    expect(changes).toEqual([
      { recipient_id: OTHER.account_id, inbox_ids: [first!.inbox_id], read: true },
    ])
    // Reading what is read again changes nothing, and tells nothing.
    expect(await inbox.markRead(OTHER.account_id, [first!.inbox_id])).toBe(0)
    expect(changes).toHaveLength(1)
    // Another account's notices are not this account's to read.
    expect(
      await inbox.markRead(OTHER.account_id, [
        (await inbox.list({ recipient_id: NICK.account_id }))[0]!.inbox_id,
      ]),
    ).toBe(0)

    expect(await inbox.markRead(OTHER.account_id)).toBe(1)
    expect(changes.at(-1)).toEqual({
      recipient_id: OTHER.account_id,
      inbox_ids: undefined,
      read: true,
    })
    expect((await inbox.unreadCount(OTHER.account_id)).total).toBe(0)
    expect((await inbox.unreadCount(NICK.account_id)).total).toBe(2)

    expect(await inbox.markUnread(OTHER.account_id, [second!.inbox_id])).toBe(1)
    expect(changes.at(-1)).toEqual({
      recipient_id: OTHER.account_id,
      inbox_ids: [second!.inbox_id],
      read: false,
    })
    expect((await inbox.unreadCount(OTHER.account_id)).total).toBe(1)

    expect(await inbox.archive(OTHER.account_id, [first!.inbox_id, second!.inbox_id])).toBe(2)
    expect(await inbox.list({ recipient_id: OTHER.account_id })).toEqual([])
    expect(await inbox.list({ recipient_id: OTHER.account_id, archived: true })).toHaveLength(2)
  })

  it('refuses to carry an event that is not a notice', async () => {
    // A programming mistake, and never something a caller sent.
    await expect(
      h.kernel.inbox.deliver({
        recipient_ids: [NICK.account_id],
        event_type: PLATFORM_EVENT.DOC_UPDATED,
        space_id: SPACE,
        source_domain: 'doc',
        object_uri: DOC,
        dedup_key: 'x',
        title: 'x',
        actor_id: null,
      }),
    ).rejects.toThrow('no group for the event')
    expect(await h.kernel.inbox.list({ recipient_id: NICK.account_id })).toEqual([])
  })

  it('names the accounts that govern a Space, and only the accounts among them', async () => {
    const space = await h.kernel.spaces.space(SPACE)
    expect(governorAccountIds(space!).sort()).toEqual(
      [ADMIN, NICK].map(({ account_id }) => account_id).sort(),
    )
    // A Space whose members are not accounts of the platform is governed by nobody here.
    expect(
      governorAccountIds({
        members: [
          {
            member_id: 'legacy@im_x',
            actor: 'legacy',
            node_id: 'im_x',
            role: 'owner',
            tag_ids: [],
          },
          { member_id: 'acc_x@im_x', actor: 'acc_x', node_id: 'im_x', role: 'admin', tag_ids: [] },
        ],
      }),
    ).toEqual([])
  })
})
