import { afterEach, describe, expect, it } from 'vitest'
import { configureLocale, currentLocale, tr } from '@coworker/i18n'
import { createHarness, mountApp } from './helpers/runtimeHarness.js'

const ADMIN = { authorization: 'Bearer adm-tok', 'content-type': 'application/json' }

describe('admin confirmation name', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.()
  })

  async function boot() {
    const harness = await createHarness({ adminToken: 'adm-tok' })
    cleanups.push(() => harness.close())
    harness.identity.update({ name: 'Lumen' })
    const app = mountApp(harness)
    const post = (pathname: string, body: unknown) =>
      app.request(pathname, { method: 'POST', headers: ADMIN, body: JSON.stringify(body) })
    return { app, post }
  }

  it('answers a mismatch with the localized confirmation text instead of the raw key', async () => {
    const { post } = await boot()
    const expected = tr('api.admin.confirm_name', { name: 'Lumen' })
    // The catalog resolves the key, so the UI never sees `api.admin.…` on screen.
    expect(expected).not.toContain('api.admin')
    expect(expected).toContain('Lumen')

    const mismatches: Array<[string, Record<string, unknown>]> = [
      ['/api/admin/restart', { confirm_name: 'Nova' }],
      ['/api/admin/restart', {}],
      ['/api/admin/restart', { confirm_name: 42 }],
      // Python compares the trimmed name exactly, so a different case is a mismatch too.
      ['/api/admin/restart', { confirm_name: 'lumen' }],
      ['/api/admin/memory/compress', { confirm_name: 'Nova' }],
    ]
    for (const [pathname, body] of mismatches) {
      const res = await post(pathname, body)
      expect(res.status, `${pathname} ${JSON.stringify(body)}`).toBe(400)
      const detail = (await res.json()) as { detail: string }
      expect(detail.detail, `${pathname} ${JSON.stringify(body)}`).toBe(expected)
    }

    // The exact name, with surrounding whitespace tolerated, is accepted.
    const accepted = await post('/api/admin/restart', { confirm_name: '  Lumen  ' })
    expect(accepted.status).toBe(202)
    expect(await accepted.json()).toEqual({ accepted: true })
  })

  it('hands out a name the dangerous routes accept while no identity is named yet', async () => {
    // A fresh data dir has no `identity/name.txt`, so both the disk and the
    // runtime name are empty and only the fallback spelling is left.
    const harness = await createHarness({ adminToken: 'adm-tok' })
    cleanups.push(() => harness.close())
    const app = mountApp(harness)
    const verify = await app.request('/api/admin/session/verify', {
      method: 'POST',
      headers: ADMIN,
    })
    const { ok, confirmation_name: handedOut } = (await verify.json()) as {
      ok: boolean
      confirmation_name: string
    }
    // The unnamed fallback is pinned to one spelling, as Python's
    // `test_admin_session_provides_stable_unnamed_confirmation` did.
    expect(ok).toBe(true)
    expect(handedOut).toBe('Coworker')

    // The web console only enables the button once the typed text equals the
    // handed-out name, and then sends that same name back.
    const post = (confirm_name: string) =>
      app.request('/api/admin/restart', {
        method: 'POST',
        headers: ADMIN,
        body: JSON.stringify({ confirm_name }),
      })
    const rejected = await post('Nova')
    expect(rejected.status).toBe(400)
    expect(((await rejected.json()) as { detail: string }).detail).toBe(
      tr('api.admin.confirm_name', { name: 'Coworker' }),
    )
    const res = await post(handedOut)
    expect(res.status).toBe(202)
    expect(await res.json()).toEqual({ accepted: true })
  })

  it('hands out the on-disk name after it changes behind the running identity', async () => {
    const harness = await createHarness({ adminToken: 'adm-tok' })
    cleanups.push(() => harness.close())
    harness.identity.update({ name: 'Lumen' })
    harness.runtime.identity.name = 'Lumen'
    const app = mountApp(harness)
    // Editing `name.txt` directly (restore, sync, manual edit) moves the name
    // the check compares against without reloading the runtime identity.
    harness.identity.update({ name: 'Nova' })

    const verify = await app.request('/api/admin/session/verify', {
      method: 'POST',
      headers: ADMIN,
    })
    const { confirmation_name: handedOut } = (await verify.json()) as {
      confirmation_name: string
    }
    expect(handedOut).toBe('Nova')
    const res = await app.request('/api/admin/memory/compress', {
      method: 'POST',
      headers: ADMIN,
      body: JSON.stringify({ confirm_name: handedOut }),
    })
    expect(res.status).not.toBe(400)
  })

  it('resolves the confirmation text in the English catalog as well', async () => {
    const previous = currentLocale()
    configureLocale('en')
    try {
      const { post } = await boot()
      const res = await post('/api/admin/restart', { confirm_name: 'Nova' })
      expect(res.status).toBe(400)
      expect(((await res.json()) as { detail: string }).detail).toBe(
        'Enter the Coworker name “Lumen” to confirm',
      )
    } finally {
      configureLocale(previous)
    }
  })
})
