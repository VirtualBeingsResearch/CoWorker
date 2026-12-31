import { afterEach, describe, expect, it } from 'vitest'
import {
  AttentionControl,
  AttentionFeedbackScheduler,
  AttentionRouter,
  HeuristicAttentionScorer,
  MailboxStore,
} from '@coworker/core'
import { createHarness, mountApp } from './helpers/runtimeHarness.js'
import { attentionUpdateMetadata } from '../src/streamHub.js'

const ADMIN = { authorization: 'Bearer adm-tok', 'content-type': 'application/json' }
const COMM = { authorization: 'Bearer comm-tok' }
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.()
})

async function boot() {
  const harness = await createHarness({ adminToken: 'adm-tok' })
  const mailbox = new MailboxStore({ dataDir: harness.config.dataDir })
  const scheduler = new AttentionFeedbackScheduler({ delayMs: 600_000, minObservationMs: 0 })
  const router = new AttentionRouter({ mailbox, feedbackScheduler: scheduler })
  const control = new AttentionControl({ mailbox, router, scheduler })
  const scorer = new HeuristicAttentionScorer({ ownerId: 'main', dataDir: harness.config.dataDir })
  router.registerOwner({
    ownerId: 'main',
    shortTerm: harness.runtime.shortTerm,
    inbox: harness.runtime.inboxWatcher,
    scorer,
    getIsSleeping: () => harness.runtime.state.is_sleeping,
  })
  const app = mountApp(harness, { mailbox, attentionRouter: router, attentionControl: control })
  cleanups.push(async () => {
    router.shutdown()
    scheduler.close()
    mailbox.close()
    await harness.close()
  })
  return { app }
}

describe('attention admin API', () => {
  it('publishes SSE attention metadata without private decision input', () => {
    const event = attentionUpdateMetadata({
      owner_id: 'main',
      version: 4,
      updated_at: '2026-06-01T00:00:00.000Z',
      recent_decisions: [{ input: { content: 'private message content' } }],
    } as never)
    expect(event).toEqual({
      type: 'attention.updated',
      data: { owner_id: 'main', version: 4, updated_at: '2026-06-01T00:00:00.000Z' },
    })
    expect(JSON.stringify(event)).not.toContain('private message content')
  })

  it('keeps the full actor snapshot admin-only while preserving admin controls', async () => {
    const { app } = await boot()
    expect((await app.request('/api/attention/snapshot')).status).toBe(401)
    expect((await app.request('/api/attention/snapshot', { headers: COMM })).status).toBe(403)

    const snapshot = await app.request('/api/attention/snapshot', { headers: ADMIN })
    expect(snapshot.status).toBe(200)
    expect(((await snapshot.json()) as { owners: Array<{ owner_id: string }> }).owners).toEqual([
      expect.objectContaining({ owner_id: 'main' }),
    ])

    const lock = await app.request('/api/admin/attention/main/lock', {
      method: 'POST',
      headers: ADMIN,
      body: JSON.stringify({ channel_key: 'wecom:group:team', mode: 'badge' }),
    })
    expect(lock.status).toBe(200)
    expect(
      ((await lock.json()) as { l0_locks: Record<string, { mode: string }> }).l0_locks[
        'wecom:group:team'
      ]?.mode,
    ).toBe('badge')
  })
})
