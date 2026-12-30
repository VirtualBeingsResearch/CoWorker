import {
  PluginHostError,
  type Dispose,
  type ExtensionPointToken,
  type PluginContributionEntry,
  type PluginContributionOptions,
  type PluginExtensionPointOptions,
  type PluginExtensionPointSnapshot,
  type PluginExtensionPointWatchOptions,
  type PluginLogger,
  type PluginRejectedContributionDiagnostic,
} from '@coworker/plugin-sdk'

interface ContributionItem {
  readonly id: number
  readonly pluginId: string
  readonly key: string
  readonly priority: number
  readonly value: unknown
}

interface ExtensionPointRecord {
  readonly ownerPluginId: string
  readonly requireKey: boolean
  readonly validate?: PluginExtensionPointOptions<unknown>['validate']
  readonly contributions: ContributionItem[]
  readonly listeners: Set<(items: readonly unknown[]) => void>
}

function compareContributions(a: ContributionItem, b: ContributionItem): number {
  if (a.priority !== b.priority) return b.priority - a.priority
  if (a.pluginId !== b.pluginId) return a.pluginId < b.pluginId ? -1 : 1
  if (a.key !== b.key) return a.key < b.key ? -1 : 1
  return a.id - b.id
}

function runValidator(
  validate: PluginExtensionPointOptions<unknown>['validate'],
  value: unknown,
): { ok: true } | { ok: false; reason: string; error?: PluginHostError } {
  if (!validate) return { ok: true }
  try {
    const res = validate(value)
    if (res === true) return { ok: true }
    if (res === false) return { ok: false, reason: 'Validation returned false' }
    if (res && typeof res === 'object' && 'ok' in res) {
      if (res.ok) return { ok: true }
      return { ok: false, reason: res.reason?.trim() || 'Validation failed' }
    }
    return { ok: false, reason: 'Invalid validator return value' }
  } catch (error) {
    if (error instanceof PluginHostError) {
      return { ok: false, reason: error.message, error }
    }
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

interface RejectedContributionRecord extends PluginRejectedContributionDiagnostic {
  readonly contributionId?: number
}

export class ExtensionPointBus {
  private readonly points = new Map<string, ExtensionPointRecord>()
  private readonly pendingContributions = new Map<string, ContributionItem[]>()
  private readonly pendingListeners = new Map<string, Set<(items: readonly unknown[]) => void>>()
  private readonly rejected: RejectedContributionRecord[] = []
  private nextId = 1

  constructor(private readonly logger: PluginLogger) {}

  define<T>(
    ownerPluginId: string,
    token: ExtensionPointToken<T>,
    options?: PluginExtensionPointOptions<T>,
  ): Dispose {
    if (this.points.has(token.id)) {
      const existing = this.points.get(token.id)!
      throw new PluginHostError(
        'duplicate_extension_point',
        `Extension point "${token.id}" is already defined by "${existing.ownerPluginId}"`,
      )
    }

    const pending = this.pendingContributions.get(token.id) ?? []
    this.pendingContributions.delete(token.id)
    const listeners = this.pendingListeners.get(token.id) ?? new Set()
    this.pendingListeners.delete(token.id)

    const record: ExtensionPointRecord = {
      ownerPluginId,
      requireKey: Boolean(options?.requireKey),
      validate: options?.validate as PluginExtensionPointOptions<unknown>['validate'],
      contributions: [],
      listeners,
    }

    // Attach deferred contributions, blaming faulty contributors without failing the definer.
    for (const item of pending) {
      if (record.requireKey && !item.key) {
        this.recordRejection(
          item.pluginId,
          token.id,
          item.key,
          'Missing required non-empty stable contribution key',
          item.id,
        )
        continue
      }
      const check = runValidator(record.validate, item.value)
      if (!check.ok) {
        this.recordRejection(item.pluginId, token.id, item.key, check.reason, item.id)
        continue
      }
      if (
        item.key &&
        record.contributions.some((c) => c.pluginId === item.pluginId && c.key === item.key)
      ) {
        this.recordRejection(
          item.pluginId,
          token.id,
          item.key,
          `duplicate_extension_contribution: plugin "${item.pluginId}" already contributed key "${item.key}"`,
          item.id,
        )
        continue
      }
      record.contributions.push(item)
    }
    record.contributions.sort(compareContributions)

    this.points.set(token.id, record)
    if (record.listeners.size > 0) {
      this.notify(token.id, record)
    }

    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const current = this.points.get(token.id)
      if (current !== record) return
      this.points.delete(token.id)
      if (record.contributions.length > 0) {
        const existingPending = this.pendingContributions.get(token.id) ?? []
        this.pendingContributions.set(token.id, [...record.contributions, ...existingPending])
      }
      if (record.listeners.size > 0) {
        const existingListeners = this.pendingListeners.get(token.id) ?? new Set()
        for (const listener of record.listeners) {
          existingListeners.add(listener)
        }
        this.pendingListeners.set(token.id, existingListeners)
        for (const listener of record.listeners) {
          this.invokeListener(token.id, listener, [])
        }
      }
    }
  }

  contribute<T>(
    pluginId: string,
    token: ExtensionPointToken<T>,
    value: T,
    options?: PluginContributionOptions,
  ): Dispose {
    const key = options?.key?.trim() ?? ''
    const priority = options?.priority ?? 0
    const record = this.points.get(token.id)

    if (record) {
      if (record.requireKey && !key) {
        this.recordRejection(
          pluginId,
          token.id,
          key,
          'Missing required non-empty stable contribution key',
        )
        throw new PluginHostError(
          'missing_extension_key',
          `Contribution from "${pluginId}" for "${token.id}" requires a non-empty stable key`,
        )
      }
      if (key && record.contributions.some((c) => c.pluginId === pluginId && c.key === key)) {
        throw new PluginHostError(
          'duplicate_extension_contribution',
          `Plugin "${pluginId}" already contributed key "${key}" to extension point "${token.id}"`,
        )
      }
      const check = runValidator(record.validate, value)
      if (!check.ok) {
        this.recordRejection(pluginId, token.id, key, check.reason)
        if (check.error) throw check.error
        throw new PluginHostError(
          'invalid_extension_contribution',
          `Contribution from "${pluginId}" rejected for "${token.id}": ${check.reason}`,
        )
      }
    } else if (key) {
      const pending = this.pendingContributions.get(token.id) ?? []
      if (pending.some((c) => c.pluginId === pluginId && c.key === key)) {
        throw new PluginHostError(
          'duplicate_extension_contribution',
          `Plugin "${pluginId}" already contributed key "${key}" to extension point "${token.id}"`,
        )
      }
    }

    const entry: ContributionItem = {
      id: this.nextId++,
      pluginId,
      key,
      priority,
      value,
    }

    if (record) {
      record.contributions.push(entry)
      record.contributions.sort(compareContributions)
      this.notify(token.id, record)
    } else {
      const list = this.pendingContributions.get(token.id) ?? []
      list.push(entry)
      this.pendingContributions.set(token.id, list)
    }

    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      this.removeRejectionByContributionId(entry.id)
      const active = this.points.get(token.id)
      if (active) {
        const idx = active.contributions.findIndex((item) => item.id === entry.id)
        if (idx >= 0) {
          active.contributions.splice(idx, 1)
          this.notify(token.id, active)
        }
        return
      }
      const pending = this.pendingContributions.get(token.id)
      if (pending) {
        const idx = pending.findIndex((item) => item.id === entry.id)
        if (idx >= 0) pending.splice(idx, 1)
        if (pending.length === 0) this.pendingContributions.delete(token.id)
      }
    }
  }

  list<T>(token: ExtensionPointToken<T>): readonly T[] {
    const record = this.points.get(token.id)
    if (!record) return []
    return record.contributions.map((entry) => entry.value as T)
  }

  listEntries<T>(token: ExtensionPointToken<T>): readonly PluginContributionEntry<T>[] {
    const record = this.points.get(token.id)
    if (!record) return []
    return Object.freeze(
      record.contributions.map((entry) =>
        Object.freeze({
          pluginId: entry.pluginId,
          key: entry.key,
          priority: entry.priority,
          contribution: entry.value as T,
        }),
      ),
    )
  }

  onChange<T>(
    token: ExtensionPointToken<T>,
    listener: (items: readonly T[]) => void,
    options?: PluginExtensionPointWatchOptions,
  ): Dispose {
    const wrapped = listener as (items: readonly unknown[]) => void
    const record = this.points.get(token.id)
    if (record) {
      record.listeners.add(wrapped)
      if (options?.immediate) {
        const snapshot = Object.freeze(record.contributions.map((entry) => entry.value))
        this.invokeListener(token.id, wrapped, snapshot)
      }
    } else {
      const set = this.pendingListeners.get(token.id) ?? new Set()
      set.add(wrapped)
      this.pendingListeners.set(token.id, set)
    }

    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      this.points.get(token.id)?.listeners.delete(wrapped)
      const pending = this.pendingListeners.get(token.id)
      if (pending) {
        pending.delete(wrapped)
        if (pending.size === 0) this.pendingListeners.delete(token.id)
      }
    }
  }

  clearRejectionsForPlugin(pluginId: string): void {
    for (let i = this.rejected.length - 1; i >= 0; i -= 1) {
      if (this.rejected[i]!.pluginId === pluginId) {
        this.rejected.splice(i, 1)
      }
    }
  }

  snapshot(): PluginExtensionPointSnapshot {
    const defined = [...this.points.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([tokenId, rec]) => ({
        tokenId,
        ownerPluginId: rec.ownerPluginId,
        count: rec.contributions.length,
      }))
    const pending = [...this.pendingContributions.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([tokenId, items]) => ({
        tokenId,
        count: items.length,
        contributors: [...new Set(items.map((i) => i.pluginId))].sort(),
      }))
    return {
      defined,
      pending,
      rejected: this.rejected.map(({ pluginId, tokenId, key, reason }) => ({
        pluginId,
        tokenId,
        key,
        reason,
      })),
    }
  }

  private removeRejectionByContributionId(contributionId: number): void {
    for (let i = this.rejected.length - 1; i >= 0; i -= 1) {
      if (this.rejected[i]!.contributionId === contributionId) {
        this.rejected.splice(i, 1)
      }
    }
  }

  private recordRejection(
    pluginId: string,
    tokenId: string,
    key: string,
    reason: string,
    contributionId?: number,
  ): void {
    this.rejected.push({
      pluginId,
      tokenId,
      key,
      reason,
      ...(contributionId !== undefined ? { contributionId } : {}),
    })
    this.logger.warn(
      `Rejected extension contribution from "${pluginId}" for "${tokenId}" (key="${key}"): ${reason}`,
    )
  }

  private notify(tokenId: string, record: ExtensionPointRecord): void {
    const snapshot = Object.freeze(record.contributions.map((entry) => entry.value))
    for (const listener of [...record.listeners]) {
      this.invokeListener(tokenId, listener, snapshot)
    }
  }

  private invokeListener(
    tokenId: string,
    listener: (items: readonly unknown[]) => void,
    snapshot: readonly unknown[],
  ): void {
    try {
      listener(snapshot)
    } catch (error) {
      this.logger.warn(`Extension point "${tokenId}" listener failed:`, error)
    }
  }
}
