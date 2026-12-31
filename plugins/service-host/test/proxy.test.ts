import { createServer, type Server } from 'node:http'
import { connect } from 'node:net'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanRequestHeaders, proxyHttp, ServiceConnections } from '../src/proxy.js'
import { proxyUpgrade } from '../src/plugin.js'
import type { HostedServiceSpec } from '../src/types.js'

const servers: Server[] = []
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeAllConnections()
      return new Promise<void>((resolve) => server.close(() => resolve()))
    }),
  )
})
async function listen(server: Server): Promise<URL> {
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing listener address')
  return new URL(`http://127.0.0.1:${address.port}`)
}
const spec: HostedServiceSpec = {
  slug: 'demo',
  name: 'Demo',
  mode: 'external',
  access: 'authenticated',
  enabled: true,
  stripPrefix: true,
  createdAt: '',
  updatedAt: '',
}

describe('hosted service HTTP proxy', () => {
  it('preserves application bearer auth and host-only cookies on isolated subdomains', async () => {
    const target = await listen(
      createServer((req, res) => {
        expect(req.headers.authorization).toBe('Bearer application-token')
        res.writeHead(302, {
          location: '/apps/demo/login',
          'set-cookie': [
            'application=ok; Domain=example.test; HttpOnly; Path=/',
            '_cw_svc_session=poison; Path=/',
          ],
        })
        res.end()
      }),
    )
    const request = new Request('https://demo.example.test/', {
      headers: { authorization: 'Bearer application-token' },
    })
    const response = await proxyHttp(request, spec, target, '/', '', undefined, false, false)
    expect(response.headers.getSetCookie()).toEqual(['application=ok; HttpOnly; Path=/'])
    expect(response.headers.get('location')).toBe('/apps/demo/login')
    await response.body?.cancel()
    const pathResponse = await proxyHttp(
      request,
      spec,
      target,
      '/apps/demo/',
      '/apps/demo',
      undefined,
      false,
      false,
    )
    expect(pathResponse.headers.get('location')).toBe('/apps/demo/login')
    expect(pathResponse.headers.getSetCookie()).toEqual([])
    await pathResponse.body?.cancel()
  })

  it('keeps new connections tracked when an older revoked socket closes later', () => {
    const connections = new ServiceConnections()
    const releaseOld = connections.track('demo', () => {})
    connections.close('demo')
    let closed = false
    connections.track('demo', () => {
      closed = true
    })
    releaseOld()
    connections.close('demo')
    expect(closed).toBe(true)
  })

  it('removes credentials and hop headers and replaces spoofed forwarding headers', () => {
    const headers = cleanRequestHeaders(
      new Request('https://demo.example.test/page', {
        headers: {
          authorization: 'Bearer private',
          cookie: '_cw_svc_session=private; theme=dark',
          connection: 'x-hidden',
          'x-hidden': 'private',
          'x-forwarded-for': 'spoofed',
          'x-forwarded-host': 'spoofed',
        },
      }),
      '/apps/demo',
    )
    expect(headers.has('authorization')).toBe(false)
    expect(headers.has('x-hidden')).toBe(false)
    expect(headers.has('x-forwarded-for')).toBe(false)
    expect(headers.get('cookie')).toBe('theme=dark')
    expect(headers.get('x-forwarded-host')).toBe('demo.example.test')
    expect(headers.get('x-forwarded-prefix')).toBe('/apps/demo')
  })
  it('preserves compressed bytes, queries, response status, and rewritten redirects', async () => {
    const compressed = gzipSync('service response')
    const target = await listen(
      createServer((req, res) => {
        expect(req.url).toBe('/echo?q=1')
        expect(req.headers.authorization).toBeUndefined()
        res.writeHead(200, {
          'content-encoding': 'gzip',
          'content-length': compressed.length,
          'set-cookie': 'poison=1; Path=/',
          location: '/next',
        })
        res.end(compressed)
      }),
    )
    const response = await proxyHttp(
      new Request('http://localhost/apps/demo/echo?q=1', {
        headers: { authorization: 'Bearer private' },
      }),
      spec,
      target,
      '/echo',
      '/apps/demo',
    )
    expect(Buffer.from(await response.arrayBuffer())).toEqual(compressed)
    expect(response.headers.get('content-encoding')).toBe('gzip')
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(response.headers.get('location')).toBe('/apps/demo/next')
    expect(response.headers.get('content-security-policy')).toContain('sandbox')
  })
  it('streams request bodies and allows explicit trusted subpath responses', async () => {
    const target = await listen(
      createServer(async (req, res) => {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.from(chunk))
        res.end(Buffer.concat(chunks))
      }),
    )
    const response = await proxyHttp(
      new Request('http://localhost/apps/demo/', { method: 'POST', body: 'posted payload' }),
      spec,
      target,
      '/',
      '/apps/demo',
      undefined,
      true,
    )
    expect(await response.text()).toBe('posted payload')
    expect(response.headers.has('content-security-policy')).toBe(false)
  })
  it('supports HEAD and cancels an active streaming response on revocation', async () => {
    const connections = new ServiceConnections()
    const target = await listen(
      createServer((req, res) => {
        if (req.method === 'HEAD') res.end()
        else {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write('data: ready\n\n')
        }
      }),
    )
    const head = await proxyHttp(
      new Request('http://localhost/', { method: 'HEAD' }),
      spec,
      target,
      '/',
      '',
      connections,
    )
    expect(await head.text()).toBe('')
    const response = await proxyHttp(
      new Request('http://localhost/'),
      spec,
      target,
      '/',
      '',
      connections,
    )
    const reader = response.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('ready')
    connections.close(spec.slug)
    await expect(reader.read()).rejects.toThrow()
  })
})

describe('hosted service WebSocket proxy', () => {
  it('preserves upgrade paths and strips request credentials and response cookies', async () => {
    const connections = new ServiceConnections()
    const upstream = createServer()
    upstream.on('upgrade', (req, socket) => {
      expect(req.url).toBe('/socket?token=public')
      expect(req.headers.authorization).toBeUndefined()
      expect(req.headers.cookie).toBe('theme=dark')
      expect(req.headers['x-forwarded-for']).toBeUndefined()
      connections.socket('demo', socket)
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSet-Cookie: poison=1; Path=/\r\n\r\nhello',
      )
    })
    const target = await listen(upstream)
    const gateway = createServer()
    gateway.on('upgrade', (req, socket, head) =>
      proxyUpgrade(req, socket, head, target, req.url!, connections, 'demo', '/apps/demo'),
    )
    const url = await listen(gateway)
    const client = connect(Number(url.port), '127.0.0.1')
    connections.socket('demo', client)
    try {
      const received = new Promise<string>((resolve, reject) => {
        let text = ''
        client.on('data', (chunk) => {
          text += chunk.toString()
          if (text.includes('hello')) resolve(text)
        })
        client.on('error', reject)
      })
      client.write(
        'GET /socket?token=public HTTP/1.1\r\nHost: demo.localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nAuthorization: Bearer private\r\nCookie: _cw_svc_session=private; theme=dark\r\nX-Forwarded-For: spoofed\r\n\r\n',
      )
      const response = await received
      expect(response).toContain('101 Switching Protocols')
      expect(response).not.toContain('poison')
    } finally {
      connections.close()
    }
    expect(client.destroyed).toBe(true)
  })
})
