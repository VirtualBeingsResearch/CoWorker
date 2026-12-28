/**
 * Strongly-typed token identifying a cross-plugin service provided through
 * `ctx.services.provide()` / `ctx.services.provideBound()` and consumed via
 * `ctx.services.use()` / `ctx.services.optional()` / `ctx.services.inject()`.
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
