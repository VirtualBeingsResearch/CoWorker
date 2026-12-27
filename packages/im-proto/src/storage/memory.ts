import type { JsonKeyValueStore, StorageEntry } from './types.js'

interface StoredValue {
  json: string
  expiresAt?: number
}

/** In-memory implementation of the package's asynchronous JSON store contract. */
export class MemoryStorage implements JsonKeyValueStore {
  private readonly values = new Map<string, StoredValue>()
  private readonly now: () => number

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now
  }

  async get<T = unknown>(key: string): Promise<T | undefined> {
    const stored = this.values.get(key)
    if (!stored) return undefined
    if (stored.expiresAt !== undefined && stored.expiresAt <= this.now()) {
      this.values.delete(key)
      return undefined
    }
    return JSON.parse(stored.json) as T
  }

  async set<T>(key: string, value: T, expiresAt?: number): Promise<void> {
    if (!key) throw new TypeError('Storage keys must not be empty')
    if (expiresAt !== undefined && !Number.isFinite(expiresAt)) {
      throw new TypeError('Storage expiry must be a finite timestamp')
    }
    if (expiresAt !== undefined && expiresAt <= this.now()) {
      this.values.delete(key)
      return
    }
    const json = JSON.stringify(value)
    if (json === undefined) throw new TypeError('Storage values must be JSON serializable')
    this.values.set(key, { json, ...(expiresAt === undefined ? {} : { expiresAt }) })
  }

  async delete(key: string): Promise<boolean> {
    return this.values.delete(key)
  }

  async entries<T = unknown>(prefix = ''): Promise<StorageEntry<T>[]> {
    const result: StorageEntry<T>[] = []
    for (const [key, stored] of this.values) {
      if (!key.startsWith(prefix)) continue
      if (stored.expiresAt !== undefined && stored.expiresAt <= this.now()) {
        this.values.delete(key)
        continue
      }
      result.push({
        key,
        value: JSON.parse(stored.json) as T,
        ...(stored.expiresAt === undefined ? {} : { expiresAt: stored.expiresAt }),
      })
    }
    return result.sort((left, right) => left.key.localeCompare(right.key))
  }

  async clear(prefix = ''): Promise<void> {
    for (const key of this.values.keys()) {
      if (key.startsWith(prefix)) this.values.delete(key)
    }
  }
}

export { MemoryStorage as MemoryJsonKeyValueStore }
export type { JsonKeyValueStore, StorageEntry } from './types.js'
