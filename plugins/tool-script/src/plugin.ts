import { createRequire } from 'node:module'
import { TOOL_SERVICE, type ScopedToolFactory, type Tool } from '@coworker/core'
import { PLUGIN_API_VERSION, type CoworkerPlugin } from '@coworker/plugin-sdk'
import { WEB_UI_EXTENSION_POINT } from '@coworker/server-contracts'
import {
  TOOL_SCRIPT_DEFAULT_CONFIG,
  TOOL_SCRIPT_CONFIG_LIMITS,
  toolScriptConfigSchema,
  type ToolScriptConfig,
} from './config.js'
import { createToolScriptTool } from './toolScriptTools.js'

export const TOOL_SCRIPT_PLUGIN_ID = 'builtin:tool-script'

const require = createRequire(import.meta.url)

function toolScriptPluginVersion(): string {
  const pkg = require('../package.json') as { version?: unknown }
  return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0'
}

/** One script tool and cancellation domain per main, sprite, or bubble scope. */
export function createToolScriptScopeFactory(
  getConfig: () => ToolScriptConfig = () => TOOL_SCRIPT_DEFAULT_CONFIG,
): ScopedToolFactory {
  return (scope) => {
    const tools = scope.tools
    if (!tools || !scope.workspaceRoot) {
      throw new Error('Script tools require scoped invocation and a workspace root')
    }
    const workspaceRoot = scope.workspaceRoot
    const controller = new AbortController()
    const signal = scope.signal
      ? AbortSignal.any([scope.signal, controller.signal])
      : controller.signal
    const pending = new Set<ReturnType<Tool['execute']>>()
    const createScript = () =>
      createToolScriptTool({
        getTools: () => tools,
        cwd: workspaceRoot,
        pythonCwd: scope.pythonCwd ?? workspaceRoot,
        ...getConfig(),
      })
    const tool: Tool = {
      get definition() {
        return createScript().definition
      },
      execute(args, context) {
        const execution = createScript().execute(args, {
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
export function createToolScriptPlugin(): CoworkerPlugin<ToolScriptConfig> {
  return {
    manifest: {
      id: TOOL_SCRIPT_PLUGIN_ID,
      version: toolScriptPluginVersion(),
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      target: 'node',
      displayName: 'Tool Script',
      description:
        'JavaScript and Python tool orchestration bound to each main, sprite, and bubble scope',
      category: 'tools',
      localizedDisplayName: { 'zh-CN': '工具脚本', en: 'Tool Script' },
      localizedDescription: {
        'zh-CN':
          '提供 tool_script 工具，让模型在 JS/Python 脚本中编排当前作用域内可调用的工具并选择性转交原生内容块。',
        en: 'JavaScript and Python tool orchestration bound to each main, sprite, and bubble scope.',
      },
      docsUrl:
        'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/plugins/tool-script/README.md',
      requires: [TOOL_SERVICE.id],
      defaultEnabled: true,
    },
    configSchema: toolScriptConfigSchema,
    apply(ctx) {
      const tools = ctx.services.require(TOOL_SERVICE)
      if (!tools.registerScopedFactory)
        throw new Error('Script tools require scoped factory support')
      let config = ctx.config.get()
      ctx.config.onUpdate((next) => {
        config = next
      })
      tools.registerScopedFactory(createToolScriptScopeFactory(() => config))
      ctx.extensionPoints.contribute(
        WEB_UI_EXTENSION_POINT,
        {
          id: 'settings',
          surface: 'admin',
          declarativeConfig: {
            binding: { mode: 'plugin_config', pluginId: TOOL_SCRIPT_PLUGIN_ID },
            settingsGroup: 'tools',
            navId: 'tool-script',
            titleKey: 'title',
            descriptionKey: 'description',
            order: 25,
            cards: [
              {
                id: 'limits',
                titleKey: 'limits.title',
                descriptionKey: 'limits.description',
                fields: (
                  Object.keys(TOOL_SCRIPT_DEFAULT_CONFIG) as Array<keyof ToolScriptConfig>
                ).map((key) => ({
                  key,
                  type: 'integer' as const,
                  labelKey: `${key}.label`,
                  hintKey: `${key}.hint`,
                  defaultValue: TOOL_SCRIPT_DEFAULT_CONFIG[key],
                  min: TOOL_SCRIPT_CONFIG_LIMITS[key][0],
                  max: TOOL_SCRIPT_CONFIG_LIMITS[key][1],
                  step: 1,
                  hotReload: true,
                })),
              },
            ],
          },
          locales: {
            'zh-CN': {
              title: '工具脚本',
              description: '配置 JS 与 Python 工具编排的资源预算。',
              'limits.title': '执行预算',
              'limits.description': '保存后对下一次脚本调用生效，正在执行的脚本沿用启动时配置。',
              'maxCalls.label': '每次脚本的工具调用上限',
              'maxCalls.hint': '默认 200 次，设为 0 取消次数上限。读写调用使用同一预算。',
              'maxContentBlocks.label': '结构化内容块上限',
              'maxContentBlocks.hint':
                '每次脚本通过 tools.emit 显式转交的内容块数，默认 8，0 表示禁用转交。',
              'maxContentBytes.label': '结构化内容字节上限',
              'maxContentBytes.hint':
                '显式转交内容块的 UTF-8 JSON 总字节数，默认 8388608（8 MiB），0 表示禁用转交。',
              'maxConcurrency.label': '并发调用上限',
              'maxConcurrency.hint': '同时执行的子工具调用数，默认 6。',
              'defaultTimeoutSeconds.label': '默认超时（秒）',
              'defaultTimeoutSeconds.hint': '主线、精灵和气泡均默认 60 秒，不能超过最大超时。',
              'maxTimeoutSeconds.label': '最大超时（秒）',
              'maxTimeoutSeconds.hint': '脚本可请求的最长执行时间，默认 300 秒。',
              'maxRefusedCalls.label': '拒绝调用上限',
              'maxRefusedCalls.hint': '达到此数量的无效或被拒绝调用后停止脚本，默认 100。',
            },
            en: {
              title: 'Tool Script',
              description: 'Configure resource budgets for JS and Python tool orchestration.',
              'limits.title': 'Execution Budgets',
              'limits.description':
                'Saved values apply to the next script invocation. Active scripts keep their initial configuration.',
              'maxCalls.label': 'Tool calls per script',
              'maxCalls.hint':
                'Defaults to 200. Set 0 for unlimited calls. Reads and writes share this budget.',
              'maxContentBlocks.label': 'Structured content blocks',
              'maxContentBlocks.hint':
                'Maximum native blocks explicitly forwarded with tools.emit per script. Defaults to 8. Set 0 to disable forwarding.',
              'maxContentBytes.label': 'Structured content bytes',
              'maxContentBytes.hint':
                'Maximum total UTF-8 JSON bytes of explicitly forwarded blocks. Defaults to 8388608 (8 MiB). Set 0 to disable forwarding.',
              'maxConcurrency.label': 'Concurrent calls',
              'maxConcurrency.hint':
                'Maximum child tool calls executing concurrently. Defaults to 6.',
              'defaultTimeoutSeconds.label': 'Default timeout (seconds)',
              'defaultTimeoutSeconds.hint':
                'Defaults to 60 seconds for main, sprite, and bubble scopes. Must not exceed the maximum timeout.',
              'maxTimeoutSeconds.label': 'Maximum timeout (seconds)',
              'maxTimeoutSeconds.hint':
                'Maximum runtime a script may request. Defaults to 300 seconds.',
              'maxRefusedCalls.label': 'Refused calls per script',
              'maxRefusedCalls.hint':
                'Stop after this many invalid or refused calls. Defaults to 100.',
            },
          },
        },
        { key: 'settings' },
      )
    },
  }
}
