/**
 * How a host signs what it says of a Space that moved, and how that is
 * checked: with the one EdDSA key the host already signs its tokens with.
 *
 * Two things are signed. A bundle's manifest, by the host that exported it,
 * so that nothing in the bundle can be changed without the change being seen.
 * And a receipt, by the host that imported it, so that the host that
 * exported it — and every member who is told the Space moved — can tell that
 * the new host says it has the Space.
 *
 * The public key travels with what it verifies. It proves who signed, not
 * that the signer may be trusted: that is for whoever asked for the move.
 * A Space is imported by its owner, and marked as moved by its owner, and
 * nowhere else does a bundle or a receipt change anything.
 */
import { createHash } from 'node:crypto'
import { importJWK, jwtVerify, type JWK, type JWSHeaderParameters, type JWTPayload } from 'jose'
import type { SigningKeyRing } from '../../auth/keyRing.js'

/** A public EdDSA key, and the name its host gave it. */
export interface SigningPublic {
  readonly kid: string
  readonly key: JWK
}

const OKP = 'OKP'
const ED25519 = 'Ed25519'

/** Whether a key is a public Ed25519 key and nothing else. */
export function isSigningKey(value: unknown): value is JWK {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const key = value as Record<string, unknown>
  return (
    key['kty'] === OKP &&
    key['crv'] === ED25519 &&
    typeof key['x'] === 'string' &&
    // A raw Ed25519 public key is 32 bytes, which is 43 characters in base64url.
    key['x'].length === 43 &&
    !('d' in key)
  )
}

/** The key a host signs with, as whoever checks a signature is given it. */
export function signingPublicOf(ring: SigningKeyRing): SigningPublic {
  const key = ring.jwks().keys.find((entry) => entry.kid === ring.active_kid)
  if (!key) throw new Error('The host has no key it signs with')
  return { kid: ring.active_kid, key }
}

/** Signs a document with the host's key. What comes back is a compact JWS. */
export function signDocument(ring: SigningKeyRing, payload: JWTPayload): Promise<string> {
  return ring.sign(payload)
}

/**
 * Checks a signature and gives back what was signed. The key is the one the
 * document says signed it, and it must be: a signature made with another key,
 * or naming another key, is refused.
 */
export async function verifiedDocument(
  signature: string,
  said: SigningPublic,
): Promise<JWTPayload> {
  if (!isSigningKey(said.key) || typeof said.kid !== 'string' || !said.kid)
    throw new Error('Not a signing key')
  let header: JWSHeaderParameters | undefined
  let payload: JWTPayload
  try {
    const key = await importJWK(said.key, 'EdDSA')
    const checked = await jwtVerify(signature, key, { algorithms: ['EdDSA'] })
    header = checked.protectedHeader
    payload = checked.payload
  } catch {
    throw new Error('The signature is not one this key made')
  }
  if (header.kid !== said.kid) throw new Error('The signature names another key')
  return payload
}

/** The digest a bundle is known by: the SHA-256 of its signed manifest. */
export const bundleId = (signature: string): string =>
  createHash('sha256').update(signature).digest('hex')
