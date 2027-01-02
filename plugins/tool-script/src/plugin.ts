import { createRequire } from 'node:module'
import { TOOL_SERVICE, type ScopedToolFactory, type Tool } from '@coworker/core'
import { I18N_SERVICE } from '@coworker/i18n'
import { PLUGIN_API_VERSION, type CoworkerPlugin } from '@coworker/plugin-sdk'
import { WEB_UI_EXTENSION_POINT } from '@coworker/server-contracts'
import {
  TOOL_SCRIPT_DEFAULT_CONFIG,
  TOOL_SCRIPT_CONFIG_LIMITS,
  toolScriptConfigSchema,
  type ToolScriptConfig,
} from './config.js'
import { TOOL_SCRIPT_I18N_NAMESPACE, TOOL_SCRIPT_RUNTIME_LOCALES } from './i18n.js'
import {
  buildToolScriptDefinition,
  createToolScriptTool,
  describeToolScriptRuntimeState,
} from './toolScriptTools.js'

export const TOOL_SCRIPT_PLUGIN_ID = 'builtin:tool-script'

const require = createRequire(import.meta.url)

const UI_LOCALES = {
  'zh-CN': require('../locales/zh-CN.json') as Record<string, string>,
  en: require('../locales/en.json') as Record<string, string>,
}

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
        return buildToolScriptDefinition()
      },
      prefixHooks: {
        describeRuntimeState: () => describeToolScriptRuntimeState(getConfig()),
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
      optionalRequires: [I18N_SERVICE.id],
    },
    configSchema: toolScriptConfigSchema,
    apply(ctx) {
      ctx.i18n?.register(TOOL_SCRIPT_I18N_NAMESPACE, TOOL_SCRIPT_RUNTIME_LOCALES)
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
          locales: UI_LOCALES,
        },
        { key: 'settings' },
      )
    },
  }
}
