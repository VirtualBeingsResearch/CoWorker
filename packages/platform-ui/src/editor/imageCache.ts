/**
 * Images fetched as the account, kept as blob URLs while any node on the
 * page shows them, and let go of when the last one stops.
 */
import type { ImageLoadResult } from '@coworker/platform-core/doc-schema'

export const IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
])

export interface ImageCache {
  /** Fetches the image once; every caller holds a reference to the same blob URL. */
  load(uri: string): Promise<ImageLoadResult>
  /** Lets go of one reference; the URL is revoked when the last one is gone. */
  release(uri: string): void
  clear(): void
}

interface Entry {
  refs: number
  url?: string
  promise: Promise<ImageLoadResult>
  revoked: boolean
}

export function createImageCache(
  fetchOne: (uri: string) => Promise<Response | null>,
): ImageCache {
  const entries = new Map<string, Entry>()
  const revoke = (entry: Entry, result: ImageLoadResult): void => {
    if (entry.revoked || result.status !== 'ok') return
    entry.revoked = true
    URL.revokeObjectURL(result.url)
  }
  const resolve = async (uri: string): Promise<ImageLoadResult> => {
    try {
      const response = await fetchOne(uri)
      if (!response) return { status: 'missing' }
      if (response.status === 403) return { status: 'forbidden' }
      if (response.status === 404) return { status: 'missing' }
      if (!response.ok) return { status: 'failed' }
      const blob = await response.blob()
      const type = (blob.type || response.headers.get('content-type') || '')
        .split(';')[0]!
        .trim()
        .toLowerCase()
      if (!IMAGE_MIME_TYPES.has(type)) return { status: 'failed' }
      return { status: 'ok', url: URL.createObjectURL(blob) }
    } catch {
      return { status: 'failed' }
    }
  }
  return {
    load(uri) {
      let entry = entries.get(uri)
      if (!entry) {
        entry = { refs: 0, promise: resolve(uri), revoked: false }
        entries.set(uri, entry)
      }
      entry.refs += 1
      const found = entry
      return found.promise.then((result) => {
        if (found.refs === 0) {
          revoke(found, result)
          if (entries.get(uri) === found) entries.delete(uri)
        } else if (result.status === 'ok' && !found.url) found.url = result.url
        return result
      })
    },
    release(uri) {
      const entry = entries.get(uri)
      if (!entry) return
      entry.refs -= 1
      if (entry.refs > 0) return
      entries.delete(uri)
      if (entry.url) {
        entry.revoked = true
        URL.revokeObjectURL(entry.url)
      } else {
        void entry.promise.then((result) => revoke(entry, result))
      }
    },
    clear() {
      for (const entry of entries.values()) {
        entry.refs = 0
        if (entry.url) {
          entry.revoked = true
          URL.revokeObjectURL(entry.url)
        } else {
          void entry.promise.then((result) => revoke(entry, result))
        }
      }
      entries.clear()
    },
  }
}
