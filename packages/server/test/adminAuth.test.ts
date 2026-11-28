import type { Server } from 'node:http'
import path from 'node:path'
import { serve } from '@hono/node-server'
import { afterEach, describe, expect, it } from 'vitest'
import { tr } from '@coworker/i18n'
import { AdminAuditStore } from '../src/auditLog.js'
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

  it('records the peer address of the connection, not client-supplied forwarding headers', async () => {
    const harness = await createHarness({ adminToken: 'adm-tok' })
    cleanups.push(() => harness.close())
    const auditStore = new AdminAuditStore(path.join(harness.tmp, 'audit.jsonl'))
    const app = mountApp(harness, { auditStore })
    const server = await new Promise<Server>((resolve) => {
      const s = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, () =>
        resolve(s as unknown as Server),
      )
    })
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const port = (server.address() as { port: number }).port

    const res = await fetch(`http://127.0.0.1:${port}/api/admin/pause`, {
      method: 'POST',
      headers: {
        ...ADMIN,
        'x-forwarded-for': '203.0.113.7',
        'x-real-ip': '198.51.100.9',
      },
    })
    expect(res.status).toBe(200)
    // Both headers can be set freely by whoever opens the connection; the audit
    // log names the address the connection actually came from.
    expect((await auditStore.recent(10)).map((entry) => [entry.action, entry.source])).toEqual([
      ['runtime.pause', '127.0.0.1'],
    ])

    // A rejected request is attributed the same way.
    const rejected = await fetch(`http://127.0.0.1:${port}/api/admin/status`, {
      headers: { 'x-forwarded-for': '203.0.113.7' },
    })
    expect(rejected.status).toBe(401)
    expect((await auditStore.recent(1))[0]).toMatchObject({
      action: 'auth.denied',
      source: '127.0.0.1',
    })

    // In-process requests have no socket, so there is no peer to report.
    await app.request('/api/admin/resume', { method: 'POST', headers: ADMIN })
    expect((await auditStore.recent(1))[0]).toMatchObject({
      action: 'runtime.resume',
      source: 'unknown',
    })
  })
})
