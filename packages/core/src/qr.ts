import QRCode from 'qrcode'

/**
 * Generates a real, scannable PNG QR code buffer using the pure-JS `qrcode` library
 * (zero native ABI dependencies; safe in Electron and Docker).
 */
export async function renderQrPng(text: string): Promise<Buffer> {
  const value = text.trim()
  if (!value) throw new Error('QR content must not be empty')
  return QRCode.toBuffer(value, {
    type: 'png',
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 256,
  })
}
