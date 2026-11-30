import { afterEach, describe, expect, it } from 'vitest'
import { BubbleManager, type Bubble } from '@coworker/core'
import { tr } from '@coworker/i18n'
import { createHarness, mountApp, waitFor } from './helpers/runtimeHarness.js'

const ADMIN = { authorization: 'Bearer adm-tok' }

interface SseFrame {
  event: string
  data: string
}

/** Minimal SSE frame parser used to observe the admin stream from a test. */
function parseFrame(raw: string): SseFrame | null {
  let event = 'message'
  const data: string[] = []
  for (const line of raw.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') event = value
    else if (field === 'data') data.push(value)
  }
  return data.length > 0 ? { event, data: data.join('\n') } : null
}

async function* sseFrames(response: Response): AsyncGenerator<SseFrame> {
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      buffer += decoder.decode(value, { stream: true })
      let boundary = buffer.search(/\r?\n\r?\n/)
      while (boundary >= 0) {
        const raw = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary).replace(/^\r?\n\r?\n/, '')
        const frame = parseFrame(raw)
        if (frame) yield frame
        boundary = buffer.search(/\r?\n\r?\n/)
      }
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

async function nextFrame(frames: AsyncGenerator<SseFrame>, timeoutMs = 2_000): Promise<SseFrame> {
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('timed out waiting for SSE frame')), timeoutMs)
    timer.unref?.()
  })
  try {
    const result = await Promise.race([frames.next(), timeout])
    if (result.done) throw new Error('SSE stream ended before the expected frame')
    return result.value
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function snapshotData(frame: SseFrame): {
  bubbles: Array<Record<string, unknown>>
} {
  expect(frame.event).toBe('snapshot')
  return JSON.parse(frame.data) as { bubbles: Array<Record<string, unknown>> }
}

describe('GET /api/admin/bubbles/events', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.()
  })

  async function boot() {
    const harness = await createHarness({ adminToken: 'adm-tok' })
    cleanups.push(() => harness.close())
    const bubbles = new BubbleManager()
    const app = mountApp(harness, { bubbles })
    const create = (options: { goal: string; parent?: Bubble | null; mode?: string }): Bubble => {
      const created = bubbles.store.create({
        goal: options.goal,
        forkedContext: [],
        maxCycles: 2,
        provider: 'mock',
        model: 'm1',
        mode: options.mode,
        parent: options.parent ?? null,
      })
      if (typeof created === 'string') throw new Error(created)
      return created
    }
    return { harness, bubbles, app, create }
  }

  it('requires the admin token before opening a stream', async () => {
    const { app } = await boot()
    expect((await app.request('/api/admin/bubbles/events')).status).toBe(401)
    expect(
      (
        await app.request('/api/admin/bubbles/events', {
          headers: { authorization: 'Bearer nope' },
        })
      ).status,
    ).toBe(403)
  })

  it('validates scope and bubble_id before subscribing', async () => {
    const { app, bubbles } = await boot()
    const invalidScope = await app.request('/api/admin/bubbles/events?scope=everything', {
      headers: ADMIN,
    })
    expect(invalidScope.status).toBe(400)
    expect(await invalidScope.json()).toEqual({
      detail: tr('api.admin.bubble_events_invalid_scope'),
    })

    const invalidId = await app.request('/api/admin/bubbles/events?bubble_id=../escape', {
      headers: ADMIN,
    })
    expect(invalidId.status).toBe(400)
    expect(await invalidId.json()).toEqual({
      detail: tr('api.admin.bubble_events_invalid_bubble_id'),
    })
    expect(bubbles.store.listenerCount).toBe(0)
  })

  it('starts with a snapshot of active bubbles and their topology/usage fields', async () => {
    const { app, create } = await boot()
    const running = create({ goal: 'running bubble' })
    running.token_usage = {
      input_tokens: 9,
      output_tokens: 4,
      cached_tokens: 2,
      reasoning_tokens: 1,
    }
    running.activity = 'tool:read_file'
    running.last_activity = 'tool:read_file'
    const child = create({ goal: 'nested child', parent: running })
    const waiting = create({ goal: 'waiting bubble' })
    waiting.status = 'waiting'
    const finished = create({ goal: 'finished bubble' })
    finished.status = 'done'
    finished.result = 'already finished'

    const response = await app.request('/api/admin/bubbles/events', { headers: ADMIN })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8')
    expect(response.headers.get('cache-control')).toBe('no-cache')
    expect(response.headers.get('connection')).toBe('keep-alive')
    expect(response.headers.get('x-accel-buffering')).toBe('no')

    const frames = sseFrames(response)
    const snapshot = snapshotData(await nextFrame(frames))
    const ids = snapshot.bubbles.map((bubble) => String(bubble['id']))
    expect(ids).toEqual(expect.arrayContaining([running.id, child.id, waiting.id]))
    expect(ids).not.toContain(finished.id)

    const runningRecord = snapshot.bubbles.find((bubble) => bubble['id'] === running.id)!
    expect(runningRecord).toMatchObject({
      id: running.id,
      status: 'running',
      mode: '',
      parent_id: null,
      root_id: running.id,
      depth: 1,
      workspace_mode: 'shared',
      activity: 'tool:read_file',
      last_activity: 'tool:read_file',
      token_usage: {
        input_tokens: 9,
        output_tokens: 4,
        cached_tokens: 2,
        reasoning_tokens: 1,
      },
    })
    const childRecord = snapshot.bubbles.find((bubble) => bubble['id'] === child.id)!
    expect(childRecord).toMatchObject({
      parent_id: running.id,
      root_id: running.id,
      depth: 2,
    })
    await frames.return(undefined)
  })

  it('forwards matching live events and enforces scope and bubble_id filters', async () => {
    const { app, create } = await boot()
    const visible = create({ goal: 'visible' })
    const hidden = create({ goal: 'hidden', mode: 'explore' })

    const response = await app.request('/api/admin/bubbles/events?scope=bubbles', {
      headers: ADMIN,
    })
    const frames = sseFrames(response)
    const first = snapshotData(await nextFrame(frames))
    expect(first.bubbles.map((bubble) => bubble['id'])).toEqual([visible.id])

    // The subconscious event is filtered out before it reaches the byte stream,
    // so the next frame is the visible bubble's activity, not the hidden one's.
    hidden.setActivity('thinking')
    visible.setActivity('thinking')
    const frame = await nextFrame(frames)
    expect(frame.event).toBe('bubble')
    const event = JSON.parse(frame.data) as {
      kind: string
      scope: string
      bubble: Record<string, unknown>
    }
    expect(event.kind).toBe('activity')
    expect(event.scope).toBe('bubbles')
    expect(event.bubble['id']).toBe(visible.id)
    expect(event.bubble['activity']).toBe('thinking')
    await frames.return(undefined)

    const subconscious = await app.request('/api/admin/bubbles/events?scope=subconscious', {
      headers: ADMIN,
    })
    const subconsciousFrames = sseFrames(subconscious)
    const scopedSnapshot = snapshotData(await nextFrame(subconsciousFrames))
    expect(scopedSnapshot.bubbles.map((bubble) => bubble['id'])).toEqual([hidden.id])
    hidden.setActivity('summarizing')
    const scopedFrame = await nextFrame(subconsciousFrames)
    const scopedEvent = JSON.parse(scopedFrame.data) as {
      scope: string
      bubble: Record<string, unknown>
    }
    expect(scopedEvent.scope).toBe('subconscious')
    expect(scopedEvent.bubble['id']).toBe(hidden.id)
    await subconsciousFrames.return(undefined)

    const targeted = await app.request(
      `/api/admin/bubbles/events?bubble_id=${encodeURIComponent(visible.id)}`,
      { headers: ADMIN },
    )
    const targetedFrames = sseFrames(targeted)
    const targetedSnapshot = snapshotData(await nextFrame(targetedFrames))
    expect(targetedSnapshot.bubbles.map((bubble) => bubble['id'])).toEqual([visible.id])
    await targetedFrames.return(undefined)
  })

  it('unsubscribes when the client cancels the stream or aborts the request', async () => {
    const { app, bubbles, create } = await boot()
    create({ goal: 'running' })

    const cancelled = await app.request('/api/admin/bubbles/events', { headers: ADMIN })
    const cancelledFrames = sseFrames(cancelled)
    await nextFrame(cancelledFrames)
    expect(bubbles.store.listenerCount).toBe(1)
    await cancelledFrames.return(undefined)
    expect(await waitFor(() => bubbles.store.listenerCount === 0)).toBe(true)

    const controller = new AbortController()
    const aborted = await app.request('/api/admin/bubbles/events', {
      headers: ADMIN,
      signal: controller.signal,
    })
    const abortedFrames = sseFrames(aborted)
    await nextFrame(abortedFrames)
    expect(bubbles.store.listenerCount).toBe(1)
    controller.abort()
    expect(await waitFor(() => bubbles.store.listenerCount === 0)).toBe(true)
    await abortedFrames.return(undefined)
  })
})
