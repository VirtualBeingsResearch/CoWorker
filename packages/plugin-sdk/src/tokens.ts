/**
 * Strongly-typed token identifying a cross-plugin service provided through
 * `ctx.services.provide()` and consumed via `ctx.services.use()` / `optional()`.
 */
export interface ServiceToken<T> {
  readonly id: string
  /** Phantom type brand for compile-time inference; never read at runtime. */
  readonly __serviceType?: T
}

/**
 * Strongly-typed token identifying a declarative extension point that a module
 * or plugin exposes via `ctx.extensionPoints.define()` and others contribute to.
 */
export interface ExtensionPointToken<TContribution> {
  readonly id: string
  /** Phantom type brand for compile-time inference; never read at runtime. */
  readonly __contributionType?: TContribution
}

/**
 * Strongly-typed token identifying an event or short-circuiting hook dispatched
 * through `ctx.events`.
 */
export interface EventToken<TPayload, TResult = void> {
  readonly id: string
  /** Phantom type brand for compile-time inference; never read at runtime. */
  readonly __payloadType?: TPayload
  readonly __resultType?: TResult
}

function assertTokenId(kind: string, id: string): string {
  const normalized = id.trim()
  if (!normalized || normalized !== id) {
    throw new Error(`${kind} token id must be a non-empty trimmed string`)
  }
  return normalized
}

export function defineServiceToken<T>(id: string): ServiceToken<T> {
  return Object.freeze({ id: assertTokenId('Service', id) })
}

export function defineExtensionPoint<TContribution>(
  id: string,
): ExtensionPointToken<TContribution> {
  return Object.freeze({ id: assertTokenId('ExtensionPoint', id) })
}

export function defineEventToken<TPayload, TResult = void>(
  id: string,
): EventToken<TPayload, TResult> {
  return Object.freeze({ id: assertTokenId('Event', id) })
}

/**
 * Declarative contribution to the `[CHANNELS]` capability instructions block
 * assembled by `SystemPromptBuilder` for the main line and sprites.
 *
 * Contributions are sorted deterministically by `priority` (descending, default
 * 0) then `id` (ascending code-point order) so prompt-cache prefixes remain
 * stable across startups and reloads.
 */
export interface PromptInstructionContribution {
  /** Stable identifier used for deterministic tie-breaking and diagnostics. */
  readonly id: string
  /** Higher priority appears earlier in the assembled instructions block (default 0). */
  readonly priority?: number
  /**
   * Produces one or more instruction blocks (or `null`/`undefined`/empty string
   * to omit). Invoked inside the active prompt locale so `tr(...)` /
   * `ctx.i18n.t(...)` resolves in the prompt's language.
   */
  resolve(): string | readonly string[] | null | undefined
}

/**
 * Built-in skeletal extension point defined by the CoWorker plugin host.
 * Plugins contribute system-prompt capability instructions here and have them
 * removed automatically when disabled or unloaded.
 */
export const PROMPT_INSTRUCTIONS_EXTENSION_POINT =
  defineExtensionPoint<PromptInstructionContribution>('prompt.instructions')
