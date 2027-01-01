import { createRequire } from 'node:module'
import {
  TOOL_SERVICE,
  type ScopedToolBundle,
  type ScopedToolFactory,
  type ToolScopeContext,
} from '@coworker/core'
import { I18N_SERVICE } from '@coworker/i18n'
import {
  PLUGIN_API_VERSION,
  type CoworkerPlugin,
  type PluginConfigSchema,
} from '@coworker/plugin-sdk'
import {
  RUNTIME_DIAGNOSTICS_EXTENSION_POINT,
  WEB_UI_EXTENSION_POINT,
} from '@coworker/server-contracts'
import { CodeJobRunner, createCodeTools } from './codeTools.js'
import { CODE_EXEC_RUNTIME_LOCALES, TOOL_CODE_EXEC_I18N_NAMESPACE } from './i18n.js'

export const TOOL_CODE_EXEC_PLUGIN_ID = 'builtin:tool-code-exec'

const require = createRequire(import.meta.url)

const UI_LOCALES = {
  'zh-CN': require('../locales/zh-CN.json') as Record<string, string>,
  en: require('../locales/en.json') as Record<string, string>,
}

function toolCodeExecPluginVersion(): string {
  const pkg = require('../package.json') as { version?: unknown }
  return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0'
}

export interface ToolCodeExecPluginConfig {
  readonly codeHardTimeout: number
}

const codeExecConfigSchema: PluginConfigSchema<ToolCodeExecPluginConfig> = {
  validate(raw: unknown) {
    if (raw === undefined || raw === null) {
      return { ok: true, value: { codeHardTimeout: 300 } }
    }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, reason: 'tool-code-exec plugin configuration must be an object' }
    }
    const rec = raw as Record<string, unknown>
    const codeHardTimeout = rec['codeHardTimeout'] ?? 300
    if (
      typeof codeHardTimeout !== 'number' ||
      !Number.isFinite(codeHardTimeout) ||
      codeHardTimeout < 1 ||
      codeHardTimeout > 86_400
    ) {
      return { ok: false, reason: 'codeHardTimeout must be a finite number between 1 and 86400' }
    }
    return { ok: true, value: { codeHardTimeout: Math.floor(codeHardTimeout) } }
  },
}

