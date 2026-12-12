/*
 * A host with something in it, answering on a real port to a real page: the
 * interface bundled as the web page bundles it, served beside the platform's
 * own routes, and Chromium to open it with.
 *
 * Nothing stands between the page and the host: the platform's routes, its
 * two channels and the page's three files are answered by one server, laid
 * out as the Coworker host lays them out, and the page talks to it the way it
 * talks to any host.
 */
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Hono } from 'hono'
import { getRequestListener } from '@hono/node-server'
import { build } from 'esbuild'
import { chromium, type BrowserType, type Page } from 'playwright'
import type { AccountRecord } from '../../../platform-core/src/account.js'
import { fill, type Filled } from '../../../platform-core/test/host/migration/content.js'
import { openMoveHost, type MoveHost } from '../../../platform-core/test/host/migration/harness.js'
import { parseUri } from '../../src/client/uri.js'

const here = path.dirname(fileURLToPath(import.meta.url))
/** The package, whose sources the page is bundled from. */
const root = path.resolve(here, '..', '..')

export interface Shown {
  readonly host: MoveHost
  /** The node whose rooms the host keeps. */
  readonly node: string
  readonly owner: AccountRecord
  readonly peer: AccountRecord
  /** An account that is a partner, not a person. Shown exactly as the others are. */
  readonly partner: AccountRecord
  readonly filled: Filled
  readonly url: string
  /** Closes the page's server, and the host behind it. */
  close(): Promise<void>
}

/** Whether Chromium was installed for the tests that open a page (`pnpm browser:install`). */
export const ready = (): boolean => {
  try {
    return existsSync(chromium.executablePath())
  } catch {
    return false
  }
}

export const browser = (): BrowserType => chromium

/** Opens a Space filled as a team would leave it, on a host a page can reach. */
export async function show(options: { chats?: boolean } = {}): Promise<Shown> {
  const host = await openMoveHost(options)
  const owner = await host.account('nick')
  const peer = await host.account('alex')
  const partner = await host.account('coworker', 'agent')
  const space = await host.openSpace(owner, 'Core Engineering Space')
  const filled = await fill(host, owner, peer, space.space_id)

  // The page as the web client's build makes it: one script, one stylesheet.
  const bundled = await build({
    absWorkingDir: root,
    entryPoints: ['test/browser/entry.tsx'],
    bundle: true,
    write: false,
    format: 'iife',
    target: 'chrome120',
    outdir: path.join(here, 'out'),
    define: { 'process.env.NODE_ENV': '"development"' },
    logLevel: 'silent',
  })
  const script = bundled.outputFiles.find((file) => file.path.endsWith('.js'))?.text ?? ''
  const style = bundled.outputFiles.find((file) => file.path.endsWith('.css'))?.text ?? ''
  const page =
    '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/app.css"></head><body><div id="platform-ui"></div><script src="/app.js"></script></body></html>'
  const files: Record<string, [string, string]> = {
    '/': ['text/html; charset=utf-8', page],
    '/app.js': ['text/javascript; charset=utf-8', script],
    '/app.css': ['text/css; charset=utf-8', style],
  }

  // The platform where a host puts it, and the two channels on the same port.
  const listener = getRequestListener(new Hono().route('/platform', host.platform.app).fetch)
  const server: Server = createServer((request, response) => {
    const url = request.url ?? '/'
    if (url === '/platform' || url.startsWith('/platform/')) return listener(request, response)
    const found = files[url.split('?')[0] ?? '']
    if (!found) {
      response.writeHead(404)
      response.end()
      return
    }
    response.writeHead(200, { 'content-type': found[0], 'cache-control': 'no-store' })
    response.end(found[1])
  })
  const detach = host.platform.host.attach(server)
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return {
    host,
    node: host.host.node_id,
    owner,
    peer,
    partner,
    filled,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      detach()
      server.closeAllConnections()
      await new Promise<void>((done) => server.close(() => done()))
      await host.close()
    },
  }
}

/** A page's address for an account: its token in the query, which only a test would do. */
export async function pageFor(
  shown: Shown,
  who: AccountRecord,
  hash: string,
  locale = 'zh-CN',
  more: Record<string, string> = {},
): Promise<string> {
  const token = await shown.host.token(who)
  const asked = new URLSearchParams({ token, locale, ...more })
  return `${shown.url}/?${asked}${hash}`
}

export const hashOf = {
  overview: (spaceId: string): string => `#/space/${spaceId}`,
  doc: (spaceId: string, docId: string): string => `#/space/${spaceId}/doc/${docId}`,
  work: (spaceId: string, itemId: string): string => `#/space/${spaceId}/work/${itemId}`,
  board: (spaceId: string, projectId: string): string => `#/space/${spaceId}/board/${projectId}`,
  drive: (spaceId: string): string => `#/space/${spaceId}/drive`,
  inbox: (): string => '#/inbox',
  settings: (): string => '#/settings',
  migration: (spaceId: string): string => `#/space/${spaceId}/migration`,
  room: (spaceId: string, roomId: string): string => `#/space/${spaceId}/room/${roomId}`,
}

/** The id at the end of an address, as its kind writes it: the object's own, or the project's. */
export const idOf = (uri: string): string => {
  const address = parseUri(uri)
  if (!address) return ''
  return address.kind === 'project'
    ? (address.project_id ?? '')
    : address.kind === 'proposal'
      ? (address.proposal_id ?? '')
      : (address.object_id ?? '')
}

/**
 * Keeps a picture of a page, when `PLATFORM_UI_SHOTS` names a directory to
 * keep them in: to see what a test saw without opening a browser. Nothing is
 * written otherwise.
 */
export async function picture(page: Page, name: string): Promise<void> {
  const dir = process.env['PLATFORM_UI_SHOTS']
  if (!dir) return
  await mkdir(dir, { recursive: true })
  await page.screenshot({ path: path.join(dir, `${name}.png`) })
}
