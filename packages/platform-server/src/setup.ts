/**
 * First-run browser Setup Wizard for standalone `@coworker/platform-server`.
 *
 * When a standalone server starts with no persisted `platform_config.json` and
 * missing required environment variables (such as `PLATFORM_PUBLIC_URL` or
 * `PLATFORM_SEALING_SECRET`), it listens on `PLATFORM_LISTEN`, prints a
 * one-time setup token to the terminal, and serves `/setup`.
 *
 * Explicit environment variables always take precedence over saved config and
 * are displayed read-only so Docker/GitOps deployments never suffer silent
 * configuration drift. Once setup finishes, the real platform host starts in
 * the same process without restarting the container.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { getLogger } from '@coworker/core'
import { tr, withLocale } from '@coworker/i18n'
import { HANDLE_PATTERN, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '@coworker/platform-core'
import {
  localeAskedBy,
  parseOutsideProviders,
  type OutsideProvider,
} from '@coworker/platform-core/host'
import {
  ConfigError,
  loadPersistedConfig,
  mergeEnvWithPersisted,
  readConfig,
  resolveListenAndDataDir,
  savePersistedConfig,
  type PersistedPlatformConfig,
  type ServerConfig,
} from './config.js'
import { openHost, startPlatformServer, type OpenedHost, type PlatformServer } from './server.js'

const log = getLogger('platform-server')

const SETUP_FORM_MAX_BYTES = 32 * 1024
const SETUP_HEADERS = {
  'cache-control': 'no-store',
  'content-security-policy':
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'referrer-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
}

const STYLE = `
:root{color-scheme:light dark}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 0;background:#f6f7f9;color:#0f1115;
font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif}
main{box-sizing:border-box;width:min(520px,100% - 32px);padding:28px;background:#fff;
border:1px solid rgba(0,0,0,.14);border-radius:16px}
h1{margin:0 0 6px;font-size:21px}h2{margin:18px 0 8px;font-size:15px}
p{margin:0 0 14px;color:#61666b;font-size:14px}
form{display:grid;gap:12px}
label{display:grid;gap:4px;font-size:13px;font-weight:500}
input,select,textarea{box-sizing:border-box;width:100%;padding:9px 11px;font:inherit;font-weight:400;
border:1px solid rgba(0,0,0,.18);border-radius:8px;background:inherit;color:inherit}
input[readonly],textarea[readonly]{opacity:.72;background:rgba(38,49,72,.05)}
textarea{min-height:76px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
button{display:block;box-sizing:border-box;width:100%;margin-top:6px;padding:11px 14px;font:inherit;
font-weight:600;border:1px solid #0f1115;border-radius:8px;background:#0f1115;color:#fff;cursor:pointer}
details{border:1px solid rgba(0,0,0,.1);border-radius:10px;padding:10px 12px}
summary{cursor:pointer;font-size:13px;font-weight:500}
.hint{font-size:12px;color:#61666b;font-weight:400}
.error{padding:10px 12px;margin:0 0 14px;border:1px solid #e5484d;border-radius:8px;color:#c62a3a;font-size:13px}
.error ul{margin:4px 0 0;padding-left:18px}
@media (prefers-color-scheme:dark){body{background:#151517;color:#f9fafb}
main{background:#232324;border-color:rgba(255,255,255,.16)}p,.hint{color:#cfd3d6}
input,select,textarea{border-color:rgba(255,255,255,.2);background:#2c2c2e}
button{background:#f9fafb;color:#0f1115;border-color:#f9fafb}details{border-color:rgba(255,255,255,.14)}}
`

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (char) => {
    const map: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }
    return map[char]!
  })

const sameSecret = (given: string, expected: string): boolean => {
  const a = Buffer.from(given, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

async function readFormFields(req: IncomingMessage): Promise<Record<string, string>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    total += (chunk as Buffer).length
    if (total > SETUP_FORM_MAX_BYTES) throw new Error('Setup payload too large')
    chunks.push(chunk as Buffer)
  }
  const body = Buffer.concat(chunks).toString('utf8')
  const contentType = String(req.headers['content-type'] ?? '')
    .split(';')[0]!
    .trim()
  if (contentType === 'application/json') {
    const parsed: unknown = JSON.parse(body || '{}')
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string') out[k] = v
    }
    return out
  }
  return Object.fromEntries(new URLSearchParams(body))
}

const sameOriginHost = (req: IncomingMessage): boolean => {
  const origin = req.headers['origin']
  if (!origin) return true
  const host = req.headers['host']
  if (!host) return false
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

const requestOriginOf = (
  req: IncomingMessage,
  fallbackHost: string,
  fallbackPort: number,
): string => {
  const forwardedProto = String(req.headers['x-forwarded-proto'] ?? '')
    .split(',')[0]
    ?.trim()
  const proto = forwardedProto === 'https' ? 'https' : 'http'
  const host = req.headers['host']?.trim() || `${fallbackHost}:${fallbackPort}`
  return `${proto}://${host}`
}

const writtenHost = (host: string, port: number): string =>
  host.includes(':') && !host.startsWith('[') ? `[${host}]:${port}` : `${host}:${port}`

/** Only missing first-run configuration enters Setup Mode; explicit malformed env vars fail closed. */
function isMissingRequiredOnly(problems: readonly string[]): boolean {
  const allowedPrefixes = [
    'PLATFORM_PUBLIC_URL is required:',
    'PLATFORM_SEALING_SECRET is required:',
    'Nobody could sign in:',
  ]
  return (
    problems.length > 0 &&
    problems.every((problem) => allowedPrefixes.some((prefix) => problem.startsWith(prefix)))
  )
}

