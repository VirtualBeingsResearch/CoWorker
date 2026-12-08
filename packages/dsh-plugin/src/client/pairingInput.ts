const MAX_PAIRING_BYTES = 16 * 1024
const encoder = new TextEncoder()

export function pairingInput(value: string) {
  const code = value.trim()
  return { code, tooLong: encoder.encode(code).length > MAX_PAIRING_BYTES }
}
