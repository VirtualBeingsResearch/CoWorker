/**
 * The pages the built-in provider sends a browser to: to sign in, and to
 * consent to what a client asks for.
 *
 * A host with a public address keeps no password of its own. An account is
 * proved one of two ways here:
 *
 *  - by an outside provider the host was configured to trust, which is how
 *    everyone signs in once the host has one;
 *  - by the host's bootstrap secret, once, which opens the first account on a
 *    host that has none — so a team can start without an identity provider
 *    and add one afterwards.
 *
 * A login that matches nobody opens an account only where the host allows it,
 * and a login that matches an account by email alone is refused: a shared
 * email is never a merge (see `AccountService`).
 *
 * Everything here is answered under the provider's interaction route, where
 * the provider's own cookie is sent. That cookie names the interaction, a
 * page's address names it too, and the two have to agree — so a page opened
 * for one browser cannot finish a login that another started.
 */
import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tr, withLocale, type SUPPORTED_LOCALES } from '@coworker/i18n'
import * as client from 'openid-client'
import type Provider from 'oidc-provider'
import { actorOf, type AccountKind, type AccountRecord } from '../account.js'
import type { AccountService, ExternalIdentity } from '../auth/accounts.js'
import type { SafeOutboundPolicy } from '../auth/addresses.js'
import { OIDC_ROUTES } from '../auth/oidc/provider.js'
import {
  beginAuthorization,
  discoverExternalProvider,
  finishAuthorization,
  type PendingAuthorization,
} from '../auth/oauth-client.js'
import { isPlatformError, PlatformError } from '../errors.js'
import type { AuditRecorder } from '../kernel/audit.js'
import type { OauthProviderStore } from '../storage/oauthProviders.js'

type Locale = (typeof SUPPORTED_LOCALES)[number]

/** How long a browser has to come back from an outside provider. */
export const SIGNIN_PENDING_TTL_MS = 10 * 60_000
/** A bootstrap secret is at least this long, because it is compared and never stretched. */
export const BOOTSTRAP_TOKEN_MIN_LENGTH = 32
/** Everything a sign-in page reads from a browser is a small form. */
const FORM_MAX_BYTES = 8 * 1024

export interface SignInOptions {
  /** The built-in provider, whose interactions these pages finish. */
  provider: Provider
  accounts: AccountService
  /** The outside providers an account may leave for. */
  providers: OauthProviderStore
  /** Unseals what the host sealed: a provider's client secret. */
  unseal(sealed: string): string
  /** Where an outside provider may be reached for its documents and keys. */
  outbound?: SafeOutboundPolicy
  /** Where the browser is, as `https://team-a.com`. A provider sends it back here. */
  origin: string
  /** What an account opened on these pages is named by. */
  home: { domain: string; node_id: string }
  /** Whether a login that matches nobody opens an account. */
  signup: 'open' | 'closed'
  /** The secret that opens the first account on a host that has none. */
  bootstrapToken?: string
  /** Clients of this host itself. What they ask for is granted without a page. */
  firstParty: readonly string[]
  audit?: AuditRecorder
  now?: () => number
  /** Told of a failure these pages did not raise themselves. */
  onError?: (error: unknown) => void
}

type Interaction = Awaited<ReturnType<Provider['interactionDetails']>>

/** Why a sign-in was not completed, in a code a page can say. */
class Refused extends Error {
  constructor(readonly reason: string) {
    super(reason)
    this.name = 'SignInRefused'
  }
}

/**
 * The refusals a page is sent back with, in its address. Anything else there
 * is not said: an address is written by whoever writes it.
 */
const SAID_ON_PAGE = new Set([
  'bootstrap_refused',
  'signup_closed',
  'email_matches',
  'login_refused',
  'provider_refused',
  'unknown_state',
  'unknown_provider',
  'provider_unreachable',
])

const refusalIn = (req: IncomingMessage, origin: string): string | undefined => {
  const error = new URL(req.url ?? '/', origin).searchParams.get('error') ?? ''
  return SAID_ON_PAGE.has(error) ? error : undefined
}