export interface ToolCodeExecPluginOptions {
  /** Overrides the manifest version; defaults to the plugin package version. */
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
function createScopeBundle(
  scope: ToolScopeContext,
  hardTimeoutMs: number | undefined = scope.codeHardTimeoutMs,
  runners?: Map<string, CodeJobRunner>,
): ScopedToolBundle {
  const runner = new CodeJobRunner({
    hardTimeoutMs,
    pythonCwd: scope.pythonCwd ?? scope.workspaceRoot,
  })
  const runnerKey = `${scope.kind}:${scope.scopeId}`
  runners?.set(runnerKey, runner)
  const publish = scope.codeJobDone
  if (publish) {
    runner.onJobFinished((snapshot) => publish(snapshot))
  }
  return {
    tools: createCodeTools(runner, scope.workspaceRoot, {
      ...(scope.kind === 'bubble' ? { allowBlock: true } : { inbox: scope.inbox ?? null }),
    }),
    dispose: () => {
      if (runners?.get(runnerKey) === runner) runners.delete(runnerKey)
      runner.dispose()
    },
  }
}

/**
 * The scoped factory the plugin registers: one job runner plus its tools per
 * `main` / `sprite` / `bubble` scope. Exported so tests and embedders can
 * attach the very same bundle builder through their own ToolScopeRegistry.
 */
export function createCodeExecScopeFactory(): ScopedToolFactory {
  return (scope) => createScopeBundle(scope)
}

/**
 * Built-in code-execution tool plugin (`builtin:tool-code-exec`). Registers a
 * `main` / `sprite` / `bubble` scoped factory so every domain gets jobs bound
 * to its own workspace, timeout, and lifecycle; disabling the plugin stops
 * every running job of every domain.
 */
export function createToolCodeExecPlugin(
  options: ToolCodeExecPluginOptions = {},
): CoworkerPlugin<ToolCodeExecPluginConfig> {
  return {
    manifest: {
      id: TOOL_CODE_EXEC_PLUGIN_ID,
      version: options.version ?? toolCodeExecPluginVersion(),
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      target: 'node',
      displayName: 'Code Execution Tools',
      description:
        'execute_code / get_code_result / kill_code_job with a job runner bound to each main, sprite, and bubble scope',
      category: 'tools',
      localizedDisplayName: { 'zh-CN': '代码执行工具', en: 'Code Execution Tools' },
      localizedDescription: {
        'zh-CN':
          '托管按作用域隔离的代码作业运行器，提供 execute_code、get_code_result 与 kill_code_job 工具。',
        en: 'execute_code / get_code_result / kill_code_job with a job runner bound to each main, sprite, and bubble scope.',
      },
      docsUrl:
        'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/tool-code-exec/README.md',
      requires: [TOOL_SERVICE.id],
      optionalRequires: [I18N_SERVICE.id],
      defaultEnabled: true,
    },
    configSchema: codeExecConfigSchema,
    apply(ctx) {
      ctx.i18n?.register(TOOL_CODE_EXEC_I18N_NAMESPACE, CODE_EXEC_RUNTIME_LOCALES)
      const tools = ctx.services.require(TOOL_SERVICE)
      if (!tools.registerScopedFactory) {
        throw new Error('Tool service has no scoped factory support; pass a ToolScopeRegistry')
      }
      const runners = new Map<string, CodeJobRunner>()
      const timeoutMsOf = (config: ToolCodeExecPluginConfig): number =>
        Math.max(500, Math.trunc(config.codeHardTimeout * 1000))
      let currentTimeoutMs = timeoutMsOf(ctx.config.get())
      ctx.config.onUpdate((next) => {
        currentTimeoutMs = timeoutMsOf(next)
        for (const runner of runners.values()) runner.setHardTimeoutMs(currentTimeoutMs)
      })
      tools.registerScopedFactory((scope) => createScopeBundle(scope, currentTimeoutMs, runners))
      ctx.extensionPoints.contribute(
        RUNTIME_DIAGNOSTICS_EXTENSION_POINT,
        {
          id: TOOL_CODE_EXEC_PLUGIN_ID,
          category: 'code-exec',
          resolve: () => {
            const scopes = [...runners.entries()].map(([scope, runner]) => ({
              scope,
              running_jobs: runner.runningJobCount(),
            }))
            return {
              done: true,
              scopes,
              running_jobs_total: scopes.reduce((sum, scope) => sum + scope.running_jobs, 0),
            }
          },
        },
        { key: TOOL_CODE_EXEC_PLUGIN_ID, priority: 0 },
      )
      ctx.extensionPoints.contribute(
        WEB_UI_EXTENSION_POINT,
        {
          id: 'settings',
          surface: 'admin',
          declarativeConfig: {
            binding: { mode: 'plugin_config', pluginId: TOOL_CODE_EXEC_PLUGIN_ID },
            settingsGroup: 'tools',
            navId: 'tool-code-exec',
            titleKey: 'title',
            descriptionKey: 'description',
            order: 20,
            cards: [
              {
                id: 'execution',
                titleKey: 'card.execution.title',
                descriptionKey: 'card.execution.description',
                fields: [
                  {
                    key: 'codeHardTimeout',
                    type: 'integer',
                    defaultValue: 300,
                    labelKey: 'field.code_hard_timeout.label',
                    hintKey: 'field.code_hard_timeout.hint',
                    hotReload: true,
                    min: 1,
                    step: 1,
                  },
                ],
              },
            ],
          },
          locales: UI_LOCALES,
        },
        { key: 'settings' },
      )
    },
  }
}
