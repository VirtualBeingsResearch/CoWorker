import { createServer } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ChromaHttpMemoryStore,
  isVersionOlder,
  MIN_CHROMA_VERSION,
  type ChromaStoreWarning,
} from '../src/index.js'

/** Just enough of the Chroma API for `probe()`: a heartbeat and a version answer. */
async function startServer(
  version: string | null,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const url = req.url ?? ''
    if (url.endsWith('/heartbeat')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{}')
      return
    }
    if (version !== null && url.endsWith('/version')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(version))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{}')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}

const servers: Array<{ close: () => Promise<void> }> = []

afterEach(async () => {
  while (servers.length > 0) await servers.pop()?.close()
})

function storeFor(url: string, warnings: ChromaStoreWarning[]): ChromaHttpMemoryStore {
  return new ChromaHttpMemoryStore({ baseUrl: url, onWarning: (warning) => warnings.push(warning) })
}

describe('isVersionOlder', () => {
  it('orders dotted versions by their numbers, not their text', () => {
    expect(isVersionOlder('1.4.4', '1.5')).toBe(true)
    expect(isVersionOlder('0.6.0', MIN_CHROMA_VERSION)).toBe(true)
    expect(isVersionOlder('1.5', MIN_CHROMA_VERSION)).toBe(false)
    expect(isVersionOlder('1.5.9', MIN_CHROMA_VERSION)).toBe(false)
    // Text ordering would call 1.10 older than 1.5.
    expect(isVersionOlder('1.10.0', '1.5')).toBe(false)
    expect(isVersionOlder('v1.5.0', '1.5')).toBe(false)
  })

  it('never treats an unrecognised version as too old', () => {
    expect(isVersionOlder('unknown', MIN_CHROMA_VERSION)).toBe(false)
    expect(isVersionOlder('', MIN_CHROMA_VERSION)).toBe(false)
    expect(isVersionOlder('1.5.9', 'not-a-version')).toBe(false)
  })
})

describe('ChromaHttpMemoryStore server version', () => {
  it('warns when the server reports a version the store does not support', async () => {
    const server = await startServer('0.6.0')
    servers.push(server)
    const warnings: ChromaStoreWarning[] = []
    const store = storeFor(server.url, warnings)
    await store.probe()
    expect(store.serverVersion).toBe('0.6.0')
    expect(warnings).toEqual([{ code: 'unsupported_server_version', detail: '0.6.0' }])
  })

  it('keeps a supported version without a warning', async () => {
    const server = await startServer('1.5.9')
    servers.push(server)
    const warnings: ChromaStoreWarning[] = []
    const store = storeFor(server.url, warnings)
    await expect(store.probe()).resolves.toBeUndefined()
    expect(store.serverVersion).toBe('1.5.9')
    expect(warnings).toEqual([])
  })

  it('leaves the version unknown when the server does not answer it', async () => {
    const server = await startServer(null)
    servers.push(server)
    const warnings: ChromaStoreWarning[] = []
    const store = storeFor(server.url, warnings)
    // An older server or a fake without the endpoint must not fail the start.
    await expect(store.probe()).resolves.toBeUndefined()
    expect(store.serverVersion).toBeNull()
    expect(warnings).toEqual([])
  })
})