interface PendingSignIn {
  slug: string
  uid: string
  redirect_uri: string
  authorization: PendingAuthorization
  config: client.Configuration
  expires_at: number
}

const PAGE_HEADERS = {
  'cache-control': 'no-store',
  'content-security-policy':
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  // Keep the interaction URL private across origins, but allow Chromium to
  // send the Origin of our own form POST rather than an opaque Origin: null.
  'referrer-policy': 'same-origin',
  'x-content-type-options': 'nosniff',
}

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (char) => {
    const entities: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }
    return entities[char]!
  })

const send = (
  res: ServerResponse,
  status: number,
  type: 'text/html' | 'text/plain',
  body: string,
  returnTo?: string,
): void => {
  const headers = { ...PAGE_HEADERS }
  if (returnTo) {
    // Chromium also checks redirects from a form POST against form-action.
    // Only admit the origin of the provider-validated client redirect URI.
    const callback = new URL(returnTo)
    if (/^https?:\/\/(?:[a-z0-9._-]+|\[[a-f0-9:]+\])(?::[0-9]+)?$/i.test(callback.origin)) {
      headers['content-security-policy'] = headers['content-security-policy'].replace(
        "form-action 'self'",
        `form-action 'self' ${callback.origin}`,
      )
    }
  }
  res.writeHead(status, { ...headers, 'content-type': `${type}; charset=utf-8` })
  res.end(body)
}

/**
 * The one language a browser is answered in: the first it asks for that is
 * had here. Every page a host writes itself is answered in it.
 */
export function localeAskedBy(acceptLanguage: string | undefined): Locale {
  for (const part of String(acceptLanguage ?? '').split(',')) {
    const tag = part.trim().split(';')[0]!.toLowerCase()
    if (tag.startsWith('zh')) return 'zh-CN'
    if (tag.startsWith('en')) return 'en'
  }
  return 'zh-CN'
}

const localeOf = (req: IncomingMessage): Locale =>
  localeAskedBy(req.headers['accept-language'] as string | undefined)

/** The fields of a small form, or of a small JSON object. Nothing larger is read. */
async function readFields(req: IncomingMessage): Promise<Record<string, string>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > FORM_MAX_BYTES) throw new Refused('too_large')
    chunks.push(chunk as Buffer)
  }
  const body = Buffer.concat(chunks).toString('utf8')
  if (
    String(req.headers['content-type'] ?? '')
      .split(';')[0]!
      .trim() !== 'application/json'
  )
    return Object.fromEntries(new URLSearchParams(body))
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return {}
  }
  const fields: Record<string, string> = {}
  if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed))
    for (const [name, value] of Object.entries(parsed))
      if (typeof value === 'string') fields[name] = value
  return fields
}

/** Whether a request that changes something comes from a page of this host. */
const fromOwnPage = (req: IncomingMessage, origin: string): boolean => {
  const source = req.headers['origin']
  // A browser says where a POST comes from; something that is not a browser says nothing.
  return source === undefined || source === origin
}

/** Reads a secret without saying how much of it was right. */
const sameSecret = (given: string, secret: string): boolean => {
  const a = Buffer.from(given)
  const b = Buffer.from(secret)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** A handle as a provider's username leaves it: small letters, digits, `-` and `_`. */
const handleOf = (preferred: string): string => {
  const slug = preferred
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 31)
    .replace(/[^a-z0-9]$/, '')
  return slug || 'member'
}

