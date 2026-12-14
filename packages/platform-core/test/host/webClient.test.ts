/**
 * The single-page client answered from a host's own `http.Server`, as a
 * CoWorker server answers it beside its console: what is given, what is
 * refused, and what can never be reached through it.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  isUnderWebPrefix,
  refuseWeb,
  webClientOf,
  WEB_PREFIX,
  type WebClientOptions,
} from '../../src/host/webClient.js'
import {
  asksForPage,
  canonicalLoopbackRedirect,
  fileUnder,
  handedOver,
  handedOverHeaders,
  pagePolicy,
  SANDBOX_POLICY,
  withWebClientId,
} from '../../src/host/webFiles.js'

const ORIGIN = 'https://team.example'
const PAGE =
  '<!doctype html><html><head><meta charset="utf-8"><meta name="platform-web-client-id" content="built-with"></head><body><div id="platform-ui"></div><script type="module" src="./app.js"></script></body></html>'
const SCRIPT = 'export const where = "/platform/v1"\n'
/** A drawing a browser would open as a page of its own, with a script in it. */
const DRAWING = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'

let dir: string
let server: Server
let url: string
/** The language each refusal was said in. */
const askedIn: (string | undefined)[] = []

/** What a CoWorker server says where nothing of its own is: one line, in the language asked for. */
const said = {
  notFound: (acceptLanguage: string | undefined): string => {
    askedIn.push(acceptLanguage)
    return acceptLanguage?.startsWith('zh') ? '这里没有这个页面。' : 'There is nothing here.'
  },
}

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'platform-web-'))
  await writeFile(path.join(dir, 'index.html'), PAGE)
  await writeFile(path.join(dir, 'app.js'), SCRIPT)
  await writeFile(path.join(dir, 'mark.svg'), DRAWING)
  const options: WebClientOptions = { dir, origin: ORIGIN, clientId: 'coworker-web' }
  const client = webClientOf(options, said)
  if (!client) throw new Error('the client was not found where it was built')
  server = createServer((request, response) => void client.answer(request, response))
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()))
  await rm(dir, { recursive: true, force: true })
})

const ask = async (
  target: string,
  headers: Record<string, string> = {},
  method = 'GET',
): Promise<Response> => fetch(`${url}${target}`, { method, headers, redirect: 'manual' })

