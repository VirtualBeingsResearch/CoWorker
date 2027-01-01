import { createRequire } from 'node:module'
import {
  TOOL_SERVICE,
  type ScopedToolBundle,
  type ScopedToolFactory,
  type ToolScopeContext,
} from '@coworker/core'
import { PLUGIN_API_VERSION, type CoworkerPlugin } from '@coworker/plugin-sdk'
import { WEB_UI_EXTENSION_POINT } from '@coworker/server-contracts'
import { CodeJobRunner, createCodeTools } from './codeTools.js'

export const TOOL_CODE_EXEC_PLUGIN_ID = 'builtin:tool-code-exec'

const require = createRequire(import.meta.url)

function toolCodeExecPluginVersion(): string {
  const pkg = require('../package.json') as { version?: unknown }
  return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0'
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
    dispose: () => runner.dispose(),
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
      defaultEnabled: true,
    },
    apply(ctx) {
      const tools = ctx.services.require(TOOL_SERVICE)
      if (!tools.registerScopedFactory) {
        throw new Error('Tool service has no scoped factory support; pass a ToolScopeRegistry')
      }
      tools.registerScopedFactory(createScopeBundle)
      ctx.extensionPoints.contribute(
        WEB_UI_EXTENSION_POINT,
        {
          id: 'settings',
          surface: 'admin',
          declarativeConfig: {
            binding: { mode: 'legacy_group', group: 'agent', keys: ['code_hard_timeout'] },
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
                    key: 'code_hard_timeout',
                    type: 'integer',
                    defaultValue: 300,
                    labelKey: 'field.code_hard_timeout.label',
                    hintKey: 'field.code_hard_timeout.hint',
                    hotReload: false,
                    min: 1,
                    step: 1,
                  },
                ],
              },
            ],
          },
          locales: {
            'zh-CN': {
              title: '代码执行',
              description: '控制 execute_code、get_code_result 与 kill_code_job 的运行约束。',
              'card.execution.title': '执行限制',
              'card.execution.description': '为各作用域的后台代码作业设置硬超时上限。',
              'field.code_hard_timeout.label': '代码执行硬超时（秒）',
              'field.code_hard_timeout.hint':
                '单个代码作业最长允许运行秒数；修改后需要安全重启生效。',
            },
            en: {
              title: 'Code Execution',
              description:
                'Controls runtime limits for execute_code, get_code_result, and kill_code_job.',
              'card.execution.title': 'Execution Limits',
              'card.execution.description':
                'Configures the hard timeout ceiling for background code jobs in every scope.',
              'field.code_hard_timeout.label': 'Code execution hard timeout (seconds)',
              'field.code_hard_timeout.hint':
                'Maximum runtime allowed for a single code job; requires a safe restart to apply.',
            },
          },
        },
        { key: 'settings' },
      )
    },
  }
}
