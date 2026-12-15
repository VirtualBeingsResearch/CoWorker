import { afterEach, describe, expect, it, vi } from 'vitest'
import { createImageCache, IMAGE_MIME_TYPES } from '../src/editor/imageCache.js'

const responseOf = (status: number, type: string): Response =>
  ({
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
    blob: async () => ({ type }) as Blob,
  }) as unknown as Response

describe('document image cache', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('keeps one blob URL for every node showing the picture, and revokes it with the last', async () => {
    const create = vi.fn(() => 'blob:one')
    const revoke = vi.fn()
    vi.stubGlobal('URL', {
      createObjectURL: create,
      revokeObjectURL: revoke,
    })
    const fetchOne = vi.fn(async () => responseOf(200, 'image/png'))
    const cache = createImageCache(fetchOne)

    const [first, second] = await Promise.all([
      cache.load('obj:drive:space:node'),
      cache.load('obj:drive:space:node'),
    ])
    expect(first).toEqual({ status: 'ok', url: 'blob:one' })
    expect(second).toEqual({ status: 'ok', url: 'blob:one' })
    expect(fetchOne).toHaveBeenCalledTimes(1)
    expect(create).toHaveBeenCalledTimes(1)

    cache.release('obj:drive:space:node')
    expect(revoke).not.toHaveBeenCalled()
    cache.release('obj:drive:space:node')
    expect(revoke).toHaveBeenCalledWith('blob:one')
  })

  it('refuses SVG and lets the page show a lock for a forbidden picture', async () => {
    const create = vi.fn(() => 'blob:never')
    vi.stubGlobal('URL', { createObjectURL: create, revokeObjectURL: vi.fn() })
    expect(IMAGE_MIME_TYPES.has('image/svg+xml')).toBe(false)
    const svg = createImageCache(async () => responseOf(200, 'image/svg+xml'))
    expect(await svg.load('obj:drive:space:svg')).toEqual({ status: 'failed' })
    expect(create).not.toHaveBeenCalled()

    const locked = createImageCache(async () => responseOf(403, 'image/png'))
    expect(await locked.load('obj:drive:space:locked')).toEqual({ status: 'forbidden' })
  })
})
