/**
 * The single-page client answered from a host's own `http.Server` — a CoWorker
 * server's, whose console and platform answer raw requests through one
 * listener — under one prefix, beside everything else the host answers.
 *
 *   GET  /platform-ui/            the page
 *   GET  /platform-ui             sent on to the address above, where the page's files are found from
 *   GET  /platform-ui/app.js      a file of the client, as it was built
 *   GET  /platform-ui/anything    the page again: the client routes itself
 *
 * Only a browser opening a page, or asking for a file of the client, is
 * answered; everything else under the prefix is the host's own "not here".
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { existsSync } from 'node:fs'
import path from 'node:path'
import {
  asksForPage,
  canonicalLoopbackRedirect,
  fileUnder,
  handedOver,
  handedOverHeaders,
  pagePolicy,
  SANDBOX_POLICY,
  webFileOf,
  webHeaders,
  withWebClientId,
} from './webFiles.js'

export interface WebClientOptions {
  /** Where the client was built: a directory holding `index.html`. */
  dir: string
  /** The `http(s)://` address the host is reached at. The page may talk to it, and to nobody else. */
  origin: string
  /** The client the host told its provider about. Written into the page, in place of the one it was built with. */
  clientId: string
}

/** The prefix the client is answered under. */
export const WEB_PREFIX = '/platform-ui'

/** Whether a request-target is under the client's prefix: read off the target alone. */
export const isUnderWebPrefix = (url: string): boolean => {
  const at = (url.split('?')[0] ?? '').split('#')[0] ?? ''
  return at === WEB_PREFIX || at.startsWith(`${WEB_PREFIX}/`)
}

/** The host's own "not here": one line, in the language the browser asks for. */
export const refuseWeb = (response: ServerResponse, said: string): void => {
  const body = Buffer.from(said, 'utf8')
  response.writeHead(404, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': String(body.byteLength),
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
  })
  response.end(body)
}

/**
 * The client under `dir`, or `null` when nothing was built there: a host
 * told no directory, or told one that holds no page, serves no client.
 */
export function webClientOf(
  options: WebClientOptions,
  say: { notFound(acceptLanguage: string | undefined): string },
): { answer(request: IncomingMessage, response: ServerResponse): Promise<void> } | null {
  const root = path.resolve(options.dir)
  if (!existsSync(path.join(root, 'index.html'))) return null
  const policy = pagePolicy(options.origin)
  const index = path.join(root, 'index.html')

  const refused = (request: IncomingMessage, response: ServerResponse): void =>
    refuseWeb(response, say.notFound(request.headers['accept-language']))

  const send = async (
    file: string,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    const asset = await webFileOf(file)
    if (!asset) return refused(request, response)
    const head = request.method === 'HEAD'
    let bytes = asset.bytes
    // The page is sent with the client the host was told about; the file on the disk stays as it was built.
    if (file === index)
      bytes = new Uint8Array(
        Buffer.from(
          withWebClientId(Buffer.from(asset.bytes).toString('utf8'), options.clientId),
          'utf8',
        ),
      )
    // A file a browser could open as a page of its own — a drawing, another
    // page — is handed over to be saved, and nothing in it runs here.
    const handed = handedOver(file, index)
    response.writeHead(200, {
      ...webHeaders({ bytes, type: asset.type }, handed ? SANDBOX_POLICY : policy, 'no-cache'),
      ...(handed ? handedOverHeaders(file) : {}),
    })
    response.end(head ? undefined : Buffer.from(bytes))
  }

  return {
    async answer(request, response) {
      const url = request.url ?? '/'
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405, { allow: 'GET, HEAD', 'content-length': '0' })
        response.end()
        return
      }
      const { pathname, search } = new URL(url, 'http://placeholder.invalid')
      if (!pathname.startsWith(`${WEB_PREFIX}/`) && pathname !== WEB_PREFIX)
        return refused(request, response)
      const normalizedTarget =
        pathname === WEB_PREFIX ? `${WEB_PREFIX}/${search}` : `${pathname}${search}`
      const canonicalTarget = canonicalLoopbackRedirect(
        request.headers.host,
        options.origin,
        normalizedTarget,
      )
      if (canonicalTarget) {
        response.writeHead(307, {
          location: canonicalTarget,
          'content-length': '0',
          'cache-control': 'no-store',
        })
        response.end()
        return
      }
      // The page finds its files relative to its own address. Asked for
      // without the slash, a browser would look for `./app.js` at the host's
      // root, where it is not; it is sent on to the address the page lives at.
      if (pathname === WEB_PREFIX) {
        response.writeHead(308, {
          location: `${WEB_PREFIX}/${search}`,
          'content-length': '0',
          'cache-control': 'no-store',
        })
        response.end()
        return
      }
      const under = pathname.slice(WEB_PREFIX.length)
      const file = under ? fileUnder(root, under) : null
      if (file && (await webFileOf(file))) return send(file, request, response)
      return asksForPage(request.method ?? '', request.headers.accept, pathname)
        ? send(index, request, response)
        : refused(request, response)
    },
  }
}