const STYLE = `
:root{color-scheme:light dark}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f7f9;color:#1c1f23;
font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif}
main{box-sizing:border-box;width:min(420px,100% - 32px);padding:32px 28px;background:#fff;
border:1px solid #e3e6ea;border-radius:14px}
h1{margin:0 0 4px;font-size:22px}p{margin:0 0 16px;color:#5b6470}
form{display:grid;gap:10px;margin:0 0 16px}label{display:grid;gap:4px;font-size:14px}
input,select{box-sizing:border-box;width:100%;padding:10px 12px;font:inherit;border:1px solid #c9cfd6;
border-radius:8px;background:inherit;color:inherit}
button,.button{display:block;box-sizing:border-box;width:100%;padding:10px 12px;font:inherit;text-align:center;
text-decoration:none;border:1px solid #1c1f23;border-radius:8px;background:#1c1f23;color:#fff;cursor:pointer}
.button{background:#fff;color:inherit;margin:0 0 10px}
hr{border:0;border-top:1px solid #e3e6ea;margin:16px 0}
.error{padding:10px 12px;margin:0 0 16px;border:1px solid #e5484d;border-radius:8px;color:#c62a3a}
ul{margin:0 0 16px;padding-left:20px}
@media (prefers-color-scheme:dark){body{background:#111417;color:#e8eaed}
main{background:#1a1d21;border-color:#2a2f35}p{color:#a3abb5}button{background:#e8eaed;color:#111417;
border-color:#e8eaed}.button{background:#1a1d21;border-color:#3a4048}input,select{border-color:#3a4048}}
`

export class SignInPages {
  /** Each leaving, by the state the provider has to bring back. */
  private readonly pending = new Map<string, PendingSignIn>()
  /** Accounts are opened one at a time, so that two requests never both find none. */
  private opening: Promise<unknown> = Promise.resolve()

  constructor(private readonly options: SignInOptions) {
    if (
      options.bootstrapToken !== undefined &&
      options.bootstrapToken.length < BOOTSTRAP_TOKEN_MIN_LENGTH
    )
      throw PlatformError.invalid('bootstrapToken', 'too_short')
  }

