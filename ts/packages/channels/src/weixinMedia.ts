import { createCipheriv, createDecipheriv } from 'node:crypto'
import { renderQrPng } from '@coworker/core'

/**
 * Weixin ClawBot CDN media helpers (AES-128-ECB + PKCS7 via node:crypto)
 * and real PNG QR rendering for login pairing.
 */
export function encryptWeixinMedia(plaintext: Buffer, key16: Buffer): Buffer {
  if (key16.length !== 16) throw new Error(`Expected 16-byte AES key, got ${key16.length}`)
  const cipher = createCipheriv('aes-128-ecb', key16, null)
  cipher.setAutoPadding(true)
  return Buffer.concat([cipher.update(plaintext), cipher.final()])
}

export function decryptWeixinMedia(ciphertext: Buffer, key16: Buffer): Buffer {
  if (key16.length !== 16) throw new Error(`Expected 16-byte AES key, got ${key16.length}`)
  const decipher = createDecipheriv('aes-128-ecb', key16, null)
  decipher.setAutoPadding(true)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

export async function renderWeixinLoginQr(loginUrl: string): Promise<Buffer> {
  return renderQrPng(loginUrl)
}
