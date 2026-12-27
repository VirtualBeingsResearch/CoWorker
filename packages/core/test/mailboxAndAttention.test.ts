import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { InMemoryMemoryStore, MemoryEngine, NoopEmbedder } from '@coworker/memory'
import {
  AgentRuntime,
  AttentionControl,
  AttentionFeedbackScheduler,
  AttentionRouter,
  Brain,
  createSystemTools,
  getPublicUnreadSummaries,
  HeuristicAttentionScorer,
  InboxWatcher,
  InteractionLogger,
  InteractionLogStore,
  MailboxStore,
  MockLLMProvider,
  ShortTermMemory,
  tr,
  withLocale,
  type AttentionInput,
  type BeforeCompressInfo,
  type SleepState,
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
  it('localizes the unread tray title and diff labels in both catalogs', () => {
    expect(withLocale('en', () => tr('attention.tray.pin_label'))).toBe('Unread message tray')
    expect(withLocale('zh-CN', () => tr('attention.tray.pin_label'))).toBe('未读消息托盘')
    expect(withLocale('en', () => tr('attention.tray.update_header'))).toBe('[Tray update]')
    expect(withLocale('zh-CN', () => tr('attention.tray.update_header'))).toBe('[托盘更新]')
  })

  function setup(
    options: {
      digestBatchSize?: number
      trayIdleWakeCooldownMs?: number
      now?: () => number
      getChannelAccess?: (
        ownerId: string,
        channelKey: string,
        publicSummary?: boolean,
      ) => {
        minSeq: number
        room?: {
          announcement?: { version: number; content: string } | null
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
      ...(options.trayIdleWakeCooldownMs !== undefined
        ? { trayIdleWakeCooldownMs: options.trayIdleWakeCooldownMs }
        : {}),
      ...(options.now ? { now: options.now } : {}),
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

  it('keeps badge delivery append-only and delivers item-level diffs on idle entry in both locales', async () => {
    const { scorer, shortTerm, inbox, router, message } = setup({ trayIdleWakeCooldownMs: 0 })
    shortTerm.append({ role: 'user', content: 'working on task' })
    const historicalRef = shortTerm.all()[0]!
    let resetCount = 0
    shortTerm.onContextReset(() => {
      resetCount += 1
    })

    scorer.setChannelDefault('wecom:group:1', 'badge')
    scorer.setChannelDefault('wecom:group:2', 'badge')
    const first = await router.routeInbound(
      'main',
      message({ speaker_name: 'Alice', content: 'quiet update' }),
    )
    expect(first.delivery).toBe('badge')
    expect(inbox.size).toBe(0)
    // Tray never writes into shortTerm.pinned and never mutates historical messages.
    expect(shortTerm.listPinned()).toEqual([])
    expect(shortTerm.all()[0]).toBe(historicalRef)
    expect(resetCount).toBe(0)

    // Entering idle flushes accumulated busy-time badges as an item-level diff.
    const wokenZh = withLocale('zh-CN', () => router.notifySleepEnter('main', 'idle'))
    expect(wokenZh).toBe(true)
    const firstDiff = inbox.getPending()
    expect(firstDiff).toHaveLength(1)
    expect(firstDiff[0]?.participant_id).toBe('attention:tray')
    expect(firstDiff[0]?.source).toBe('attention_tray')
    expect(firstDiff[0]?.content).toContain('[托盘更新]')
    expect(firstDiff[0]?.content).toContain('Project group')
    expect(firstDiff[0]?.content).toContain('新增 1 条未读')
    expect(firstDiff[0]?.content).toContain('Alice')
    expect(firstDiff[0]?.content).toContain('attention:control')

    // Re-entering idle immediately with no new activity does NOT spin-loop.
    router.notifySleepExit('main', 'idle', 'woken')
    expect(router.notifySleepEnter('main', 'idle')).toBe(false)
    expect(inbox.size).toBe(0)

    // When a second channel gets a badge while channel 1 is unchanged, the diff
    // lists ONLY channel 2 (item-level diff, not a full tray dump).
    router.notifySleepExit('main', 'idle', 'woken')
    await router.routeInbound(
      'main',
      message({
        channel_key: 'wecom:group:2',
        channel_label: 'Design group',
        speaker_id: 'wecom:bob',
        speaker_name: 'Bob',
        content: 'design note',
      }),
    )
    const wokenEn = withLocale('en', () => router.notifySleepEnter('main', 'idle'))
    expect(wokenEn).toBe(true)
    const secondDiff = inbox.getPending()
    expect(secondDiff).toHaveLength(1)
    expect(secondDiff[0]?.content).toContain('[Tray update]')
    expect(secondDiff[0]?.content).toContain('Design group')
    expect(secondDiff[0]?.content).toContain('1 new unread')
    expect(secondDiff[0]?.content).not.toContain('Project group')

    // Reading channel 1 clears it; a later new message in channel 1 cleanly
    // triggers a fresh diff (no stale pin_id blindspot).
    router.notifySleepExit('main', 'idle', 'woken')
    const read = router.readUnread('main', 'wecom:group:1', { limit: 10 })
    expect(read.messages).toHaveLength(1)
    await router.routeInbound(
      'main',
      message({ speaker_id: 'wecom:carol', speaker_name: 'Carol', content: 'after clear' }),
    )
    expect(withLocale('en', () => router.notifySleepEnter('main', 'idle'))).toBe(true)
    const thirdDiff = inbox.getPending()
    expect(thirdDiff).toHaveLength(1)
    expect(thirdDiff[0]?.content).toContain('Project group')
    expect(thirdDiff[0]?.content).toContain('Carol')
    expect(thirdDiff[0]?.content).not.toContain('Design group')
    expect(shortTerm.all()[0]).toBe(historicalRef)
    expect(resetCount).toBe(0)
  })

  it('suppresses badges and defers digests during waiting, releasing digests on exit and skipping read messages', async () => {
    const { scorer, inbox, router, message } = setup({
      digestBatchSize: 2,
      trayIdleWakeCooldownMs: 0,
    })
    scorer.setChannelDefault('wecom:group:digest', 'digest')
    scorer.setChannelDefault('wecom:group:badge', 'badge')

    // Enter waiting (e.g., waiting on async tool/bubble): neither badges nor digests interrupt.
    router.notifySleepEnter('main', 'waiting')
    await router.routeInbound(
      'main',
      message({ channel_key: 'wecom:group:badge', channel_label: 'Quiet', content: 'badge msg' }),
    )
    await router.routeInbound(
      'main',
      message({ channel_key: 'wecom:group:digest', channel_label: 'Digest', content: 'd1' }),
    )
    await router.routeInbound(
      'main',
      message({ channel_key: 'wecom:group:digest', channel_label: 'Digest', content: 'd2' }),
    )
    expect(inbox.size).toBe(0)
    expect(await inbox.waitForMessage(0)).toBe(false)

    // Exiting waiting back to active releases the deferred digest without injecting tray badges.
    expect(router.notifySleepExit('main', 'waiting', 'woken')).toBe(true)
    const pendingAfterWaiting = inbox.getPending()
    expect(pendingAfterWaiting).toHaveLength(1)
    expect(pendingAfterWaiting[0]?.source).toBe('attention_digest')
    expect(pendingAfterWaiting[0]?.content).toContain('d1')
    expect(pendingAfterWaiting[0]?.content).toContain('d2')

    // When a digest channel is still buffered, it must not also appear in tray diff;
    // and if the owner reads it before flush, flushDigest must not re-deliver it.
    await router.routeInbound(
      'main',
      message({ channel_key: 'wecom:group:digest', channel_label: 'Digest', content: 'd3' }),
    )
    expect(router.notifySleepEnter('main', 'idle')).toBe(true)
    const idleDiff = inbox.getPending()
    expect(idleDiff).toHaveLength(1)
    expect(idleDiff[0]?.content).toContain('Quiet')
    expect(idleDiff[0]?.content).not.toContain('Digest')

    router.notifySleepExit('main', 'idle', 'woken')
    router.readUnread('main', 'wecom:group:digest', { limit: 10 })
    expect(router.flushDigest('main', 'wecom:group:digest', { force: true })).toBe(false)
    expect(inbox.size).toBe(0)
  })

  it('prevents idle bounce spin-loops in busy group chats via cooldown and delivers accumulated diffs on natural timeout', async () => {
    let clock = 100_000
    const { scorer, inbox, router, message } = setup({
      trayIdleWakeCooldownMs: 60_000,
      now: () => clock,
    })
    scorer.setChannelDefault('wecom:group:1', 'badge')

    // Busy work ends -> first idle entry wakes immediately with +2 unread.
    await router.routeInbound('main', message({ speaker_name: 'Alice', content: 'm1' }))
    await router.routeInbound('main', message({ speaker_name: 'Bob', content: 'm2' }))
    expect(withLocale('zh-CN', () => router.notifySleepEnter('main', 'idle'))).toBe(true)
    expect(inbox.getPending()[0]?.content).toContain('新增 2 条未读')

    // Agent ignores the group and thinks for 5s while m3 arrives, then sleeps idle again:
    // cooldown prevents an immediate bounce spin-loop.
    router.notifySleepExit('main', 'idle', 'woken')
    clock += 5_000
    await router.routeInbound('main', message({ speaker_name: 'Carol', content: 'm3' }))
    expect(router.notifySleepEnter('main', 'idle')).toBe(false)
    expect(inbox.size).toBe(0)

    // While resting in idle, m4 arrives -> still silent (0 wakeups).
    clock += 20_000
    await router.routeInbound('main', message({ speaker_name: 'Dave', content: 'm4' }))
    expect(inbox.size).toBe(0)

    // Natural timeout of timed sleep(60, state="idle") rides along with the aggregated diff (+2 new, 4 total).
    clock += 35_000
    expect(withLocale('zh-CN', () => router.notifySleepExit('main', 'idle', 'timeout'))).toBe(true)
    const timeoutDiff = inbox.getPending()
    expect(timeoutDiff).toHaveLength(1)
    expect(timeoutDiff[0]?.content).toContain('新增 2 条未读（共 4 条）')
    // Non-waking push: does not trigger an extra wakeup signal.
    expect(await inbox.waitForMessage(0)).toBe(false)

    // Calling readUnread clears cooldown immediately so subsequent new messages wake promptly.
    clock += 2_000
    router.readUnread('main', 'wecom:group:1', { limit: 10 })
    await router.routeInbound('main', message({ speaker_name: 'Eve', content: 'm5' }))
    expect(router.notifySleepEnter('main', 'idle')).toBe(true)
    expect(inbox.getPending()[0]?.content).toContain('Eve')

    // An unrelated immediate message does NOT reset the global badge spin-loop cooldown.
    router.notifySleepExit('main', 'idle', 'woken')
    clock += 3_000
    scorer.setChannelDefault('wecom:dm:boss', 'immediate')
    scorer.setChannelDefault('wecom:group:2', 'badge')
    await router.routeInbound(
      'main',
      message({ channel_key: 'wecom:dm:boss', channel_label: 'Boss', content: 'ping' }),
    )
    expect(inbox.getPending()[0]?.content).toContain('ping')
    await router.routeInbound(
      'main',
      message({ channel_key: 'wecom:group:2', channel_label: 'Other group', content: 'm6' }),
    )
    expect(router.notifySleepEnter('main', 'idle')).toBe(false)
    expect(inbox.size).toBe(0)
  })

  it('wakes on pre-existing SQLite unread after restart, preserves normal badges over later force_badge, and skips badge diff when real inbound is already queued', async () => {
    const { mailbox, scorer, shortTerm, inbox, router, message } = setup({
      trayIdleWakeCooldownMs: 0,
    })
    // Simulate a pre-existing unread row restored from SQLite before any routeInbound in this process.
    mailbox.appendMessage(
      message({
        channel_key: 'wecom:group:restored',
        channel_label: 'Restored group',
        speaker_name: 'Alice',
        content: 'from before restart',
      }),
    )
    router.registerOwner({ ownerId: 'main', shortTerm, inbox, scorer, getIsSleeping: () => false })

    // If a real inbound message is already queued in inbox when sleep(state="idle") runs,
    // do not clutter it with a muted badge diff; deliver the badge diff once inbox is clear.
    inbox.push({ participant_id: 'wecom:single:boss', content: 'urgent now', source: 'wecom' })
    expect(router.notifySleepEnter('main', 'idle')).toBe(false)
    expect(inbox.getPending().map((e) => e.content)).toEqual(['urgent now'])
    router.notifySleepExit('main', 'idle', 'woken')

    // Now with an empty inbox, entering idle wakes cleanly for the restored unread channel.
    expect(router.notifySleepEnter('main', 'idle')).toBe(true)
    expect(inbox.getPending()[0]?.content).toContain('Restored group')
    router.notifySleepExit('main', 'idle', 'woken')

    // A normal badge followed by a force_badge on the same channel remains wake-eligible.
    scorer.setChannelDefault('wecom:group:mixed', 'badge')
    await router.routeInbound(
      'main',
      message({ channel_key: 'wecom:group:mixed', channel_label: 'Mixed', content: 'normal' }),
    )
    await router.routeInbound(
      'main',
      message({ channel_key: 'wecom:group:mixed', channel_label: 'Mixed', content: 'forced' }),
      { force_badge: true },
    )
    expect(router.notifySleepEnter('main', 'idle')).toBe(true)
    expect(inbox.getPending()[0]?.content).toContain('Mixed')
  })

  it('deduplicates a queued tray diff when background compression already appended a full snapshot in the same cycle', async () => {
    const mailbox = new MailboxStore(':memory:')
    const scorer = new HeuristicAttentionScorer({ ownerId: 'main', dataDir: tempDir('dedup-tray') })
    const memory = new MemoryEngine({
      store: new InMemoryMemoryStore(),
      embedder: new NoopEmbedder(),
    })
    await memory.init()
    const brain = new Brain('mock', 'm1')
    brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'ok'))
    const logDir = tempDir('dedup-tray-log')
    const logPath = path.join(logDir, 'interactions.jsonl')
    const interactionLog = new InteractionLogger(logPath)
    const runtime = new AgentRuntime({
      brain,
      memory,
      interactionLog,
      enforceToolRequired: false,
      autoRecallEnabled: false,
    })
    const router = new AttentionRouter({ mailbox, trayIdleWakeCooldownMs: 0 })
    router.registerOwner({
      ownerId: 'main',
      shortTerm: runtime.shortTerm,
      inbox: runtime.inboxWatcher,
      scorer,
      getIsSleeping: () => runtime.state.is_sleeping,
      getSleepState: () => runtime.state.sleep_state ?? null,
      onSleepStateChange: (listener) => runtime.onSleepStateChange(listener),
      onBeforeCycle: (listener) => runtime.onBeforeCycle(listener),
    })
    cleanups.push(() => {
      router.shutdown()
      runtime.close()
      mailbox.close()
    })

    scorer.setChannelDefault('wecom:group:1', 'badge')
    await router.routeInbound('main', {
      channel_key: 'wecom:group:1',
      channel_label: 'Project group',
      speaker_kind: 'user',
      speaker_id: 'wecom:alice',
      speaker_name: 'Alice',
      content: 'quiet update',
    })
    // Queue a partial tray diff in inbox, then simulate background compression completing before the cycle runs.
    runtime.shortTerm.append({ role: 'user', content: 'old turn' })
    runtime.shortTerm.append({ role: 'assistant', content: 'old reply' })
    expect(router.notifySleepEnter('main', 'idle')).toBe(true)
    await runtime.shortTerm.compressMessages(brain, { keepTailCount: 0 })

    await runtime.stepOnce()
    const trayMessages = runtime.shortTerm.all().filter((m) => m.source === 'attention_tray')
    expect(trayMessages).toHaveLength(1)
    expect(trayMessages[0]?.content).toContain(tr('attention.tray.pin_label'))
    // Post-compression full tray injection is also logged to the interaction log.
    const loggedTray = new InteractionLogStore(logDir)
      .readAll()
      .filter((entry) => entry.type === 'message_in' && entry.source === 'attention_tray')
    expect(loggedTray).toHaveLength(1)
    expect(loggedTray[0]?.participant_id).toBe('attention:tray')
  })

  it('reinjects a full live tray snapshot after compression sweeps away earlier tray messages and unpins legacy snapshots', async () => {
    const { mailbox, scorer, shortTerm, inbox, router, message } = setup({
      trayIdleWakeCooldownMs: 0,
    })
    // Simulate a legacy snapshot that still carried an `unread_notifications` pin.
    shortTerm.pin('unread_notifications', 'Legacy tray', 'stale content', { systemManaged: true })
    router.registerOwner({ ownerId: 'main', shortTerm, inbox, scorer, getIsSleeping: () => false })
    expect(shortTerm.listPinned()).toEqual([])

    scorer.setChannelDefault('wecom:group:1', 'badge')
    await router.routeInbound(
      'main',
      message({ speaker_name: 'Alice', content: 'before compress' }),
    )

    // Before compression, syncTrayAfterCompression is a no-op (never interrupts active work).
    expect(router.syncTrayAfterCompression('main')).toBe(false)

    shortTerm.append({ role: 'user', content: 'turn 1' })
    shortTerm.append({ role: 'assistant', content: 'reply 1' })
    shortTerm.append({ role: 'user', content: 'turn 2' })
    const brain = new Brain('mock', 'm1')
    brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'summary'))
    await shortTerm.compressMessages(brain, { keepTailCount: 1 })
    expect(shortTerm.compressGeneration).toBe(1)

    // After compression swept the head and no attention_tray message remains, full live tray is appended.
    expect(withLocale('zh-CN', () => router.syncTrayAfterCompression('main'))).toBe(true)
    const trayMsgs = shortTerm.all().filter((m) => m.source === 'attention_tray')
    expect(trayMsgs).toHaveLength(1)
    expect(trayMsgs[0]?.content).toContain('未读消息托盘')
    expect(trayMsgs[0]?.content).toContain('Project group')
    expect(trayMsgs[0]?.content).toContain('Alice')

    // Baseline is aligned: entering idle now does NOT duplicate what compression just showed.
    expect(router.notifySleepEnter('main', 'idle')).toBe(false)
    expect(inbox.size).toBe(0)

    // An incremental compression that leaves the attention_tray message in shortTerm does not duplicate it.
    shortTerm.append({ role: 'assistant', content: 'after tray' })
    await shortTerm.compressMessages(brain, { keepTailCount: 2 })
    expect(shortTerm.compressGeneration).toBe(2)
    expect(router.syncTrayAfterCompression('main')).toBe(false)
    expect(shortTerm.all().filter((m) => m.source === 'attention_tray')).toHaveLength(1)

    // Admin clear() or resetForRecovery() wipes messages without bumping compressGeneration,
    // yet must still trigger a full live tray reinjection on the next cycle.
    shortTerm.clear()
    expect(shortTerm.compressGeneration).toBe(2)
    expect(withLocale('zh-CN', () => router.syncTrayAfterCompression('main'))).toBe(true)
    expect(shortTerm.all().filter((m) => m.source === 'attention_tray')).toHaveLength(1)
    shortTerm.resetForRecovery()
    expect(withLocale('zh-CN', () => router.syncTrayAfterCompression('main'))).toBe(true)
    expect(shortTerm.all().filter((m) => m.source === 'attention_tray')).toHaveLength(1)

    // Reading everything then compressing does not reinject an empty tray.
    router.readUnread('main', 'wecom:group:1', { limit: 10 })
    expect(mailbox.getUnreadSummaries('main').filter((s) => s.unread_count > 0)).toEqual([])
    await shortTerm.compressMessages(brain, { keepTailCount: 0 })
    expect(router.syncTrayAfterCompression('main')).toBe(false)
  })

  it('ignores retired legacy unread_notifications pin messages when deciding tray reinjection', async () => {
    const { scorer, shortTerm, inbox, router, message } = setup({
      trayIdleWakeCooldownMs: 0,
    })
    shortTerm.append({ role: 'user', content: 'older turn 1' })
    shortTerm.append({ role: 'assistant', content: 'older reply 1' })
    // Simulate a legacy snapshot whose primary list still carries a historical unread pin message.
    shortTerm.pin('unread_notifications', 'Legacy tray', 'stale legacy content', {
      systemManaged: true,
    })
    shortTerm.reinjectMissingPins()
    shortTerm.append({ role: 'user', content: 'recent turn' })

    router.registerOwner({ ownerId: 'main', shortTerm, inbox, scorer, getIsSleeping: () => false })
    expect(shortTerm.listPinned()).toEqual([])

    scorer.setChannelDefault('wecom:group:1', 'badge')
    await router.routeInbound(
      'main',
      message({ speaker_name: 'Alice', content: 'unread after upgrade' }),
    )

    // Partial compression keeps the retired legacy pin message in the tail, with no live attention_tray.
    const brain = new Brain('mock', 'm1')
    brain.registerProvider(new MockLLMProvider('mock', 'm1', () => 'summary'))
    await shortTerm.compressMessages(brain, { keepTailCount: 2 })
    expect(shortTerm.all().some((m) => m.pin_id === 'unread_notifications')).toBe(true)
    expect(shortTerm.all().some((m) => m.source === 'attention_tray')).toBe(false)

    // The retired pin message must NOT suppress fresh full-tray reinjection.
    expect(withLocale('zh-CN', () => router.syncTrayAfterCompression('main'))).toBe(true)
    const trayMsgs = shortTerm.all().filter((m) => m.source === 'attention_tray')
    expect(trayMsgs).toHaveLength(1)
    expect(trayMsgs[0]?.content).toContain('未读消息托盘')
    expect(trayMsgs[0]?.content).toContain('Alice')
  })

  it('integrates AgentRuntime sleep(state=idle) and attention_tray messages cleanly end-to-end', async () => {
    const mailbox = new MailboxStore(':memory:')
    const scorer = new HeuristicAttentionScorer({ ownerId: 'main', dataDir: tempDir('e2e-tray') })
    const memory = new MemoryEngine({
      store: new InMemoryMemoryStore(),
      embedder: new NoopEmbedder(),
    })
    await memory.init()
    const brain = new Brain('mock', 'm1')
    let turn = 0
    let seenTrayOnTurn2 = false
    brain.registerProvider(
      new MockLLMProvider('mock', 'm1', (req) => {
        turn += 1
        if (turn === 1) {
          return {
            content: '',
            toolCalls: [
              { id: 'sleep-idle-1', name: 'sleep', arguments: { state: 'idle', seconds: 60 } },
            ],
            stopReason: 'tool_use',
            model: 'm1',
            provider: 'mock',
            usage: { input_tokens: 10, output_tokens: 10 },
            reasoningContent: null,
          }
        }
        seenTrayOnTurn2 = req.messages.some(
          (m) =>
            m.source === 'attention_tray' &&
            typeof m.content === 'string' &&
            m.content.includes('Project group'),
        )
        return 'checked tray'
      }),
    )
    const logDir = tempDir('dedup-tray-log')
    const logPath = path.join(logDir, 'interactions.jsonl')
    const interactionLog = new InteractionLogger(logPath)
    const runtime = new AgentRuntime({
      brain,
      memory,
      interactionLog,
      enforceToolRequired: false,
      autoRecallEnabled: false,
    })
    const router = new AttentionRouter({ mailbox, trayIdleWakeCooldownMs: 0 })
    router.registerOwner({
      ownerId: 'main',
      shortTerm: runtime.shortTerm,
      inbox: runtime.inboxWatcher,
      scorer,
      getIsSleeping: () => runtime.state.is_sleeping,
      getSleepState: () => runtime.state.sleep_state ?? null,
      onSleepStateChange: (listener) => runtime.onSleepStateChange(listener),
      onBeforeCycle: (listener) => runtime.onBeforeCycle(listener),
    })
    for (const tool of createSystemTools({
      brain,
      shortTerm: runtime.shortTerm,
      state: runtime.state,
      inbox: runtime.inboxWatcher,
      onSleepEnter: (sleepState) => runtime.notifySleepEnter(sleepState, 'sleep_tool'),
      onSleepExit: (sleepState, outcome) =>
        runtime.notifySleepExit(sleepState, outcome, 'sleep_tool'),
    })) {
      runtime.tools.register(tool)
    }
    cleanups.push(() => {
      router.shutdown()
      runtime.close()
      mailbox.close()
    })

    scorer.setChannelDefault('wecom:group:1', 'badge')
    await router.routeInbound('main', {
      channel_key: 'wecom:group:1',
      channel_label: 'Project group',
      speaker_kind: 'user',
      speaker_id: 'wecom:alice',
      speaker_name: 'Alice',
      content: 'quiet update while busy',
    })
    // Trigger turn 1: agent calls sleep(state="idle", seconds=60), wakes immediately on busy diff,
    // closes the tool call cleanly, and turn 2 receives the standalone attention_tray user message.
    runtime.enqueue({ sender_id: 'u1', content: 'wrap up', conversation_id: null, source: 'rest' })
    await runtime.stepOnce()
    expect(turn).toBe(2)
    expect(seenTrayOnTurn2).toBe(true)
    const roles = runtime.shortTerm.all().map((m) => `${m.role}:${m.source ?? ''}`)
    const toolIdx = roles.indexOf('tool:tool')
    const trayIdx = roles.indexOf('user:attention_tray')
    expect(toolIdx).toBeGreaterThan(-1)
    expect(trayIdx).toBe(toolIdx + 1)
  })

  it('does not wake a sleeping owner or write a cursor for room badges and unaddressed force_badge threads', async () => {
    const { mailbox, scorer, shortTerm, inbox, router, message } = setup({
      trayIdleWakeCooldownMs: 0,
      getChannelAccess: () => ({ minSeq: 0 }),
    })
    router.registerOwner({
      ownerId: 'main',
      scorer,
      shortTerm,
      inbox,
      getIsSleeping: () => true,
      getSleepState: () => 'idle',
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
    expect(shortTerm.listPinned()).toEqual([])
    expect(mailbox.listCursorsForChannel(channel_key)).toEqual([])
    expect(inbox.size).toBe(0)
    expect(await inbox.waitForMessage(0)).toBe(false)
    expect(router.flushAll()).toBe(0)

    // Pure force_badge traffic on a separate channel must NOT wake even on explicit `-> idle` entry.
    const forcedChannel = 'room:breaker'
    await router.routeInbound('main', message({ channel_key: forcedChannel }), {
      force_badge: true,
    })
    router.readUnread('main', channel_key, { limit: 10 })
    expect(router.notifySleepEnter('main', 'idle')).toBe(false)
    expect(inbox.size).toBe(0)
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

  it('keeps ordinary badges silent while resting in idle for main line and sprites alike', async () => {
    const { scorer, shortTerm, inbox, router, message } = setup({ trayIdleWakeCooldownMs: 0 })
    let sleepState: SleepState | null = 'idle'
    router.registerOwner({
      ownerId: 'main',
      shortTerm,
      inbox,
      scorer,
      getIsSleeping: () => sleepState !== null,
      getSleepState: () => sleepState,
    })
    scorer.setChannelDefault('wecom:group:1', 'badge')

    // Already resting in idle: ordinary badge stays silent (no unexpected wake).
    await router.routeInbound('main', message({ content: 'quiet one' }))
    expect(inbox.size).toBe(0)
    expect(await inbox.waitForMessage(0)).toBe(false)

    // Active / waiting also stays silent.
    sleepState = null
    await router.routeInbound('main', message({ content: 'quiet two' }))
    expect(inbox.size).toBe(0)
    sleepState = 'waiting'
    router.notifySleepEnter('main', 'waiting')
    await router.routeInbound('main', message({ content: 'quiet three' }))
    expect(inbox.size).toBe(0)

    // The same rule applies uniformly to sprites.
    const spriteInbox = new InboxWatcher()
    router.registerOwner({
      ownerId: 'sprite:spr_a',
      shortTerm,
      inbox: spriteInbox,
      scorer,
      getIsSleeping: () => true,
      getSleepState: () => 'idle',
    })
    await router.routeInbound('sprite:spr_a', message({ content: 'quiet sprite' }))
    expect(spriteInbox.size).toBe(0)
    expect(await spriteInbox.waitForMessage(0)).toBe(false)

    // Explicit `-> idle` entry flushes the accumulated diff for main and sprites alike.
    expect(router.notifySleepEnter('sprite:spr_a', 'idle')).toBe(true)
    expect(spriteInbox.getPending()[0]?.source).toBe('attention_tray')
  })

  it('bundles small unread backlogs (<= 10 messages and <= 500 chars) inline with immediate @mentions in both locales', async () => {
    for (const locale of ['zh-CN', 'en'] as const) {
      const { mailbox, scorer, inbox, router, message } = setup({ trayIdleWakeCooldownMs: 0 })
      const deliveredReads: number[][] = []
      router.onDeliveredRead((_owner, _channel, messages) => {
        deliveredReads.push(messages.map((item) => item.seq))
      })
      scorer.setChannelDefault('wecom:group:1', 'mention_or_badge')
      await router.routeInbound('main', message({ content: '背景一：发两条消息后再 @' }))
      await router.routeInbound('main', message({ content: '背景二：测试 2' }))
      expect(inbox.size).toBe(0)
      expect(mailbox.getCursor('main', 'wecom:group:1').last_read_seq).toBe(0)

      await withLocale(locale, () =>
        router.routeInbound('main', message({ content: '@main 再测试一下', mentions: ['main'] }), {
          is_mention: true,
        }),
      )

      const pending = inbox.getPending()
      expect(pending).toHaveLength(1)
      const text = pending[0]!.content
      expect(text).not.toContain('此前')
      expect(text).not.toContain('earlier unread')
      expect(text).toContain('背景一：发两条消息后再 @')
      expect(text).toContain('背景二：测试 2')
      expect(text).toContain('@main 再测试一下')
      expect(text.indexOf('背景一')).toBeLessThan(text.indexOf('背景二'))
      expect(text.indexOf('背景二')).toBeLessThan(text.indexOf('@main 再测试一下'))
      expect(mailbox.getCursor('main', 'wecom:group:1').last_read_seq).toBe(3)
      expect(deliveredReads).toEqual([[1, 2, 3]])
      expect(router.listUnread('main').filter((s) => s.unread_count > 0)).toEqual([])
    }
  })

  it('defers backlog > 500 chars to a brief @mention pointer without jumping the read cursor or bounce-waking idle', async () => {
    for (const locale of ['zh-CN', 'en'] as const) {
      const { mailbox, scorer, inbox, router, message } = setup({ trayIdleWakeCooldownMs: 0 })
      const deliveredReads: number[][] = []
      router.onDeliveredRead((_owner, _channel, messages) => {
        deliveredReads.push(messages.map((item) => item.seq))
      })
      scorer.setChannelDefault('wecom:group:1', 'mention_or_badge')
      const longA = `LONG_A_${'a'.repeat(260)}`
      const longB = `LONG_B_${'b'.repeat(260)}`
      await router.routeInbound('main', message({ content: longA }))
      await router.routeInbound('main', message({ content: longB }))

      await withLocale(locale, () =>
        router.routeInbound(
          'main',
          message({ content: '@main 请看上面长日志', mentions: ['main'] }),
          { is_mention: true },
        ),
      )

      const pending = inbox.getPending()
      expect(pending).toHaveLength(1)
      const text = pending[0]!.content
      expect(text).not.toContain('@main 请看上面长日志')
      expect(text).not.toContain('LONG_A_')
      expect(text).not.toContain('LONG_B_')
      expect(text).toContain(
        locale === 'zh-CN'
          ? 'Project group 中有人 @ 了你（共 3 条未读）'
          : 'Someone mentioned you in Project group (3 unread)',
      )
      expect(text).toContain('read_unread')
      // Cursor must NOT jump past the unexpanded backlog, and delivered read receipts must NOT claim them read.
      expect(mailbox.getCursor('main', 'wecom:group:1').last_read_seq).toBe(0)
      expect(deliveredReads).toEqual([])

      // Going idle right after does not immediately bounce-wake with a duplicate tray diff.
      expect(router.notifySleepEnter('main', 'idle')).toBe(false)
      expect(inbox.size).toBe(0)

      // A subsequent new unread message DOES advance latest_seq and trigger a tray diff on next idle.
      router.notifySleepExit('main', 'idle', 'woken')
      await router.routeInbound('main', message({ content: 'later follow-up' }))
      expect(router.notifySleepEnter('main', 'idle')).toBe(true)
      expect(inbox.getPending()[0]?.source).toBe('attention_tray')

      // Calling readUnread retrieves the full unswallowed history starting from seq 1.
      const read = router.readUnread('main', 'wecom:group:1', { limit: 10 })
      expect(read.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4])
      expect(mailbox.getCursor('main', 'wecom:group:1').last_read_seq).toBe(4)
    }
  })

  it('defers backlog > 10 short messages to a brief @mention pointer without swallowing the read cursor', async () => {
    const { mailbox, scorer, inbox, router, message } = setup({ trayIdleWakeCooldownMs: 0 })
    scorer.setChannelDefault('wecom:group:1', 'mention_or_badge')
    for (let i = 1; i <= 11; i += 1) {
      await router.routeInbound('main', message({ content: `m${i}` }))
    }
    await withLocale('zh-CN', () =>
      router.routeInbound('main', message({ content: '@main ping', mentions: ['main'] }), {
        is_mention: true,
      }),
    )
    const text = inbox.getPending()[0]!.content
    expect(text).not.toContain('@main ping')
    expect(text).toContain('Project group 中有人 @ 了你（共 12 条未读）')
    expect(text).toContain('read_unread')
    expect(mailbox.getCursor('main', 'wecom:group:1').last_read_seq).toBe(0)
  })

  it('deduplicates read_unread call syntax when short-term memory already shows it, and restores it after reset', async () => {
    const { shortTerm, scorer, inbox, router, message } = setup({ trayIdleWakeCooldownMs: 0 })
    scorer.setChannelDefault('wecom:group:1', 'badge')
    scorer.setChannelDefault('wecom:group:2', 'badge')
    scorer.setChannelDefault('wecom:group:3', 'mention_or_badge')

    // 1. Multi-channel tray without prior read_unread syntax shows channel_key inline and ONLY ONE footer hint.
    await router.routeInbound('main', message({ channel_key: 'wecom:group:1', content: 'u1' }))
    await router.routeInbound(
      'main',
      message({ channel_key: 'wecom:group:2', channel_label: 'Design', content: 'u2' }),
    )
    expect(withLocale('zh-CN', () => router.notifySleepEnter('main', 'idle'))).toBe(true)
    const firstTray = inbox.getPending()[0]!.content
    expect(firstTray).toContain('Project group (wecom:group:1)')
    expect(firstTray).toContain('Design (wecom:group:2)')
    expect(firstTray.match(/attention:control/g)).toHaveLength(1)

    // Record the delivered tray into shortTerm (as AgentLoop does).
    shortTerm.append({ role: 'user', content: firstTray, source: 'attention_tray' })
    router.notifySleepExit('main', 'idle', 'woken')

    // 2. Subsequent tray diff omits the redundant communicate(...) call syntax.
    await router.routeInbound('main', message({ channel_key: 'wecom:group:1', content: 'u3' }))
    expect(withLocale('zh-CN', () => router.notifySleepEnter('main', 'idle'))).toBe(true)
    const secondTray = inbox.getPending()[0]!.content
    expect(secondTray).toContain('Project group (wecom:group:1)')
    expect(secondTray).not.toContain('attention:control')

    // 3. Overflow @mention while tray syntax is in shortTerm uses the short notice in both locales.
    router.notifySleepExit('main', 'idle', 'woken')
    for (let i = 1; i <= 11; i += 1) {
      await router.routeInbound(
        'main',
        message({ channel_key: 'wecom:group:3', channel_label: 'Ops', content: `log ${i}` }),
      )
    }
    await withLocale('zh-CN', () =>
      router.routeInbound(
        'main',
        message({
          channel_key: 'wecom:group:3',
          channel_label: 'Ops',
          content: '@main look',
          mentions: ['main'],
        }),
        { is_mention: true },
      ),
    )
    const shortZh = inbox.getPending()[0]!.content
    expect(shortZh).toBe('Ops 中有人 @ 了你（共 12 条未读），可用 read_unread 读取。')

    await withLocale('en', () =>
      router.routeInbound(
        'main',
        message({
          channel_key: 'wecom:group:3',
          channel_label: 'Ops',
          content: '@main look again',
          mentions: ['main'],
        }),
        { is_mention: true },
      ),
    )
    const shortEn = inbox.getPending()[0]!.content
    expect(shortEn).toBe('Someone mentioned you in Ops (13 unread). Use read_unread to view.')

    // 4. After shortTerm resets (compression/clear), the full syntax is automatically restored.
    shortTerm.clear()
    await withLocale('zh-CN', () =>
      router.routeInbound(
        'main',
        message({
          channel_key: 'wecom:group:3',
          channel_label: 'Ops',
          content: '@main after reset',
          mentions: ['main'],
        }),
        { is_mention: true },
      ),
    )
    const restoredZh = inbox.getPending()[0]!.content
    expect(restoredZh).toContain('communicate(participant_id="attention:control"')
    expect(restoredZh).toContain('"channel_key":"wecom:group:3"')
  })

  it('inlines earlier unread badge messages together with a fitting digest batch and marks the channel read', async () => {
    const { mailbox, scorer, inbox, router, message } = setup({
      digestBatchSize: 2,
    })
    scorer.setChannelDefault('wecom:group:1', 'badge')
    await router.routeInbound('main', message({ content: 'earlier badge item' }))
    scorer.setChannelDefault('wecom:group:1', 'digest')
    await router.routeInbound('main', message({ content: 'digest item 1' }))
    await withLocale('zh-CN', () =>
      router.routeInbound('main', message({ content: 'digest item 2' })),
    )

    const events = inbox.getPending()
    expect(events).toHaveLength(1)
    expect(events[0]?.source).toBe('attention_digest')
    expect(events[0]?.content).toContain('earlier badge item')
    expect(events[0]?.content).toContain('digest item 1')
    expect(events[0]?.content).toContain('digest item 2')
    expect(events[0]?.content).not.toContain('该信道此前还有')
    expect(events[0]?.content).not.toContain('read_unread')
    expect(mailbox.getCursor('main', 'wecom:group:1').last_read_seq).toBe(3)
    expect(router.readUnread('main', 'wecom:group:1', { limit: 10 }).messages).toEqual([])
  })

  it('collapses an oversized digest flush into a single read pointer and leaves the cursor untouched', async () => {
    const { mailbox, scorer, inbox, router, message } = setup({
      digestBatchSize: 12,
    })
    scorer.setChannelDefault('wecom:group:1', 'digest')
    for (let i = 1; i <= 11; i += 1) {
      await router.routeInbound('main', message({ content: `digest item ${i}` }))
    }
    expect(inbox.size).toBe(0)
    expect(router.flushDigest('main', 'wecom:group:1')).toBe(true)

    const events = inbox.getPending()
    expect(events).toHaveLength(1)
    expect(events[0]?.source).toBe('attention_digest')
    expect(events[0]?.content).toBe(
      'Project group 有 11 条未读消息，可调用 communicate(participant_id="attention:control", extra={"action":"read_unread","channel_key":"wecom:group:1"}) 读取。',
    )
    expect(events[0]?.content).not.toContain('digest item 1')
    expect(mailbox.getCursor('main', 'wecom:group:1').last_read_seq).toBe(0)
    const read = router.readUnread('main', 'wecom:group:1', { limit: 20 })
    expect(read.messages).toHaveLength(11)
    expect(mailbox.getCursor('main', 'wecom:group:1').last_read_seq).toBe(11)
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

  it('forwards attachments from inlined immediate backlogs, defers when attachment count exceeds limit, and lists saved paths in read_unread', async () => {
    const { mailbox, router } = setup()
    const inbox = router.getOwner('main')!.inbox
    const control = new AttentionControl({ mailbox, router })
    const channel = 'room:media-backlog@im_local'
    mailbox.setChannelMode('main', channel, 'mention_or_badge')

    const makeAtt = (i: number) => ({
      filename: `img-${i}.png`,
      media_type: 'image/png',
      saved_path: `/tmp/img-${i}.png`,
      data: 'QUFB',
    })

    // 1. Short prior unread with an image attachment is forwarded alongside the triggering @main.
    await router.routeInbound(
      'main',
      {
        channel_key: channel,
        channel_label: 'Media Backlog',
        speaker_kind: 'peer',
        speaker_id: 'peer:im_x:default',
        speaker_name: 'Human',
        content: '',
        attachments: [makeAtt(1)],
        recipient_owner_ids: ['main'],
      },
      { attention_mode: 'mention_or_badge', is_mention: false },
    )
    expect(inbox.size).toBe(0)

    await withLocale('zh-CN', () =>
      router.routeInbound(
        'main',
        {
          channel_key: channel,
          channel_label: 'Media Backlog',
          speaker_kind: 'peer',
          speaker_id: 'peer:im_x:default',
          speaker_name: 'Human',
          content: '@main 看看上面那张图',
          mentions: ['main'],
          recipient_owner_ids: ['main'],
        },
        { attention_mode: 'mention_or_badge', is_mention: true },
      ),
    )
    const wake1 = inbox.getPending()
    expect(wake1).toHaveLength(1)
    expect(wake1[0]?.content).not.toContain('此前')
    expect(wake1[0]?.content).toContain('[附件]')
    expect(wake1[0]?.attachments).toHaveLength(1)
    expect(wake1[0]?.attachments?.[0]?.saved_path).toBe('/tmp/img-1.png')
    expect(mailbox.getCursor('main', channel).last_read_seq).toBe(2)

    // 2. Too many attachments (> 4) in backlog falls back to overflow and read_unread exposes saved paths.
    for (let i = 2; i <= 6; i += 1) {
      await router.routeInbound(
        'main',
        {
          channel_key: channel,
          channel_label: 'Media Backlog',
          speaker_kind: 'peer',
          speaker_id: 'peer:im_x:default',
          speaker_name: 'Human',
          content: `图${i}`,
          attachments: [makeAtt(i)],
          recipient_owner_ids: ['main'],
        },
        { attention_mode: 'mention_or_badge', is_mention: false },
      )
    }
    await withLocale('en', () =>
      router.routeInbound(
        'main',
        {
          channel_key: channel,
          channel_label: 'Media Backlog',
          speaker_kind: 'peer',
          speaker_id: 'peer:im_x:default',
          speaker_name: 'Human',
          content: '@main check all 5 images',
          mentions: ['main'],
          recipient_owner_ids: ['main'],
        },
        { attention_mode: 'mention_or_badge', is_mention: true },
      ),
    )
    const wake2 = inbox.getPending()
    expect(wake2).toHaveLength(1)
    expect(wake2[0]?.content).toContain('Someone mentioned you in Media Backlog (6 unread)')
    expect(wake2[0]?.content).not.toContain('@main check all 5 images')
    expect(wake2[0]?.attachments).toBeUndefined()
    expect(mailbox.getCursor('main', channel).last_read_seq).toBe(2)

    const dump = await withLocale('en', () =>
      control.handle('main', {
        participant_id: 'attention:control',
        message: '',
        extra: { action: 'read_unread', channel_key: channel },
      }),
    )
    expect(dump).toContain('/tmp/img-2.png')
    expect(dump).toContain('/tmp/img-6.png')
    expect(mailbox.getCursor('main', channel).last_read_seq).toBe(8)

    // 3. Recalled earlier unread message is excluded from immediate backlog bundling.
    const recalledMsg = mailbox.appendMessage({
      channel_key: channel,
      channel_label: 'Media Backlog',
      speaker_kind: 'peer',
      speaker_id: 'peer:im_x:default',
      speaker_name: 'Human',
      content: 'oops wrong message',
      recipient_owner_ids: ['main'],
    })
    mailbox.recallMessage(recalledMsg.message_id, { recalledBy: 'peer:im_x:default' })
    await router.routeInbound(
      'main',
      {
        channel_key: channel,
        channel_label: 'Media Backlog',
        speaker_kind: 'peer',
        speaker_id: 'peer:im_x:default',
        speaker_name: 'Human',
        content: '@main fresh ping',
        mentions: ['main'],
        recipient_owner_ids: ['main'],
      },
      { attention_mode: 'mention_or_badge', is_mention: true },
    )
    const wake3 = inbox.getPending()
    expect(wake3).toHaveLength(1)
    expect(wake3[0]?.content).not.toContain('earlier unread')
    expect(wake3[0]?.content).not.toContain('此前')
    expect(wake3[0]?.content).toContain('@main fresh ping')
  })
})
