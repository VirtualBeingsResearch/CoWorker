/**
 * The single-page client, served from the directory it was built into.
 *
 * A file is answered as itself and nothing else. A path names one file under
 * the directory and is never a way out of it; what is sent is read as what
 * its own bytes say and never run as a page from here; and the page may load
 * its own scripts, its own styles and this host, and nothing from anywhere
 * else.
 *
 * An address the client routes itself — a Space, an object — gets the one
 * page, so that a link to it opens it. An address that belongs to the host's
 * API and is not there stays a 404, and is never answered with the page.
 *
 * How a file is found, read and headed is `@coworker/platform-core/host`'s:
 * a CoWorker server serves the same client, under its console, the same way.
 */
import path from 'node:path'
import type { Context, Hono } from 'hono'
import { tr, withLocale } from '@coworker/i18n'
import {
  asksForPage,
  canonicalLoopbackRedirect,
  fileUnder,
  handedOver,
  handedOverHeaders,
  localeAskedBy,
  pagePolicy,
  SANDBOX_POLICY,
  WEB_RESERVED,
  webFileOf,
  webHeaders,
  withWebClientId,
} from '@coworker/platform-core/host'

export { fileUnder, pagePolicy }

/** What the host answers itself, and never hands to the client's page. */
export const RESERVED = WEB_RESERVED

/** The host's own "not here": one line, in the language the browser asks for. */
export const notHere = (c: Context): Response =>
  withLocale(localeAskedBy(c.req.header('accept-language')), () => {
    const message = tr('platform.server.not_found')
    return new Response(message, {
      status: 404,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
      },
    })
  })

/**
 * Serves the client built into `dir` at every address that is not the host's
 * own. A file is found by its path; anything else a browser opens is the one
 * page.
 */
export function mountWebClient(
  app: Hono,
  options: { dir: string; origin: string; clientId?: string },
): void {
  const policy = pagePolicy(options.origin)
  const root = path.resolve(options.dir)
  const index = path.join(root, 'index.html')

  const send = async (file: string, c: Context, cache: string): Promise<Response> => {
    const asset = await webFileOf(file)
    if (!asset) return notHere(c)
    // The page is sent with the client the host was told about; the file on the disk stays as it was built.
    const bytes =
      file === index && options.clientId
        ? new Uint8Array(
            Buffer.from(
              withWebClientId(Buffer.from(asset.bytes).toString('utf8'), options.clientId),
              'utf8',
            ),
          )
        : asset.bytes
    // A file a browser could open as a page of its own — a drawing, another
    // page — is handed over to be saved, and nothing in it runs here.
    const handed = handedOver(file, index)
    return new Response(
      c.req.method === 'HEAD'
        ? null
        : (bytes as unknown as ConstructorParameters<typeof Response>[0]),
      {
        status: 200,
        headers: {
          ...webHeaders({ bytes, type: asset.type }, handed ? SANDBOX_POLICY : policy, cache),
          ...(handed ? handedOverHeaders(file) : {}),
        },
      },
    )
  }

  app.get('/', (c) => {
    const { pathname, search } = new URL(c.req.url)
    const canonicalTarget = canonicalLoopbackRedirect(
      c.req.header('host'),
      options.origin,
      `${pathname}${search}`,
    )
    if (canonicalTarget) return c.redirect(canonicalTarget, 307)
    return send(index, c, 'no-cache')
  })
  app.get('/*', async (c) => {
    const { pathname, search } = new URL(c.req.url)
    if (RESERVED.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)))
      return notHere(c)
    const canonicalTarget = canonicalLoopbackRedirect(
      c.req.header('host'),
      options.origin,
      `${pathname}${search}`,
    )
    if (canonicalTarget) return c.redirect(canonicalTarget, 307)
    const file = fileUnder(root, pathname)
    // What is under `assets/` is named by what is in it, and is never asked for again.
    if (file) {
      const found = await webFileOf(file)
      if (found)
        return send(
          file,
          c,
          pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
        )
    }
    return asksForPage(c.req.method, c.req.header('accept'), pathname)
      ? send(index, c, 'no-cache')
      : notHere(c)
  })
}

/**
 * What the root of a host without a client says: that this is a platform
 * host, and where it is asked how it is.
 */
export function mountLanding(app: Hono): void {
  app.get('/', (c) =>
    withLocale(localeAskedBy(c.req.header('accept-language')), () =>
      c.text(tr('platform.server.landing'), 200, {
        'content-type': 'text/plain; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
      }),
    ),
  )
}
