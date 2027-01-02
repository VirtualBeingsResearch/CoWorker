import type { ChannelProgressCoordinator, ChannelRegistry } from '@coworker/channels'
import type { RuntimeDiagnosticEntry } from '@coworker/server-contracts'
import type { AgentRuntime, BubbleManager } from '@coworker/core'

export interface DiagnosticTaskSnapshot extends Record<string, unknown> {
  name: string
  coro: string
  done: boolean
  cancelled: boolean
  current: boolean
  waiting_at: string
}

export function buildRuntimeDiagnostics(options: {
  runtime: AgentRuntime
  channels?: ChannelRegistry
  progressCoordinator?: ChannelProgressCoordinator
  bubbles?: BubbleManager
  currentRequestName?: string
}): { total: number; pending: number; tasks: DiagnosticTaskSnapshot[] } {
  const { runtime, channels, progressCoordinator, bubbles, currentRequestName } = options
  const tasks: DiagnosticTaskSnapshot[] = []

  const s = runtime.state
  tasks.push({
    name: 'agent-main-loop',
    coro: 'AgentRuntime.runLoop()',
    done: !runtime.isLoopRunning,
    cancelled: false,
    current: false,
    waiting_at: !runtime.isLoopRunning
      ? 'loop not started (HTTP request / test mode)'
      : s.paused
        ? 'AgentRuntime.pauseRest() [paused=true]'
        : s.is_sleeping
          ? s.passive_mode
            ? 'InboxWatcher.waitForMessage() [passive sleep]'
            : `InboxWatcher.waitForMessage(idle=${s.idle_sleep_seconds}s)`
          : `AgentRuntime.executeSingleCycle(cycle=${s.cycle_count})`,
    details: {
      is_running: s.is_running,
      is_sleeping: s.is_sleeping,
      paused: s.paused,
      passive_mode: s.passive_mode,
      cycle_count: s.cycle_count,
      provider: s.current_provider,
      model: s.current_model,
    },
  })

  if (progressCoordinator) {
    const cfg = progressCoordinator.getConfig()
    const live = progressCoordinator.livePlaceholders()
    tasks.push({
      name: 'channel-progress-maintenance',
      coro: 'ChannelProgressCoordinator.maintain()',
      done: !cfg.enabled,
      cancelled: false,
      current: false,
      waiting_at: cfg.enabled
        ? `interval(5000ms) · live_placeholders=${live.length}`
        : 'disabled (agent.channel_progress_enabled=false)',
      details: {
        enabled: cfg.enabled,
        reply_reminder_seconds: cfg.replyReminderSeconds,
        timeout_seconds: cfg.timeoutSeconds,
        live_placeholders: live.length,
      },
    })
  }

  for (const ch of channels?.listStatus() ?? []) {
    tasks.push({
      name: `channel-${ch.name}`,
      coro: `ChannelAdapter(${ch.name}).loop()`,
      done: !ch.running,
      cancelled: false,
      current: false,
      waiting_at: ch.running ? `active (${JSON.stringify(ch.details ?? {})})` : 'stopped',
      ...(ch.details ? { details: ch.details } : {}),
    })
  }

  for (const sb of bubbles?.store?.listAll() ?? []) {
    const running = sb.status === 'running'
    const taskName = sb.mode ? `subconscious-${sb.mode}-${sb.id}` : `bubble-${sb.id}`
    const coroName = sb.mode
      ? `SubconsciousMiniLoop(${sb.mode}).run()`
      : `BubbleMiniLoop(${sb.id}).run()`
    tasks.push({
      name: taskName,
      coro: coroName,
      done: !running,
      cancelled: sb.status === 'cancelled',
      current: false,
      waiting_at: running
        ? `running (${sb.cycles_used}/${sb.max_cycles}): ${sb.goal.slice(0, 80)}`
        : `${sb.status} (${sb.cycles_used}/${sb.max_cycles})${sb.error ? `: ${sb.error.slice(0, 60)}` : ''}`,
      details: {
        id: sb.id,
        mode: sb.mode || null,
        status: sb.status,
        cycles_used: sb.cycles_used,
        max_cycles: sb.max_cycles,
        provider: sb.provider,
        model: sb.model,
        participant_id: sb.participant_id || null,
      },
    })
  }

  for (const bubble of bubbles?.list() ?? []) {
    const running = bubble.status === 'running'
    tasks.push({
      name: `bubble-${bubble.id}`,
      coro: `BubbleManager.run(${bubble.id})`,
      done: !running,
      cancelled: bubble.status === 'cancelled',
      current: false,
      waiting_at: running
        ? `running: ${bubble.goal.slice(0, 80)}`
        : `${bubble.status}${bubble.error ? `: ${bubble.error.slice(0, 60)}` : ''}`,
    })
  }

  if (currentRequestName) {
    tasks.push({
      name: currentRequestName,
      coro: 'Hono.fetch(diagnostics)',
      done: false,
      cancelled: false,
      current: true,
      waiting_at: 'collecting runtime task snapshot',
    })
  }

  tasks.sort((a, b) => Number(a.done) - Number(b.done) || a.name.localeCompare(b.name))
  const pending = tasks.filter((t) => !t.done).length
  return { total: tasks.length, pending, tasks }
}

