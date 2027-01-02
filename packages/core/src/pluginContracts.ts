import {
  PLUGIN_API_VERSION,
  defineExtensionPoint,
  defineServiceToken,
  type CoworkerPlugin,
  type Dispose,
  type PluginHostContext,
} from '@coworker/plugin-sdk'
import type { AttentionControl } from './attention/control.js'
import type { MailboxMessage, MailboxStore } from './attention/mailbox.js'
import type { AttentionRouter } from './attention/router.js'
import { coworkerVersion } from './runtime/version.js'
import type {
  ScopedToolFactory,
  Tool,
  ToolRegistrationMetadata,
  ToolRegistry,
  ToolScopeRegistry,
} from './tools/registry.js'

export type PromptInstructionDeltaKind = 'added' | 'removed' | 're_enabled' | 'updated'

export interface PromptInstructionDelta {
  readonly kind: PromptInstructionDeltaKind
  readonly pluginId: string
  readonly key: string
  readonly id: string
  readonly label: string
  readonly nextText: string
  readonly frozenText: string | null
  readonly alreadyDelivered: boolean
}

/**
 * Declarative contribution to the `[CHANNELS]` capability instructions block
 * assembled by `SystemPromptBuilder` for the main line and sprites.
 *
 * Contributions require a non-empty stable `key` (passed via `contribute()`
 * options) and are sorted deterministically by `options.priority` (descending,
 * default 0), then `pluginId`, then `key` (ascending code-point order) so
 * prompt-cache prefixes stay stable.
 */
export interface PromptInstructionContribution {
  /** Stable identifier used for diagnostics and validation. */
  readonly id: string
  /** Optional human-readable label (or localized thunk) used in capability delta notices. */
  readonly label?: string | (() => string)
  /**
   * Produces one or more instruction blocks (or `null`/`undefined`/empty string
   * to omit). Invoked inside the active prompt locale.
   */
  resolve(): string | readonly string[] | null | undefined
  /**
   * Optional hook allowing a plugin to customize the tail notice emitted when
   * this instruction changes mid-epoch. Returning `null` or `undefined` falls
   * back to the standard Core delta notice template.
   */
  formatDeltaNotice?(delta: PromptInstructionDelta): string | null | undefined
}

export interface ToolService {
  register(tools: readonly Tool[]): Dispose
  registerScopedFactory?(factory: ScopedToolFactory): Dispose
}

export interface AttentionService {
  readonly router: AttentionRouter
  readonly mailbox: MailboxStore
  readonly control: AttentionControl
  ownerExists(owner: string): boolean
  /**
   * Subscribes to completed `read_unread` operations so channel integrations
   * can sync read receipts; the returned disposer unsubscribes.
   */
  onRead(
    listener: (
      ownerId: string,
      channel: string,
      messages: readonly MailboxMessage[],
    ) => Promise<void> | void,
  ): Dispose
}

export const PROMPT_INSTRUCTIONS_EXTENSION_POINT =
  defineExtensionPoint<PromptInstructionContribution>('core:prompt.instructions')

export const TOOL_SERVICE = defineServiceToken<ToolService>('core:tools')
export const ATTENTION_SERVICE = defineServiceToken<AttentionService>('core:attention')

export const CORE_TOOLS_SHORTCUT = 'tools' as const
export const CORE_ATTENTION_SHORTCUT = 'attention' as const

declare module '@coworker/plugin-sdk' {
  interface BusinessContextExtensions {
    readonly tools?: ToolService
    readonly attention?: AttentionService
  }
}

export const CORE_PROVIDER_PLUGIN_ID = 'builtin:core-provider'

export interface CoreServicesProviderDeps {
  readonly toolRegistry?: ToolRegistry
  readonly toolScopes?: ToolScopeRegistry
  readonly tools?: ToolService
  readonly attention?: AttentionService
}

export interface CoreProviderOptions extends CoreServicesProviderDeps {
  readonly version?: string
}

interface CallerAwareToolService extends ToolService {
  registerForCaller?(items: readonly Tool[], meta: ToolRegistrationMetadata): Dispose
  registerScopedFactoryForCaller?(
    factory: ScopedToolFactory,
    meta: ToolRegistrationMetadata,
  ): Dispose
}

function resolveToolService(deps: CoreServicesProviderDeps): CallerAwareToolService | undefined {
  if (deps.tools) return deps.tools
  if (!deps.toolRegistry && !deps.toolScopes) return undefined
  const registry = deps.toolRegistry
  const scopes = deps.toolScopes
  const registerImpl = (items: readonly Tool[], meta?: ToolRegistrationMetadata): Dispose => {
    if (!registry) {
      throw new Error('Core toolRegistry is not configured for flat tool registration')
    }
    const names = items.map((tool) => tool.definition.name)
    registry.registerMany(items, meta)
    return () => {
      registry.unregister(names)
    }
  }
  return {
    register: (items) => registerImpl(items),
    registerForCaller: (items, meta) => registerImpl(items, meta),
    ...(scopes
      ? {
          registerScopedFactory: (factory: ScopedToolFactory) => scopes.registerFactory(factory),
          registerScopedFactoryForCaller: (
            factory: ScopedToolFactory,
            meta: ToolRegistrationMetadata,
          ) => scopes.registerFactory(factory, meta),
        }
      : {}),
  }
}

