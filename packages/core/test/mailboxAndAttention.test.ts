import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AttentionControl,
  AttentionFeedbackScheduler,
  AttentionRouter,
  getPublicUnreadSummaries,
  HeuristicAttentionScorer,
  InboxWatcher,
  MailboxStore,
  ShortTermMemory,
  tr,
  withLocale,
  type AttentionInput,
  type BeforeCompressInfo,
} from '../src/index.js'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.()
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `coworker-attention-${prefix}-`))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function input(overrides: Partial<AttentionInput> = {}): AttentionInput {
  return {
    event_id: `evt_${Math.random().toString(16).slice(2)}`,
    owner_id: 'main',
    channel_key: 'wecom:group:1',
    channel_label: 'Project group',
    speaker_kind: 'user',
    speaker_id: 'wecom:alice',
    speaker_name: 'Alice',
    content: 'ordinary message',
    is_mention: false,
    is_direct: false,
    is_system_alert: false,
    owner_is_sleeping: false,
    owner_active_tasks: [],
    unread_count: 0,
    oldest_unread_age_seconds: 0,
    recent_burst_count: 0,
    ...overrides,
  }
}

function fakeShortTerm(generation = 0): {
  compressGeneration: number
  onBeforeCompress: ((info: BeforeCompressInfo) => void | Promise<void>) | null
  setOnBeforeCompress: (hook: ((info: BeforeCompressInfo) => void | Promise<void>) | null) => void
} {
  return {
    compressGeneration: generation,
    onBeforeCompress: null,
    setOnBeforeCompress(hook) {
      this.onBeforeCompress = hook
    },
  }
}

describe('MailboxStore', () => {
  it('keeps a monotonic per-channel seq, independent owner cursors, and mentions', () => {
    const store = new MailboxStore(':memory:')
    cleanups.push(() => store.close())
    const first = store.appendMessage({
      channel_key: 'room:frontend',
      channel_label: 'Frontend',
      speaker_kind: 'user',
      speaker_id: 'alice',
      speaker_name: 'Alice',
      content: 'first',
    })
    const second = store.appendMessage({
      channel_key: 'room:frontend',
      channel_label: 'Frontend',
      speaker_kind: 'sprite',
      speaker_id: 'sprite:spr_a',
      speaker_name: 'Reviewer',
      content: 'second',
      mentions: ['sprite:spr_a'],
    })
    const other = store.appendMessage({
      channel_key: 'dsh:user:me',
      channel_label: 'Direct',
      speaker_kind: 'user',
      speaker_id: 'me',
      speaker_name: 'Me',
      content: 'direct',
    })
    expect(first.seq).toBe(1)
    expect(second.seq).toBe(2)
    expect(other.seq).toBe(1)
    expect(first.message_id).not.toBe(second.message_id)
    expect(store.listMessages('room:frontend', { afterSeq: 1 })).toEqual([second])

    expect(store.getCursor('sprite:spr_a', 'room:frontend').last_read_seq).toBe(0)
    const read = store.readUnread('sprite:spr_a', 'room:frontend', { limit: 1 })
    expect(read.messages.map((message) => message.seq)).toEqual([1])
    expect(read.cursor.last_read_seq).toBe(1)
    const summaries = store.getUnreadSummaries('sprite:spr_a')
    expect(summaries.find((summary) => summary.channel_key === 'room:frontend')).toMatchObject({
      channel_key: 'room:frontend',
      unread_count: 1,
      mention_count: 1,
      latest_speakers: ['Reviewer', 'Alice'],
    })
    store.markRead('sprite:spr_a', 'room:frontend', 2)
    expect(
      store
        .getUnreadSummaries('sprite:spr_a')
        .find((summary) => summary.channel_key === 'room:frontend')?.unread_count,
    ).toBe(0)
    const cursor = store.setChannelMode('sprite:spr_a', 'room:frontend', 'badge', {
      locked: true,
    })
    expect(cursor).toMatchObject({ attention_mode: 'badge', locked: true, last_read_seq: 2 })
    expect(store.listCursorsForChannel('room:frontend')).toHaveLength(1)
  })

  it('filters tail paging and unread metadata by trusted recipient visibility', () => {
    const store = new MailboxStore(':memory:')
    cleanups.push(() => store.close())
    for (let seq = 1; seq <= 4; seq += 1) {
      store.appendMessage({
        channel_key: 'room:private',
        channel_label: `label-${seq}`,
        speaker_kind: 'user',
        speaker_id: 'alice',
        speaker_name: `Alice ${seq}`,
        content: `message-${seq}`,
        ...(seq >= 3 ? { recipient_owner_ids: ['user:alice'] } : {}),
      })
    }
    expect(
      store.listMessages('room:private', { minSeq: 2, tail: 2 }).map((item) => item.seq),
    ).toEqual([3, 4])
    expect(store.getRecipientVisibilityFloor('user:alice', 'room:private')).toBe(3)
    expect(store.getRecipientVisibilityFloor('sprite:x', 'room:private')).toBeNull()
    expect(store.getUnreadSummaries('user:alice', () => 3)[0]).toMatchObject({
      channel_label: 'label-4',
      latest_seq: 4,
      unread_count: 2,
      latest_speakers: ['Alice 4', 'Alice 3'],
    })
    expect(store.getUnreadSummaries('user:alice', () => null)).toEqual([])
  })

  it('persists to an explicit file path and handles duplicate message ids idempotently', () => {
    const dir = tempDir('mailbox')
    const file = path.join(dir, 'nested', 'mailbox.sqlite')
    const store = new MailboxStore(file)
    const first = store.appendMessage({
      channel_key: 'room:one',
      channel_label: 'One',
      speaker_kind: 'user',
      speaker_id: 'u1',
      speaker_name: 'U1',
      content: 'hi',
      message_id: 'fixed-message',
    })
    const duplicate = store.appendMessage({
      channel_key: 'room:one',
      channel_label: 'One',
      speaker_kind: 'user',
      speaker_id: 'u1',
      speaker_name: 'U1',
      content: 'ignored duplicate',
      message_id: 'fixed-message',
    })
    expect(duplicate.seq).toBe(first.seq)
    expect(duplicate.content).toBe('hi')
    store.close()
    const reopened = new MailboxStore(file)
    cleanups.push(() => reopened.close())
    expect(reopened.listMessages('room:one')).toHaveLength(1)
  })

  it('accepts an existing data directory in place of an explicit database file', () => {
    const dir = tempDir('mailbox-dir')
    const store = new MailboxStore(dir)
    cleanups.push(() => store.close())
    expect(store.databasePath).toBe(path.join(dir, 'attention', 'mailbox.sqlite'))
  })
})