export const DEFAULT_DIAGNOSTIC_ENTRY_TIMEOUT_MS = 2_000

async function resolveDiagnosticEntryBounded(
  entry: RuntimeDiagnosticEntry,
  timeoutMs: number,
): Promise<
  | { readonly status: 'resolved'; readonly value: unknown }
  | { readonly status: 'timeout' }
  | { readonly status: 'error' }
> {
  if (timeoutMs <= 0 || !Number.isFinite(timeoutMs)) {
    try {
      return { status: 'resolved', value: await entry.resolve() }
    } catch {
      return { status: 'error' }
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const work = Promise.resolve()
      .then(() => entry.resolve())
      .then(
        (value) => ({ status: 'resolved' as const, value }),
        () => ({ status: 'error' as const }),
      )
    const timeout = new Promise<{ status: 'timeout' }>((resolve) => {
      timer = setTimeout(() => resolve({ status: 'timeout' }), timeoutMs)
      timer.unref?.()
    })
    return await Promise.race([work, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Merges `server:runtime.diagnostics` contributions into a diagnostics result.
 * Entries resolve concurrently under a per-entry timeout so one slow or
 * stalled plugin cannot block the diagnostics endpoint; each settled entry
 * appends one task-like snapshot after the core tasks and refreshes `total` /
 * `pending`.
 */
export async function mergeRuntimeDiagnosticContributions(
  result: { total: number; pending: number; tasks: DiagnosticTaskSnapshot[] },
  entries: ReadonlyArray<{ contribution: RuntimeDiagnosticEntry }>,
  options?: { readonly timeoutMs?: number },
): Promise<{ total: number; pending: number; tasks: DiagnosticTaskSnapshot[] }> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_DIAGNOSTIC_ENTRY_TIMEOUT_MS
  const settled = await Promise.all(
    entries.map(async ({ contribution: entry }) => ({
      entry,
      outcome: await resolveDiagnosticEntryBounded(entry, timeoutMs),
    })),
  )
  const before = result.tasks.length
  for (const { entry, outcome } of settled) {
    if (outcome.status === 'error') continue
    if (outcome.status === 'timeout') {
      result.tasks.push({
        name: entry.id,
        coro: `${entry.id}()`,
        done: true,
        cancelled: false,
        current: false,
        waiting_at: `${entry.category}:timeout`,
        details: { timed_out: true, timeout_ms: timeoutMs },
      })
      continue
    }
    const resolved = outcome.value
    if (resolved === null || resolved === undefined) continue
    const rec =
      typeof resolved === 'object' && !Array.isArray(resolved)
        ? (resolved as Record<string, unknown>)
        : null
    let done = false
    let waitingAt = entry.category
    if (rec) {
      if (typeof rec['done'] === 'boolean') {
        done = rec['done']
      } else if (typeof rec['phase'] === 'string') {
        const phase = rec['phase']
        done = phase !== 'running' && phase !== 'starting'
        waitingAt =
          phase === 'running' && typeof rec['url'] === 'string' && rec['url']
            ? `running (${rec['url']})`
            : `${entry.category}:${phase}`
      } else if (typeof rec['status'] === 'string') {
        const status = rec['status']
        done = status === 'disabled' || status === 'stopped'
        waitingAt = `${entry.category}:${status}`
      }
    }
    result.tasks.push({
      name: entry.id,
      coro: `${entry.id}()`,
      done,
      cancelled: false,
      current: false,
      waiting_at: waitingAt,
      details: resolved,
    })
  }
  result.total += result.tasks.length - before
  result.pending = result.tasks.filter((t) => !t.done).length
  return result
}
