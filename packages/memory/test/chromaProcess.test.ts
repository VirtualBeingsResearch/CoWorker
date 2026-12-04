import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ChromaHttpMemoryStore, ManagedChromaProcess, resolveChromaCommand } from '../src/index.js'

const FAKE_CHROMA_SERVER_JS = `
const http = require('node:http');
const args = process.argv.slice(2);
const portIdx = args.indexOf('--port');
const hostIdx = args.indexOf('--host');
const port = Number(args[portIdx + 1]);
const host = args[hostIdx + 1] || '127.0.0.1';
const items = new Map();

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/v2/heartbeat') {
      res.end(JSON.stringify({ 'nanosecond heartbeat': Date.now() }));
      return;
    }
    if (req.url.endsWith('/collections')) {
      res.end(JSON.stringify({ id: 'col-managed', name: 'memories' }));
      return;
    }
    if (req.url.endsWith('/upsert')) {
      const p = JSON.parse(body);
      items.set(p.ids[0], { id: p.ids[0], doc: p.documents[0], meta: p.metadatas[0] });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url.endsWith('/query')) {
      const all = [...items.values()];
      res.end(JSON.stringify({
        ids: [all.map((x) => x.id)],
        documents: [all.map((x) => x.doc)],
        metadatas: [all.map((x) => x.meta)],
        distances: [all.map(() => 0.1)],
      }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
});
server.listen(port, host);
`

const dirs: string[] = []

/** A checkout with the given files, each created empty, and `pyproject.toml` when asked. */
function project(...files: string[]): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'coworker-chroma-root-'))
  dirs.push(root)
  for (const file of files) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    writeFileSync(path.join(root, file), '')
  }
  return root
}

describe('ManagedChromaProcess', () => {
  const procs: ManagedChromaProcess[] = []

  afterEach(async () => {
    while (procs.length > 0) {
      await procs.pop()?.stop()
    }
    while (dirs.length > 0) {
      const d = dirs.pop()
      if (d) rmSync(d, { recursive: true, force: true })
    }
  })

  it('spawns a managed child process, waits for heartbeat, serves ChromaHttpMemoryStore, and terminates cleanly', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-managed-chroma-'))
    dirs.push(tmp)
    const scriptPath = path.join(tmp, 'fake-chroma.cjs')
    writeFileSync(scriptPath, FAKE_CHROMA_SERVER_JS, 'utf8')

    const managed = new ManagedChromaProcess({
      dataPath: path.join(tmp, 'chroma-data'),
      command: process.execPath,
      commandPrefixArgs: [scriptPath],
    })
    procs.push(managed)

    const url = await managed.start()
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(managed.isRunning).toBe(true)

    const store = new ChromaHttpMemoryStore({ baseUrl: url })
    await store.init()
    const now = new Date().toISOString()
    await store.upsert(
      {
        id: 'm-managed-1',
        user_id: 'coworker',
        content: 'Auto-started by TS runtime',
        category: 'system',
        tags: ['managed'],
        hash: 'h-1',
        created_at: now,
        updated_at: now,
        metadata: {},
      },
      [1, 0, 0, 0],
    )
    const hits = await store.search({
      query: 'auto-started',
      user_id: 'coworker',
      top_k: 5,
      threshold: 0.5,
      queryVector: [1, 0, 0, 0],
    })
    expect(hits).toHaveLength(1)
    expect(hits[0]?.content).toBe('Auto-started by TS runtime')

    await managed.stop()
    expect(managed.isRunning).toBe(false)
    await expect(fetch(`${url}/api/v2/heartbeat`)).rejects.toThrow()
  })

  it('proves the resolved CLI executes, and reports one that cannot', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'coworker-chroma-probe-'))
    dirs.push(tmp)
    const works = new ManagedChromaProcess({
      dataPath: tmp,
      command: process.execPath,
      commandPrefixArgs: ['-e', 'process.exit(0)'],
    })
    await expect(works.probeAvailability()).resolves.toBeNull()

    const broken = new ManagedChromaProcess({
      dataPath: tmp,
      command: process.execPath,
      commandPrefixArgs: ['-e', 'process.exit(3)'],
    })
    await expect(broken.probeAvailability()).resolves.toBeTruthy()

    const missing = new ManagedChromaProcess({
      dataPath: tmp,
      command: path.join(tmp, 'missing-chroma'),
    })
    await expect(missing.probeAvailability()).resolves.toBeTruthy()
  })
})

describe('resolveChromaCommand', () => {
  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('finds the project CLI above the working directory, in the platform layout', () => {
    const root = project('pyproject.toml', '.venv/Scripts/chroma.exe', '.venv/bin/chroma')
    const nested = path.join(root, 'packages', 'server')
    mkdirSync(nested, { recursive: true })
    // Without a COWORKER_WORKSPACE_PATH the checkout above the working directory is used.
    expect(resolveChromaCommand({}, {}, nested, 'win32')).toEqual({
      command: path.join(root, '.venv', 'Scripts', 'chroma.exe'),
    })
    expect(resolveChromaCommand({}, {}, nested, 'linux')).toEqual({
      command: path.join(root, '.venv', 'bin', 'chroma'),
    })
  })

  it('uses COWORKER_WORKSPACE_PATH when the process runs outside the checkout', () => {
    const checkout = project('.venv/bin/chroma')
    const elsewhere = project()
    expect(
      resolveChromaCommand({}, { COWORKER_WORKSPACE_PATH: checkout }, elsewhere, 'linux'),
    ).toEqual({ command: path.join(checkout, '.venv', 'bin', 'chroma') })
  })

  it('prefers an explicit COWORKER_CHROMA_BIN over the project venv', () => {
    const root = project('pyproject.toml', '.venv/bin/chroma')
    expect(
      resolveChromaCommand({}, { COWORKER_CHROMA_BIN: '/custom/chroma' }, root, 'linux'),
    ).toEqual({ command: '/custom/chroma' })
  })
})
