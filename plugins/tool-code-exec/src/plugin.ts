import {
  TOOL_SERVICE,
  coworkerVersion,
  type ScopedToolBundle,
  type ScopedToolFactory,
  type ToolScopeContext,
} from '@coworker/core'
import { PLUGIN_API_VERSION, type CoworkerPlugin } from '@coworker/plugin-sdk'
import { CodeJobRunner, createCodeTools } from './codeTools.js'

export const TOOL_CODE_EXEC_PLUGIN_ID = 'builtin:tool-code-exec'

export interface ToolCodeExecPluginOptions {
  /** Overrides the manifest version; defaults to the workspace version. */
  readonly version?: string
}

/**
 * Builds one scope's code-execution bundle: a job runner of its own plus the
 * `execute_code` / `get_code_result` / `kill_code_job` tools.
 *
 * A bubble has no inbox, so its tools accept `block=true` and wait for the
 * job instead of announcing a late completion. Main-line and sprite scopes
 * report through the scope's inbox. Either side ending — the business scope
 * closing or the plugin unloading — kills the runner's jobs exactly once via
 * the scope binding's idempotent dispose.
 */
function createScopeBundle(scope: ToolScopeContext): ScopedToolBundle {
  const runner = new CodeJobRunner({
    hardTimeoutMs: scope.codeHardTimeoutMs,
    pythonCwd: scope.pythonCwd ?? scope.workspaceRoot,
  })
  const publish = scope.codeJobDone
  if (publish) {
    runner.onJobFinished((snapshot) => publish(snapshot))
  }
  return {
    tools: createCodeTools(runner, scope.workspaceRoot, {
      ...(scope.kind === 'bubble' ? { allowBlock: true } : { inbox: scope.inbox ?? null }),
    }),
    dispose: () => {
      runner.killAll()
    },
  }
}

/**
 * The scoped factory the plugin registers: one job runner plus its tools per
 * `main` / `sprite` / `bubble` scope. Exported so tests and embedders can
 * attach the very same bundle builder through their own ToolScopeRegistry.
 */
export function createCodeExecScopeFactory(): ScopedToolFactory {
  return createScopeBundle
}

/**
 * Built-in code-execution tool plugin (`builtin:tool-code-exec`). Registers a
 * `main` / `sprite` / `bubble` scoped factory so every domain gets jobs bound
 * to its own workspace, timeout, and lifecycle; disabling the plugin stops
 * every running job of every domain.
 */
export function createToolCodeExecPlugin(options: ToolCodeExecPluginOptions = {}): CoworkerPlugin {
  return {
    manifest: {
      id: TOOL_CODE_EXEC_PLUGIN_ID,
      version: options.version ?? coworkerVersion(),
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      displayName: 'Code Execution Tools',
      description:
        'execute_code / get_code_result / kill_code_job with a job runner bound to each main, sprite, and bubble scope',
      requires: [TOOL_SERVICE.id],
      defaultEnabled: true,
    },
    apply(ctx) {
      const tools = ctx.services.require(TOOL_SERVICE)
      if (!tools.registerScopedFactory) {
        throw new Error('Tool service has no scoped factory support; pass a ToolScopeRegistry')
      }
      tools.registerScopedFactory(createScopeBundle)
    },
  }
}
