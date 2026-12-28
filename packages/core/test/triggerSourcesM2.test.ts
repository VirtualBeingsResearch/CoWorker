import { appendFileSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { FileTriggerSpec, TriggerPolicyInput, TriggerSpec } from '@coworker/contracts'
import { tr, withLocale } from '@coworker/i18n'
import { afterEach, describe, expect, it } from 'vitest'
import { BubbleStore } from '../src/bubble/bubble.js'
import { TaskStore } from '../src/runtime/taskStore.js'
import { createAlarmTools } from '../src/tools/alarmTools.js'
import { TriggerEngine } from '../src/triggers/engine.js'
import { FileWatchTriggerSource } from '../src/triggers/fileWatchSource.js'
import { CodeJobEventHub, type CodeJobEventSource } from '../src/triggers/codeJobEvents.js'
import { LifecycleTriggerSource } from '../src/triggers/lifecycleSource.js'
import { TriggerStore } from '../src/triggers/store.js'
import type { TriggerDeliveryPayload } from '../src/triggers/types.js'
import { TriggerValidationError, validateTriggerSpecForCreate } from '../src/triggers/validation.js'
import { CodeJobRunner } from '../../../plugins/tool-code-exec/src/index.js'
import { createHarness, mountApp } from '../../server/test/helpers/runtimeHarness.js'

const ADMIN = { authorization: 'Bearer adm-tok', 'content-type': 'application/json' }

const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()?.()
    } catch {
      // cleanup must not hide the assertion failure
    }
  }
})

