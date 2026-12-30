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
import type { CommunicateDispatchRequest, ConnectionSummary } from './tools/communicateTools.js'
import type { ScopedToolFactory, Tool, ToolRegistry, ToolScopeRegistry } from './tools/registry.js'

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
  /**
   * Produces one or more instruction blocks (or `null`/`undefined`/empty string
   * to omit). Invoked inside the active prompt locale.
   */
  resolve(): string | readonly string[] | null | undefined
}

export interface ToolService {
  register(tools: readonly Tool[]): Dispose
  registerScopedFactory?(factory: ScopedToolFactory): Dispose
}

export interface CommunicateDestinationProvider {
  readonly id: string
  readonly priority?: number
  /** Channel name used for `channel_access` policy checks; defaults to `id`. */
  readonly channel?: string
  matches(participantId: string): boolean
  send(actor: string, request: CommunicateDispatchRequest): Promise<string>
  listConnections(actor: string): Promise<ConnectionSummary[]> | ConnectionSummary[]
}

export interface CommunicateService {
  registerDestination(provider: CommunicateDestinationProvider): Dispose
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
export const COMMUNICATE_SERVICE = defineServiceToken<CommunicateService>('core:communicate')
export const ATTENTION_SERVICE = defineServiceToken<AttentionService>('core:attention')

export const CORE_TOOLS_SHORTCUT = 'tools' as const
export const CORE_COMMUNICATE_SHORTCUT = 'communicate' as const
export const CORE_ATTENTION_SHORTCUT = 'attention' as const

declare module '@coworker/plugin-sdk' {
  interface BusinessContextExtensions {
    readonly tools?: ToolService
    readonly communicate?: CommunicateService
    readonly attention?: AttentionService
  }
}

export const CORE_PROVIDER_PLUGIN_ID = 'builtin:core-provider'

export interface CoreServicesProviderDeps {
  readonly toolRegistry?: ToolRegistry
  readonly toolScopes?: ToolScopeRegistry
  readonly tools?: ToolService
  readonly communicate?: CommunicateService
  readonly attention?: AttentionService
}

export interface CoreProviderOptions extends CoreServicesProviderDeps {
  readonly version?: string
}

function resolveToolService(deps: CoreServicesProviderDeps): ToolService | undefined {
  if (deps.tools) return deps.tools
  if (!deps.toolRegistry && !deps.toolScopes) return undefined
  const registry = deps.toolRegistry
  const scopes = deps.toolScopes
  return {
    register: (items) => {
      if (!registry) {
        throw new Error('Core toolRegistry is not configured for flat tool registration')
      }
      const names = items.map((tool) => tool.definition.name)
      registry.registerMany(items)
      return () => {
        registry.unregister(names)
      }
    },
    ...(scopes
      ? {
          registerScopedFactory: (factory: ScopedToolFactory) => scopes.registerFactory(factory),
        }
      : {}),
  }
}

/**
 * Registers Core-owned extension points (`core:prompt.instructions` with
 * required stable key) and caller-bound Core services (`core:tools`,
 * `core:communicate`, `core:attention`) so registrations happen inside
 * `callerCtx.effect()` and are automatically revoked with the calling plugin.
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
        typeof item.resolve === 'function',
      ),
  })
  const tools = resolveToolService(deps)
  if (tools) {
    ctx.services.provideBound(
      TOOL_SERVICE,
      (callerCtx) => ({
        register: (items) =>
          callerCtx.effect(
            () => tools.register(items),
            `tools:${items.map((t) => t.definition.name).join(',')}`,
          ),
        ...(tools.registerScopedFactory
          ? {
              registerScopedFactory: (factory: ScopedToolFactory) =>
                callerCtx.effect(
                  () => tools.registerScopedFactory!(factory),
                  `tools:scoped-factory`,
                ),
            }
          : {}),
      }),
      { shortcut: CORE_TOOLS_SHORTCUT },
    )
    provided.push(TOOL_SERVICE.id)
  }
  if (deps.communicate) {
    const communicate = deps.communicate
    ctx.services.provideBound(
      COMMUNICATE_SERVICE,
      (callerCtx) => ({
        registerDestination: (provider) =>
          callerCtx.effect(
            () => communicate.registerDestination(provider),
            `communicate:${provider.id}`,
          ),
      }),
      { shortcut: CORE_COMMUNICATE_SHORTCUT },
    )
    provided.push(COMMUNICATE_SERVICE.id)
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
  if (options.communicate) providesServices.push(COMMUNICATE_SERVICE.id)
  if (options.attention) providesServices.push(ATTENTION_SERVICE.id)

  return {
    manifest: {
      id: CORE_PROVIDER_PLUGIN_ID,
      version: options.version ?? coworkerVersion(),
      apiVersion: PLUGIN_API_VERSION,
      trustTier: 'builtin',
      displayName: 'CoWorker Core Services',
      description: 'Provides Core tool, communication destination, attention, and prompt contracts',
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

export function registerCommunicateDestination(
  ctx: PluginHostContext,
  provider: CommunicateDestinationProvider,
): Dispose {
  return ctx.services.require(COMMUNICATE_SERVICE).registerDestination(provider)
}
