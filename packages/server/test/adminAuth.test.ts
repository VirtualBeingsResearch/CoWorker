import { afterEach, describe, expect, it } from 'vitest'
import { tr } from '@coworker/i18n'
import { createHarness, mountApp } from './helpers/runtimeHarness.js'

const ADMIN = { authorization: 'Bearer adm-tok' }
const detailOf = async (res: Response) => ((await res.json()) as { detail: unknown }).detail

describe('administrator authentication and audit source', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.()
  })

  it('refuses the console without a configured token and tells a missing token from a wrong one', async () => {
    // Without an administrator token nothing on the console API is served. The
    // previous behaviour served everything to whoever asked.
    const open = await createHarness()
    cleanups.push(() => open.close())
    const unconfigured = await mountApp(open).request('/api/admin/status')
    expect(unconfigured.status).toBe(503)
    expect(await detailOf(unconfigured)).toBe(tr('api.auth.admin_token_unconfigured'))
    // The same holds for the route the login page probes first.
    const verify = await mountApp(open).request('/api/admin/session/verify', { method: 'POST' })
    expect(verify.status).toBe(503)

    const harness = await createHarness({ adminToken: 'adm-tok' })
    cleanups.push(() => harness.close())
    const app = mountApp(harness)

    const missing = await app.request('/api/admin/status')
    expect(missing.status).toBe(401)
    expect(await detailOf(missing)).toBe(tr('api.auth.admin_token_missing'))
    // The scheme is part of the credential: anything but a Bearer token is a
    // missing one (401), exactly as in Python.
    for (const notBearer of ['adm-tok', 'Basic adm-tok', 'bearer adm-tok']) {
      const res = await app.request('/api/admin/status', { headers: { authorization: notBearer } })
      expect(res.status, notBearer).toBe(401)
    }

    // A Bearer token that does not match is a rejection.
    const wrong = await app.request('/api/admin/status', {
      headers: { authorization: 'Bearer adm-toK' },
    })
    expect(wrong.status).toBe(403)
    expect(await detailOf(wrong)).toBe(tr('api.auth.admin_token_invalid'))

    const accepted = await app.request('/api/admin/status', { headers: ADMIN })
    expect(accepted.status).toBe(200)
  })
})
