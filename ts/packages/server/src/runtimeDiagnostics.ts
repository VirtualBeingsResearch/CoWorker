import type { ChannelProgressCoordinator, ChannelRegistry } from '@coworker/channels'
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
      waiting_at: ch.running
        ? `active (${JSON.stringify(ch.details ?? {})})`
        : 'stopped',
      ...(ch.details ? { details: ch.details } : {}),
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