describe('HeuristicAttentionScorer', () => {
  it('never lets L1 override a human L0 lock, except for an explicit mention', () => {
    const scorer = new HeuristicAttentionScorer({ ownerId: 'main', dataDir: tempDir('l0') })
    scorer.setChannelDefault('wecom:group:1', 'immediate')
    scorer.setActiveFocus(['deploy', 'payment migration'])
    scorer.upsertRule({
      id: 'loud',
      kind: 'keyword',
      pattern: 'deploy',
      route: 'immediate',
      delta: 0.3,
    })
    scorer.setL0Lock('wecom:group:1', 'badge', 'human prefers silence')
    const locked = scorer.score(
      input({ content: 'deploy the payment migration now', event_id: 'evt_lock' }),
    )
    expect(locked.route).toBe('badge')
    expect(locked.locked_by_l0).toBe(true)
    expect(locked.reasons.some((reason) => reason.factor === 'l0_lock')).toBe(true)

    const mention = scorer.score(input({ is_mention: true, event_id: 'evt_mention' }))
    expect(mention.route).toBe('immediate')
    expect(mention.locked_by_l0).toBe(true)
  })

  it('raises a quiet channel through the cocktail-party focus and active tasks', () => {
    const scorer = new HeuristicAttentionScorer({ ownerId: 'main', dataDir: tempDir('focus') })
    scorer.setChannelDefault('wecom:group:1', 'badge')
    scorer.setActiveFocus(['payment migration'])
    const focused = scorer.score(
      input({
        event_id: 'evt_focus',
        content: 'payment migration is blocked on the schema change',
      }),
    )
    expect(focused.route).toBe('immediate')
    expect(focused.salience).toBeGreaterThanOrEqual(0.56)
    expect(focused.reasons.some((reason) => reason.factor === 'cocktail_focus')).toBe(true)

    const taskInput = input({
      event_id: 'evt_task',
      content: 'release checklist item four is ready',
      owner_active_tasks: ['release checklist'],
    })
    const taskDecision = scorer.score(taskInput)
    expect(taskDecision.route).toBe('digest')
    expect(taskDecision.reasons.some((reason) => reason.factor === 'active_task')).toBe(true)
  })

  it('damps bursts without turning a digest channel into a badge-only one, and warms old unread', () => {
    const scorer = new HeuristicAttentionScorer({ ownerId: 'main', dataDir: tempDir('rate') })
    scorer.setChannelDefault('wecom:group:1', 'immediate')
    const burst = scorer.score(
      input({ event_id: 'evt_burst', recent_burst_count: 5, content: 'rapid chatter' }),
    )
    expect(burst.route).toBe('digest')
    expect(burst.reasons.some((reason) => reason.factor === 'burst_route')).toBe(true)

    scorer.setChannelDefault('wecom:group:2', 'digest')
    const digestBurst = scorer.score(
      input({
        event_id: 'evt_digest_burst',
        channel_key: 'wecom:group:2',
        recent_burst_count: 9,
        content: 'rapid chatter',
      }),
    )
    expect(digestBurst.route).toBe('digest')

    const warm = scorer.score(
      input({
        event_id: 'evt_warm',
        channel_key: 'wecom:group:3',
        unread_count: 12,
        oldest_unread_age_seconds: 7200,
        content: 'still waiting',
      }),
    )
    expect(warm.route).toBe('immediate')
    expect(warm.reasons.some((reason) => reason.factor === 'unread_warming')).toBe(true)
    expect(warm.reasons.some((reason) => reason.factor === 'unread_count')).toBe(true)
  })

  it('uses asymmetric, bounded feedback and keeps rollback history', () => {
    const dir = tempDir('feedback')
    const missing = new HeuristicAttentionScorer({ ownerId: 'main', dataDir: dir })
    missing.setChannelDefault('wecom:group:1', 'badge')
    const missedDecision = missing.score(input({ event_id: 'evt_missed', content: 'outage' }))
    missing.learn(missedDecision.event_id, 'missed_urgent')
    const missedInspection = missing.inspect()
    const missedWeight = missedInspection.sender_weights['wecom:alice'] ?? 0

    const falseDir = tempDir('feedback-false')
    const falsePositive = new HeuristicAttentionScorer({ ownerId: 'main', dataDir: falseDir })
    falsePositive.setChannelDefault('wecom:group:1', 'badge')
    const falseDecision = falsePositive.score(input({ event_id: 'evt_false', content: 'chatter' }))
    falsePositive.learn(falseDecision.event_id, 'false_positive')
    const falseInspection = falsePositive.inspect()
    const falseWeight = falseInspection.sender_weights['wecom:alice'] ?? 0
    expect(missedWeight).toBeGreaterThan(0)
    expect(falseWeight).toBeLessThan(0)
    expect(Math.abs(missedWeight)).toBeGreaterThan(Math.abs(falseWeight))
    expect(missedWeight).toBeLessThanOrEqual(0.5)
    expect(falseInspection.feedback_stats.false_positive).toBe(1)
    expect(falseInspection.recent_decisions[0]?.feedback?.verdict).toBe('false_positive')

    missing.setActiveFocus(['billing'])
    const targetVersion = missing.inspect().version - 1
    const targetFocus = missing.inspect().history_versions.includes(targetVersion)
    expect(targetFocus).toBe(true)
    missing.setL0Lock('wecom:group:1', 'digest')
    missing.rollback(targetVersion)
    const rolledBack = missing.inspect()
    expect(rolledBack.active_focus).toEqual([])
    expect(rolledBack.l0_locks['wecom:group:1']?.mode).toBe('digest')
    expect(rolledBack.version).toBeGreaterThan(targetVersion)
    expect(() => missing.rollback(99999)).toThrow()
  })

  it('persists policy and restores it in a new scorer instance', () => {
    const dir = tempDir('persist')
    const first = new HeuristicAttentionScorer({ ownerId: 'sprite:spr_a', dataDir: dir })
    first.setActiveFocus(['review'])
    first.setChannelDefault('room:frontend', 'digest')
    const version = first.inspect().version
    const second = new HeuristicAttentionScorer({ ownerId: 'sprite:spr_a', dataDir: dir })
    const inspection = second.inspect()
    expect(inspection.version).toBe(version)
    expect(inspection.active_focus).toEqual(['review'])
    expect(inspection.channel_defaults['room:frontend']).toBe('digest')
  })
})

