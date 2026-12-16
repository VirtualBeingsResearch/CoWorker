import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect as watching } from 'playwright/test'
import { expect, it } from 'vitest'
import { openPublicPlatform } from '@coworker/platform-core/host'
import { openSqliteStore } from '@coworker/platform-storage-sqlite'
import { NODE } from '../../../platform-core/test/host/harness.js'
import { describeBrowser, IN_A_MOMENT } from './fixture.js'
import { hashOf } from './page.js'

const clientId = 'acceptance-web'
const homeKey = 'coworker.platform.session'
const handle = 'oidc-reviewer'

describeBrowser(
  'Web against a real loopback OIDC provider',
  ({ host, newPage, space }) => {
    it.runIf(process.env['COWORKER_SINGLE_MACHINE_REQUIRED'] === '1')(
      'bootstraps a remote account, exchanges PKCE and rotates its refresh token',
      async () => {
        const folder = await mkdtemp(path.join(tmpdir(), 'cw-oidc-loopback-'))
        const server = createServer()
        const failures: unknown[] = []
        let store: Awaited<ReturnType<typeof openSqliteStore>> | undefined
        let platform: Awaited<ReturnType<typeof openPublicPlatform>> | undefined
        try {
          await new Promise<void>((resolve, reject) => {
            server.once('error', reject)
            server.listen(0, '127.0.0.1', resolve)
          })
          const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
          const homeOrigin = host().url
          const homeUrl = `${homeOrigin}/`
          const bootstrapToken = randomBytes(32).toString('hex')
          const remoteKey = `${homeKey}:${origin}`
          store = await openSqliteStore({
            path: path.join(folder, 'platform.db'),
            blobDir: path.join(folder, 'blobs'),
          })
          platform = await openPublicPlatform({
            store,
            spaces: { space: async () => undefined },
            kind: 'standalone',
            signup: 'open',
            firstParty: [],
            blob: 'local',
            origin,
            hostDomain: 'oidc.test',
            homePlatformNodeId: NODE,
            sealingKey: randomBytes(32),
            bootstrapToken,
            webClient: { client_id: clientId, redirect_uris: [homeUrl] },
            corsOrigins: [homeOrigin],
            onError: (error) => void failures.push(error),
          })
          server.on('request', platform.handle)
          platform.host.attach(server)

          const homeToken = await host().host.token(host().owner)
          const page = await newPage('Web with loopback OIDC', {
            storageState: {
              cookies: [],
              origins: [
                {
                  origin: homeOrigin,
                  localStorage: [
                    {
                      name: homeKey,
                      value: JSON.stringify({
                        access_token: homeToken,
                        refresh_token: null,
                        expires_at: Date.now() + 3_600_000,
                      }),
                    },
                  ],
                },
              ],
            },
          })
          const grants: Array<string | null> = []
          page.on('request', (request) => {
            if (request.url() === `${origin}/oauth/token` && request.method() === 'POST') {
              grants.push(new URLSearchParams(request.postData() ?? '').get('grant_type'))
            }
          })
          try {
            await page.goto(`${homeUrl}${hashOf.overview(space())}`)
            const switcher = page.locator('[data-cw-account-switch]')
            await switcher.click(IN_A_MOMENT)
            await page.locator('[data-pw-switch-account]').click(IN_A_MOMENT)
            await page.locator('[data-pw-account-address]').fill(origin, IN_A_MOMENT)
            await page.locator('[data-pw-account-client]').fill(clientId, IN_A_MOMENT)
            await page.locator('[data-pw-account-connect]').click(IN_A_MOMENT)
            const form = page.locator('form[action$="/bootstrap"]')
            await form.locator('[name="handle"]').fill(handle, IN_A_MOMENT)
            await form.locator('[name="display_name"]').fill('OIDC Reviewer', IN_A_MOMENT)
            await form.locator('[name="token"]').fill(bootstrapToken, IN_A_MOMENT)
            const account = page.locator('[data-pw-account="remote"]')
            expect(await form.evaluate((form) => (form as HTMLFormElement).checkValidity())).toBe(
              true,
            )
            await form.locator('button[type="submit"]').click(IN_A_MOMENT)
            await page.locator('form[action$="/consent"] button').click(IN_A_MOMENT)
            await watching(switcher).toBeVisible(IN_A_MOMENT)
            await switcher.click(IN_A_MOMENT)
            await watching(account).toHaveAttribute('data-pw-account-state', 'live', IN_A_MOMENT)
            expect(grants).toEqual(['authorization_code'])
            const before = await page.evaluate((key) => {
              const kept = JSON.parse(localStorage.getItem(key) ?? 'null')
              if (!kept?.refresh_token) throw new Error('expected a real refresh token')
              // Expire only the client's cached entry, not the provider's token.
              localStorage.setItem(key, JSON.stringify({ ...kept, expires_at: 0 }))
              return String(kept.refresh_token)
            }, remoteKey)
            await page.reload()
            await switcher.click(IN_A_MOMENT)
            await watching(account).toHaveAttribute('data-pw-account-state', 'live', IN_A_MOMENT)
            expect(grants).toEqual(['authorization_code', 'refresh_token'])
            const after = await page.evaluate((key) => {
              const kept = JSON.parse(localStorage.getItem(key) ?? 'null')
              return {
                refresh: String(kept?.refresh_token ?? ''),
                token: String(kept?.access_token ?? ''),
              }
            }, remoteKey)
            // Never echo token contents in Vitest's failure output.
            expect(Boolean(after.refresh) && after.refresh !== before).toBe(true)
            const me = await fetch(`${origin}/platform/v1/me`, {
              headers: { authorization: `Bearer ${after.token}` },
            })
            expect(me.status).toBe(200)
            expect(await me.json()).toMatchObject({ account: { handle } })
            expect(failures).toEqual([])
          } finally {
            await page.context().close()
          }
        } finally {
          platform?.host.close()
          server.closeAllConnections()
          if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
          try {
            await platform?.close()
          } finally {
            try {
              await store?.close()
            } finally {
              await rm(folder, { recursive: true, force: true })
            }
          }
        }
      },
      40_000,
    )
  },
  { entry: 'web' },
)
