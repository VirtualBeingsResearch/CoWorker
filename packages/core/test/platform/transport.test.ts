import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import {
  PLATFORM_TIMEOUT_MS,
  PlatformRefused,
  PlatformUnreachable,
  httpsPlatformTransport,
  raisedRefusal,
} from '../../src/index.js'

const servers: Server[] = []

afterEach(async () => {
  while (servers.length) {
    const server = servers.pop()!
    server.closeAllConnections()
    await new Promise<void>((done) => server.close(() => done()))
  }
})

interface Asked {
  method?: string
  url?: string
  authorization?: string
  type?: string
  body: unknown
}

/** A host on this machine that answers as it is told, and remembers what it was asked. */
async function host(
  answer: (asked: Asked) => { status?: number; body: unknown } = () => ({ body: { result: {} } }),
): Promise<{ url: string; asked: Asked[] }> {
  const asked: Asked[] = []
  const server = createServer((request, response) => {
    let text = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => {
      text += chunk
    })
    request.on('end', () => {
      const call: Asked = {
        method: request.method,
        url: request.url,
        authorization: request.headers['authorization'],
        type: request.headers['content-type'],
        body: text ? JSON.parse(text) : undefined,
      }
      asked.push(call)
      const said = answer(call)
      response.statusCode = said.status ?? 200
      response.end(JSON.stringify(said.body))
    })
  })
  servers.push(server)
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked }
}

const TOKEN = 'the-access-token-of-the-coworker'

describe('a platform reached at its address', () => {
  it('asks the action catalog as the CoWorker’s own account, and answers what it answered', async () => {
    const { url, asked } = await host(() => ({
      body: { result: { module: 'doc', markdown: 'Hello' } },
    }))
    const transport = httpsPlatformTransport({ url: `${url}/`, token: async () => TOKEN })
    expect(transport.where).toBe(url)
    expect(
      await transport.run({
        target: 'obj:doc:spc_1:doc_1',
        action: 'doc.read',
        input: { offset: 20 },
      }),
    ).toEqual({ module: 'doc', markdown: 'Hello' })
    expect(asked).toEqual([
      {
        method: 'POST',
        url: '/platform/v1/actions',
        authorization: `Bearer ${TOKEN}`,
        type: 'application/json',
        body: { target: 'obj:doc:spc_1:doc_1', action: 'doc.read', input: { offset: 20 } },
      },
    ])
  })

  it('asks what may be done when no action is, and sends no input when there is none', async () => {
    const { url, asked } = await host()
    const transport = httpsPlatformTransport({ url, token: async () => TOKEN })
    await transport.run({ target: 'space:spc_1' })
    await transport.run({ target: 'space:spc_1', action: 'space.tree' })
    expect(asked.map((call) => call.body)).toEqual([
      { target: 'space:spc_1', action: 'help' },
      { target: 'space:spc_1', action: 'space.tree' },
    ])
  })

  it('folds the host’s error envelope into a refusal: its code, its status, and what it added', async () => {
    const { url } = await host(() => ({
      status: 409,
      body: {
        error: {
          code: 'block_or_version_conflict',
          message: 'Changed',
          details: { block_id: 'blk_1' },
        },
      },
    }))
    const transport = httpsPlatformTransport({ url, token: async () => TOKEN })
    await expect(
      transport.run({ target: 'obj:doc:spc_1:doc_1', action: 'doc.patch_blocks' }),
    ).rejects.toMatchObject({
      name: 'PlatformRefused',
      code: 'block_or_version_conflict',
      status: 409,
      details: { block_id: 'blk_1' },
    })
  })

  it('is refused with no token asked for or sent when the CoWorker holds none', async () => {
    let asked = 0
    const transport = httpsPlatformTransport({
      url: 'https://platform.example',
      token: async () => undefined,
      fetch: async () => {
        asked += 1
        return new Response('{}')
      },
    })
    await expect(transport.run({ target: 'space:spc_1' })).rejects.toMatchObject({
      code: 'unauthorized',
      status: 401,
    })
    expect(asked).toBe(0)
  })

  it('says the host is unreachable when it does not answer', async () => {
    const transport = httpsPlatformTransport({
      url: 'http://127.0.0.1:1',
      token: async () => TOKEN,
      timeoutMs: 1_000,
    })
    const failure = await transport.run({ target: 'space:spc_1' }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(PlatformUnreachable)
    expect((failure as PlatformUnreachable).timeoutMs).toBeLessThanOrEqual(1_000)
    expect(PLATFORM_TIMEOUT_MS).toBe(5_000)
  })

  it('sends no token anywhere but over HTTPS, or over HTTP to this machine alone', () => {
    for (const url of [
      'https://platform.example',
      'http://127.0.0.1:8080',
      'http://localhost:8080',
    ])
      expect(httpsPlatformTransport({ url, token: async () => TOKEN }).where).toBe(url)
    for (const url of ['http://platform.example', 'ftp://platform.example', 'platform.example'])
      expect(() => httpsPlatformTransport({ url, token: async () => TOKEN })).toThrow()
  })
})

describe('a failure a host in this process raised', () => {
  const read = (error: unknown): { code: string; status: number; details?: unknown } | undefined =>
    error instanceof Error && 'code' in error && typeof error.code === 'string'
      ? { code: error.code, status: 403, details: { said: true } }
      : undefined

  it('is a refusal when the host named it, with what it said of it', () => {
    const error = Object.assign(new Error('denied'), { code: 'permission_denied' })
    expect(raisedRefusal(error, read)).toMatchObject({
      name: 'PlatformRefused',
      code: 'permission_denied',
      status: 403,
      details: { said: true },
    })
  })

  it('is `internal_error` when nobody named it, and none of its text is passed on', () => {
    const refusal = raisedRefusal(new Error('postgres://user:password@internal/db'), read)
    expect(refusal).toMatchObject({ code: 'internal_error', status: 500 })
    expect(refusal.message).not.toContain('password')
    expect(String(refusal.details)).not.toContain('password')
  })

  it('is left as it is when it already is a refusal', () => {
    const refusal = new PlatformRefused('not_found', 404)
    expect(raisedRefusal(refusal, read)).toBe(refusal)
  })
})
