import { createHash, createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import {
  createReadStream,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import type { PeerEventType } from '../wire/index.js'

export const IM_ATTACHMENT_CHUNK_BYTES = 10 * 1024 * 1024
const PLAINTEXT_CHUNK_BYTES = IM_ATTACHMENT_CHUNK_BYTES - 16
const DEFAULT_MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024 * 1024
const DEFAULT_MAX_ROOM_BYTES = 10 * 1024 * 1024 * 1024
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000
const HASH = /^[a-f0-9]{64}$/
const ID = /^att_[A-Za-z0-9_-]{16,64}$/
const NODE = /^im_[A-Za-z0-9_-]{12}$/

export interface ImAttachmentChunkDescriptor {
  chunk_sha256: string
  size: number
}
export interface ImAttachmentManifest {
  attachment_id: string
  source_node_id: string
  target_node_id: string
  room_id?: string
  blob_token: string
  file_key: string
  chunks: ImAttachmentChunkDescriptor[]
  sha256: string
  size: number
  filename: string
  media_type: string
  created_at: string
}
export interface ImAttachmentPrepareOptions {
  filename?: string
  mediaType?: string
  roomId?: string
  hostNodeId?: string
  targetNodeId?: string
  maxBytes?: number
}
export interface ImAttachmentServiceOptions {
  dataDir: string
  nodeId: string
  sendEvent: (
    targetNodeId: string,
    type: PeerEventType,
    payload: Record<string, unknown>,
  ) => Promise<unknown>
  roomUploadLimit?: (
    roomId: string,
    fromNodeId: string,
    actor?: string,
  ) => number | undefined | Promise<number | undefined>
  now?: () => number
}

export function isImAttachmentManifest(
  value: unknown,
  maxBytes = DEFAULT_MAX_ATTACHMENT_BYTES,
): value is ImAttachmentManifest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  if (
    typeof v['attachment_id'] !== 'string' ||
    !ID.test(v['attachment_id']) ||
    typeof v['source_node_id'] !== 'string' ||
    !NODE.test(v['source_node_id']) ||
    typeof v['target_node_id'] !== 'string' ||
    !NODE.test(v['target_node_id']) ||
    typeof v['blob_token'] !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(v['blob_token']) ||
    typeof v['file_key'] !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(v['file_key']) ||
    typeof v['size'] !== 'number' ||
    !Number.isSafeInteger(v['size']) ||
    v['size'] < 0 ||
    v['size'] > maxBytes ||
    typeof v['sha256'] !== 'string' ||
    !HASH.test(v['sha256']) ||
    typeof v['filename'] !== 'string' ||
    !v['filename'].trim() ||
    v['filename'].length > 512 ||
    typeof v['media_type'] !== 'string' ||
    !v['media_type'].trim() ||
    v['media_type'].length > 256 ||
    typeof v['created_at'] !== 'string' ||
    !Number.isFinite(Date.parse(v['created_at'])) ||
    !Array.isArray(v['chunks']) ||
    v['chunks'].length !== Math.max(1, Math.ceil(v['size'] / PLAINTEXT_CHUNK_BYTES))
  )
    return false
  if (
    v['room_id'] !== undefined &&
    (typeof v['room_id'] !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(v['room_id']))
  )
    return false
  return v['chunks'].every((entry) => {
    if (!entry || typeof entry !== 'object') return false
    const c = entry as Record<string, unknown>
    return (
      typeof c['chunk_sha256'] === 'string' &&
      HASH.test(c['chunk_sha256']) &&
      typeof c['size'] === 'number' &&
      Number.isSafeInteger(c['size']) &&
      c['size'] >= 16 &&
      c['size'] <= IM_ATTACHMENT_CHUNK_BYTES
    )
  })
}
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const aad = (id: string, index: number) => Buffer.from(`${id}:${index}`, 'utf8')
function safeFilename(raw: string): string {
  const cleaned = [...path.basename(raw)]
    .filter((character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127)
    .filter(
      (character) => !'<>:"|?*'.includes(character) && character !== '/' && character !== '\\',
    )
    .join('')
    .trim()
  if (!cleaned || cleaned.length > 512) throw new TypeError('invalid attachment filename')
  return cleaned
}

/** End-to-end encrypted, restart-safe chunk source and cache under `<dataDir>/im/attachments`. */
export class ImAttachmentService {
  readonly rootDir: string
  private readonly options: ImAttachmentServiceOptions
  private readonly now: () => number
  private readonly manifests = new Map<string, ImAttachmentManifest>()
  private readonly pending = new Map<
    string,
    {
      peer: string
      resolve: (chunk: { ciphertext: Buffer; nonce: Buffer }) => void
      reject: (error: Error) => void
    }
  >()
  constructor(options: ImAttachmentServiceOptions) {
    this.options = options
    this.now = options.now ?? Date.now
    this.rootDir = path.join(path.resolve(options.dataDir), 'im', 'attachments')
    mkdirSync(this.rootDir, { recursive: true })
    for (const id of readdirSync(this.rootDir)) {
      if (!ID.test(id)) continue
      try {
        const value: unknown = JSON.parse(readFileSync(this.manifestPath(id), 'utf8'))
        if (isImAttachmentManifest(value)) this.manifests.set(id, value)
      } catch {
        /* interrupted transfer */
      }
    }
  }
  private dir(id: string): string {
    if (!ID.test(id)) throw new TypeError('invalid attachment id')
    return path.join(this.rootDir, id)
  }
  private manifestPath(id: string): string {
    return path.join(this.dir(id), 'manifest.json')
  }
  private chunkPath(id: string, index: number): string {
    if (!Number.isSafeInteger(index) || index < 0) throw new TypeError('invalid chunk index')
    return path.join(this.dir(id), `${index}.chunk`)
  }
  private noncePath(id: string, index: number): string {
    return path.join(this.dir(id), `${index}.nonce`)
  }
  private saveManifest(m: ImAttachmentManifest): void {
    mkdirSync(this.dir(m.attachment_id), { recursive: true })
    const temp = `${this.manifestPath(m.attachment_id)}.${randomUUID()}.tmp`
    writeFileSync(temp, JSON.stringify(m), { mode: 0o600 })
    renameSync(temp, this.manifestPath(m.attachment_id))
    this.manifests.set(m.attachment_id, m)
  }
  private writeChunk(id: string, index: number, ciphertext: Uint8Array, nonce: Uint8Array): void {
    mkdirSync(this.dir(id), { recursive: true })
    for (const [file, bytes] of [
      [this.chunkPath(id, index), ciphertext],
      [this.noncePath(id, index), nonce],
    ] as const) {
      const temp = `${file}.${randomUUID()}.tmp`
      writeFileSync(temp, bytes, { mode: 0o600, flag: 'wx' })
      renameSync(temp, file)
    }
  }
  private getChunk(id: string, index: number): { ciphertext: Buffer; nonce: Buffer } | null {
    try {
      return {
        ciphertext: readFileSync(this.chunkPath(id, index)),
        nonce: readFileSync(this.noncePath(id, index)),
      }
    } catch {
      return null
    }
  }
  /** Register a manifest from an authenticated message; needed before accepting its blob chunks. */
  registerManifest(manifest: ImAttachmentManifest): void {
    if (!isImAttachmentManifest(manifest)) throw new TypeError('invalid attachment manifest')
    this.saveManifest(manifest)
  }
  /** Encrypt a file incrementally; at most one plaintext chunk is held in memory. */
  async prepareFile(
    filePath: string,
    options: ImAttachmentPrepareOptions = {},
  ): Promise<ImAttachmentManifest> {
    const size = statSync(filePath).size,
      maxBytes = options.maxBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES
    if (!Number.isSafeInteger(size) || size < 0 || size > maxBytes)
      throw new RangeError('attachment exceeds configured size limit')
    const target = options.hostNodeId ?? options.targetNodeId
    if (!target || !NODE.test(target)) throw new TypeError('attachment target node is required')
    const id = `att_${randomBytes(18).toString('base64url')}`,
      key = randomBytes(32),
      token = randomBytes(32).toString('base64url')
    const chunks: ImAttachmentChunkDescriptor[] = [],
      plainHash = createHash('sha256')
    let index = 0,
      carry = Buffer.alloc(0)
    const encrypt = (plain: Buffer) => {
      const nonce = randomBytes(12),
        cipher = createCipheriv('aes-256-gcm', key, nonce)
      cipher.setAAD(aad(id, index))
      const ciphertext = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()])
      chunks.push({ chunk_sha256: hash(ciphertext), size: ciphertext.length })
      this.writeChunk(id, index, ciphertext, nonce)
      plainHash.update(plain)
      index++
    }
    for await (const raw of createReadStream(filePath, { highWaterMark: PLAINTEXT_CHUNK_BYTES })) {
      let data = Buffer.concat([carry, raw as Buffer])
      while (data.length >= PLAINTEXT_CHUNK_BYTES) {
        encrypt(data.subarray(0, PLAINTEXT_CHUNK_BYTES))
        data = data.subarray(PLAINTEXT_CHUNK_BYTES)
      }
      carry = Buffer.from(data)
    }
    if (carry.length || index === 0) encrypt(carry)
    const manifest: ImAttachmentManifest = {
      attachment_id: id,
      source_node_id: this.options.nodeId,
      target_node_id: target,
      ...(options.roomId ? { room_id: options.roomId } : {}),
      blob_token: token,
      file_key: key.toString('base64url'),
      chunks,
      sha256: plainHash.digest('hex'),
      size,
      filename: safeFilename(options.filename ?? path.basename(filePath)),
      media_type: options.mediaType ?? 'application/octet-stream',
      created_at: new Date(this.now()).toISOString(),
    }
    key.fill(0)
    this.saveManifest(manifest)
    return manifest
  }
  /** Transfer source chunks after the normal message containing its manifest is accepted. */
  /** Room bound to an existing tokenized transfer, including legacy payloads. */
  relayContext(raw: unknown): { room_id: string } | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
    const payload = raw as Record<string, unknown>
    if (typeof payload.attachment_id !== 'string') return undefined
    const manifest = this.manifests.get(payload.attachment_id)
    return manifest?.room_id && manifest.blob_token === payload.blob_token
      ? { room_id: manifest.room_id }
      : undefined
  }

  async uploadToTarget(manifest: ImAttachmentManifest, indexes?: number[]): Promise<void> {
    if (!isImAttachmentManifest(manifest) || manifest.source_node_id !== this.options.nodeId)
      throw new TypeError('invalid local attachment source')
    const selected = indexes ?? manifest.chunks.map((_, i) => i)
    for (const i of selected) {
      if (!Number.isSafeInteger(i) || i < 0 || i >= manifest.chunks.length)
        throw new TypeError('invalid attachment chunk index')
      const part = this.getChunk(manifest.attachment_id, i)
      if (!part) throw new Error('local attachment chunk is missing')
      await this.options.sendEvent(manifest.target_node_id, 'peer.blob.chunk' as PeerEventType, {
        attachment_id: manifest.attachment_id,
        blob_token: manifest.blob_token,
        chunk_index: i,
        nonce: part.nonce.toString('base64url'),
        ciphertext: part.ciphertext.toString('base64url'),
        chunk_sha256: manifest.chunks[i]!.chunk_sha256,
      })
    }
  }
  /** Handle authenticated blob events; return only after durable writes complete for safe hop ACK. */
  async receive(fromNodeId: string, type: string, raw: unknown): Promise<void> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      throw new TypeError('invalid blob event')
    const p = raw as Record<string, unknown>
    if (type === 'peer.blob.chunk') {
      const id = String(p['attachment_id'] ?? ''),
        index = Number(p['chunk_index']),
        m = this.manifests.get(id)
      if (
        !m ||
        p['blob_token'] !== m.blob_token ||
        (fromNodeId !== m.source_node_id &&
          fromNodeId !== m.target_node_id &&
          this.pending.get(`${id}:${index}`)?.peer !== fromNodeId)
      )
        throw new Error('unauthorized attachment chunk')
      if (
        !Number.isSafeInteger(index) ||
        index < 0 ||
        index >= m.chunks.length ||
        typeof p['ciphertext'] !== 'string' ||
        typeof p['nonce'] !== 'string'
      )
        throw new TypeError('invalid attachment chunk')
      const ciphertext = Buffer.from(p['ciphertext'], 'base64url'),
        nonce = Buffer.from(p['nonce'], 'base64url')
      if (
        ciphertext.length !== m.chunks[index]!.size ||
        ciphertext.length > IM_ATTACHMENT_CHUNK_BYTES ||
        hash(ciphertext) !== m.chunks[index]!.chunk_sha256 ||
        nonce.length !== 12 ||
        p['chunk_sha256'] !== m.chunks[index]!.chunk_sha256
      )
        throw new Error('attachment chunk hash mismatch')
      await this.checkQuota(m, ciphertext.length)
      this.writeChunk(id, index, ciphertext, nonce)
      const waiter = this.pending.get(`${id}:${index}`)
      if (waiter) waiter.resolve({ ciphertext, nonce })
      return
    }
    if (type === 'peer.blob.request') {
      const id = String(p['attachment_id'] ?? ''),
        m = this.manifests.get(id)
      if (
        !m ||
        p['blob_token'] !== m.blob_token ||
        p['requester_node_id'] !== fromNodeId ||
        !Array.isArray(p['chunk_indexes'])
      )
        throw new Error('unauthorized attachment request')
      if (this.options.nodeId !== m.source_node_id && this.options.nodeId !== m.target_node_id)
        throw new Error('attachment request is not for this node')
      for (const i of p['chunk_indexes']) {
        if (typeof i !== 'number' || !Number.isSafeInteger(i) || i < 0 || i >= m.chunks.length)
          throw new TypeError('invalid requested chunk index')
        const part = this.getChunk(id, i)
        if (!part) continue
        await this.options.sendEvent(fromNodeId, 'peer.blob.chunk' as PeerEventType, {
          attachment_id: id,
          blob_token: m.blob_token,
          chunk_index: i,
          nonce: part.nonce.toString('base64url'),
          ciphertext: part.ciphertext.toString('base64url'),
          chunk_sha256: m.chunks[i]!.chunk_sha256,
        })
      }
      return
    }
    throw new TypeError('unsupported blob event')
  }
  /** Stream verified plaintext to a new file without buffering the whole attachment. */
  async readToFile(manifest: ImAttachmentManifest, outputPath: string): Promise<void> {
    if (!isImAttachmentManifest(manifest)) throw new TypeError('invalid attachment manifest')
    this.registerManifest(manifest)
    const destination = path.resolve(outputPath)
    const temp = `${destination}.${randomUUID()}.part`
    const key = Buffer.from(manifest.file_key, 'base64url')
    const wholeHash = createHash('sha256')
    let total = 0
    try {
      for (let i = 0; i < manifest.chunks.length; i++) {
        let part = this.getChunk(manifest.attachment_id, i)
        if (!part) part = await this.fetchChunk(manifest, i)
        if (hash(part.ciphertext) !== manifest.chunks[i]!.chunk_sha256)
          throw new Error('attachment chunk hash mismatch')
        const decipher = createDecipheriv('aes-256-gcm', key, part.nonce)
        decipher.setAAD(aad(manifest.attachment_id, i))
        decipher.setAuthTag(part.ciphertext.subarray(-16))
        const plaintext = Buffer.concat([
          decipher.update(part.ciphertext.subarray(0, -16)),
          decipher.final(),
        ])
        total += plaintext.length
        if (total > manifest.size) throw new Error('attachment length mismatch')
        wholeHash.update(plaintext)
        writeFileSync(temp, plaintext, { mode: 0o600, flag: i === 0 ? 'wx' : 'a' })
      }
      if (total !== manifest.size || wholeHash.digest('hex') !== manifest.sha256)
        throw new Error('attachment plaintext hash mismatch')
      renameSync(temp, destination)
    } catch (error) {
      try {
        rmSync(temp, { force: true })
      } catch {
        /* best effort */
      }
      throw error
    } finally {
      key.fill(0)
    }
  }
  /** Report persisted encrypted chunk bytes for a known manifest. Read still verifies contents. */
  cachedBytes(manifest: ImAttachmentManifest): number {
    if (!isImAttachmentManifest(manifest)) throw new TypeError('invalid attachment manifest')
    let bytes = 0
    for (const [index, chunk] of manifest.chunks.entries()) {
      try {
        if (
          statSync(this.chunkPath(manifest.attachment_id, index)).size === chunk.size &&
          statSync(this.noncePath(manifest.attachment_id, index)).size === 12
        )
          bytes += chunk.size - 16
      } catch {
        // The chunk has not been cached yet.
      }
    }
    return bytes
  }
  /** Fetch missing chunks on demand, then verify AES-GCM and whole-file SHA-256. */
  async read(
    manifest: ImAttachmentManifest,
    signal?: AbortSignal,
    predecessor?: string,
  ): Promise<Uint8Array> {
    signal?.throwIfAborted()
    if (!isImAttachmentManifest(manifest)) throw new TypeError('invalid attachment manifest')
    this.registerManifest(manifest)
    const key = Buffer.from(manifest.file_key, 'base64url'),
      output: Buffer[] = [],
      plainHash = createHash('sha256')
    try {
      for (let i = 0; i < manifest.chunks.length; i++) {
        signal?.throwIfAborted()
        let part = this.getChunk(manifest.attachment_id, i)
        if (!part) part = await this.fetchChunk(manifest, i, predecessor)
        signal?.throwIfAborted()
        if (hash(part.ciphertext) !== manifest.chunks[i]!.chunk_sha256)
          throw new Error('attachment chunk hash mismatch')
        const body = part.ciphertext.subarray(0, -16),
          tag = part.ciphertext.subarray(-16),
          decipher = createDecipheriv('aes-256-gcm', key, part.nonce)
        decipher.setAAD(aad(manifest.attachment_id, i))
        decipher.setAuthTag(tag)
        const plain = Buffer.concat([decipher.update(body), decipher.final()])
        output.push(plain)
        plainHash.update(plain)
      }
      const bytes = Buffer.concat(output)
      if (bytes.length !== manifest.size || plainHash.digest('hex') !== manifest.sha256)
        throw new Error('attachment plaintext hash mismatch')
      return bytes
    } finally {
      key.fill(0)
    }
  }
  private async fetchChunk(
    m: ImAttachmentManifest,
    index: number,
    predecessor?: string,
  ): Promise<{ ciphertext: Buffer; nonce: Buffer }> {
    const target =
      predecessor ??
      (this.options.nodeId === m.target_node_id ? m.source_node_id : m.target_node_id)
    if (target === this.options.nodeId) throw new Error('attachment source chunk is missing')
    const key = `${m.attachment_id}:${index}`
    if (this.pending.has(key)) throw new Error('attachment chunk request already pending')
    const promise = new Promise<{ ciphertext: Buffer; nonce: Buffer }>((resolve, reject) =>
      this.pending.set(key, { peer: target, resolve, reject }),
    )
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('attachment chunk request timed out')), 30_000)
    })
    try {
      const send = this.options.sendEvent(target, 'peer.blob.request' as PeerEventType, {
        attachment_id: m.attachment_id,
        blob_token: m.blob_token,
        chunk_indexes: [index],
        requester_node_id: this.options.nodeId,
      })
      const [chunk] = await Promise.race([Promise.all([promise, send]), timeout])
      return chunk
    } finally {
      clearTimeout(timer)
      this.pending.delete(key)
    }
  }
  private async checkQuota(m: ImAttachmentManifest, incoming: number): Promise<void> {
    if (!m.room_id) return
    const configured = await this.options.roomUploadLimit?.(m.room_id, m.source_node_id)
    const limit = configured ?? DEFAULT_MAX_ROOM_BYTES
    if (this.usageBytes(m.room_id) + incoming > limit)
      throw new Error('room attachment storage quota exceeded')
  }
  usageBytes(roomId?: string): number {
    let total = 0
    for (const [id, m] of this.manifests) {
      if (roomId && m.room_id !== roomId) continue
      for (let i = 0; i < m.chunks.length; i++) {
        try {
          total += statSync(this.chunkPath(id, i)).size + statSync(this.noncePath(id, i)).size
        } catch {
          /* absent */
        }
      }
    }
    return total
  }
  /** Remove expired remote caches and their metadata; retain local source files for message history. */
  purgeExpired(roomId?: string): number {
    let removed = 0
    for (const [id, m] of this.manifests) {
      if (roomId && m.room_id !== roomId) continue
      if (
        this.now() - Date.parse(m.created_at) < CACHE_TTL_MS ||
        m.source_node_id === this.options.nodeId
      )
        continue
      for (let i = 0; i < m.chunks.length; i++) {
        try {
          rmSync(this.chunkPath(id, i))
          removed++
        } catch {
          /* absent */
        }
        try {
          rmSync(this.noncePath(id, i))
        } catch {
          /* absent */
        }
      }
      this.manifests.delete(id)
      try {
        rmSync(this.dir(id), { recursive: true, force: true })
      } catch {
        /* best effort */
      }
    }
    return removed
  }
  close(): void {
    for (const p of this.pending.values()) p.reject(new Error('attachment service closed'))
    this.pending.clear()
  }
}
