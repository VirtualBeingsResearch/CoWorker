import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ImAttachmentService, isImAttachmentManifest } from '../src/node/attachments.js'
import { isPeerEnvelope } from '../src/wire/index.js'

const sourceNode = 'im_aaaaaaaaaaaa'
const targetNode = 'im_bbbbbbbbbbbb'
const roots: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'im-attachments-'))
  roots.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function validBlobEnvelope(
  type: string,
  payload: Record<string, unknown>,
  fromNodeId: string,
): boolean {
  return isPeerEnvelope({
    protocol_version: 1,
    event_id: `evt_${'A'.repeat(22)}`,
    from_node_id: fromNodeId,
    timestamp: new Date().toISOString(),
    type,
    payload,
    signature: 'A'.repeat(86),
  })
}

describe('IM encrypted attachment service', () => {
  it('encrypts to local chunks, transfers by blob event, persists and verifies a read', async () => {
    const sourceRoot = tempDir()
    const targetRoot = tempDir()
    const input = path.join(sourceRoot, 'payload.bin')
    const output = path.join(targetRoot, 'clear.bin')
    const clear = Buffer.from('private attachment payload\0'.repeat(1000))
    writeFileSync(input, clear)
    const target = new ImAttachmentService({
      dataDir: targetRoot,
      nodeId: targetNode,
      sendEvent: async () => undefined,
    })
    const source = new ImAttachmentService({
      dataDir: sourceRoot,
      nodeId: sourceNode,
      sendEvent: async (_target, type, payload) => target.receive(sourceNode, type, payload),
    })
    const manifest = await source.prepareFile(input, {
      targetNodeId: targetNode,
      filename: 'payload.bin',
      mediaType: 'application/octet-stream',
    })
    expect(isImAttachmentManifest(manifest)).toBe(true)
    expect(manifest.file_key).not.toContain(clear.toString('utf8'))
    target.registerManifest(manifest)
    await source.uploadToTarget(manifest)
    expect(target.usageBytes()).toBeGreaterThan(clear.length)
    expect(Buffer.from(await target.read(manifest))).toEqual(clear)
    await target.readToFile(manifest, output)
    expect(readFileSync(output)).toEqual(clear)
    target.close()
    source.close()
  })

  it('fetches missing chunks from the source on demand and reloads storage after restart', async () => {
    const sourceRoot = tempDir()
    const targetRoot = tempDir()
    const input = path.join(sourceRoot, 'source.dat')
    const clear = Buffer.from('lazy download')
    writeFileSync(input, clear)
    const sourceRef: { current?: ImAttachmentService } = {}
    const target = new ImAttachmentService({
      dataDir: targetRoot,
      nodeId: targetNode,
      sendEvent: async (_node, type, payload) => {
        expect(validBlobEnvelope(type, payload, targetNode)).toBe(true)
        return sourceRef.current!.receive(targetNode, type, payload)
      },
    })
    const source = new ImAttachmentService({
      dataDir: sourceRoot,
      nodeId: sourceNode,
      sendEvent: async (_node, type, payload) => {
        expect(validBlobEnvelope(type, payload, sourceNode)).toBe(true)
        return target.receive(sourceNode, type, payload)
      },
    })
    sourceRef.current = source
    const manifest = await source.prepareFile(input, { targetNodeId: targetNode })
    const result = await target.read(manifest)
    expect(Buffer.from(result)).toEqual(clear)
    target.close()
    const restarted = new ImAttachmentService({
      dataDir: targetRoot,
      nodeId: targetNode,
      sendEvent: async () => undefined,
    })
    expect(Buffer.from(await restarted.read(manifest))).toEqual(clear)
    source.close()
    restarted.close()
  })

  it('resumes after a pause using already persisted encrypted chunks', async () => {
    const sourceRoot = tempDir()
    const targetRoot = tempDir()
    const input = path.join(sourceRoot, 'two-chunks.bin')
    const clear = Buffer.alloc(10 * 1024 * 1024 + 128, 7)
    writeFileSync(input, clear)
    const controller = new AbortController()
    const requested: number[] = []
    const target = new ImAttachmentService({
      dataDir: targetRoot,
      nodeId: targetNode,
      sendEvent: async (_node, type, payload) => {
        requested.push(...(payload as { chunk_indexes: number[] }).chunk_indexes)
        await source.receive(targetNode, type, payload)
        if (requested.length === 1) controller.abort()
      },
    })
    const source = new ImAttachmentService({
      dataDir: sourceRoot,
      nodeId: sourceNode,
      sendEvent: async (_node, type, payload) => target.receive(sourceNode, type, payload),
    })
    const manifest = await source.prepareFile(input, { targetNodeId: targetNode })
    expect(manifest.chunks).toHaveLength(2)
    expect(target.cachedBytes(manifest)).toBe(0)
    await expect(target.read(manifest, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(requested).toEqual([0])
    expect(target.cachedBytes(manifest)).toBe(manifest.chunks[0]!.size - 16)
    expect(Buffer.from(await target.read(manifest)).equals(clear)).toBe(true)
    expect(requested).toEqual([0, 1])
    expect(target.cachedBytes(manifest)).toBe(clear.length)
    target.close()
    source.close()
  })

  it('purges expired remote chunk caches while retaining the source copy', async () => {
    const sourceRoot = tempDir()
    const targetRoot = tempDir()
    const input = path.join(sourceRoot, 'source.dat')
    writeFileSync(input, Buffer.from('cached data'))
    const target = new ImAttachmentService({
      dataDir: targetRoot,
      nodeId: targetNode,
      sendEvent: async () => undefined,
    })
    const source = new ImAttachmentService({
      dataDir: sourceRoot,
      nodeId: sourceNode,
      now: () => Date.now() - 31 * 24 * 60 * 60 * 1000,
      sendEvent: async (_node, type, payload) => target.receive(sourceNode, type, payload),
    })
    const manifest = await source.prepareFile(input, {
      targetNodeId: targetNode,
      roomId: 'group-a',
    })
    target.registerManifest(manifest)
    await source.uploadToTarget(manifest)
    expect(target.usageBytes('group-a')).toBeGreaterThan(0)
    expect(target.purgeExpired('group-a')).toBe(manifest.chunks.length)
    expect(target.usageBytes('group-a')).toBe(0)
    expect(source.usageBytes('group-a')).toBeGreaterThan(0)
    target.close()
    source.close()
  })

  it('rejects over-quota host storage before persisting the chunk', async () => {
    const sourceRoot = tempDir()
    const targetRoot = tempDir()
    const input = path.join(sourceRoot, 'source.dat')
    writeFileSync(input, Buffer.from('this payload exceeds the configured room quota'))
    const target = new ImAttachmentService({
      dataDir: targetRoot,
      nodeId: targetNode,
      roomUploadLimit: async () => 8,
      sendEvent: async () => undefined,
    })
    const source = new ImAttachmentService({
      dataDir: sourceRoot,
      nodeId: sourceNode,
      sendEvent: async (_node, type, payload) => target.receive(sourceNode, type, payload),
    })
    const manifest = await source.prepareFile(input, {
      targetNodeId: targetNode,
      roomId: 'group-a',
    })
    target.registerManifest(manifest)
    await expect(source.uploadToTarget(manifest)).rejects.toThrow(/quota/)
    target.close()
    source.close()
  })
})