export interface ManagedPlatformServer {
  readonly mode: 'live' | 'setup'
  readonly url: string
  /** Available while in setup mode so operators or tests can retrieve the setup URL. */
  readonly setupUrl?: string
  /** Resolves to the live `PlatformServer` once running (immediately if started in live mode). */
  liveServer(): PlatformServer | null
  close(): Promise<void>
}

export interface StartWithSetupOptions {
  cwd?: string
  setupToken?: string
  onSetupToken?: (token: string, setupUrl: string) => void
}

/**
 * Starts the standalone platform server:
 * - If full config is available via env and/or `platform_config.json`, starts immediately in live mode.
 * - If uninitialized and missing required env vars, starts in Setup Mode on `PLATFORM_LISTEN`
 *   and hot-boots the live platform host in-process once `/setup` is submitted.
 */
export async function startPlatformServerWithSetup(
  env: NodeJS.ProcessEnv,
  options: StartWithSetupOptions = {},
): Promise<ManagedPlatformServer> {
  const cwd = options.cwd ?? process.cwd()
  const { listen, dataDir } = resolveListenAndDataDir(env, { cwd })
  const persisted = loadPersistedConfig(dataDir)
  const { mergedEnv, envLocked } = mergeEnvWithPersisted(env, persisted)

  try {
    const config = readConfig(mergedEnv, {
      cwd,
      allowExistingAccounts: Boolean(persisted?.initialized_at),
    })
    const live = await startPlatformServer(config)
    return {
      mode: 'live',
      url: live.url,
      liveServer: () => live,
      close: () => live.close(),
    }
  } catch (error) {
    if (
      !(error instanceof ConfigError) ||
      persisted?.initialized_at ||
      !isMissingRequiredOnly(error.problems)
    ) {
      throw error
    }
  }

  // Enter first-run browser Setup Mode.
  const envSetupToken = env['PLATFORM_SETUP_TOKEN']?.trim()
  const setupToken =
    options.setupToken ??
    (envSetupToken && envSetupToken.length >= 16
      ? envSetupToken
      : randomBytes(24).toString('base64url'))

  let liveHost: OpenedHost | null = null
  let liveConfig: ServerConfig | null = null
  let detachWs: (() => void) | null = null
  let currentMode: 'setup' | 'live' = 'setup'
  let completing: Promise<void> | null = null

  const renderSetupPage = (
    req: IncomingMessage,
    res: ServerResponse,
    status: number,
    values: Record<string, string>,
    errors: readonly string[] = [],
  ): void => {
    const locale = localeAskedBy(req.headers['accept-language'] as string | undefined)
    const fallbackOrigin = requestOriginOf(req, listen.host, address.port)
    const publicUrlVal = envLocked.has('PLATFORM_PUBLIC_URL')
      ? (env['PLATFORM_PUBLIC_URL']?.trim() ?? '')
      : (values['public_url'] ?? fallbackOrigin)
    const hostDomainVal = envLocked.has('PLATFORM_HOST_DOMAIN')
      ? (env['PLATFORM_HOST_DOMAIN']?.trim() ?? '')
      : (values['host_domain'] ?? '')
    const databaseUrlVal = envLocked.has('PLATFORM_DATABASE_URL')
      ? (env['PLATFORM_DATABASE_URL']?.trim() ?? '')
      : (values['database_url'] ?? '')
    const databaseSchemaVal = envLocked.has('PLATFORM_DATABASE_SCHEMA')
      ? (env['PLATFORM_DATABASE_SCHEMA']?.trim() ?? '')
      : (values['database_schema'] ?? '')
    const signupVal = envLocked.has('PLATFORM_SIGNUP')
      ? (env['PLATFORM_SIGNUP']?.trim() ?? 'closed')
      : (values['signup'] ?? 'closed')
    const oauthVal = envLocked.has('PLATFORM_OAUTH_PROVIDERS')
      ? (env['PLATFORM_OAUTH_PROVIDERS']?.trim() ?? '')
      : (values['oauth_providers'] ?? '')

    const html = withLocale(locale, () => {
      const lockHint = (key: string) =>
        envLocked.has(key)
          ? `<span class="hint">${escapeHtml(tr('platform.setup.env_locked'))}</span>`
          : ''
      const ro = (key: string) => (envLocked.has(key) ? ' readonly' : '')
      const errHtml = errors.length
        ? `<div class="error" role="alert">${
            errors.length === 1
              ? escapeHtml(errors[0]!)
              : `<ul>${errors.map((e) => `<li>${escapeHtml(e)}</li>`).join('')}</ul>`
          }</div>`
        : ''
      return `<!doctype html>
<html lang="${locale}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(tr('platform.setup.title'))}</title>
<style>${STYLE}</style></head>
<body><main>
<h1>${escapeHtml(tr('platform.setup.title'))}</h1>
<p>${escapeHtml(tr('platform.setup.subtitle'))}</p>
${errHtml}
<form method="post" action="/setup">
<label>${escapeHtml(tr('platform.setup.setup_token'))}
  <input name="setup_token" type="password" autocomplete="off" required>
</label>
<label>${escapeHtml(tr('platform.setup.public_url'))}${lockHint('PLATFORM_PUBLIC_URL')}
  <input name="public_url" type="url" required value="${escapeHtml(publicUrlVal)}"${ro('PLATFORM_PUBLIC_URL')}>
</label>
<label>${escapeHtml(tr('platform.setup.host_domain'))}${lockHint('PLATFORM_HOST_DOMAIN')}
  <input name="host_domain" value="${escapeHtml(hostDomainVal)}"${ro('PLATFORM_HOST_DOMAIN')}>
</label>
<h2>${escapeHtml(tr('platform.setup.admin_section'))}</h2>
<label>${escapeHtml(tr('platform.setup.admin_handle'))}
  <input name="admin_handle" autocomplete="username" required maxlength="31" pattern="[a-z0-9][a-z0-9_\\-]*" value="${escapeHtml(values['admin_handle'] ?? 'admin')}">
</label>
<label>${escapeHtml(tr('platform.setup.admin_display_name'))}
  <input name="admin_display_name" autocomplete="nickname" required maxlength="64" value="${escapeHtml(values['admin_display_name'] ?? 'Admin')}">
</label>
<label>${escapeHtml(tr('platform.setup.admin_password'))}
  <input name="admin_password" type="password" autocomplete="new-password" required minlength="${PASSWORD_MIN_LENGTH}" maxlength="${PASSWORD_MAX_LENGTH}">
</label>
<label>${escapeHtml(tr('platform.setup.admin_password_confirm'))}
  <input name="admin_password_confirm" type="password" autocomplete="new-password" required minlength="${PASSWORD_MIN_LENGTH}" maxlength="${PASSWORD_MAX_LENGTH}">
</label>
<details${databaseUrlVal || oauthVal ? ' open' : ''}>
  <summary>${escapeHtml(tr('platform.setup.storage_section'))} &amp; OAuth</summary>
  <div style="display:grid;gap:10px;margin-top:10px">
    <label>${escapeHtml(tr('platform.setup.database_url'))}${lockHint('PLATFORM_DATABASE_URL')}
      <input name="database_url" placeholder="${escapeHtml(tr('platform.setup.storage_sqlite'))}" value="${escapeHtml(databaseUrlVal)}"${ro('PLATFORM_DATABASE_URL')}>
    </label>
    <label>${escapeHtml(tr('platform.setup.database_schema'))}${lockHint('PLATFORM_DATABASE_SCHEMA')}
      <input name="database_schema" value="${escapeHtml(databaseSchemaVal)}"${ro('PLATFORM_DATABASE_SCHEMA')}>
    </label>
    <label>${escapeHtml(tr('platform.setup.signup_label'))}${lockHint('PLATFORM_SIGNUP')}
      <select name="signup"${envLocked.has('PLATFORM_SIGNUP') ? ' disabled' : ''}>
        <option value="closed"${signupVal !== 'open' ? ' selected' : ''}>${escapeHtml(tr('platform.setup.signup_closed'))}</option>
        <option value="open"${signupVal === 'open' ? ' selected' : ''}>${escapeHtml(tr('platform.setup.signup_open'))}</option>
      </select>
    </label>
    <label>${escapeHtml(tr('platform.setup.oauth_optional'))}${lockHint('PLATFORM_OAUTH_PROVIDERS')}
      <textarea name="oauth_providers" placeholder="[]"${ro('PLATFORM_OAUTH_PROVIDERS')}>${escapeHtml(oauthVal)}</textarea>
    </label>
  </div>
</details>
<button type="submit">${escapeHtml(tr('platform.setup.submit'))}</button>
</form>
</main></body></html>`
    })
    res.writeHead(status, { ...SETUP_HEADERS, 'content-type': 'text/html; charset=utf-8' })
    res.end(html)
  }

  const handleSetup = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const pathname = (req.url ?? '/').split('?')[0]!
    if (req.method === 'GET' && pathname === '/platform/health') {
      res.writeHead(200, { ...SETUP_HEADERS, 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ status: 'setup_required' }))
      return
    }
    if (pathname.startsWith('/platform/')) {
      res.writeHead(503, { ...SETUP_HEADERS, 'content-type': 'application/json; charset=utf-8' })
      res.end(
        JSON.stringify({
          error: { code: 'setup_required', message: 'Platform setup is not complete.' },
        }),
      )
      return
    }
    if (req.method === 'GET' && pathname === '/setup') {
      renderSetupPage(req, res, 200, {})
      return
    }
    if (req.method === 'POST' && pathname === '/setup') {
      if (!sameOriginHost(req)) {
        res.writeHead(403, { ...SETUP_HEADERS, 'content-type': 'text/plain; charset=utf-8' })
        res.end('Forbidden')
        return
      }
      const locale = localeAskedBy(req.headers['accept-language'] as string | undefined)
      const fields = await readFormFields(req)
      const errors: string[] = []
      const givenToken = fields['setup_token']?.trim() ?? ''
      if (!sameSecret(givenToken, setupToken)) {
        errors.push(withLocale(locale, () => tr('platform.setup.error_invalid_token')))
      }
      const adminHandle = (fields['admin_handle'] ?? '').trim().toLowerCase()
      const adminDisplayName = (fields['admin_display_name'] ?? '').trim() || adminHandle
      const adminPassword = fields['admin_password'] ?? ''
      const adminPasswordConfirm = fields['admin_password_confirm'] ?? ''
      if (!HANDLE_PATTERN.test(adminHandle)) {
        errors.push(withLocale(locale, () => tr('platform.setup.error_invalid_handle')))
      }
      if (adminPassword.length < PASSWORD_MIN_LENGTH) {
        errors.push(withLocale(locale, () => tr('platform.setup.error_password_short')))
      } else if (adminPassword.length > PASSWORD_MAX_LENGTH) {
        errors.push(withLocale(locale, () => tr('platform.setup.error_password_long')))
      } else if (adminPassword !== adminPasswordConfirm) {
        errors.push(withLocale(locale, () => tr('platform.setup.error_password_mismatch')))
      }

      const nextPersisted: PersistedPlatformConfig = {}
      if (!envLocked.has('PLATFORM_PUBLIC_URL') && fields['public_url']?.trim())
        nextPersisted.public_url = fields['public_url'].trim()
      if (!envLocked.has('PLATFORM_HOST_DOMAIN') && fields['host_domain']?.trim())
        nextPersisted.host_domain = fields['host_domain'].trim()
      if (!envLocked.has('PLATFORM_SEALING_SECRET'))
        nextPersisted.sealing_secret = randomBytes(32).toString('base64url')
      if (!envLocked.has('PLATFORM_DATABASE_URL') && fields['database_url']?.trim())
        nextPersisted.database_url = fields['database_url'].trim()
      if (!envLocked.has('PLATFORM_DATABASE_SCHEMA') && fields['database_schema']?.trim())
        nextPersisted.database_schema = fields['database_schema'].trim()
      if (!envLocked.has('PLATFORM_SIGNUP')) {
        nextPersisted.signup = fields['signup'] === 'open' ? 'open' : 'closed'
      }
      if (!envLocked.has('PLATFORM_OAUTH_PROVIDERS') && fields['oauth_providers']?.trim()) {
        const providerProblems: string[] = []
        const parsed: OutsideProvider[] = parseOutsideProviders(
          fields['oauth_providers'].trim(),
          (problem) => providerProblems.push(problem),
        )
        if (providerProblems.length) errors.push(...providerProblems)
        else if (parsed.length) nextPersisted.oauth_providers = parsed
      }

      const { mergedEnv: candidateEnv } = mergeEnvWithPersisted(env, nextPersisted)
      let candidateConfig: ServerConfig | undefined
      if (errors.length === 0) {
        try {
          candidateConfig = readConfig(candidateEnv, { cwd, allowExistingAccounts: true })
        } catch (err) {
          if (err instanceof ConfigError) errors.push(...err.problems)
          else errors.push(withLocale(locale, () => tr('platform.setup.error_failed')))
        }
      }
      if (errors.length > 0 || !candidateConfig) {
        renderSetupPage(req, res, 400, fields, errors)
        return
      }

      if (completing) {
        await completing
        res.writeHead(303, { ...SETUP_HEADERS, location: '/' }).end()
        return
      }

      let handoffNonce = ''
      completing = (async () => {
        const opened = await openHost(candidateConfig!)
        try {
          let adminAccount = await opened.platform.accounts.findAccountByHandle(
            adminHandle,
            candidateConfig!.hostDomain,
          )
          if (!adminAccount) {
            adminAccount = await opened.platform.accounts.createAccount({
              handle: adminHandle,
              home_domain: candidateConfig!.hostDomain,
              home_platform_node_id: opened.im.identity.node_id,
              kind: 'human',
              display_name: adminDisplayName,
              host_role: 'admin',
            })
          } else {
            adminAccount = await opened.platform.accounts.setHostRole(
              adminAccount.account_id,
              'admin',
            )
          }
          await opened.platform.accounts.setLocalPassword(adminAccount.account_id, adminPassword)
          nextPersisted.initialized_at = new Date().toISOString()
          await savePersistedConfig(dataDir, nextPersisted)
          liveHost = opened
          liveConfig = candidateConfig!
          detachWs = opened.platform.host.attach(server)
          currentMode = 'live'
          handoffNonce = opened.platform.signIn.issueAutoSignIn(adminAccount.account_id)
          log.info('The platform host completed browser setup and is now live', undefined, {
            public_url: candidateConfig!.publicUrl,
            host_domain: candidateConfig!.hostDomain,
            storage: opened.store.dialect,
          })
        } catch (err) {
          await opened.stop().catch(() => undefined)
          throw err
        }
      })()

      try {
        await completing
      } catch (err) {
        completing = null
        log.error('Platform browser setup failed', err)
        renderSetupPage(req, res, 500, fields, [
          withLocale(locale, () => tr('platform.setup.error_failed')),
        ])
        return
      }

      const redirectTo = handoffNonce ? `/oauth/handoff/${handoffNonce}` : '/'
      res.writeHead(303, { ...SETUP_HEADERS, location: redirectTo }).end()
      return
    }
    res.writeHead(302, { ...SETUP_HEADERS, location: '/setup' }).end()
  }

  const server: Server = createServer((req, res) => {
    if (currentMode === 'live' && liveHost) {
      liveHost.platform.handle(req, res)
      return
    }
    void handleSetup(req, res).catch((err) => {
      log.error('Unhandled setup request error', err)
      if (!res.headersSent) {
        res.writeHead(500, { ...SETUP_HEADERS, 'content-type': 'text/plain; charset=utf-8' })
        res.end('Internal server error')
      }
    })
  })

  const address = await new Promise<AddressInfo>((resolve, reject) => {
    server.once('error', reject)
    server.listen(listen.port, listen.host, () => resolve(server.address() as AddressInfo))
  })
  const baseUrl = `http://${writtenHost(listen.host, address.port)}`
  const setupUrl = `${baseUrl}/setup`
  log.info('The platform server is waiting for first-run browser setup', undefined, {
    setup_url: setupUrl,
    data_dir: dataDir,
  })
  options.onSetupToken?.(setupToken, setupUrl)
  if (!options.onSetupToken) {
    process.stderr.write(
      `\nPlatform setup required.\n  Open:  ${setupUrl}\n  Token: ${setupToken}\n\n`,
    )
  }

  const buildLiveView = (): PlatformServer | null => {
    if (currentMode !== 'live' || !liveHost || !liveConfig) return null
    const hostRef = liveHost
    const cfgRef = liveConfig
    return {
      config: cfgRef,
      store: hostRef.store,
      im: hostRef.im,
      platform: hostRef.platform,
      url: baseUrl,
      a2aUrl: `${cfgRef.publicUrl}/a2a`,
      close: closeAll,
    }
  }

  const closeAll = async (): Promise<void> => {
    detachWs?.()
    detachWs = null
    server.closeAllConnections()
    await new Promise<void>((done) => server.close(() => done()))
    if (liveHost) {
      await liveHost.stop()
      liveHost = null
    }
  }

  return {
    get mode() {
      return currentMode
    },
    url: baseUrl,
    setupUrl,
    liveServer: buildLiveView,
    close: closeAll,
  }
}
