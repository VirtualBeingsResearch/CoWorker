import { afterEach, describe, expect, it } from 'vitest'
import { createHarness, mountApp } from './helpers/runtimeHarness.js'

const ADMIN = { authorization: 'Bearer adm-tok' }

describe('admin memory archive endpoints', () => {
  const cleanups: Array<() => Promise<void> | void> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.()
  })

  async function boot() {
    const harness = await createHarness({ adminToken: 'adm-tok' })
    cleanups.push(() => harness.close())
    return { harness, app: mountApp(harness) }
  }

  it('lists archived memories on request, restores one, and supports a hard purge', async () => {
    const { harness, app } = await boot()
    const written = await harness.memory.write('Archivable fact', { tags: ['ops'] })
    const id = written.ids[0]!

    const listed = (await (
      await app.request('/api/admin/memories', { headers: ADMIN })
    ).json()) as { memories: Array<{ id: string; status?: string }> }
    expect(listed.memories.map((memory) => memory.id)).toContain(id)

    const archived = await app.request(`/api/admin/memories/${id}`, {
      method: 'DELETE',
      headers: ADMIN,
    })
    expect(archived.status).toBe(200)
    expect(await archived.json()).toMatchObject({ deleted: true, archived: true })

    const hidden = (await (
      await app.request('/api/admin/memories', { headers: ADMIN })
    ).json()) as { memories: Array<{ id: string }> }
    expect(hidden.memories.map((memory) => memory.id)).not.toContain(id)

    const visible = (await (
      await app.request('/api/admin/memories?include_archived=true', { headers: ADMIN })
    ).json()) as { memories: Array<{ id: string; status?: string }> }
    expect(visible.memories.find((memory) => memory.id === id)).toMatchObject({
      status: 'archived',
    })

    const restored = await app.request(`/api/admin/memory/${id}/restore`, {
      method: 'POST',
      headers: ADMIN,
    })
    expect(restored.status).toBe(200)
    expect(await restored.json()).toMatchObject({
      restored: true,
      memory: { id, status: 'active' },
    })
    expect((await harness.memory.get(id))?.status).toBe('active')

    // The plural route mirrors the singular one for the memories collection.
    expect(
      await app.request(`/api/admin/memories/${id}/restore`, {
        method: 'POST',
        headers: ADMIN,
      }),
    ).toHaveProperty('status', 200)

    const purged = await app.request(`/api/admin/memories/${id}?hard=true`, {
      method: 'DELETE',
      headers: ADMIN,
    })
    expect(purged.status).toBe(200)
    expect(await purged.json()).toMatchObject({ deleted: true, archived: false })
    const afterPurge = (await (
      await app.request('/api/admin/memories?include_archived=true', { headers: ADMIN })
    ).json()) as { memories: Array<{ id: string }> }
    expect(afterPurge.memories.map((memory) => memory.id)).not.toContain(id)
  })

  it('returns 404 when restoring a memory that does not exist', async () => {
    const { app } = await boot()
    const response = await app.request('/api/admin/memory/missing/restore', {
      method: 'POST',
      headers: ADMIN,
    })
    expect(response.status).toBe(404)
  })
})
