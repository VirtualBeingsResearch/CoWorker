import { readFileSync } from 'node:fs'
import { createServer as createHttpsServer } from 'node:https'
import { createServer as createTcpServer, type AddressInfo } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  createSafeFetch,
  isPrivateAddress,
  resolveOutboundTarget,
  type AddressLookup,
} from '../../src/auth/oauth-client.js'
import { isPlatformError } from '../../src/errors.js'

/** What the safe fetch may be given as a body, as its own type says. */
type Sent = NonNullable<NonNullable<Parameters<ReturnType<typeof createSafeFetch>>[1]>['body']>

const tls = path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/tls')
const ca = readFileSync(path.join(tls, 'ca-cert.pem'))

const PUBLIC: AddressLookup = async () => [{ address: '93.184.216.34', family: 4 }]
const PRIVATE: AddressLookup = async () => [{ address: '10.0.0.5', family: 4 }]
const REBIND: AddressLookup = async () => [
  { address: '93.184.216.34', family: 4 },
  { address: '192.168.1.20', family: 4 },
]

/** The code a target is refused with, or `allowed` when it is not. */
async function outcome(raw: string, lookup?: AddressLookup, allowedHosts?: string[]) {
  try {
    const target = await resolveOutboundTarget(raw, { ...(lookup ? { lookup } : {}), allowedHosts })
    return `allowed ${target.address}`
  } catch (error) {
    return isPlatformError(error) ? error.code : 'not a platform error'
  }
}

describe('TC-SEC-04: an outbound request never reaches a private address', () => {
  it('knows which addresses only a private network can reach', () => {
    for (const address of [
      '127.0.0.1',
      '10.0.0.1',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      'fc00::1',
      'fd12:3456:789a::1',
      'fe80::1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.1',
      '::ffff:a00:1',
      '64:ff9b::a00:1',
      '2001:db8::1',
      '2002::1',
      'not-an-address',
    ])
      expect(isPrivateAddress(address), address).toBe(true)
    for (const address of [
      '8.8.8.8',
      '1.1.1.1',
      '93.184.216.34',
      '172.32.0.1',
      '172.15.255.255',
      '100.63.255.255',
      '2606:4700::1111',
      '64:ff9b::808:808',
      '::ffff:808:808',
      '2001:4860:4860::8888',
    ])
      expect(isPrivateAddress(address), address).toBe(false)
  })

  it('refuses loopback, link-local metadata, private ranges and plain HTTP without a lookup', async () => {
    let lookups = 0
    const counting: AddressLookup = async () => {
      lookups += 1
      return [{ address: '93.184.216.34', family: 4 }]
    }
    for (const url of [
      'http://127.0.0.1',
      'http://169.254.169.254/latest/meta-data/',
      'https://127.0.0.1/oauth/token',
      'https://169.254.169.254/latest/meta-data/iam/security-credentials/',
      'https://10.0.0.1/',
      'https://172.20.0.1/',
      'https://192.168.0.1/',
      'https://[::1]/',
      'http://[::1]/',
      'https://[::ffff:127.0.0.1]/',
      'https://[fd00::1]/',
      'https://100.100.100.200/',
      'ftp://idp.example.test/',
      'file:///etc/passwd',
      'not a url',
      'https://user:password@idp.example.test/',
    ])
      expect(await outcome(url, counting), url).toBe('ssrf_target_blocked')
    // Not one of these reached a name server.
    expect(lookups).toBe(0)
  })

  it('refuses a name whose address is private, including one that resolves to both', async () => {
    expect(
      await outcome('https://idp.example.test/.well-known/openid-configuration', PRIVATE),
    ).toBe('ssrf_target_blocked')
    expect(await outcome('https://rebind.example.test/', REBIND)).toBe('ssrf_target_blocked')
    expect(
      await outcome('https://idp.example.test/', async () => {
        throw new Error('ENOTFOUND')
      }),
    ).toBe('ssrf_target_blocked')
    expect(await outcome('https://idp.example.test/', async () => [])).toBe('ssrf_target_blocked')
    // A public address is resolved to the address the request will use.
    expect(await outcome('https://idp.example.test/.well-known/openid-configuration', PUBLIC)).toBe(
      'allowed 93.184.216.34',
    )
  })

  it('lets an administrator place a provider in the private network by name, never by scheme', async () => {
    expect(
      await outcome('https://keycloak.internal/realms/main', PRIVATE, ['keycloak.internal']),
    ).toBe('allowed 10.0.0.5')
    // Only the listed name is let in; another name on the same address is not.
    expect(await outcome('https://other.internal/', PRIVATE, ['keycloak.internal'])).toBe(
      'ssrf_target_blocked',
    )
    // Listing a name does not relax the HTTPS requirement.
    expect(await outcome('http://keycloak.internal/', PRIVATE, ['keycloak.internal'])).toBe(
      'ssrf_target_blocked',
    )
  })
})