describe('AttentionRouter', () => {
  it('localizes the unread tray title in both catalogs', () => {
    expect(withLocale('en', () => tr('attention.tray.pin_label'))).toBe('Unread message tray')
    expect(withLocale('zh-CN', () => tr('attention.tray.pin_label'))).toBe('未读消息托盘')
  })

  function setup(
    options: {
      digestBatchSize?: number
      getChannelAccess?: (
        ownerId: string,
        channelKey: string,
        publicSummary?: boolean,
      ) => {
        minSeq: number
        room?: {
          announcement?: { version: number; content: string } | null
          migrated_to?: unknown
          read_receipts_enabled?: boolean
        }
      } | null
    } = {},
  ) {
    const mailbox = new MailboxStore(':memory:')
    const scorer = new HeuristicAttentionScorer({ ownerId: 'main', dataDir: tempDir('router') })
    const shortTerm = new ShortTermMemory(':memory:')
    const inbox = new InboxWatcher()
    const scheduler = new AttentionFeedbackScheduler({ delayMs: 60_000 })
    const router = new AttentionRouter({
      mailbox,
      feedbackScheduler: scheduler,
      digestWindowMs: 60_000,
      digestBatchSize: options.digestBatchSize ?? 5,
      ...(options.getChannelAccess ? { getChannelAccess: options.getChannelAccess } : {}),
    })
    router.registerOwner({
      ownerId: 'main',
      shortTerm,
      inbox,
      scorer,
      getIsSleeping: () => false,
    })
    cleanups.push(() => {
      router.shutdown()
      scheduler.close()
      mailbox.close()
      shortTerm.close()
    })
    const message = (overrides: Record<string, unknown> = {}) => ({
      channel_key: 'wecom:group:1',
      channel_label: 'Project group',
      speaker_kind: 'user' as const,
      speaker_id: 'wecom:alice',
      speaker_name: 'Alice',
      content: 'hello',
      ...overrides,
    })
    return { mailbox, scorer, shortTerm, inbox, scheduler, router, message }
  }

  it('delivers immediately, advances the cursor, and queues a wake follow-up', async () => {
    const { scorer, shortTerm, inbox, scheduler, router, message } = setup()
    scorer.setChannelDefault('wecom:group:1', 'immediate')
    const result = await router.routeInbound('main', message())
    expect(result.delivery).toBe('immediate')
    expect(inbox.size).toBe(1)
    expect(result.message.seq).toBe(1)
    expect(router.getOwner('main')?.scorer.inspect().version).toBeGreaterThan(0)
    expect(shortTerm.listPinned()).toHaveLength(0)
    expect(scheduler.listPending('main')[0]?.kind).toBe('wake')
    expect(result.message.channel_key).toBe('wecom:group:1')
  })

  it('batches digest messages by threshold and marks them read after the flush', async () => {
    const { scorer, inbox, router, message, mailbox } = setup({ digestBatchSize: 2 })
    scorer.setChannelDefault('wecom:group:1', 'digest')
    const first = await router.routeInbound('main', message({ content: 'first digest' }))
    expect(first.delivery).toBe('digest')
    expect(inbox.size).toBe(0)
    expect(mailbox.getCursor('main', 'wecom:group:1').last_read_seq).toBe(0)
    await router.routeInbound('main', message({ content: 'second digest' }))
    expect(inbox.size).toBe(1)
    const queued = inbox.getPending()[0]
    expect(queued?.content).toContain('first digest')
    expect(queued?.content).toContain('second digest')
    expect(mailbox.getCursor('main', 'wecom:group:1').last_read_seq).toBe(2)
  })

  it('updates and clears the unread tray pin for badge delivery and real reads', async () => {
    const { scorer, shortTerm, inbox, router, message } = setup()
    scorer.setChannelDefault('wecom:group:1', 'badge')
    const result = await router.routeInbound(
      'main',
      message({ speaker_name: 'Alice', content: 'quiet update @main' }),
    )
    expect(result.delivery).toBe('badge')
    expect(inbox.size).toBe(0)
    const pin = shortTerm.listPinned().find((item) => item.pin_id === 'unread_notifications')
    expect(pin?.content).toContain(tr('attention.tray.header', { count: 1 }))
    expect(pin?.content).toContain('Project group')
    expect(pin?.content).toContain('attention:control')

    // A refreshed tray must reach the owner's context, not just the pinned
    // item: otherwise a woken owner reads the previous unread counts.
    shortTerm.reinjectMissingPins()
    const injected = (): string =>
      String(shortTerm.all().find((item) => item.pin_id === 'unread_notifications')?.content ?? '')
    expect(injected()).toContain(tr('attention.tray.header', { count: 1 }))
    expect(injected()).not.toContain('Bob')
    await router.routeInbound(
      'main',
      message({ speaker_id: 'wecom:bob', speaker_name: 'Bob', content: 'quiet again' }),
    )
    expect(injected()).toContain('Bob')

    const read = router.readUnread('main', 'wecom:group:1', { limit: 10 })
    expect(read.messages).toHaveLength(2)
    expect(shortTerm.listPinned().some((item) => item.pin_id === 'unread_notifications')).toBe(
      false,
    )
  })

  it('does not wake a passive owner or write a cursor for room badges and unaddressed threads', async () => {
    const { mailbox, scorer, shortTerm, inbox, router, message } = setup({
      getChannelAccess: () => ({ minSeq: 0 }),
    })
    router.registerOwner({
      ownerId: 'main',
      scorer,
      shortTerm,
      inbox,
      getIsSleeping: () => true,
      getIsPassive: () => true,
    })
    const channel_key = 'room:quiet'
    const root = await router.routeInbound('main', message({ channel_key }), {
      attention_mode: 'badge',
    })
    expect(root.delivery).toBe('badge')
    scorer.setL0Lock(channel_key, 'immediate')
    const reply = await router.routeInbound(
      'main',
      message({ channel_key, thread_root_id: root.message.message_id }),
    )
    expect(reply.delivery).toBe('badge')
    expect(shortTerm.listPinned()).toHaveLength(1)
    expect(mailbox.listCursorsForChannel(channel_key)).toEqual([])
    expect(inbox.size).toBe(0)
    expect(await inbox.waitForMessage(0)).toBe(false)
    expect(router.flushAll()).toBe(0)
  })

  it('rejects kicked owners and drops queued digests; a subsequent join only sees new speakers and counts', async () => {
    let roomAccess: { minSeq: number; public: boolean } | null = { minSeq: 0, public: false }
    const { mailbox, scheduler, shortTerm, inbox, router, message } = setup({
      getChannelAccess: (_ownerId, _channelKey, publicSummary) =>
        roomAccess && (!publicSummary || roomAccess.public)
          ? { minSeq: roomAccess.minSeq, room: { read_receipts_enabled: roomAccess.public } }
          : null,
    })
    const control = new AttentionControl({ router, mailbox })
    const channel_key = 'room:private'
    const read = () =>
      control.handle('main', {
        participant_id: 'attention:control',
        message: '',
        extra: { action: 'read_unread', channel_key },
      })
    const first = await router.routeInbound(
      'main',
      message({ channel_key, speaker_name: 'Hidden speaker' }),
      { attention_mode: 'digest' },
    )
    expect(first.delivery).toBe('digest')
    roomAccess = null
    await expect(read()).rejects.toThrow()
    expect(router.flushAll()).toBe(0)
    expect(control.listUnread('main')).toEqual([])
    router.refreshTray('main')
    expect(shortTerm.listPinned()).toEqual([])
    expect(inbox.size).toBe(0)
    expect(mailbox.listCursorsForChannel(channel_key)).toEqual([])
    expect(scheduler.listPending('main')).toEqual([])
    roomAccess = { minSeq: 2, public: false }
    mailbox.appendMessage(
      message({ channel_key, content: 'visible', speaker_name: 'Visible speaker' }),
    )
    expect(control.listUnread('main')).toMatchObject([
      { unread_count: 1, latest_speakers: ['Visible speaker'] },
    ])
    expect(
      getPublicUnreadSummaries(mailbox, 'main', (_owner, _channel, publicSummary) =>
        roomAccess && (!publicSummary || roomAccess.public) ? { minSeq: roomAccess.minSeq } : null,
      ),
    ).toEqual([])
    roomAccess.public = true
    expect(
      getPublicUnreadSummaries(mailbox, 'main', (_owner, _channel, publicSummary) =>
        roomAccess && (!publicSummary || roomAccess.public) ? { minSeq: roomAccess.minSeq } : null,
      ),
    ).toMatchObject([{ unread_count: 1 }])
    expect(await read()).not.toContain('Hidden speaker')
    expect(mailbox.getCursor('main', channel_key).last_read_seq).toBe(2)
  })

  it('uses only trusted recipients on remote copies and never exposes them as public receipts', () => {
    const { mailbox, router, message } = setup()
    for (const channel_key of [
      'room:joined@node',
      'room_dm:joined@node:actor:other',
      'peer:node:actor',
    ]) {
      mailbox.appendMessage(
        message({ channel_key, content: 'legacy', extra: { recipient_owner_ids: ['main'] } }),
      )
      expect(() => router.readUnread('main', channel_key)).toThrow()
      mailbox.appendMessage(
        message({ channel_key, content: 'authorized', recipient_owner_ids: ['main'] }),
      )
      expect(
        router.readUnread('main', channel_key, { markRead: false }).messages.map((m) => m.content),
      ).toEqual(['authorized'])
      expect(() => router.readUnread('sprite:other', channel_key)).toThrow()
    }
    expect(getPublicUnreadSummaries(mailbox, 'main')).toEqual([])
  })

  it('wakes a passive owner only while it rests, for the main line and sprites alike', async () => {
    const { scorer, shortTerm, inbox, router, message } = setup()
    let sleeping = true
    let passive = true
    router.registerOwner({
      ownerId: 'main',
      shortTerm,
      inbox,
      scorer,
      getIsSleeping: () => sleeping,
      getIsPassive: () => passive,
    })
    scorer.setChannelDefault('wecom:group:1', 'badge')

    await router.routeInbound('main', message({ content: 'quiet one' }))
    expect(inbox.size).toBe(0)
    // The tray refresh is the external event a passive rest waits for.
    expect(await inbox.waitForMessage(0)).toBe(true)

    // An already running owner reads the same pin without being interrupted.
    sleeping = false
    await router.routeInbound('main', message({ content: 'quiet two' }))
    expect(await inbox.waitForMessage(0)).toBe(false)

    // A non-passive owner keeps its idle timeout instead of a hard wake.
    sleeping = true
    passive = false
    await router.routeInbound('main', message({ content: 'quiet three' }))
    expect(await inbox.waitForMessage(0)).toBe(false)

    // The rule keys on the owner's state, never on the owner kind: a passive
    // sprite (or a main line with `agent.passive_mode` on) wakes the same way.
    sleeping = true
    passive = true
    router.registerOwner({
      ownerId: 'sprite:spr_a',
      shortTerm,
      inbox,
      scorer,
      getIsSleeping: () => sleeping,
      getIsPassive: () => passive,
    })
    await router.routeInbound('sprite:spr_a', message({ content: 'quiet sprite' }))
    expect(await inbox.waitForMessage(0)).toBe(true)
  })
})

