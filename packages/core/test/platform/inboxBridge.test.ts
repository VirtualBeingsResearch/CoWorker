import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { tr, withLocale } from '@coworker/i18n'
import {
  AttentionControl,
  AttentionFeedbackScheduler,
  AttentionRouter,
  HeuristicAttentionScorer,
  InboxWatcher,
  MailboxStore,
  PlatformInboxBridge,
  ShortTermMemory,
  isPlatformChannel,
  noticeEventId,
  platformChannelOf,
  renderNotice,
  type PlatformInboxPort,
  type PlatformNotice,
} from '../../src/index.js'
import { shortLocalTime } from '../../src/localTime.js'

const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.()
})

function tempDir(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'platform-inbox-'))
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

const OWNER = 'main'
const ACCOUNT = 'acc_coworker'
const ALEX = 'acc_alex'
const SPACE = 'spc_1'
const CHANNEL = 'platform:spc_1'
const AT = '2025-12-11T06:32:00.000Z'
const LATER = '2025-12-11T07:30:00.000Z'
const READ_AT = '2025-12-11T08:00:00.000Z'
const ITEM = 'obj:work:spc_1:wrk_1'

/** The CoWorker's tray: a mailbox, a router, and the main line listening to it. */
function tray() {
  const mailbox = new MailboxStore(':memory:')
  const shortTerm = new ShortTermMemory(':memory:')
  const inbox = new InboxWatcher()
  const scheduler = new AttentionFeedbackScheduler({ delayMs: 60_000 })
  const router = new AttentionRouter({ mailbox, feedbackScheduler: scheduler })
  const scorer = new HeuristicAttentionScorer({ ownerId: OWNER, dataDir: tempDir() })
  router.registerOwner({ ownerId: OWNER, shortTerm, inbox, scorer, getIsSleeping: () => false })
  const control = new AttentionControl({ mailbox, router })
  cleanups.push(() => {
    router.shutdown()
    scheduler.close()
    mailbox.close()
    shortTerm.close()
  })
  return { mailbox, shortTerm, inbox, router, control }
}

type Tray = ReturnType<typeof tray>

const settled = (notice: PlatformNotice): boolean =>
  notice.read_at !== null || notice.archived_at !== null

