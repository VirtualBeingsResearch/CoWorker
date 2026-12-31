export type JsonPrimitive = string | number | boolean | null
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[]
export interface JsonObject {
  [key: string]: JsonValue
}

export interface StorageEntry<T = JsonValue> {
  key: string
  value: T
  expiresAt?: number
}

/** A small asynchronous JSON key/value contract shared by all Node adapters. */
export interface JsonKeyValueStore {
  get<T = JsonValue>(key: string): Promise<T | undefined>
  set<T>(key: string, value: T, expiresAt?: number): Promise<void>
  delete(key: string): Promise<boolean>
  entries<T = JsonValue>(prefix?: string): Promise<StorageEntry<T>[]>
  clear(prefix?: string): Promise<void>
  close?(): Promise<void> | void
}
