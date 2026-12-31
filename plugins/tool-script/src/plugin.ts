import { TOOL_SERVICE, coworkerVersion, type ScopedToolFactory, type Tool } from '@coworker/core'
import { PLUGIN_API_VERSION, type CoworkerPlugin } from '@coworker/plugin-sdk'
import { createToolScriptTool } from './toolScriptTools.js'

export const TOOL_SCRIPT_PLUGIN_ID = 'builtin:tool-script'

/** One script tool and cancellation domain per main, sprite, or bubble scope. */
export function createToolScriptScopeFactory(): ScopedToolFactory {
  return (scope) => {
    const tools = scope.tools
    if (!tools || !scope.workspaceRoot) {
      throw new Error('Script tools require scoped invocation and a workspace root')
    }
    const controller = new AbortController()
    const signal = scope.signal
      ? AbortSignal.any([scope.signal, controller.signal])
      : controller.signal
    const pending = new Set<ReturnType<Tool['execute']>>()
    const script = createToolScriptTool({
      getTools: () => tools,
      cwd: scope.workspaceRoot,
      pythonCwd: scope.pythonCwd ?? scope.workspaceRoot,
      defaultTimeoutSeconds: scope.kind === 'bubble' ? 60 : 30,
      maxTimeoutSeconds: scope.kind === 'bubble' ? 300 : 60,
    })
    const tool: Tool = {
      ...script,
      execute(args, context) {
        const execution = script.execute(args, {
          ...context,
          signal: context.signal ? AbortSignal.any([signal, context.signal]) : signal,
        })
        pending.add(execution)
        void execution.finally(() => pending.delete(execution)).catch(() => undefined)
        return execution
      },
    }
    return {
      tools: [tool],
      async dispose() {
        controller.abort()
        await Promise.allSettled([...pending])
      },
    }
  }
}

/** Optional, default-enabled programmatic tool orchestration capability. */
export function createToolScriptPlugin(): CoworkerPlugin {
  return {
    manifest: {
      id: TOOL_SCRIPT_PLUGIN_ID,
      version: coworkerVersion(),
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      target: 'node',
      displayName: 'Tool Script',
      description:
        'JavaScript and Python tool orchestration bound to each main, sprite, and bubble scope',
      requires: [TOOL_SERVICE.id],
      defaultEnabled: true,
    },
    apply(ctx) {
      const tools = ctx.services.require(TOOL_SERVICE)
      if (!tools.registerScopedFactory)
        throw new Error('Script tools require scoped factory support')
      tools.registerScopedFactory(createToolScriptScopeFactory())
    },
  }
}