describe('the client under its prefix', () => {
  it('is the page a browser opens, with the client the host was told about', async () => {
    const answer = await ask(`${WEB_PREFIX}/`, { accept: 'text/html' })
    expect(answer.status).toBe(200)
    expect(answer.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(await answer.text()).toBe(withWebClientId(PAGE, 'coworker-web'))
    expect(withWebClientId(PAGE, 'coworker-web')).toContain('content="coworker-web"')
    // The file on the disk says what it was built with.
    expect(await readFile(path.join(dir, 'index.html'), 'utf8')).toBe(PAGE)
  })

  it('is the page again at any address the client routes itself', async () => {
    for (const at of ['/space/spc_1', '/inbox', '/settings']) {
      const answer = await ask(`${WEB_PREFIX}${at}`, { accept: 'text/html,application/xhtml+xml' })
      expect(answer.status).toBe(200)
      expect(await answer.text()).toBe(withWebClientId(PAGE, 'coworker-web'))
    }
  })

  it('is sent on to the address its files are found from, when asked for without the slash', async () => {
    // The page finds `./app.js` relative to its own address: at `/platform-ui`
    // a browser would ask the host's root for it, where it is not.
    const answer = await ask(`${WEB_PREFIX}?from=link`, { accept: 'text/html' })
    expect(answer.status).toBe(308)
    expect(answer.headers.get('location')).toBe(`${WEB_PREFIX}/?from=link`)
    expect(await answer.text()).toBe('')
    const head = await ask(WEB_PREFIX, {}, 'HEAD')
    expect(head.status).toBe(308)
    expect(head.headers.get('location')).toBe(`${WEB_PREFIX}/`)
    // A redirect answers a read, and nothing is written to.
    expect((await ask(WEB_PREFIX, {}, 'POST')).status).toBe(405)
  })

  it('is a file of the client as it was built, and as nothing else', async () => {
    const answer = await ask(`${WEB_PREFIX}/app.js`)
    expect(answer.status).toBe(200)
    expect(answer.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(answer.headers.get('content-length')).toBe(String(Buffer.byteLength(SCRIPT)))
    expect(answer.headers.get('x-content-type-options')).toBe('nosniff')
    expect(answer.headers.get('cache-control')).toBe('no-cache')
    expect(await answer.text()).toBe(SCRIPT)
    const head = await ask(`${WEB_PREFIX}/app.js`, {}, 'HEAD')
    expect(head.status).toBe(200)
    expect(await head.text()).toBe('')
  })

  it('lets the page talk to its own host and to nobody else, and be framed by nobody', async () => {
    const policy = pagePolicy(ORIGIN)
    expect(policy).toContain("default-src 'self'")
    expect(policy).toContain("script-src 'self'")
    expect(policy).toContain("object-src 'none'")
    expect(policy).toContain("frame-ancestors 'none'")
    expect(policy).toContain("connect-src 'self' ws://team.example wss://team.example")
    expect(policy).not.toContain('http:')
    // A call is made from the page: its camera and microphone are its own to ask for.
    const answer = await ask(`${WEB_PREFIX}/`, { accept: 'text/html' })
    expect(answer.headers.get('content-security-policy')).toBe(policy)
    expect(answer.headers.get('permissions-policy')).toBe(
      'camera=(self), microphone=(self), geolocation=()',
    )
  })

  it('hands over a file a browser would open as a page, and nothing in it runs', async () => {
    const answer = await ask(`${WEB_PREFIX}/mark.svg`)
    expect(answer.status).toBe(200)
    expect(answer.headers.get('content-disposition')).toBe('attachment; filename="mark.svg"')
    expect(answer.headers.get('content-security-policy')).toBe(SANDBOX_POLICY)
    expect(answer.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await answer.text()).toBe(DRAWING)
  })

  it('is never a way out of the directory it was built into', async () => {
    await writeFile(path.join(dir, '..', 'platform-web-secret.txt'), 'outside')
    try {
      for (const at of [
        '/../platform-web-secret.txt',
        '/%2e%2e/platform-web-secret.txt',
        '/..%2fplatform-web-secret.txt',
        '/..%5cplatform-web-secret.txt',
        '/%00.txt',
      ]) {
        const answer = await ask(`${WEB_PREFIX}${at}`, { accept: 'text/html' })
        expect(answer.status, at).toBe(404)
        expect(await answer.text(), at).not.toContain('outside')
      }
    } finally {
      await rm(path.join(dir, '..', 'platform-web-secret.txt'), { force: true })
    }
    expect(fileUnder(dir, '/../platform-web-secret.txt')).toBeNull()
    expect(fileUnder(dir, '/a/../../x')).toBeNull()
    expect(fileUnder(dir, '/a%5cb')).toBeNull()
    expect(fileUnder(dir, '/%00')).toBeNull()
    expect(fileUnder(dir, '/%zz')).toBeNull()
    expect(fileUnder(dir, '/app.js')).toBe(path.join(dir, 'app.js'))
  })

  it('says "not here" in the language the browser asks for, and as nothing but text', async () => {
    askedIn.length = 0
    const answer = await ask(`${WEB_PREFIX}/missing.js`, { 'accept-language': 'zh-CN,zh;q=0.9' })
    expect(answer.status).toBe(404)
    expect(answer.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(answer.headers.get('x-content-type-options')).toBe('nosniff')
    expect(await answer.text()).toBe('这里没有这个页面。')
    // Read from the language the browser asks for, and not from what it accepts.
    expect(askedIn).toEqual(['zh-CN,zh;q=0.9'])
    // A file that is not there is not the page either, whatever asks for it.
    expect((await ask(`${WEB_PREFIX}/missing.js`, { accept: 'text/html' })).status).toBe(404)
  })

  it('is asked for, and not written to', async () => {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH'] as const) {
      const answer = await ask(`${WEB_PREFIX}/`, {}, method)
      expect(answer.status, method).toBe(405)
      expect(answer.headers.get('allow'), method).toBe('GET, HEAD')
    }
  })

  it('serves nothing where nothing was built', async () => {
    expect(
      webClientOf({ dir: path.join(dir, 'nowhere'), origin: ORIGIN, clientId: 'x' }, said),
    ).toBeNull()
  })

  it('knows its own prefix, and what is a page and what is a file', () => {
    for (const at of ['/platform-ui', '/platform-ui/', '/platform-ui/app.js', '/platform-ui/inbox'])
      expect(isUnderWebPrefix(at), at).toBe(true)
    for (const at of ['/platform', '/platform-ui-2/x', '/api/platform-ui', '/platform/v1/me'])
      expect(isUnderWebPrefix(at), at).toBe(false)
    expect(asksForPage('GET', 'text/html', '/space/spc_1')).toBe(true)
    expect(asksForPage('GET', 'text/html', '/app.js')).toBe(false)
    expect(asksForPage('GET', '*/*', '/space/spc_1')).toBe(false)
    expect(asksForPage('HEAD', 'text/html', '/space/spc_1')).toBe(false)
    // Only the page is shown: anything else a browser would open as a page is handed over.
    expect(handedOver(path.join(dir, 'mark.svg'), path.join(dir, 'index.html'))).toBe(true)
    expect(handedOver(path.join(dir, 'index.html'), path.join(dir, 'index.html'))).toBe(false)
    expect(handedOver(path.join(dir, 'app.js'), path.join(dir, 'index.html'))).toBe(false)
    // Its name is its own, reduced to what every filesystem and every header can carry.
    expect(handedOverHeaders(path.join(dir, 'a', 'drawings 中文 v2.svg'))).toEqual({
      'content-disposition': 'attachment; filename="drawings_v2.svg"',
    })
  })

  it('refuses as text, as the host itself refuses elsewhere', () => {
    const said: { status: number; headers: Record<string, string>; body: string } = {
      status: 0,
      headers: {},
      body: '',
    }
    const response = {
      writeHead(status: number, headers: Record<string, string>) {
        said.status = status
        said.headers = headers
      },
      end(body?: unknown) {
        said.body = String(body ?? '')
      },
    } as unknown as ServerResponse
    refuseWeb(response, '<script>alert(1)</script>')
    expect(said.status).toBe(404)
    expect(said.headers['content-type']).toBe('text/plain; charset=utf-8')
    expect(said.headers['x-content-type-options']).toBe('nosniff')
    expect(said.body).toBe('<script>alert(1)</script>')
  })

  it('redirects alternate loopback aliases to the canonical OIDC loopback origin', () => {
    expect(
      canonicalLoopbackRedirect('localhost:8000', 'http://127.0.0.1:8000', '/platform-ui/'),
    ).toBe('http://127.0.0.1:8000/platform-ui/')
    expect(
      canonicalLoopbackRedirect('[::1]:8000', 'http://127.0.0.1:8000', '/oauth/handoff/abc'),
    ).toBe('http://127.0.0.1:8000/oauth/handoff/abc')
    expect(
      canonicalLoopbackRedirect('127.0.0.1:8000', 'http://127.0.0.1:8000', '/platform-ui/'),
    ).toBeNull()
    expect(
      canonicalLoopbackRedirect('192.168.1.5:8000', 'http://127.0.0.1:8000', '/platform-ui/'),
    ).toBeNull()
    expect(
      canonicalLoopbackRedirect('localhost:9000', 'http://127.0.0.1:8000', '/platform-ui/'),
    ).toBeNull()
    expect(
      canonicalLoopbackRedirect('127.0.0.1:8000', 'https://team.example', '/platform-ui/'),
    ).toBeNull()
    expect(
      canonicalLoopbackRedirect('localhost:8000', 'http://127.0.0.1:8000', '//evil.example/'),
    ).toBe('http://127.0.0.1:8000/')
  })
})