function makeEngine(store: TriggerStore): {
  engine: TriggerEngine
  deliveries: TriggerDeliveryPayload[]
} {
  const deliveries: TriggerDeliveryPayload[] = []
  const engine = new TriggerEngine({
    store,
    onDeliver: (payload) => {
      deliveries.push(payload)
    },
  })
  return { engine, deliveries }
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(
  condition: () => boolean,
  timeoutMs = 5_000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`)
    await delay(20)
  }
}

function tempWorkspace(): string {
  return mkdtempSync(path.join(os.tmpdir(), 'coworker-file-trigger-'))
}

function removeWorkspace(root: string): void {
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
}

function startLifecycle(options: {
  tasks?: TaskStore
  bubbles?: BubbleStore
  codeJobs?: CodeJobEventSource
}): {
  store: TriggerStore
  engine: TriggerEngine
  deliveries: TriggerDeliveryPayload[]
  source: LifecycleTriggerSource
} {
  const store = new TriggerStore(':memory:')
  const { engine, deliveries } = makeEngine(store)
  const source = new LifecycleTriggerSource({ ...options, sink: engine })
  engine.registerSource(source)
  engine.start()
  cleanups.push(() => engine.stop())
  return { store, engine, deliveries, source }
}

function record(
  store: TriggerStore,
  id: string,
  trigger: TriggerSpec,
  policy?: TriggerPolicyInput,
): string {
  return store.upsert({
    id,
    message: `watch ${id}`,
    trigger,
    ...(policy ? { policy } : {}),
  }).id
}

describe('LifecycleTriggerSource (M2)', () => {
  it('reports startup exactly once per runtime boot', () => {
    const { store, deliveries, source } = startLifecycle({})
    record(store, 'boot', { kind: 'lifecycle', event: 'startup' })

    source.notifyStartup({ startup_reason: 'restart' })
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]?.record.id).toBe('boot')
    expect(deliveries[0]?.context).toMatchObject({
      event: 'startup',
      startup_reason: 'restart',
    })

    // A second call in the same boot, even after a stop/start, stays silent.
    source.notifyStartup()
    source.stop()
    source.start()
    source.notifyStartup()
    expect(deliveries).toHaveLength(1)
  })

  it('matches task target_id and target_statuses and ignores other transitions', () => {
    const tasks = new TaskStore(':memory:')
    const { store, deliveries } = startLifecycle({ tasks })
    const task = tasks.create('ship the release')
    record(store, 'completed-task', {
      kind: 'lifecycle',
      event: 'task_status',
      target_id: task.id,
      target_statuses: ['completed'],
    })
    record(store, 'cancelled-other', {
      kind: 'lifecycle',
      event: 'task_status',
      target_id: 'task_other',
      target_statuses: ['cancelled'],
    })

    tasks.update(task.id, { status: 'in_progress' })
    expect(deliveries).toHaveLength(0)

    tasks.update(task.id, { status: 'completed' })
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]?.record.id).toBe('completed-task')
    expect(deliveries[0]?.context).toMatchObject({
      event: 'task_status',
      task_id: task.id,
      status: 'completed',
      previous_status: 'in_progress',
      description: 'ship the release',
    })
  })

  it('fires on terminal bubble transitions, respecting target and owning runtime', () => {
    const firstBubbles = new BubbleStore({ maxConcurrent: 5 })
    const secondBubbles = new BubbleStore({ maxConcurrent: 5 })
    const firstStore = startLifecycle({ bubbles: firstBubbles })
    const secondStore = startLifecycle({ bubbles: secondBubbles })

    record(firstStore.store, 'bubble-done', {
      kind: 'lifecycle',
      event: 'bubble_terminal',
      target_statuses: ['done'],
    })
    record(firstStore.store, 'bubble-cancelled', {
      kind: 'lifecycle',
      event: 'bubble_terminal',
      target_statuses: ['cancelled'],
    })
    record(secondStore.store, 'other-runtime', {
      kind: 'lifecycle',
      event: 'bubble_terminal',
    })

    const doneBubble = firstBubbles.create({
      goal: 'write the report',
      forkedContext: [],
      maxCycles: 2,
    })
    if (typeof doneBubble === 'string') throw new Error(doneBubble)
    doneBubble.status = 'done'
    doneBubble.result = 'report ready\nsecond line'
    firstBubbles.markDone(doneBubble)

    expect(firstStore.deliveries).toHaveLength(1)
    expect(secondStore.deliveries).toHaveLength(0)
    expect(firstStore.deliveries[0]?.record.id).toBe('bubble-done')
    expect(firstStore.deliveries[0]?.context).toMatchObject({
      event: 'bubble_terminal',
      bubble_id: doneBubble.id,
      status: 'done',
    })
    expect(String(firstStore.deliveries[0]?.context?.['conclusion_excerpt'])).toContain(
      'report ready',
    )

    const cancelledBubble = firstBubbles.create({
      goal: 'abandoned work',
      forkedContext: [],
      maxCycles: 2,
    })
    if (typeof cancelledBubble === 'string') throw new Error(cancelledBubble)
    firstBubbles.cancel(cancelledBubble.id)

    expect(firstStore.deliveries.map((delivery) => delivery.record.id)).toContain(
      'bubble-cancelled',
    )
    const cancelledPayload = firstStore.deliveries.find(
      (delivery) => delivery.record.id === 'bubble-cancelled',
    )
    expect(cancelledPayload?.context).toMatchObject({
      bubble_id: cancelledBubble.id,
      status: 'cancelled',
    })
  })

  it('fires when a background code job finishes and carries its exit code and output', async () => {
    // The code-execution plugin publishes finished jobs into the owning
    // runtime's hub; the lifecycle source only sees the generic contract.
    const hub = new CodeJobEventHub()
    const runner = new CodeJobRunner()
    runner.onJobFinished((snapshot) => hub.publish(snapshot))
    cleanups.push(() => runner.killAll())
    const { store, deliveries } = startLifecycle({ codeJobs: hub })
    record(store, 'job-done', {
      kind: 'lifecycle',
      event: 'code_job_done',
      target_statuses: ['done'],
    })

    const jobId = runner.start({
      language: 'node',
      code: 'console.error("boom"); process.exit(3)',
    })
    await runner.whenDone(jobId)
    await waitFor(() => deliveries.length > 0, 5_000, 'code job delivery')

    expect(deliveries[0]?.record.id).toBe('job-done')
    expect(deliveries[0]?.context).toMatchObject({
      event: 'code_job_done',
      job_id: jobId,
      language: 'node',
      status: 'done',
      exit_code: 3,
    })
    expect(String(deliveries[0]?.context?.['stderr_excerpt'])).toContain('boom')

    const killedJob = runner.start({
      language: 'node',
      code: 'setTimeout(() => {}, 10_000)',
    })
    record(store, 'job-killed', {
      kind: 'lifecycle',
      event: 'code_job_done',
      target_statuses: ['killed'],
    })
    runner.kill(killedJob)
    await waitFor(
      () => deliveries.some((delivery) => delivery.context?.['job_id'] === killedJob),
      5_000,
      'killed job delivery',
    )
    const killed = deliveries.find((delivery) => delivery.context?.['job_id'] === killedJob)
    expect(killed?.record.id).toBe('job-killed')
    expect(killed?.context).toMatchObject({ status: 'killed' })
  })
})

describe('FileWatchTriggerSource (M2)', () => {
  interface FileHarness {
    root: string
    store: TriggerStore
    engine: TriggerEngine
    deliveries: TriggerDeliveryPayload[]
    source: FileWatchTriggerSource
  }

  function startFiles(
    records: Array<{
      id: string
      trigger: FileTriggerSpec
      policy?: TriggerPolicyInput
      message?: string
    }>,
    options: {
      blockedPaths?: string[]
      defaultDebounceMs?: number
      allowOutsideWorkspace?: boolean
    } = {},
  ): FileHarness {
    const root = tempWorkspace()
    const store = new TriggerStore(':memory:', {
      workspaceRoot: root,
      allowOutsideWorkspace: options.allowOutsideWorkspace,
    })
    const { engine, deliveries } = makeEngine(store)
    const source = new FileWatchTriggerSource({
      workspaceRoot: root,
      sink: engine,
      blockedPaths: options.blockedPaths,
      defaultDebounceMs: options.defaultDebounceMs,
      allowOutsideWorkspace: options.allowOutsideWorkspace,
    })
    engine.registerSource(source)
    for (const entry of records) {
      store.upsert({
        id: entry.id,
        message: entry.message ?? `watch ${entry.id}`,
        trigger: entry.trigger,
        ...(entry.policy ? { policy: entry.policy } : {}),
      })
    }
    engine.start()
    cleanups.push(() => {
      engine.stop()
      removeWorkspace(root)
    })
    return { root, store, engine, deliveries, source }
  }

  it('classifies create, modify, and delete inside the workspace', async () => {
    const harness = startFiles([
      {
        id: 'notes',
        trigger: {
          kind: 'file',
          paths: ['notes.txt'],
          events: ['create', 'modify', 'delete'],
        },
        policy: { debounce_ms: 30 },
      },
    ])
    const file = path.join(harness.root, 'notes.txt')

    writeFileSync(file, 'one')
    await waitFor(() => harness.deliveries.length >= 1, 5_000, 'file create')
    expect(harness.deliveries[0]?.context).toMatchObject({
      event: 'file',
      path: 'notes.txt',
      change: 'create',
    })

    appendFileSync(file, '\ntwo')
    await waitFor(() => harness.deliveries.length >= 2, 5_000, 'file modify')
    expect(harness.deliveries[1]?.context).toMatchObject({ change: 'modify' })

    unlinkSync(file)
    await waitFor(() => harness.deliveries.length >= 3, 5_000, 'file delete')
    expect(harness.deliveries[2]?.context).toMatchObject({ change: 'delete' })
  })

  it('watches a not-yet-existing path through its nearest ancestor', async () => {
    const harness = startFiles([
      {
        id: 'artifact',
        trigger: { kind: 'file', paths: ['dist/out.txt'], events: ['create'] },
        policy: { debounce_ms: 30 },
      },
    ])

    mkdirSync(path.join(harness.root, 'dist'))
    writeFileSync(path.join(harness.root, 'dist', 'out.txt'), 'built')
    await waitFor(() => harness.deliveries.length >= 1, 5_000, 'nested artifact create')
    expect(harness.deliveries[0]?.context).toMatchObject({
      path: 'dist/out.txt',
      change: 'create',
    })
  })

  it('watches a missing file outside an advisory workspace', async () => {
    const outside = mkdtempSync(path.join(os.tmpdir(), 'coworker-advisory-outside-'))
    cleanups.push(() => removeWorkspace(outside))
    const target = path.join(outside, 'later.txt')
    const harness = startFiles(
      [
        {
          id: 'outside',
          trigger: { kind: 'file', paths: [target], events: ['create'] },
          policy: { debounce_ms: 30 },
        },
      ],
      { allowOutsideWorkspace: true },
    )

    writeFileSync(target, 'created')
    await waitFor(() => harness.deliveries.length >= 1, 5_000, 'outside file create')
    expect(harness.deliveries[0]?.context).toMatchObject({
      absolute_path: target,
      change: 'create',
    })
  })

  it('watches a directory target for child create and delete', async () => {
    const root = tempWorkspace()
    const watchedDir = path.join(root, 'drop')
    mkdirSync(watchedDir)
    cleanups.push(() => removeWorkspace(root))

    const store = new TriggerStore(':memory:', { workspaceRoot: root })
    const { engine, deliveries } = makeEngine(store)
    const source = new FileWatchTriggerSource({ workspaceRoot: root, sink: engine })
    engine.registerSource(source)
    store.upsert({
      id: 'drop-dir',
      message: 'watch drop dir',
      trigger: { kind: 'file', paths: ['drop'], events: ['create', 'delete'] },
      policy: { debounce_ms: 30 },
    })
    engine.start()
    cleanups.push(() => engine.stop())

    const child = path.join(watchedDir, 'item.txt')
    writeFileSync(child, 'payload')
    await waitFor(() => deliveries.length >= 1, 5_000, 'directory child create')
    expect(deliveries[0]?.context).toMatchObject({
      path: 'drop/item.txt',
      change: 'create',
    })

    unlinkSync(child)
    await waitFor(() => deliveries.length >= 2, 5_000, 'directory child delete')
    expect(deliveries[1]?.context).toMatchObject({ change: 'delete' })
  })

  it('evaluates contains and safe regex content patterns and skips misses', async () => {
    const harness = startFiles([
      {
        id: 'contains',
        trigger: {
          kind: 'file',
          paths: ['build.log'],
          events: ['create', 'modify'],
          content_pattern: 'ready',
        },
        policy: { debounce_ms: 30 },
      },
      {
        id: 'regex',
        trigger: {
          kind: 'file',
          paths: ['deploy.log'],
          events: ['create', 'modify'],
          content_pattern: 'deploy\\s+ok',
          match_mode: 'regex',
        },
        policy: { debounce_ms: 30 },
      },
    ])

    const buildLog = path.join(harness.root, 'build.log')
    writeFileSync(buildLog, 'still compiling')
    await delay(250)
    expect(harness.deliveries).toHaveLength(0)

    writeFileSync(buildLog, 'first line\nALL READY now\nlast line')
    await waitFor(() => harness.deliveries.length >= 1, 5_000, 'contains match')
    expect(harness.deliveries[0]?.record.id).toBe('contains')
    expect(String(harness.deliveries[0]?.context?.['excerpt'])).toContain('ALL READY now')

    const deployLog = path.join(harness.root, 'deploy.log')
    writeFileSync(deployLog, 'deploy failed')
    await delay(250)
    expect(harness.deliveries).toHaveLength(1)
    expect(harness.deliveries[0]?.record.id).toBe('contains')

    writeFileSync(deployLog, 'DEPLOY   OK')
    await waitFor(() => harness.deliveries.length >= 2, 5_000, 'regex match')
    const regexDelivery = harness.deliveries.find((delivery) => delivery.record.id === 'regex')
    expect(String(regexDelivery?.context?.['excerpt'])).toContain('DEPLOY   OK')
  })

  it('coalesces rapid writes into a single delivery with the default debounce', async () => {
    const root = tempWorkspace()
    const file = path.join(root, 'burst.txt')
    writeFileSync(file, 'seed')

    const store = new TriggerStore(':memory:', { workspaceRoot: root })
    const { engine, deliveries } = makeEngine(store)
    const source = new FileWatchTriggerSource({ workspaceRoot: root, sink: engine })
    engine.registerSource(source)
    store.upsert({
      id: 'burst',
      message: 'watch burst',
      trigger: { kind: 'file', paths: ['burst.txt'], events: ['modify'] },
    })
    engine.start()
    cleanups.push(() => {
      engine.stop()
      removeWorkspace(root)
    })

    for (let i = 0; i < 5; i += 1) {
      appendFileSync(file, `write-${i}\n`)
      await delay(20)
    }
    await waitFor(() => deliveries.length >= 1, 5_000, 'debounced delivery')
    await delay(700)
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]?.context).toMatchObject({ change: 'modify' })
  })

  it('rejects traversal, outside absolute paths, and self-trigger paths', () => {
    const root = tempWorkspace()
    cleanups.push(() => removeWorkspace(root))
    const options = { workspaceRoot: root }

    expect(() =>
      validateTriggerSpecForCreate({
        kind: 'lifecycle',
        event: 'not_an_event',
      } as unknown as TriggerSpec),
    ).toThrow(
      tr('tool_result.trigger_validation.lifecycle_event_invalid', {
        event: 'not_an_event',
        events: 'startup, task_status, bubble_terminal, code_job_done',
      }),
    )
    expect(() =>
      validateTriggerSpecForCreate({
        kind: 'lifecycle',
        event: 'task_status',
        target_statuses: ['ok', '  '],
      }),
    ).toThrow(tr('tool_result.trigger_validation.lifecycle_target_statuses_empty'))

    expect(() =>
      validateTriggerSpecForCreate(
        { kind: 'file', paths: [path.join('..', 'outside.txt')] },
        options,
      ),
    ).toThrow(TriggerValidationError)
    expect(() =>
      validateTriggerSpecForCreate(
        { kind: 'file', paths: [path.join(root, '..', 'outside.txt')] },
        options,
      ),
    ).toThrow(
      tr('tool_result.trigger_validation.file_path_outside_workspace', {
        path: path.join(root, '..', 'outside.txt'),
      }),
    )
    expect(
      validateTriggerSpecForCreate(
        { kind: 'file', paths: [path.join(root, '..', 'outside.txt')] },
        { ...options, allowOutsideWorkspace: true },
      ),
    ).toEqual({ nextFireAt: null })

    for (const denied of [
      'data/memory/alarms.json',
      'data/sprites/spr_test/alarms.json',
      'data/logs/app.log',
      'data/memory/short_term_snapshot.json',
      'node_modules/pkg/index.js',
      '.git/objects/ab/cdef',
      'interactions-2026.jsonl',
      'direct_chat.jsonl',
    ]) {
      expect(
        () => validateTriggerSpecForCreate({ kind: 'file', paths: [denied] }, options),
        denied,
      ).toThrow(tr('tool_result.trigger_validation.file_path_denied', { path: denied }))
    }

    const store = new TriggerStore(':memory:', options)
    expect(() =>
      store.upsert({
        message: 'denied',
        trigger: { kind: 'file', paths: ['data/memory/alarms.json'] },
      }),
    ).toThrow(
      tr('tool_result.trigger_validation.file_path_denied', {
        path: 'data/memory/alarms.json',
      }),
    )
    expect(store.listRecords({ status: 'all' })).toEqual([])

    expect(() => validateTriggerSpecForCreate({ kind: 'file', paths: [] }, options)).toThrow(
      tr('tool_result.trigger_validation.file_paths_required'),
    )

    const blockedOptions = {
      workspaceRoot: root,
      blockedPaths: [path.join(root, 'host-state')],
    }
    expect(() =>
      validateTriggerSpecForCreate(
        { kind: 'file', paths: [path.join('host-state', 'secret.txt')] },
        blockedOptions,
      ),
    ).toThrow(
      tr('tool_result.trigger_validation.file_path_denied', {
        path: path.join('host-state', 'secret.txt'),
      }),
    )
  })

  it('releases every watcher on stop() and cancel() so the workspace is removable', async () => {
    const stopped = startFiles([
      {
        id: 'stop-me',
        trigger: { kind: 'file', paths: ['watched.txt'], events: ['create', 'modify'] },
      },
    ])
    writeFileSync(path.join(stopped.root, 'watched.txt'), 'hello')
    await delay(100)
    stopped.engine.stop()
    expect(() => removeWorkspace(stopped.root)).not.toThrow()

    const cancelled = startFiles([
      {
        id: 'cancel-me',
        trigger: { kind: 'file', paths: ['watched.txt'], events: ['create', 'modify'] },
      },
    ])
    writeFileSync(path.join(cancelled.root, 'watched.txt'), 'hello')
    await delay(100)
    cancelled.store.cancel('cancel-me')
    await delay(100)
    expect(() => removeWorkspace(cancelled.root)).not.toThrow()
    cancelled.engine.stop()
  })
})

describe('set_alarm M2 trigger kinds and localized validation', () => {
  const supportedKinds = [
    'time',
    'cron',
    'message',
    'no_reply',
    'idle',
    'lifecycle',
    'file',
  ] as const

  it.each(['en', 'zh-CN'] as const)('creates lifecycle and file triggers in %s', async (locale) => {
    const root = tempWorkspace()
    cleanups.push(() => removeWorkspace(root))
    const store = new TriggerStore(':memory:', { workspaceRoot: root })
    const [setAlarm] = createAlarmTools(store, { supportedKinds, workspaceRoot: root })

    await withLocale(locale, async () => {
      const lifecycle = await setAlarm!.execute(
        {
          message: 'when a task completes',
          trigger: {
            kind: 'lifecycle',
            event: 'task_status',
            target_statuses: ['completed'],
          },
          alarm_id: 'lifecycle-1',
        },
        {},
      )
      expect(String(lifecycle)).toBe(
        tr('tool_result.alarm.set_trigger', {
          id: 'lifecycle-1',
          kind: 'lifecycle',
          condition: 'event=task_status statuses=completed',
        }),
      )
      expect(store.get('lifecycle-1')?.trigger.kind).toBe('lifecycle')

      const file = await setAlarm!.execute(
        {
          message: 'when the build artifact appears',
          trigger: {
            kind: 'file',
            paths: ['dist/out.txt'],
            events: ['create'],
            content_pattern: 'success',
          },
          alarm_id: 'file-1',
        },
        {},
      )
      expect(String(file)).toBe(
        tr('tool_result.alarm.set_trigger', {
          id: 'file-1',
          kind: 'file',
          condition: 'paths=dist/out.txt events=create pattern=success',
        }),
      )
      expect(store.get('file-1')?.trigger.kind).toBe('file')

      await expect(
        setAlarm!.execute(
          {
            message: 'escape',
            trigger: { kind: 'file', paths: [path.join('..', 'outside.txt')] },
          },
          {},
        ),
      ).rejects.toThrow(
        tr('tool_result.trigger_validation.file_path_outside_workspace', {
          path: path.join('..', 'outside.txt'),
        }),
      )

      await expect(
        setAlarm!.execute(
          {
            message: 'self trigger',
            trigger: { kind: 'file', paths: ['data/logs/app.log'] },
          },
          {},
        ),
      ).rejects.toThrow(
        tr('tool_result.trigger_validation.file_path_denied', {
          path: 'data/logs/app.log',
        }),
      )

      await expect(
        setAlarm!.execute(
          {
            message: 'blank target',
            trigger: {
              kind: 'lifecycle',
              event: 'task_status',
              target_id: '   ',
            },
          },
          {},
        ),
      ).rejects.toThrow(tr('tool_result.trigger_validation.lifecycle_target_id_empty'))

      await expect(
        setAlarm!.execute(
          {
            message: 'unknown lifecycle event',
            trigger: { kind: 'lifecycle', event: 'not_an_event' },
          },
          {},
        ),
      ).rejects.toThrow(
        tr('tool_result.trigger_validation.lifecycle_event_invalid', {
          event: 'not_an_event',
          events: 'startup, task_status, bubble_terminal, code_job_done',
        }),
      )
    })
  })
})

describe('Admin API M2 trigger kinds (POST /api/admin/alarms)', () => {
  async function bootAdmin(): Promise<{
    harness: Awaited<ReturnType<typeof createHarness>>
    app: ReturnType<typeof mountApp>
    alarms: TriggerStore
    close: () => Promise<void>
  }> {
    const harness = await createHarness({ adminToken: 'adm-tok' })
    const alarms = new TriggerStore(':memory:', { workspaceRoot: harness.tmp })
    const app = mountApp(harness, { alarms, workspaceRoot: harness.tmp })
    return {
      harness,
      app,
      alarms,
      close: async () => {
        await harness.close()
      },
    }
  }

  const post = (app: ReturnType<typeof mountApp>, body: unknown) =>
    app.request('/api/admin/alarms', {
      method: 'POST',
      headers: ADMIN,
      body: JSON.stringify(body),
    })

  it.each(['en', 'zh-CN'] as const)('creates lifecycle and file triggers in %s', async (locale) => {
    const { app, close } = await bootAdmin()
    try {
      await withLocale(locale, async () => {
        const lifecycle = await post(app, {
          message: 'watch the task board',
          trigger: { kind: 'lifecycle', event: 'task_status', target_statuses: ['completed'] },
          alarm_id: 'admin-lifecycle',
        })
        expect(lifecycle.status).toBe(200)
        const lifecycleBody = (await lifecycle.json()) as {
          alarm: { trigger: { kind: string } }
        }
        expect(lifecycleBody.alarm.trigger.kind).toBe('lifecycle')

        const file = await post(app, {
          message: 'watch the artifact',
          trigger: { kind: 'file', paths: ['dist/out.txt'], events: ['create'] },
          alarm_id: 'admin-file',
        })
        expect(file.status).toBe(200)
        const fileBody = (await file.json()) as { alarm: { trigger: { kind: string } } }
        expect(fileBody.alarm.trigger.kind).toBe('file')
      })
    } finally {
      await close()
    }
  })

  it.each(['en', 'zh-CN'] as const)('returns localized 422 errors in %s', async (locale) => {
    const { app, close } = await bootAdmin()
    try {
      await withLocale(locale, async () => {
        const outside = await post(app, {
          message: 'escape',
          trigger: { kind: 'file', paths: [path.join('..', 'outside.txt')] },
        })
        expect(outside.status).toBe(422)
        expect(((await outside.json()) as { detail: string }).detail).toBe(
          tr('tool_result.trigger_validation.file_path_outside_workspace', {
            path: path.join('..', 'outside.txt'),
          }),
        )

        const denied = await post(app, {
          message: 'self trigger',
          trigger: { kind: 'file', paths: ['data/memory/alarms.json'] },
        })
        expect(denied.status).toBe(422)
        expect(((await denied.json()) as { detail: string }).detail).toBe(
          tr('tool_result.trigger_validation.file_path_denied', {
            path: 'data/memory/alarms.json',
          }),
        )

        const blankStatus = await post(app, {
          message: 'blank status',
          trigger: {
            kind: 'lifecycle',
            event: 'task_status',
            target_statuses: ['   '],
          },
        })
        expect(blankStatus.status).toBe(422)
        expect(((await blankStatus.json()) as { detail: string }).detail).toBe(
          tr('tool_result.trigger_validation.lifecycle_target_statuses_empty'),
        )

        const badEvent = await post(app, {
          message: 'bad event',
          trigger: { kind: 'lifecycle', event: 'not_an_event' },
        })
        expect(badEvent.status).toBe(422)
        expect(((await badEvent.json()) as { detail: string }).detail).toBe(
          tr('tool_result.trigger_validation.lifecycle_event_invalid', {
            event: 'not_an_event',
            events: 'startup, task_status, bubble_terminal, code_job_done',
          }),
        )
      })
    } finally {
      await close()
    }
  })
})
