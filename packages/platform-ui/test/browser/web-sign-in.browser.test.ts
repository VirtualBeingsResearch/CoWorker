import { createHash } from 'node:crypto'
import { expect as watching } from 'playwright/test'
import { afterAll, beforeAll, expect, it } from 'vitest'
import {
  openMoveHost,
  type Listening,
  type MoveHost,
} from '../../../platform-core/test/host/migration/harness.js'
import { describeBrowser, IN_A_MOMENT } from './fixture.js'
import { hashOf } from './page.js'

const HOME_SESSION = 'coworker.platform.session'
const REMOTE_NAME = 'OAuth 验收空间'

describeBrowser(
  'platform Web OAuth callback',
  ({ host, newPage, space }) => {
    let remote: MoveHost | undefined
    let listening: Listening | undefined
    let remoteToken: string
    let homeToken: string
    let remoteSpace: string

    beforeAll(async () => {
      remote = await openMoveHost({ corsOrigins: [host().url], domain: 'oauth.test' })
      const owner = await remote.account('oauth-reviewer')
      remoteToken = await remote.token(owner)
      remoteSpace = (await remote.openSpace(owner, REMOTE_NAME)).space_id
      listening = await remote.listen()
      homeToken = await host().host.token(host().owner)
    }, 60_000)

    afterAll(async () => {
      try {
        await listening?.close()
      } finally {
        await remote?.close()
      }
    })

    it.each([
      {
        name: 'exchanges a valid callback, opens the remote Space and keeps both sessions on reload',
        valid: true,
      },
      { name: 'rejects a mismatched callback state without exchanging a code', valid: false },
    ])(
      '$name',
      async ({ valid }) => {
        const origin = listening!.url
        const home = `${host().url}/`
        const remoteKey = `${HOME_SESSION}:${origin}`
        const pendingKey = `coworker.platform.signin:${origin}`
        // Seed the home session once, before navigation. Neither reload nor the
        // callback can restore it from the fixture if the application loses it.
        const page = await newPage('production Web entry with a local test provider', {
          storageState: {
            cookies: [],
            origins: [
              {
                origin: host().url,
                localStorage: [
                  { name: 'coworker.platform.locale', value: 'zh-CN' },
                  {
                    name: HOME_SESSION,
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

        // Stub only OAuth endpoints. The production client performs the full browser
        // navigation/exchange; account and Space reads still hit a real platform host.
        let authorization: URLSearchParams | undefined
        const exchanges: URLSearchParams[] = []
        await page.route(`${origin}/oauth/authorize?*`, async (route) => {
          authorization = new URL(route.request().url()).searchParams
          const state = authorization.get('state') ?? ''
          const returned = new URL(home)
          returned.search = new URLSearchParams({
            code: 'test-authorization-code',
            state: valid ? state : `${state}-wrong`,
          }).toString()
          await route.fulfill({ status: 302, headers: { location: returned.href } })
        })
        await page.route(`${origin}/oauth/token`, async (route) => {
          exchanges.push(new URLSearchParams(route.request().postData() ?? ''))
          await route.fulfill({
            headers: { 'access-control-allow-origin': host().url },
            json: { access_token: remoteToken, expires_in: 3600 },
          })
        })

        await page.goto(`${home}${hashOf.overview(space())}`)
        const switcher = page.locator('[data-cw-account-switch]')
        await switcher.click()
        await page.locator('[data-pw-switch-account]').click()
        await page.locator('[data-pw-account-address]').fill(origin)
        await page.locator('[data-pw-account-client]').fill('acceptance-web')
        // Register the navigation waiter before the click so a fast local redirect cannot race it.
        await Promise.all([
          page.waitForURL((url) => url.searchParams.has('code'), {
            waitUntil: 'commit',
            ...IN_A_MOMENT,
          }),
          page.locator('[data-pw-account-connect]').click(),
        ])
        await watching(switcher).toBeVisible(IN_A_MOMENT)
        await watching(page).toHaveURL(home, IN_A_MOMENT)
        expect(Object.fromEntries(authorization ?? [])).toMatchObject({
          client_id: 'acceptance-web',
          redirect_uri: home,
          code_challenge_method: 'S256',
          resource: `${origin}/platform/v1`,
        })

        const readSessions = () =>
          page.evaluate(
            ({ homeKey, remoteKey, pendingKey }) => ({
              home: JSON.parse(localStorage.getItem(homeKey) ?? 'null')?.access_token,
              remote: JSON.parse(localStorage.getItem(remoteKey) ?? 'null')?.access_token,
              pending: sessionStorage.getItem(pendingKey),
            }),
            { homeKey: HOME_SESSION, remoteKey, pendingKey },
          )
        const sessions = await readSessions()
        // Assert booleans rather than reporting any token strings in failure output.
        expect(sessions.home === homeToken).toBe(true)
        expect(sessions.pending).toBeNull()
        expect(sessions.remote === remoteToken).toBe(valid)
        expect(exchanges).toHaveLength(valid ? 1 : 0)
        await switcher.click()
        const remoteAccount = page.locator('[data-pw-account="remote"]')
        if (!valid) {
          expect(sessions.remote).toBeUndefined()
          await watching(remoteAccount.getByText(REMOTE_NAME)).toHaveCount(0)
          return
        }

        const exchange = exchanges[0]!
        expect(Object.fromEntries(exchange)).toMatchObject({
          grant_type: 'authorization_code',
          code: 'test-authorization-code',
          redirect_uri: home,
          client_id: 'acceptance-web',
        })
        expect(
          createHash('sha256')
            .update(exchange.get('code_verifier') ?? '')
            .digest('base64url'),
        ).toBe(authorization?.get('code_challenge'))
        await watching(remoteAccount).toHaveAttribute('data-pw-account-state', 'live', IN_A_MOMENT)
        await remoteAccount.getByText(REMOTE_NAME, { exact: true }).click()
        await watching(page.locator('[data-cw-account-switch-host]')).toHaveText('oauth.test')
        await page.reload()
        await watching(page.locator('[data-cw-account-switch-host]')).toHaveText(
          'oauth.test',
          IN_A_MOMENT,
        )
        expect(new URL(page.url()).hash).toBe(hashOf.overview(remoteSpace))
        const reloaded = await readSessions()
        expect(reloaded.home === homeToken && reloaded.remote === remoteToken).toBe(true)
        expect(exchanges).toHaveLength(1)
      },
      45_000,
    )
  },
  { entry: 'web' },
)
