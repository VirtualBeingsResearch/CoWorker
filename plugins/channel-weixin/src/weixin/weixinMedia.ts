import { createCipheriv, createDecipheriv } from 'node:crypto'
import QRCode from 'qrcode'

/**
 * Weixin ClawBot CDN media helpers (AES-128-ECB + PKCS7 via node:crypto)
 * and real PNG QR rendering for login pairing.
 */
export function aesEcbPaddedSize(plaintextSize: number): number {
  if (!Number.isInteger(plaintextSize) || plaintextSize < 0) {
    throw new Error(`plaintext size must be a non-negative integer, got ${plaintextSize}`)
  }
  return Math.floor((plaintextSize + 16) / 16) * 16
}

export function encodeWeixinOutboundAesKey(key16: Buffer): string {
  if (key16.length !== 16) throw new Error(`Expected 16-byte AES key, got ${key16.length}`)
  return Buffer.from(key16.toString('hex'), 'ascii').toString('base64')
}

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

function parseMediaAesKey(aesKey: string): Buffer {
  const decoded = Buffer.from(aesKey.trim(), 'base64')
  if (decoded.length === 16) return decoded
  if (decoded.length === 32) {
    const hexText = decoded.toString('ascii')
    if (/^[0-9a-fA-F]{32}$/.test(hexText)) {
      return Buffer.from(hexText, 'hex')
    }
  }
  throw new Error(`Invalid Weixin media aes_key length: ${decoded.length}`)
}

export function resolveWeixinMediaKey(
  aeskeyHex?: string | null,
  mediaAesKey?: string | null,
): Buffer | null {
  if (aeskeyHex && aeskeyHex.trim()) {
    const clean = aeskeyHex.trim()
    if (!/^[0-9a-fA-F]{32}$/.test(clean)) {
      throw new Error('Weixin image aeskey must be a 32-char hex string')
    }
    return Buffer.from(clean, 'hex')
  }
  if (mediaAesKey && mediaAesKey.trim()) {
    return parseMediaAesKey(mediaAesKey)
  }
  return null
}

/**
 * Generates a real, scannable PNG QR code buffer using the pure-JS `qrcode`
 * library (zero native ABI dependencies; safe in Electron and Docker). Kept
 * beside the pairing flow so the plugin does not depend on the runtime.
 */
async function renderQrPng(text: string): Promise<Buffer> {
  const value = text.trim()
  if (!value) throw new Error('QR content must not be empty')
  return QRCode.toBuffer(value, {
    type: 'png',
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 256,
  })
}