describe('AttentionFeedbackScheduler', () => {
  function setup(options: { delayMs?: number; expiryMs?: number; minObservationMs?: number } = {}) {
    const inbox = new InboxWatcher()
    const shortTerm = new ShortTermMemory(':memory:')
    const scheduler = new AttentionFeedbackScheduler({
      delayMs: options.delayMs ?? 60_000,
      expiryMs: options.expiryMs ?? 600_000,
      minObservationMs: options.minObservationMs ?? 0,
    })
    cleanups.push(() => {
      scheduler.close()
      shortTerm.close()
    })
    return { inbox, shortTerm, scheduler }
  }

  it('is installed as the short-term before-compression hook and settles then', async () => {
    const inbox = new InboxWatcher()
    const shortTerm = new ShortTermMemory(':memory:', { treeEnabled: false })
    const scheduler = new AttentionFeedbackScheduler({ delayMs: 60_000, minObservationMs: 0 })
    cleanups.push(() => {
      scheduler.close()
      shortTerm.close()
    })
    scheduler.registerTarget('main', { inbox, shortTerm })
    expect(shortTerm.onBeforeCompress).toBeTypeOf('function')
    scheduler.schedule({
      event_id: 'evt_before_compress',
      owner_id: 'main',
      channel_key: 'wecom:group:1',
      kind: 'wake',
      preview: 'needs a verdict',
      created_at_ms: Date.now() - 1_000,
    })
    shortTerm.append({ role: 'user', content: 'one' })
    shortTerm.append({ role: 'user', content: 'two' })
    const fakeBrain = {
      summarizeDetailed: async () => ({ content: 'compressed summary', usage: null }),
    }
    await shortTerm.compressMessages(fakeBrain as never, { keepTailCount: 0 })
    expect(inbox.size).toBe(1)
    expect(inbox.getPending()[0]?.content).toContain('evt_before_compress')
    expect(shortTerm.compressGeneration).toBe(1)
  })

  it('settles several due items into one low-priority notice before compression', () => {
    const { inbox, shortTerm, scheduler } = setup()
    const generation = shortTerm.compressGeneration
    scheduler.registerTarget('main', { inbox, shortTerm })
    for (let index = 1; index <= 3; index += 1) {
      scheduler.schedule({
        event_id: `evt_${index}`,
        owner_id: 'main',
        channel_key: 'wecom:group:1',
        channel_label: 'Project group',
        kind: 'wake',
        preview: `preview ${index}`,
        created_at_ms: Date.now() - 10_000,
        compress_generation: generation,
      })
    }
    scheduler.flushBeforeCompress('main')
    expect(inbox.size).toBe(1)
    const notice = inbox.getPending()[0]!
    expect(notice.content).toContain('evt_1')
    expect(notice.content).toContain('evt_2')
    expect(notice.content).toContain('evt_3')
    expect(notice.source).toBe('attention_feedback')
    expect(scheduler.listPending()).toHaveLength(0)
  })

  it('never wakes a sleeping owner for feedback and drops old generations', async () => {
    const inbox = new InboxWatcher()
    let sleeping = true
    const fake = fakeShortTerm()
    const scheduler = new AttentionFeedbackScheduler({ delayMs: 5, minObservationMs: 0 })
    scheduler.registerTarget('sprite:spr_a', {
      inbox,
      shortTerm: fake as unknown as ShortTermMemory,
      getIsSleeping: () => sleeping,
    })
    cleanups.push(() => scheduler.close())
    scheduler.schedule({
      event_id: 'evt_sleep',
      owner_id: 'sprite:spr_a',
      channel_key: 'room:frontend',
      kind: 'wake',
      preview: 'sleepy',
      created_at_ms: Date.now() - 100,
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(inbox.size).toBe(0)
    sleeping = false
    scheduler.sweep('sprite:spr_a')
    expect(inbox.size).toBe(1)

    fake.compressGeneration = 1
    scheduler.schedule({
      event_id: 'evt_stale',
      owner_id: 'sprite:spr_a',
      channel_key: 'room:frontend',
      kind: 'deferred_read',
      preview: 'stale',
      created_at_ms: Date.now() - 100,
    })
    fake.compressGeneration = 2
    scheduler.sweep('sprite:spr_a')
    expect(scheduler.listPending()).toHaveLength(0)
    expect(inbox.size).toBe(1)
  })

  it('discards items past the expiry window', () => {
    let now = 1_000
    const inbox = new InboxWatcher()
    const fake = fakeShortTerm()
    const scheduler = new AttentionFeedbackScheduler({
      delayMs: 10,
      expiryMs: 100,
      minObservationMs: 0,
      now: () => now,
    })
    scheduler.registerTarget('main', {
      inbox,
      shortTerm: fake as unknown as ShortTermMemory,
      getIsSleeping: () => false,
    })
    cleanups.push(() => scheduler.close())
    scheduler.schedule({
      event_id: 'evt_expired',
      owner_id: 'main',
      channel_key: 'room:x',
      kind: 'wake',
      preview: 'expired',
      created_at_ms: 1_000,
    })
    now = 2_000
    scheduler.sweep('main')
    expect(scheduler.listPending()).toHaveLength(0)
    expect(inbox.size).toBe(0)
  })
})

describe('AttentionControl for a channel kept somewhere else as well', () => {
  const CHANNEL = 'platform:spc_1'
  const read = (control: AttentionControl, extra: Record<string, unknown> = {}) =>
    withLocale('en', () =>
      control.handle('main', {
        participant_id: 'attention:control',
        message: '',
        extra: { action: 'read_unread', channel_key: CHANNEL, ...extra },
      }),
    )

  function setup() {
    const mailbox = new MailboxStore(':memory:')
    const shortTerm = new ShortTermMemory(':memory:')
    const router = new AttentionRouter({ mailbox })
    const scorer = new HeuristicAttentionScorer({
      ownerId: 'main',
      dataDir: tempDir('kept-elsewhere'),
    })
    router.registerOwner({ ownerId: 'main', shortTerm, inbox: new InboxWatcher(), scorer })
    // Left waiting in the tray, as the platform's notices are.
    scorer.setChannelDefault('platform:*', 'badge')
    for (const content of ['first', 'second', 'third'])
      mailbox.appendMessage({
        channel_key: CHANNEL,
        channel_label: 'A Space',
        speaker_kind: 'peer',
        speaker_id: 'acc_alex',
        speaker_name: 'Alex',
        content,
        recipient_owner_ids: ['main'],
      })
    cleanups.push(() => {
      router.shutdown()
      mailbox.close()
      shortTerm.close()
    })
    return { mailbox, router }
  }

  it('lists the tray for `read_unread` with no channel, reads nothing by it, and knows no second action', async () => {
    const { mailbox, router } = setup()
    const control = new AttentionControl({ mailbox, router })
    const ask = (action: string) =>
      withLocale('en', () =>
        control.handle('main', {
          participant_id: 'attention:control',
          message: '',
          extra: { action },
        }),
      )
    const listed = await ask('read_unread')
    const lines = listed.split('\n')
    expect(lines).toHaveLength(3)
    expect(lines[0]).toBe('Unread channels (1):')
    expect(lines[1]).toContain(`- ${CHANNEL} (A Space): 3 unread`)
    expect(lines[2]).toBe(
      withLocale('en', () =>
        tr('attention.control.list_read_hint', { participant: 'attention:control' }),
      ),
    )
    // Listing is not reading: the channel waits as it did.
    expect(mailbox.getCursor('main', CHANNEL).last_read_seq).toBe(0)
    // The tray has one way in; the action there used to be for listing it is nobody's now.
    await expect(ask('list_unread')).rejects.toThrow('Unknown attention action: list_unread')
    // …and a channel read is out of the tray, which then has nothing to list.
    await read(control)
    expect(await ask('read_unread')).toBe(
      withLocale('en', () => tr('attention.control.list_empty')),
    )
  })

  it('tells, after `read_unread` read a channel, what was read — the one way in, and the only one', async () => {
    const { mailbox, router } = setup()
    const told: Array<{ owner: string; channel: string; messages: string[] }> = []
    const control = new AttentionControl({
      mailbox,
      router,
      onRead: (owner, channel, messages) => {
        told.push({ owner, channel, messages: messages.map((message) => message.content) })
      },
    })
    expect(
      await control.handle('main', {
        participant_id: 'attention:control',
        message: '',
        extra: { action: 'read_unread' },
      }),
    ).toContain('3')
    expect(told).toEqual([])
    await read(control, { limit: 2 })
    expect(told).toEqual([{ owner: 'main', channel: CHANNEL, messages: ['first', 'second'] }])
    // Told when the read is over: the cursor has moved by the time it hears.
    expect(mailbox.getCursor('main', CHANNEL).last_read_seq).toBe(2)
    await read(control)
    expect(told).toEqual([
      { owner: 'main', channel: CHANNEL, messages: ['first', 'second'] },
      { owner: 'main', channel: CHANNEL, messages: ['third'] },
    ])
    // Nothing left to read: nothing is told of.
    expect(await read(control)).toBe(
      withLocale('en', () => tr('attention.control.read_empty', { channel: CHANNEL })),
    )
    expect(told).toHaveLength(2)
  })

  it('says when the other side could not be told, and the read stands', async () => {
    const { mailbox, router } = setup()
    const control = new AttentionControl({
      mailbox,
      router,
      onRead: () => Promise.reject(new Error('The store is closed')),
    })
    const said = await read(control)
    expect(said).toContain('first')
    expect(
      said.endsWith(
        withLocale('en', () => tr('attention.control.read_sync_failed', { channel: CHANNEL })),
      ),
    ).toBe(true)
    expect(said).not.toContain('The store is closed')
    expect(mailbox.getCursor('main', CHANNEL).last_read_seq).toBe(3)
    expect(control.listUnread('main').filter((summary) => summary.unread_count > 0)).toEqual([])
  })

  it('shows a channel’s message as the channel says it is shown, and every other as ever', async () => {
    const { mailbox, router } = setup()
    mailbox.appendMessage({
      channel_key: 'wecom:group:plain',
      channel_label: 'A room',
      speaker_kind: 'peer',
      speaker_id: 'bob',
      speaker_name: 'Bob',
      content: 'a room message',
    })
    const control = new AttentionControl({
      mailbox,
      router,
      renderMessage: (_owner, message) =>
        message.channel_key === CHANNEL
          ? `[${message.extra['kind'] ?? 'notice'}] ${message.content}`
          : undefined,
    })
    const said = await read(control)
    expect(said).toBe(
      [
        'Read 3 message(s) from platform:spc_1:',
        '[notice] first',
        '[notice] second',
        '[notice] third',
      ].join('\n'),
    )
    const room = await withLocale('en', () =>
      control.handle('main', {
        participant_id: 'attention:control',
        message: '',
        extra: { action: 'read_unread', channel_key: 'wecom:group:plain' },
      }),
    )
    expect(room).toContain('- [1] ')
    expect(room).toContain('Bob (bob): a room message')
  })
})
