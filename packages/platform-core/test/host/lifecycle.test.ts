/**
 * What the platform is told of a Space it reads, as `im-proto` reports that
 * the Space changed — and that it is told no more once it stops listening.
 */
import { describe, expect, it, vi } from 'vitest'
import { createSpaceLifecycleHub } from '../../src/permission/index.js'
import { followSpaceLifecycle } from '../../src/host/platform.js'

describe('followSpaceLifecycle', () => {
  it('looks again at the Space on every change, and forgets a Tag that is gone', async () => {
    const recheck = vi.fn(async () => undefined)
    const forgetTag = vi.fn(async () => ({ collections: 2, docs: 1, items: 3, folders: 0 }))
    const lifecycle = createSpaceLifecycleHub()
    const stop = followSpaceLifecycle({ recheck, kernel: { forgetTag } as never }, lifecycle)

    await lifecycle.hooks.onSpaceStateChanged?.('team', 7)
    await lifecycle.hooks.onSpaceMemberRemoved?.('team', 'acc_x@im_y')
    await lifecycle.hooks.onSpaceTagDeleted?.('team', 'core')
    expect(recheck.mock.calls).toEqual([['team'], ['team']])
    expect(forgetTag.mock.calls).toEqual([['team', 'core']])
    stop()
  })

  it('is told nothing more once it stops', async () => {
    const recheck = vi.fn(async () => undefined)
    const forgetTag = vi.fn()
    const lifecycle = createSpaceLifecycleHub()
    const stop = followSpaceLifecycle({ recheck, kernel: { forgetTag } as never }, lifecycle)
    stop()
    await lifecycle.hooks.onSpaceStateChanged?.('team', 8)
    await lifecycle.hooks.onSpaceTagDeleted?.('team', 'core')
    expect(recheck).not.toHaveBeenCalled()
    expect(forgetTag).not.toHaveBeenCalled()
  })
})
