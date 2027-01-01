import type { InteractionLogger } from '../context/interactionLog.js'
import type { UsageStatsStore } from '../runtime/usageStats.js'
import type { ToolInvocationObserver } from './registry.js'

/** Keeps nested tool accounting bound to its owning runtime and usage scope. */
export function createToolInvocationObserver(options: {
  interactionLog?: InteractionLogger | null
  usageStats?: UsageStatsStore | null
  scope: string
}): ToolInvocationObserver {
  return {
    onCall: (id, name, args, activityKind) =>
      options.interactionLog?.logToolCall(id, name, args, activityKind),
    onResult(id, name, args, result) {
      options.interactionLog?.logToolResult(id, name, result.content, result.is_error)
      options.usageStats?.recordToolCall({
        toolName: name,
        isError: result.is_error,
        scope: options.scope,
      })
      if (name === 'get_skill') {
        const skillName = String(args['name'] ?? args['skill_name'] ?? '').trim()
        if (skillName)
          options.usageStats?.recordSkillLoad({
            skillName,
            mode: 'explicit',
            isError: result.is_error,
            scope: options.scope,
          })
      }
    },
  }
}
