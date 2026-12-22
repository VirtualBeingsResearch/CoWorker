/* Encrypted attachment chunk transfer helpers. Isomorphic: Web Crypto only. */

import type {
  EncryptAttachmentChunksOptions,
  EncryptedAttachment,
  EncryptedAttachmentChunk,
  EncryptedAttachmentTransfer,
  EncryptedAttachmentTransferChunk,
} from './types.js'
import {
  ATTACHMENT_CHUNK_BYTES,
  decodeBase64Url,
  encodeBase64Url,
  nonEmpty,
  record,
  validInteger,
} from './types.js'
import {
  ab,
  canonicalJson,
  cryptoApi,
  encoder,
  fromAb,
  randomBytes,
  sha256Hex,
} from './envelope.js'

export function attachmentChunkAad(index: number): Uint8Array {
  return encoder.encode(canonicalJson({ chunk_index: index }))
}
/**
 * Utility hash choices are local only: `sha256` covers plaintext bytes and
 * `chunk_sha256` covers each encrypted chunk. The protocol does not define
 * either hash's input or encoding.
 */
export async function encryptAttachmentChunks(
  data: Uint8Array,
  options: EncryptAttachmentChunksOptions = {},
): Promise<EncryptedAttachmentTransfer> {
  if (!(data instanceof Uint8Array)) throw new TypeError('attachment data must be Uint8Array')
  const maxPlaintextChunk = ATTACHMENT_CHUNK_BYTES - 16
  const chunkSize = options.chunkSize ?? maxPlaintextChunk
  if (!Number.isSafeInteger(chunkSize) || chunkSize < 1 || chunkSize > maxPlaintextChunk) {
    throw new RangeError('encrypted attachment chunks cannot exceed 10 MiB')
  }
  const filename = options.filename ?? 'attachment'
  const mediaType = options.mediaType ?? 'application/octet-stream'
  if (!nonEmpty(filename) || !nonEmpty(mediaType))
    throw new TypeError('attachment metadata is required')
  const fileKeyBytes = randomBytes(32)
  const fileKey = encodeBase64Url(fileKeyBytes)
  const key = await cryptoApi().subtle.importKey(
    'raw',
    ab(fileKeyBytes),
    { name: 'AES-GCM' },
    false,
    ['encrypt'],
  )
  const chunkCount = Math.max(1, Math.ceil(data.length / chunkSize))
  const descriptors: EncryptedAttachmentChunk[] = []
  const encryptedChunks: EncryptedAttachmentTransferChunk[] = []
  try {
    for (let index = 0; index < chunkCount; index += 1) {
      const part = data.slice(index * chunkSize, Math.min((index + 1) * chunkSize, data.length))
      const nonce = randomBytes(12)
      const ciphertext = fromAb(
        await cryptoApi().subtle.encrypt(
          { name: 'AES-GCM', iv: ab(nonce), additionalData: ab(attachmentChunkAad(index)) },
          key,
          ab(part),
        ),
      )
      if (ciphertext.length > ATTACHMENT_CHUNK_BYTES)
        throw new RangeError('encrypted attachment chunk exceeds 10 MiB')
      const chunkHash = await sha256Hex(ciphertext)
      descriptors.push({ chunk_sha256: chunkHash })
      encryptedChunks.push({
        chunk_index: index,
        nonce: encodeBase64Url(nonce),
        ciphertext: encodeBase64Url(ciphertext),
        chunk_sha256: chunkHash,
      })
    }
    return {
      manifest: {
        file_key: fileKey,
        chunks: descriptors,
        sha256: await sha256Hex(data),
        size: data.length,
        filename,
        media_type: mediaType,
      },
      encrypted_chunks: encryptedChunks,
    }
  } finally {
    fileKeyBytes.fill(0)
  }
}
export async function decryptAttachmentChunks(
  transfer: EncryptedAttachmentTransfer,
): Promise<Uint8Array> {
  if (!isEncryptedAttachmentTransfer(transfer))
    throw new TypeError('invalid encrypted attachment transfer')
  const keyBytes = decodeBase64Url(transfer.manifest.file_key)
  if (keyBytes.length !== 32) throw new TypeError('invalid attachment file key')
  const key = await cryptoApi().subtle.importKey('raw', ab(keyBytes), { name: 'AES-GCM' }, false, [
    'decrypt',
  ])
  keyBytes.fill(0)
  const parts: Uint8Array[] = []
  let total = 0
  for (let index = 0; index < transfer.encrypted_chunks.length; index += 1) {
    const chunk = transfer.encrypted_chunks[index]!
    const ciphertext = decodeBase64Url(chunk.ciphertext)
    const expectedHash = transfer.manifest.chunks[index]!.chunk_sha256
    if (chunk.chunk_sha256 !== expectedHash || (await sha256Hex(ciphertext)) !== expectedHash) {
      throw new TypeError('encrypted attachment chunk hash mismatch')
    }
    const nonce = decodeBase64Url(chunk.nonce)
    const plaintext = fromAb(
      await cryptoApi().subtle.decrypt(
        { name: 'AES-GCM', iv: ab(nonce), additionalData: ab(attachmentChunkAad(index)) },
        key,
        ab(ciphertext),
      ),
    )
    if (plaintext.length > ATTACHMENT_CHUNK_BYTES - 16)
      throw new TypeError('attachment chunk is too large')
    parts.push(plaintext)
    total += plaintext.length
  }
  if (total !== transfer.manifest.size) throw new TypeError('attachment length mismatch')
  const plaintext = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    plaintext.set(part, offset)
    offset += part.length
  }
  if ((await sha256Hex(plaintext)) !== transfer.manifest.sha256)
    throw new TypeError('attachment hash mismatch')
  return plaintext
}
export function isEncryptedAttachment(value: unknown): value is EncryptedAttachment {
  const item = record(value)
  if (
    !item ||
    !nonEmpty(item['file_key']) ||
    !validInteger(item['size']) ||
    !nonEmpty(item['filename']) ||
    !nonEmpty(item['media_type']) ||
    !nonEmpty(item['sha256']) ||
    !Array.isArray(item['chunks']) ||
    item['chunks'].length < 1
  )
    return false
  return item['chunks'].every((candidate) => {
    const chunk = record(candidate)
    return Boolean(chunk && nonEmpty(chunk['chunk_sha256']))
  })
}
export function isEncryptedAttachmentTransfer(
  value: unknown,
): value is EncryptedAttachmentTransfer {
  const item = record(value)
  if (
    !item ||
    !isEncryptedAttachment(item['manifest']) ||
    !Array.isArray(item['encrypted_chunks']) ||
    item['encrypted_chunks'].length !== (item['manifest'] as EncryptedAttachment).chunks.length
  )
    return false
  try {
    return item['encrypted_chunks'].every((candidate, index) => {
      const chunk = record(candidate)
      if (
        !chunk ||
        chunk['chunk_index'] !== index ||
        !nonEmpty(chunk['chunk_sha256']) ||
        !nonEmpty(chunk['nonce']) ||
        !nonEmpty(chunk['ciphertext'])
      )
        return false
      const nonce = decodeBase64Url(chunk['nonce'])
      const ciphertext = decodeBase64Url(chunk['ciphertext'])
      return (
        nonce.length === 12 &&
        ciphertext.length >= 16 &&
        ciphertext.length <= ATTACHMENT_CHUNK_BYTES
      )
    })
  } catch {
    return false
  }
}