/** The platform's inbox, as a host answers it. */
function inboxOf(initial: readonly PlatformNotice[] = []) {
  const notices = new Map(initial.map((notice) => [notice.inbox_id, notice]))
  const read: string[][] = []
  let looks = 0
  const listeners = new Set<() => void>()
  const tell = (): void => {
    for (const listener of [...listeners]) listener()
  }
  const port: PlatformInboxPort = {
    list: async (_recipient, { unreadOnly }) => {
      looks += 1
      return [...notices.values()]
        .filter((notice) => !unreadOnly || !settled(notice))
        .sort((a, b) => b.created_at.localeCompare(a.created_at))
    },
    markRead: async (_recipient, inboxIds) => {
      read.push([...inboxIds])
      for (const inboxId of inboxIds) {
        const notice = notices.get(inboxId)
        // Only what is waiting is marked: on the platform, a read of what is read changes nothing.
        if (notice && notice.read_at === null) notices.set(inboxId, { ...notice, read_at: READ_AT })
      }
      // The platform tells its connections, and so whoever keeps a tray.
      tell()
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    nameOf: async (accountId) => (accountId === ALEX ? 'Alex' : undefined),
    spaceName: async (spaceId) => (spaceId === SPACE ? 'Core Engineering Space' : undefined),
  }
  return { port, notices, read, tell, looks: () => looks }
}

const notice = (over: Partial<PlatformNotice> = {}): PlatformNotice => ({
  inbox_id: 'inb_1',
  space_id: SPACE,
  source_domain: 'work',
  event_type: 'work.assigned',
  object_uri: ITEM,
  title: 'Fix the login',
  summary: '',
  actor_id: ALEX,
  payload: { item_key: 'CORE-7', priority: 'high' },
  read_at: null,
  archived_at: null,
  created_at: AT,
  ...over,
})

/** A second notice, of the same kind, half an hour later. */
const second = (over: Partial<PlatformNotice> = {}): PlatformNotice =>
  notice({
    inbox_id: 'inb_2',
    title: 'Write the tests',
    payload: { item_key: 'CORE-8', priority: 'low' },
    created_at: LATER,
    ...over,
  })

const open = async (port: PlatformInboxPort, own: Tray): Promise<PlatformInboxBridge> => {
  const bridge = await withLocale('en', () =>
    PlatformInboxBridge.open({
      port,
      mailbox: own.mailbox,
      router: own.router,
      accountId: ACCOUNT,
    }),
  )
  cleanups.push(() => bridge.close())
  return bridge
}

/** What the tray shows of a channel. */
const unread = (own: Tray, channel = CHANNEL): number =>
  own.router.listUnread(OWNER).find((summary) => summary.channel_key === channel)?.unread_count ?? 0

/** Reads a channel as the owner does, with the platform told of what was read. */
const readTray = (bridge: PlatformInboxBridge, own: Tray, channel = CHANNEL): Promise<string> => {
  const control = new AttentionControl({
    mailbox: own.mailbox,
    router: own.router,
    onRead: (owner, key, messages) => bridge.noteRead(key, messages),
    renderMessage: (owner, message) => bridge.renderRead(message),
  })
  return withLocale('en', () =>
    control.handle(OWNER, {
      participant_id: 'attention:control',
      message: '',
      extra: { action: 'read_unread', channel_key: channel },
    }),
  )
}

/** Lets a look that a notification started finish. */
const lookDone = (): Promise<void> => new Promise((done) => setTimeout(done, 40))

const lines = (own: Tray, channel = CHANNEL): string[] =>
  own.mailbox.listMessages(channel, { ownerId: OWNER }).map((row) => row.content)

describe('the platform’s notices in the unread tray', () => {
  it('writes each new notice into its Space’s channel, as one line with the time it happened', async () => {
    const inbox = inboxOf([notice()])
    const own = tray()
    await open(inbox.port, own)
    const [row] = own.mailbox.listMessages(CHANNEL, { ownerId: OWNER })
    expect(row).toMatchObject({
      channel_key: CHANNEL,
      channel_label: 'Core Engineering Space · Platform tray',
      speaker_kind: 'peer',
      speaker_id: ALEX,
      speaker_name: 'Alex',
      message_id: noticeEventId('inb_1'),
      event_id: noticeEventId('inb_1'),
      created_at: AT,
      extra: {
        platform_inbox_id: 'inb_1',
        event_type: 'work.assigned',
        object_uri: ITEM,
        space_id: SPACE,
      },
    })
    expect(row?.content).toBe(
      `[Work item assigned | ${shortLocalTime(AT)}] Alex assigned you CORE-7 (“Fix the login”, high) · Address: ${ITEM}`,
    )
    // The notice is the owner's alone: no other owner is shown it.
    expect(own.mailbox.listMessages(CHANNEL, { ownerId: 'sprite:other' })).toEqual([])
  })

  it('is told of through the attention router, and waits in the tray though no policy was set for its channel', async () => {
    const inbox = inboxOf([notice()])
    const own = tray()
    await open(inbox.port, own)
    // Nothing is put before the main line, and so nothing is marked read by its arrival.
    expect(own.inbox.size).toBe(0)
    expect(unread(own)).toBe(1)
  })

  it('honors attention policies, keyword rules and L0 locks, and clears the platform red dot on immediate delivery', async () => {
    const inbox = inboxOf([notice()])
    const own = tray()
    // The policy, a rule and a human's lock ask to wake the main line at once.
    own.control.updatePolicy(OWNER, { channel_key: CHANNEL, mode: 'immediate' })
    own.control.updatePolicy(OWNER, {
      rule: { kind: 'keyword', pattern: 'CORE-7', route: 'immediate' },
    })
    own.control.setL0Lock(OWNER, CHANNEL, 'immediate', 'a human asked to be told at once')
    await open(inbox.port, own)
    expect(own.inbox.size).toBe(1)
    expect(unread(own)).toBe(0)
    // Immediate delivery also clears the platform-side inbox badge so both sides stay in sync.
    expect(inbox.read).toEqual([['inb_1']])
    expect(await inbox.port.list(ACCOUNT, { unreadOnly: true, limit: 10 })).toEqual([])
  })

  it('clears the platform red dot when a digest-routed platform channel flushes', async () => {
    const inbox = inboxOf([notice(), second()])
    const own = tray()
    own.control.setL0Lock(OWNER, CHANNEL, 'digest', 'batch updates for this space')
    await open(inbox.port, own)
    expect(own.inbox.size).toBe(0)
    expect(inbox.read).toEqual([])
    expect(own.router.flushDigest(OWNER, CHANNEL)).toBe(true)
    await lookDone()
    expect(own.inbox.size).toBe(1)
    expect(unread(own)).toBe(0)
    expect(inbox.read).toEqual([['inb_1', 'inb_2']])
  })

  it('keeps a notice that belongs to no Space under its own channel', async () => {
    const inbox = inboxOf([
      notice({
        space_id: null,
        source_domain: 'partner.example',
        event_type: 'federated.notice',
        object_uri: 'space:spc_remote',
        title: 'Space moved',
        summary: 'Now hosted elsewhere',
        payload: {},
      }),
    ])
    const own = tray()
    await open(inbox.port, own)
    expect(platformChannelOf(null)).toBe('platform:federated')
    expect(own.mailbox.listMessages('platform:federated', { ownerId: OWNER })).toMatchObject([
      { channel_label: 'Platform tray', event_id: noticeEventId('inb_1') },
    ])
    expect(lines(own)).toEqual([])
  })

  it('tells of a notice once, whatever looks at it and whatever bridge is opened over the tray', async () => {
    const inbox = inboxOf([notice()])
    const own = tray()
    const first = await open(inbox.port, own)
    expect(await first.sync()).toBe(0)
    inbox.tell()
    await lookDone()
    const second = await open(inbox.port, own)
    expect(await second.sync()).toBe(0)
    // …and waits in the tray once: one line of it, and nothing before the main line.
    expect(lines(own)).toHaveLength(1)
    expect(unread(own)).toBe(1)
    expect(own.inbox.size).toBe(0)
  })

  it('says nothing of a notice that was read on the platform before anyone here saw it', async () => {
    const inbox = inboxOf([
      notice({ read_at: READ_AT }),
      notice({ inbox_id: 'inb_2', archived_at: READ_AT }),
    ])
    const own = tray()
    expect(await (await open(inbox.port, own)).sync()).toBe(0)
    expect(own.mailbox.listMessages(CHANNEL)).toEqual([])
  })

  it('writes a notice that arrives later, oldest first, as it happened', async () => {
    const inbox = inboxOf([notice()])
    const own = tray()
    const bridge = await open(inbox.port, own)
    inbox.notices.set('inb_3', notice({ inbox_id: 'inb_3', created_at: READ_AT }))
    inbox.notices.set('inb_2', second())
    inbox.tell()
    await lookDone()
    expect(await bridge.sync()).toBe(0)
    expect(lines(own)).toHaveLength(3)
    expect(own.mailbox.listMessages(CHANNEL).map((row) => row.event_id)).toEqual([
      noticeEventId('inb_1'),
      noticeEventId('inb_2'),
      noticeEventId('inb_3'),
    ])
  })
})

describe('one tray, read from two sides', () => {
  it('what the owner reads with `read_unread` is marked read on the platform', async () => {
    const inbox = inboxOf([notice(), second()])
    const own = tray()
    const bridge = await open(inbox.port, own)
    expect(unread(own)).toBe(2)
    expect(inbox.read).toEqual([])

    const said = await readTray(bridge, own)
    expect(said).toContain('CORE-7')
    expect(said).toContain('CORE-8')
    expect(said).not.toContain('could not be updated there')
    expect(inbox.read).toEqual([['inb_1', 'inb_2']])
    expect(await inbox.port.list(ACCOUNT, { unreadOnly: true, limit: 10 })).toEqual([])
    expect(unread(own)).toBe(0)
    expect(await readTray(bridge, own)).toBe(
      withLocale('en', () => tr('attention.control.read_empty', { channel: CHANNEL })),
    )
  })

  it('reads only the page it was asked for, and marks only that read', async () => {
    const inbox = inboxOf([notice(), second()])
    const own = tray()
    const bridge = await open(inbox.port, own)
    const control = new AttentionControl({
      mailbox: own.mailbox,
      router: own.router,
      onRead: (owner, key, messages) => bridge.noteRead(key, messages),
      renderMessage: (owner, message) => bridge.renderRead(message),
    })
    await control.handle(OWNER, {
      participant_id: 'attention:control',
      message: '',
      extra: { action: 'read_unread', channel_key: CHANNEL, limit: 1 },
    })
    expect(inbox.read).toEqual([['inb_1']])
    expect(unread(own)).toBe(1)
  })

  it('what is read on the platform leaves the owner’s tray', async () => {
    const inbox = inboxOf([notice(), second()])
    const own = tray()
    const bridge = await open(inbox.port, own)
    expect(unread(own)).toBe(2)

    // A tray is read in order: while the first notice waits, a later one read on the
    // platform is still counted with it here.
    inbox.notices.set('inb_2', second({ read_at: READ_AT }))
    await bridge.sync()
    expect(unread(own)).toBe(2)

    // The first read as well: the tray is empty, on both sides.
    inbox.notices.set('inb_1', notice({ read_at: READ_AT }))
    await bridge.sync()
    expect(unread(own)).toBe(0)
    expect(own.shortTerm.listPinned()).toEqual([])
  })

  it('takes a notice read on the platform out of the count, and leaves a later one that waits', async () => {
    const inbox = inboxOf([notice(), second()])
    const own = tray()
    const bridge = await open(inbox.port, own)
    inbox.notices.set('inb_1', notice({ read_at: READ_AT }))
    await bridge.sync()
    expect(unread(own)).toBe(1)
    expect(own.mailbox.getCursor(OWNER, CHANNEL).last_read_seq).toBe(1)
  })

  it('looks when the platform says a notice may be waiting', async () => {
    const inbox = inboxOf()
    const own = tray()
    await open(inbox.port, own)
    expect(unread(own)).toBe(0)
    inbox.notices.set('inb_1', notice())
    inbox.tell()
    await lookDone()
    expect(unread(own)).toBe(1)
  })

  it('says when the platform could not be told of a read, and the read stands', async () => {
    const inbox = inboxOf([notice()])
    const own = tray()
    const bridge = await open(
      {
        ...inbox.port,
        markRead: async () => {
          throw new Error('The store is closed')
        },
      },
      own,
    )
    const said = await readTray(bridge, own)
    expect(said).toContain('CORE-7')
    // The line as it was written, which says when and who: wrapped in nothing.
    expect(said).toBe(
      withLocale(
        'en',
        () =>
          `${tr('attention.control.read_header', { count: 1, channel: CHANNEL })}\n` +
          `[Work item assigned | ${shortLocalTime(AT)}] Alex assigned you CORE-7 (“Fix the login”, high) · Address: ${ITEM}\n` +
          tr('attention.control.read_sync_failed', { channel: CHANNEL }),
      ),
    )
    expect(unread(own)).toBe(0)
  })

  it('tells the platform of its own channels alone', async () => {
    const inbox = inboxOf()
    const own = tray()
    const bridge = await open(inbox.port, own)
    own.mailbox.appendMessage({
      channel_key: 'room:room_1@im_abcdefghij',
      channel_label: 'A room',
      speaker_kind: 'peer',
      speaker_id: 'peer',
      speaker_name: 'Peer',
      content: 'A room message',
      recipient_owner_ids: [OWNER],
    })
    const [row] = own.mailbox.listMessages('room:room_1@im_abcdefghij', { ownerId: OWNER })
    expect(isPlatformChannel('room:room_1')).toBe(false)
    await bridge.noteRead('room:room_1@im_abcdefghij', [row!])
    await bridge.noteRead(CHANNEL, [{ ...row!, extra: {} }])
    expect(inbox.read).toEqual([])
  })
})

describe('a notice’s line', () => {
  const line = (over: Partial<PlatformNotice>, named: { actor?: string } = {}): string =>
    withLocale('en', () => renderNotice(notice(over), named))

  it('names the one who acted as the platform names them, and otherwise as the platform does', () => {
    expect(line({}, { actor: 'Alex' })).toContain('] Alex assigned you CORE-7')
    expect(
      line({}).startsWith(`[Work item assigned | ${shortLocalTime(AT)}] ${ALEX} assigned you`),
    ).toBe(true)
  })

  it('a mention quotes the comment', () => {
    expect(
      line({
        event_type: 'object.mentioned',
        source_domain: 'comment',
        summary: '…@coworker can you look?…',
        payload: {},
      }),
    ).toBe(
      `[Mentioned | ${shortLocalTime(AT)}] ${ALEX} mentioned you in Fix the login (${ITEM}): …@coworker can you look?…`,
    )
  })

  it('a suggestion names itself and what it is linked to', () => {
    expect(
      line({
        event_type: 'doc.suggestion.created',
        object_uri: 'obj:doc:spc_1:doc_1',
        payload: { suggestion_id: 'sug_1', linked_uri: 'obj:work:spc_1:wrk_2' },
      }),
    ).toBe(
      `[Document suggestion | ${shortLocalTime(AT)}] ${ALEX} suggested a revision sug_1 on “Fix the login” (obj:doc:spc_1:doc_1), linked to obj:work:spc_1:wrk_2`,
    )
  })

  it('a decision is called what it is', () => {
    const decided = (decision: unknown): string =>
      line({
        event_type: 'proposal.decided',
        payload: { proposal_uri: 'proposal:spc_1:prop_1', decision },
        summary: 'Later',
      })
    for (const [decision, label] of [
      ['approved', 'approved'],
      ['accepted', 'approved'],
      ['rejected', 'rejected'],
      ['changes_requested', 'requested changes to'],
    ])
      expect(decided(decision)).toBe(
        `[Proposal result | ${shortLocalTime(AT)}] ${ALEX} ${label} your proposal proposal:spc_1:prop_1: Later`,
      )
    expect(decided('held')).toContain('handled your proposal proposal:spc_1:prop_1: Later')
  })

  it('a cut chain says how far it went', () => {
    expect(
      line({
        event_type: 'platform.loop_breaker',
        source_domain: 'platform',
        payload: { reason: 'hop_depth', reached: 6, limit: 6 },
      }),
    ).toBe(
      `[Loop breaker | ${shortLocalTime(AT)}] Object ${ITEM} reached the automatic-chain limit (hop=6); automatic chaining is paused and handed over for human confirmation.`,
    )
  })

  it('anything else is said by what it is and where', () => {
    expect(line({ event_type: 'im.invite.received', source_domain: 'im', title: 'A Space' })).toBe(
      `[im.invite.received | ${shortLocalTime(AT)}] A Space · Address: ${ITEM}`,
    )
  })
})

describe('a bridge that was closed', () => {
  it('looks no more, whatever the platform says', async () => {
    const inbox = inboxOf([notice()])
    const own = tray()
    const bridge = await open(inbox.port, own)
    const before = inbox.looks()
    bridge.close()
    inbox.tell()
    bridge.poke()
    await lookDone()
    expect(inbox.looks()).toBe(before)
  })
})
