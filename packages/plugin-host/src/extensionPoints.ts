import {
  PluginHostError,
  type Dispose,
  type ExtensionPointToken,
  type PluginLogger,
} from '@coworker/plugin-sdk'

interface ContributionEntry {
  readonly id: number
  readonly pluginId: string
  readonly value: unknown
}

interface ExtensionPointRecord {
  readonly ownerPluginId: string
  readonly contributions: ContributionEntry[]
  readonly listeners: Set<(items: readonly unknown[]) => void>
}

export class ExtensionPointBus {
  private readonly points = new Map<string, ExtensionPointRecord>()
  private readonly pendingContributions = new Map<string, ContributionEntry[]>()
  private readonly pendingListeners = new Map<string, Set<(items: readonly unknown[]) => void>>()
  private nextId = 1

  constructor(private readonly logger: PluginLogger) {}

  define<T>(ownerPluginId: string, token: ExtensionPointToken<T>): Dispose {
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
      contributions: [...pending],
      listeners,
    }
    this.points.set(token.id, record)
    if (record.contributions.length > 0 && record.listeners.size > 0) {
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
        this.pendingContributions.set(token.id, [...record.contributions])
      }
      if (record.listeners.size > 0) {
        this.pendingListeners.set(token.id, record.listeners)
        for (const listener of record.listeners) {
          this.invokeListener(token.id, listener, [])
        }
      }
    }
  }

  contribute<T>(pluginId: string, token: ExtensionPointToken<T>, value: T): Dispose {
    const entry: ContributionEntry = { id: this.nextId++, pluginId, value }
    const record = this.points.get(token.id)
    if (record) {
      record.contributions.push(entry)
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

  onChange<T>(token: ExtensionPointToken<T>, listener: (items: readonly T[]) => void): Dispose {
    const wrapped = listener as (items: readonly unknown[]) => void
    const record = this.points.get(token.id)
    if (record) {
      record.listeners.add(wrapped)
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
