import {
  defineExtensionPoint,
  defineServiceToken,
  type Dispose,
  type PluginHostContext,
} from '@coworker/plugin-sdk'
import type { AttentionControl } from './attention/control.js'
import type { MailboxStore } from './attention/mailbox.js'
import type { AttentionRouter } from './attention/router.js'
import type { CommunicateDispatchRequest, ConnectionSummary } from './tools/communicateTools.js'
import type { Tool } from './tools/registry.js'

/**
 * Declarative contribution to the `[CHANNELS]` capability instructions block
 * assembled by `SystemPromptBuilder` for the main line and sprites.
 *
 * Contributions require a non-empty stable `key` and are sorted
 * deterministically by `priority` (descending, default 0), then `pluginId`,
 * then `key` (ascending code-point order) so prompt-cache prefixes stay stable.
 */
export interface PromptInstructionContribution {
  /** Stable identifier used for deterministic tie-breaking and diagnostics. */
  readonly id: string
  /** Higher priority appears earlier in the assembled instructions block (default 0). */
  readonly priority?: number
  /**
   * Produces one or more instruction blocks (or `null`/`undefined`/empty string
   * to omit). Invoked inside the active prompt locale.
   */
  resolve(): string | readonly string[] | null | undefined
}

export interface ToolService {
  register(tools: readonly Tool[]): Dispose
}

export interface CommunicateDestinationProvider {
  readonly id: string
  readonly priority?: number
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
}

export const PROMPT_INSTRUCTIONS_EXTENSION_POINT =
  defineExtensionPoint<PromptInstructionContribution>('core:prompt.instructions')

export const TOOL_SERVICE = defineServiceToken<ToolService>('core:tools')
export const COMMUNICATE_SERVICE = defineServiceToken<CommunicateService>('core:communicate')
export const ATTENTION_SERVICE = defineServiceToken<AttentionService>('core:attention')

export interface CoreServicesProviderDeps {
  readonly tools?: ToolService
  readonly communicate?: CommunicateService
  readonly attention?: AttentionService
}

/**
 * Registers Core-owned extension points (`core:prompt.instructions` with
 * required stable key) and caller-bound Core services (`core:tools`,
 * `core:communicate`, `core:attention`) so registrations are attributed to and
 * automatically revoked with the calling plugin.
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
  if (deps.tools) {
    const tools = deps.tools
    ctx.services.provideBound(TOOL_SERVICE, (callerCtx) => ({
      register: (items) => {
        const dispose = tools.register(items)
        return callerCtx.effect(
          () => dispose,
          `tools:${items.map((t) => t.definition.name).join(',')}`,
        )
      },
    }))
    provided.push(TOOL_SERVICE.id)
  }
  if (deps.communicate) {
    const communicate = deps.communicate
    ctx.services.provideBound(COMMUNICATE_SERVICE, (callerCtx) => ({
      registerDestination: (provider) => {
        const dispose = communicate.registerDestination(provider)
        return callerCtx.effect(() => dispose, `communicate:${provider.id}`)
      },
    }))
    provided.push(COMMUNICATE_SERVICE.id)
  }
  if (deps.attention) {
    ctx.services.provide(ATTENTION_SERVICE, deps.attention)
    provided.push(ATTENTION_SERVICE.id)
  }
  return provided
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