describe('the safe fetch', () => {
  let counting: ReturnType<typeof createTcpServer>
  let countingPort = 0
  let connections = 0
  let secure: ReturnType<typeof createHttpsServer>
  let securePort = 0
  const seen: string[] = []

  beforeAll(async () => {
    counting = createTcpServer()
    counting.on('connection', () => {
      connections += 1
    })
    await new Promise<void>((resolve) => counting.listen(0, '127.0.0.1', resolve))
    countingPort = (counting.address() as AddressInfo).port

    secure = createHttpsServer(
      {
        key: readFileSync(path.join(tls, 'server-key.pem')),
        cert: readFileSync(path.join(tls, 'server-cert.pem')),
      },
      (req, res) => {
        seen.push(`${req.method} ${req.url} ${req.headers['x-test'] ?? ''}`)
        if (req.url === '/redirect-internal') {
          res.writeHead(302, { location: `https://secret.internal:${securePort}/metadata` })
          res.end()
          return
        }
        if (req.url === '/redirect-listed') {
          res.writeHead(302, { location: `https://other.example.test:${securePort}/metadata` })
          res.end()
          return
        }
        if (req.url === '/declared-large') {
          res.writeHead(200, { 'content-length': '4096' })
          res.end('{}'.padEnd(4096, ' '))
          return
        }
        if (req.url === '/large') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ issuer: 'x'.repeat(4_000) }))
          return
        }
        if (req.url === '/hang') return
        // Says back what a request with a body carried.
        if (req.url === '/echo') {
          let body = ''
          req.setEncoding('utf8')
          req.on('data', (chunk: string) => (body += chunk))
          req.on('end', () => {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ method: req.method, body }))
          })
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ issuer: 'https://idp.example.test' }))
      },
    )
    await new Promise<void>((resolve) => secure.listen(0, '127.0.0.1', resolve))
    securePort = (secure.address() as AddressInfo).port
  })

  afterAll(async () => {
    await new Promise((resolve) => counting.close(resolve))
    secure.closeAllConnections()
    await new Promise((resolve) => secure.close(resolve))
  })

  const loopback: AddressLookup = async () => [{ address: '127.0.0.1', family: 4 }]
  /** A GET as the client sends one: no body, and a redirect left to the caller. */
  const GET = (headers: Record<string, string> = {}) => ({
    method: 'GET',
    headers,
    body: undefined,
    redirect: 'manual' as const,
  })
  const codeOf = async (run: () => Promise<unknown>) => {
    try {
      await run()
      return 'fetched'
    } catch (error) {
      return isPlatformError(error) ? error.code : 'not a platform error'
    }
  }

  it('sends nothing to a private address: not one connection is opened', async () => {
    // The name resolves to this very machine, where a listener counts connections.
    const fetch = createSafeFetch({ lookup: loopback })
    const before = connections
    expect(
      await codeOf(() => fetch(`https://secret.internal:${countingPort}/metadata`, GET())),
    ).toBe('ssrf_target_blocked')
    expect(await codeOf(() => fetch(`http://127.0.0.1:${countingPort}/metadata`, GET()))).toBe(
      'ssrf_target_blocked',
    )
    expect(connections).toBe(before)
  })

  it('reaches a listed provider and sends the request it was given', async () => {
    const fetch = createSafeFetch({ lookup: loopback, allowedHosts: ['idp.example.test'], ca })
    const response = await fetch(
      `https://idp.example.test:${securePort}/.well-known/openid-configuration`,
      GET({ accept: 'application/json', 'x-test': 'sent' }),
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ issuer: 'https://idp.example.test' })
    expect(seen.at(-1)).toBe('GET /.well-known/openid-configuration sent')
  })

  it('sends the body a request is given, in each of the shapes a client sends one', async () => {
    const fetch = createSafeFetch({ lookup: loopback, allowedHosts: ['idp.example.test'], ca })
    const post = (body: unknown) =>
      fetch(`https://idp.example.test:${securePort}/echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: body as Sent,
        redirect: 'manual',
      }).then(async (response) => response.json() as Promise<Record<string, unknown>>)
    // A token request's form is a `URLSearchParams`, as `openid-client` sends it.
    expect(
      await post(new URLSearchParams({ grant_type: 'authorization_code', code: 'c d' })),
    ).toEqual({
      method: 'POST',
      body: 'grant_type=authorization_code&code=c+d',
    })
    expect(await post('{"a":1}')).toEqual({ method: 'POST', body: '{"a":1}' })
    expect(await post(new TextEncoder().encode('bytes'))).toEqual({ method: 'POST', body: 'bytes' })
    // A body that cannot be sent fails the request at once, and leaves none open.
    const started = Date.now()
    expect(await codeOf(() => post({ not: 'sendable' }))).toBe('internal_error')
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('checks each redirect before following it', async () => {
    const fetch = createSafeFetch({
      lookup: loopback,
      allowedHosts: ['idp.example.test', 'other.example.test'],
      ca,
    })
    const get = (url: string) => fetch(url, GET())
    // The first hop is listed; the hop it points at is not.
    expect(
      await codeOf(() => get(`https://idp.example.test:${securePort}/redirect-internal`)),
    ).toBe('ssrf_target_blocked')
    expect(seen.some((line) => line.includes('secret.internal'))).toBe(false)
    // A listed hop is followed.
    const response = await get(`https://idp.example.test:${securePort}/redirect-listed`)
    expect(response.status).toBe(200)
    expect(seen.at(-1)).toBe('GET /metadata ')
  })

  it('cuts a response off at the size limit, stated or measured', async () => {
    const get = (url: string, maxBytes: number) =>
      createSafeFetch({ lookup: loopback, allowedHosts: ['idp.example.test'], ca, maxBytes })(
        url,
        GET(),
      )
    const base = `https://idp.example.test:${securePort}`
    // The limit is enforced as the body is read, so nothing large is ever buffered.
    await expect((await get(`${base}/declared-large`, 1024)).json()).rejects.toThrow('larger than')
    await expect((await get(`${base}/large`, 1024)).json()).rejects.toThrow('larger than')
    const within = await get(`${base}/large`, 8_000)
    expect(((await within.json()) as { issuer: string }).issuer.length).toBe(4_000)
  })

  it('gives up after the timeout', async () => {
    const fetch = createSafeFetch({
      lookup: loopback,
      allowedHosts: ['idp.example.test'],
      ca,
      timeoutMs: 300,
    })
    await expect(fetch(`https://idp.example.test:${securePort}/hang`, GET())).rejects.toThrow()
  })
})