function callerToolMetadata(callerCtx: PluginHostContext): ToolRegistrationMetadata {
  const trustTier =
    callerCtx.trustTier ?? (callerCtx.pluginId.startsWith('builtin:') ? 'builtin' : 'local')
  return {
    tier: trustTier === 'builtin' ? 1 : 2,
    ownerId: callerCtx.pluginId,
  }
}

/**
 * Registers Core-owned extension points (`core:prompt.instructions` with
 * required stable key) and caller-bound Core services (`core:tools`,
 * `core:attention`) so registrations happen inside `callerCtx.effect()` and
 * are automatically revoked with the calling plugin.
 */
export function provideCoreServices(
  ctx: PluginHostContext,
  deps: CoreServicesProviderDeps,
): string[] {
  const provided: string[] = []
  ctx.extensionPoints.define(PROMPT_INSTRUCTIONS_EXTENSION_POINT, {
    requireKey: true,
    validate: (item) =>
      Boolean(
        item &&
        typeof item.id === 'string' &&
        item.id.trim().length > 0 &&
        typeof item.resolve === 'function' &&
        (item.label === undefined ||
          typeof item.label === 'string' ||
          typeof item.label === 'function') &&
        (item.formatDeltaNotice === undefined || typeof item.formatDeltaNotice === 'function'),
      ),
  })
  const tools = resolveToolService(deps)
  if (tools) {
    ctx.services.provideBound(
      TOOL_SERVICE,
      (callerCtx) => {
        const meta = callerToolMetadata(callerCtx)
        return {
          register: (items) =>
            callerCtx.effect(
              () =>
                tools.registerForCaller
                  ? tools.registerForCaller(items, meta)
                  : tools.register(items),
              `tools:${items.map((t) => t.definition.name).join(',')}`,
            ),
          ...(tools.registerScopedFactory
            ? {
                registerScopedFactory: (factory: ScopedToolFactory) =>
                  callerCtx.effect(
                    () =>
                      tools.registerScopedFactoryForCaller
                        ? tools.registerScopedFactoryForCaller(factory, meta)
                        : tools.registerScopedFactory!(factory),
                    `tools:scoped-factory`,
                  ),
              }
            : {}),
        }
      },
      { shortcut: CORE_TOOLS_SHORTCUT },
    )
    provided.push(TOOL_SERVICE.id)
  }
  if (deps.attention) {
    const attention = deps.attention
    // Caller-bound: a plugin subscribing through `onRead` gets its read-receipt
    // listener auto-revoked when the calling plugin stops, instead of leaking
    // a raw subscription it must remember to dispose itself.
    ctx.services.provideBound(
      ATTENTION_SERVICE,
      (callerCtx) => ({
        ...attention,
        onRead: (listener: Parameters<AttentionService['onRead']>[0]) =>
          callerCtx.effect(() => attention.onRead(listener), 'attention:onRead'),
      }),
      { shortcut: CORE_ATTENTION_SHORTCUT },
    )
    provided.push(ATTENTION_SERVICE.id)
  }
  return provided
}

/**
 * Core-owned built-in provider plugin exposing `core:prompt.instructions` and
 * caller-bound Core domain services.
 */
export function createCoreProvider(options: CoreProviderOptions = {}): CoworkerPlugin {
  const providesServices: string[] = []
  if (options.tools || options.toolRegistry || options.toolScopes) {
    providesServices.push(TOOL_SERVICE.id)
  }
  if (options.attention) providesServices.push(ATTENTION_SERVICE.id)

  return {
    manifest: {
      id: CORE_PROVIDER_PLUGIN_ID,
      version: options.version ?? coworkerVersion(),
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      target: 'node',
      displayName: 'CoWorker Core Services',
      description: 'Provides Core tool, attention, and prompt contracts',
      category: 'core',
      localizedDisplayName: { 'zh-CN': 'CoWorker 核心服务', en: 'CoWorker Core Services' },
      localizedDescription: {
        'zh-CN': '提供 Core 工具、注意力与提示词契约。',
        en: 'Provides Core tool, attention, and prompt contracts.',
      },
      docsUrl:
        'https://github.com/VirtualBeingsResearch/CoWorker/blob/main/docs/development/plugins.md',
      providesServices,
      definesExtensionPoints: [PROMPT_INSTRUCTIONS_EXTENSION_POINT.id],
      defaultEnabled: true,
      critical: true,
    },
    apply(ctx) {
      provideCoreServices(ctx, options)
    },
  }
}

export function registerTools(ctx: PluginHostContext, tools: readonly Tool[]): Dispose {
  return ctx.services.require(TOOL_SERVICE).register(tools)
}