  /** Answers one request made under the provider's interaction route. */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', this.options.origin)
      const parts = url.pathname.slice(`${OIDC_ROUTES.interaction}/`.length).split('/')
      // Static per-provider callback registered with external OAuth/OIDC IdPs:
      // bridges back into the interaction-scoped path where oidc-provider's cookie is sent.
      if (
        req.method === 'GET' &&
        parts[0] === 'signin' &&
        parts[2] === 'callback' &&
        parts.length === 3
      )
        return this.bridgeCallback(res, parts[1]!, url)
      const uid = parts[0] ?? ''
      if (req.method === 'GET' && parts.length === 1) return await this.show(req, res, uid)
      // A page of another site is not answered, whatever it posts.
      if (req.method === 'POST' && !fromOwnPage(req, this.options.origin))
        return send(res, 403, 'text/plain', 'Forbidden')
      if (req.method === 'POST' && parts[1] === 'bootstrap')
        return await this.bootstrap(req, res, uid)
      if (req.method === 'GET' && parts[1] === 'signin' && parts.length === 3)
        return await this.leave(req, res, uid, parts[2]!)
      if (req.method === 'GET' && parts[1] === 'signin' && parts[3] === 'callback')
        return await this.returned(req, res, uid, parts[2]!, url)
      if (req.method === 'POST' && parts[1] === 'consent')
        return await this.consent(req, res, uid, true)
      if (req.method === 'POST' && parts[1] === 'decline')
        return await this.consent(req, res, uid, false)
      return send(res, 404, 'text/plain', 'Not found')
    } catch (error) {
      if (res.headersSent) return
      if (!(error instanceof Refused)) this.options.onError?.(error)
      const reason = error instanceof Refused ? error.reason : 'failed'
      // A refusal is said on the page the browser came from, for as long as that page is still open.
      const parts = (req.url ?? '').split('?')[0]!.split('/')
      const uid = parts[3] ?? ''
      if (await this.isOpen(req, res, uid))
        return void res
          .writeHead(303, {
            ...PAGE_HEADERS,
            location: `${OIDC_ROUTES.interaction}/${encodeURIComponent(uid)}?error=${encodeURIComponent(reason)}`,
          })
          .end()
      this.page(res, 400, localeOf(req), {
        error: reason,
        ...(isPlatformError(error) ? { said: error.message } : {}),
      })
    }
  }

  /** Stops remembering the leavings that never came back. */
  forgetExpired(): void {
    const now = this.now()
    for (const [state, entry] of this.pending)
      if (entry.expires_at <= now) this.pending.delete(state)
  }

  close(): void {
    this.pending.clear()
  }

  private now(): number {
    return (this.options.now ?? Date.now)()
  }

  /** The interaction a request carries, read only for the page it was opened for. */
  private async details(
    req: IncomingMessage,
    res: ServerResponse,
    uid: string,
  ): Promise<Interaction> {
    let details: Interaction
    try {
      details = await this.options.provider.interactionDetails(req, res)
    } catch {
      throw new Refused('expired')
    }
    // The cookie names one interaction and the address names another: not this browser's.
    if (details.uid !== uid) throw new Refused('mismatched')
    return details
  }

  private async isOpen(req: IncomingMessage, res: ServerResponse, uid: string): Promise<boolean> {
    try {
      return (await this.options.provider.interactionDetails(req, res)).uid === uid
    } catch {
      return false
    }
  }

  private async show(req: IncomingMessage, res: ServerResponse, uid: string): Promise<void> {
    const details = await this.details(req, res, uid)
    const locale = localeOf(req)
    // What this host's own client asks for needs nobody's consent.
    if (
      details.prompt.name === 'consent' &&
      this.options.firstParty.includes(String(details.params.client_id))
    )
      return this.consent(req, res, uid, true)
    const base = `${OIDC_ROUTES.interaction}/${encodeURIComponent(uid)}`
    if (details.prompt.name === 'consent') return this.showConsent(res, locale, base, details)

    const offered = await this.options.providers.list({ enabledOnly: true })
    const bootstrap = this.options.bootstrapToken !== undefined && (await this.nobodyCanSignIn())
    const body = withLocale(locale, () => {
      const buttons = offered
        .map(
          ({ slug, display_name }) =>
            `<a class="button" href="${escapeHtml(base)}/signin/${encodeURIComponent(slug)}">${escapeHtml(
              tr('platform.signin.signin_with', { provider: display_name }),
            )}</a>`,
        )
        .join('')
      const form = bootstrap
        ? `<hr><p>${escapeHtml(tr('platform.signin.open_first'))}</p>
<form method="post" action="${escapeHtml(base)}/bootstrap">
<label>${escapeHtml(tr('platform.signin.handle'))}<input name="handle" autocomplete="username" required maxlength="31" pattern="[A-Za-z0-9][A-Za-z0-9_\\-]*"></label>
<label>${escapeHtml(tr('platform.signin.display_name'))}<input name="display_name" autocomplete="nickname" required maxlength="64"></label>
<label>${escapeHtml(tr('platform.signin.account_kind_label'))}<select name="kind"><option value="human">${escapeHtml(
            tr('platform.signin.account_kind.human'),
          )}</option><option value="agent">${escapeHtml(
            tr('platform.signin.account_kind.agent'),
          )}</option></select></label>
<label>${escapeHtml(tr('platform.signin.token'))}<input name="token" type="password" autocomplete="off" required></label>
<button type="submit">${escapeHtml(tr('platform.signin.open'))}</button></form>`
        : ''
      const nothing = form || buttons ? '' : `<p>${escapeHtml(tr('platform.signin.no_way'))}</p>`
      return `<p>${escapeHtml(
        tr('platform.signin.host', { host: new URL(this.options.origin).host }),
      )}</p>${buttons}${form}${nothing}`
    })
    this.page(res, 200, locale, {
      body,
      ...(bootstrap && typeof details.params.redirect_uri === 'string'
        ? { returnTo: details.params.redirect_uri }
        : {}),
      ...(refusalIn(req, this.options.origin)
        ? { error: refusalIn(req, this.options.origin) }
        : {}),
    })
  }

  private showConsent(
    res: ServerResponse,
    locale: Locale,
    base: string,
    details: Interaction,
  ): void {
    const asked = details.prompt.details
    const scopes = [
      ...((asked.missingOIDCScope as string[] | undefined) ?? []),
      ...Object.values(
        (asked.missingResourceScopes as Record<string, string[]> | undefined) ?? {},
      ).flat(),
    ]
    const body = withLocale(locale, () => {
      const who = String(details.params.client_id ?? '')
      const items = scopes
        .map((scope) => {
          const known = [
            'openid',
            'profile',
            'email',
            'offline_access',
            'platform:read',
            'platform:write',
          ]
          const label = known.includes(scope)
            ? tr(`platform.signin.scope.${scope.replace(':', '_')}`)
            : scope
          return `<li>${escapeHtml(label)}</li>`
        })
        .join('')
      return `<p>${escapeHtml(tr('platform.signin.consent.asks', { client: who }))}</p><ul>${items}</ul>
<form method="post" action="${escapeHtml(base)}/consent"><button type="submit">${escapeHtml(
        tr('platform.signin.consent.allow'),
      )}</button></form>
<form method="post" action="${escapeHtml(base)}/decline"><button type="submit" class="button">${escapeHtml(
        tr('platform.signin.consent.deny'),
      )}</button></form>`
    })
    this.page(res, 200, locale, {
      titleKey: 'platform.signin.consent.title',
      body,
      ...(typeof details.params.redirect_uri === 'string'
        ? { returnTo: details.params.redirect_uri }
        : {}),
    })
  }

  /** The one page every answer here is a variant of. */
  /**
   * Whether nobody can sign in to this host yet. An account a host made for
   * its own agent is not a way in — nobody signs in to it — so the first
   * person still opens the first account with the secret.
   */
  private nobodyCanSignIn(): Promise<boolean> {
    return this.options.accounts.hasHumanAccount(this.options.home.node_id).then((has) => !has)
  }

  private page(
    res: ServerResponse,
    status: number,
    locale: Locale,
    content: { titleKey?: string; body?: string; error?: string; said?: string; returnTo?: string },
  ): void {
    const html = withLocale(locale, () => {
      const title = tr(content.titleKey ?? 'platform.signin.title')
      const said = content.error
        ? tr(`platform.signin.error.${content.error}`)
        : (content.said ?? '')
      const error = said ? `<p class="error" role="alert">${escapeHtml(said)}</p>` : ''
      return `<!doctype html>
<html lang="${locale}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style></head>
<body><main><h1>${escapeHtml(title)}</h1>${error}${content.body ?? ''}</main></body></html>`
    })
    send(res, status, 'text/html', html, content.returnTo)
  }

  /** Opens the first account with the host's bootstrap secret, and signs it in. */
  private async bootstrap(req: IncomingMessage, res: ServerResponse, uid: string): Promise<void> {
    const fields = await readFields(req)
    const details = await this.details(req, res, uid)
    if (details.prompt.name !== 'login') throw new Refused('expired')
    const secret = this.options.bootstrapToken
    const kind = fields['kind'] ?? 'human'
    if (
      secret === undefined ||
      !sameSecret(fields['token'] ?? '', secret) ||
      (kind !== 'human' && kind !== 'agent')
    )
      throw new Refused('bootstrap_refused')
    const handle = fields['handle'] ?? ''
    const display_name = fields['display_name'] ?? ''
    const account = await this.oneAtATime(async () => {
      // The secret opens a host that has nobody, and nothing else.
      if (!(await this.nobodyCanSignIn())) throw new Refused('bootstrap_refused')
      const opened = await this.options.accounts.createAccount({
        handle,
        home_domain: this.options.home.domain,
        home_platform_node_id: this.options.home.node_id,
        kind: kind as AccountKind,
        display_name: display_name || handle,
      })
      await this.record(opened, 'account.open', { how: 'bootstrap' })
      return opened
    })
    await this.signedIn(req, res, details, account)
  }

  /** Sends the browser to an outside provider. */
  private async leave(
    req: IncomingMessage,
    res: ServerResponse,
    uid: string,
    slug: string,
  ): Promise<void> {
    const details = await this.details(req, res, uid)
    if (details.prompt.name !== 'login') throw new Refused('expired')
    const provider = await this.options.providers.getBySlug(slug)
    if (!provider?.enabled) throw new Refused('unknown_provider')
    const secret = provider.client_secret_enc ? this.options.unseal(provider.client_secret_enc) : ''
    let config: client.Configuration
    try {
      config = await discoverExternalProvider({
        issuer_url: provider.issuer_url,
        client_id: provider.client_id,
        ...(secret ? { clientAuthentication: client.ClientSecretPost(secret) } : {}),
        ...(this.options.outbound ? { policy: this.options.outbound } : {}),
      })
    } catch (error) {
      this.options.onError?.(error)
      throw new Refused('provider_unreachable')
    }
    const redirect_uri = `${this.options.origin}${OIDC_ROUTES.interaction}/signin/${encodeURIComponent(slug)}/callback`
    const authorization = await beginAuthorization(config, {
      redirect_uri,
      scope: ['openid', 'profile', 'email', ...provider.scopes.split(/\s+/).filter(Boolean)]
        .filter((scope, at, all) => all.indexOf(scope) === at)
        .join(' '),
    })
    this.forgetExpired()
    this.pending.set(authorization.state, {
      slug,
      uid,
      redirect_uri,
      authorization,
      config,
      expires_at: this.now() + SIGNIN_PENDING_TTL_MS,
    })
    res.writeHead(302, { ...PAGE_HEADERS, location: authorization.url.toString() }).end()
  }

  /** Bridges a static external IdP callback back onto the interaction-scoped path so the provider cookie is sent. */
  private bridgeCallback(res: ServerResponse, slug: string, url: URL): void {
    const state = url.searchParams.get('state') ?? ''
    const entry = this.pending.get(state)
    if (!entry || entry.slug !== slug || entry.expires_at <= this.now())
      throw new Refused('unknown_state')
    const target = `${OIDC_ROUTES.interaction}/${encodeURIComponent(entry.uid)}/signin/${encodeURIComponent(slug)}/callback${url.search}`
    res.writeHead(302, { ...PAGE_HEADERS, location: target }).end()
  }

  /** Reads what the outside provider sent the browser back with, and signs an account in. */
  private async returned(
    req: IncomingMessage,
    res: ServerResponse,
    uid: string,
    slug: string,
    url: URL,
  ): Promise<void> {
    const state = url.searchParams.get('state') ?? ''
    const entry = this.pending.get(state)
    // Read once, whatever comes of it.
    this.pending.delete(state)
    const details = await this.details(req, res, uid)
    if (details.prompt.name !== 'login') throw new Refused('expired')
    if (!entry || entry.uid !== uid || entry.slug !== slug || entry.expires_at <= this.now())
      throw new Refused('unknown_state')
    if (url.searchParams.has('error')) throw new Refused('provider_refused')
    let tokens: Awaited<ReturnType<typeof finishAuthorization>>
    try {
      // Match the exact static redirect_uri originally sent to the external provider.
      const callbackUrl = new URL(entry.redirect_uri)
      callbackUrl.search = url.search
      tokens = await finishAuthorization(entry.config, callbackUrl, entry.authorization)
    } catch (error) {
      this.options.onError?.(error)
      throw new Refused('login_refused')
    }
    const claims = tokens.claims() as Record<string, unknown>
    const subject = claims['sub']
    if (typeof subject !== 'string' || !subject) throw new Refused('login_refused')
    const account = await this.accountFor(
      {
        issuer: entry.config.serverMetadata().issuer as string,
        subject,
        ...(typeof claims['email'] === 'string' ? { verified_email: claims['email'] } : {}),
        email_verified: claims['email_verified'] === true,
      },
      claims,
    )
    await this.signedIn(req, res, details, account)
  }

  /** The account an outside login is, opened where the host allows it and nobody is. */
  private async accountFor(
    identity: ExternalIdentity,
    claims: Record<string, unknown>,
  ): Promise<AccountRecord> {
    let login: Awaited<ReturnType<AccountService['loginWithExternalIdentity']>>
    try {
      login = await this.options.accounts.loginWithExternalIdentity(identity)
    } catch (error) {
      // An unverified email that matches an account proves nothing, and is not a way in.
      if (isPlatformError(error) && error.code === 'oauth_email_unverified_merge_blocked')
        throw new Refused('email_matches')
      if (isPlatformError(error) && error.code === 'auth_token_family_revoked')
        throw new Refused('login_refused')
      throw error
    }
    if (login.status === 'authenticated') return login.account
    // A shared email asks the person to confirm; that is done signed in, in account settings.
    if (login.status === 'confirmation_required') throw new Refused('email_matches')
    if (this.options.signup === 'closed') throw new Refused('signup_closed')
    const preferred = claims['preferred_username']
    const name = claims['name']
    const picture = claims['picture']
    const base = handleOf(typeof preferred === 'string' ? preferred : '')
    const home = this.options.home
    return this.oneAtATime(async () => {
      let opened: AccountRecord | undefined
      // A name another account already has is not taken from it: the next one is used.
      for (let attempt = 0; attempt < 50 && !opened; attempt += 1) {
        const handle = attempt === 0 ? base : `${base.slice(0, 28)}-${attempt + 1}`
        opened = await this.options.accounts
          .createAccount({
            handle,
            home_domain: home.domain,
            home_platform_node_id: home.node_id,
            kind: 'human',
            display_name:
              (typeof name === 'string' && name) ||
              (typeof preferred === 'string' && preferred) ||
              handle,
            ...(typeof picture === 'string' && /^https?:\/\//.test(picture)
              ? { avatar_url: picture }
              : {}),
          })
          .catch((error: unknown) => {
            if (isPlatformError(error) && error.details?.['handle'] === 'handle_taken')
              return undefined
            throw error
          })
      }
      if (!opened) throw new Refused('failed')
      await this.options.accounts.linkIdentity(opened.account_id, identity)
      await this.record(opened, 'account.open', { how: 'external', issuer: identity.issuer })
      return opened
    })
  }

  private async signedIn(
    req: IncomingMessage,
    res: ServerResponse,
    details: Interaction,
    account: AccountRecord,
  ): Promise<void> {
    await this.record(account, 'account.signin', {
      session: details.session?.accountId ? 'again' : 'new',
    })
    await this.options.provider.interactionFinished(
      req,
      res,
      { login: { accountId: account.account_id } },
      { mergeWithLastSubmission: false },
    )
  }

  /** Grants, or refuses, what a client asked for. */
  private async consent(
    req: IncomingMessage,
    res: ServerResponse,
    uid: string,
    allow: boolean,
  ): Promise<void> {
    await readFields(req)
    const details = await this.details(req, res, uid)
    if (details.prompt.name !== 'consent') throw new Refused('expired')
    const { provider } = this.options
    if (!allow)
      return void provider.interactionFinished(
        req,
        res,
        { error: 'access_denied', error_description: 'access denied by the account' },
        { mergeWithLastSubmission: false },
      )
    const clientId = String(details.params.client_id)
    const grant =
      details.grantId !== undefined
        ? await provider.Grant.find(details.grantId)
        : new provider.Grant({ accountId: String(details.session?.accountId), clientId })
    if (!grant) throw new Refused('expired')
    const asked = details.prompt.details
    for (const scope of (asked.missingOIDCScope as string[] | undefined) ?? [])
      grant.addOIDCScope(scope)
    for (const [resource, scopes] of Object.entries(
      (asked.missingResourceScopes as Record<string, string[]> | undefined) ?? {},
    ))
      grant.addResourceScope(resource, scopes.join(' '))
    await provider.interactionFinished(
      req,
      res,
      { consent: { grantId: await grant.save() } },
      { mergeWithLastSubmission: true },
    )
  }

  /** Runs what opens an account after everything that opened one before it. */
  private async oneAtATime<T>(open: () => Promise<T>): Promise<T> {
    const run = this.opening.then(open)
    this.opening = run.catch(() => undefined)
    return run
  }

  private record(
    account: AccountRecord,
    action: string,
    after: Record<string, unknown>,
  ): Promise<void> {
    return (
      this.options.audit?.record({
        actor: actorOf(account),
        space_id: '',
        action,
        target_uri: `account:${account.account_id}`,
        after: JSON.stringify(after),
      }) ?? Promise.resolve()
    )
  }
}
