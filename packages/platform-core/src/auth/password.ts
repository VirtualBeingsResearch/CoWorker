/**
 * Local password hashing (`scrypt`) and login rate limiting for hosts without
 * an external identity provider.
 *
 * Passwords are stored in the existing `account_identities.credential_hash`
 * column under `issuer = 'local:password'` and `subject = account_id`.
 */
import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { PlatformError } from '../errors.js'

export const LOCAL_PASSWORD_ISSUER = 'local:password'
export const PASSWORD_MIN_LENGTH = 10
export const PASSWORD_MAX_LENGTH = 128

const SCRYPT_N = 16_384
const SCRYPT_R = 8
const SCRYPT_P = 1
const SCRYPT_KEYLEN = 64
const SCRYPT_MAXMEM = 64 * 1024 * 1024

function scryptAsync(
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCb(password, salt, keylen, options, (error, derivedKey) => {
      if (error) reject(error)
      else resolve(derivedKey)
    })
  })
}

/** Checks password length constraints before hashing. */
export function validatePassword(password: unknown): string {
  if (typeof password !== 'string') throw PlatformError.invalid('password', 'required')
  if (password.length < PASSWORD_MIN_LENGTH) throw PlatformError.invalid('password', 'too_short')
  if (password.length > PASSWORD_MAX_LENGTH) throw PlatformError.invalid('password', 'too_long')
  return password
}

/** Hashes a password with Node's native `scrypt` and a 16-byte random salt. */
export async function hashPassword(password: string): Promise<string> {
  const valid = validatePassword(password)
  const salt = randomBytes(16)
  const derived = await scryptAsync(valid, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  })
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64url')}$${derived.toString('base64url')}`
}

/** Constant-time verification against an encoded `scrypt$...` hash. */
export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  if (typeof password !== 'string' || password.length > PASSWORD_MAX_LENGTH) return false
  const parts = encoded.split('$')
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false
  const N = Number(parts[1])
  const r = Number(parts[2])
  const p = Number(parts[3])
  if (
    !Number.isSafeInteger(N) ||
    !Number.isSafeInteger(r) ||
    !Number.isSafeInteger(p) ||
    N < 1024 ||
    r < 1 ||
    p < 1
  )
    return false
  let salt: Buffer
  let expected: Buffer
  try {
    salt = Buffer.from(parts[4]!, 'base64url')
    expected = Buffer.from(parts[5]!, 'base64url')
  } catch {
    return false
  }
  if (salt.length < 8 || expected.length < 16) return false
  try {
    const actual = await scryptAsync(password, salt, expected.length, {
      N,
      r,
      p,
      maxmem: SCRYPT_MAXMEM,
    })
    return actual.length === expected.length && timingSafeEqual(actual, expected)
  } catch {
    return false
  }
}

/** Dummy hash used so unknown handles incur the same scrypt cost as existing ones. */
let dummyHashPromise: Promise<string> | undefined
export function dummyPasswordHash(): Promise<string> {
  dummyHashPromise ??= hashPassword('coworker-dummy-constant-time-secret')
  return dummyHashPromise
}

/** Extracts a client IP, honoring `X-Forwarded-For` only when the peer is loopback/trusted. */
export function resolveClientIp(req: IncomingMessage, trustLoopbackProxy = true): string {
  const remote = req.socket?.remoteAddress ?? 'unknown'
  const isLoopbackPeer = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
  if (trustLoopbackProxy && isLoopbackPeer) {
    const xff = req.headers['x-forwarded-for']
    const first = (Array.isArray(xff) ? xff[0] : xff)?.split(',')[0]?.trim()
    if (first) return first
  }
  return remote
}

export interface RateLimiterOptions {
  windowMs?: number
  maxPerKey?: number
  maxPerIp?: number
  now?: () => number
}

/**
 * In-memory sliding-window limiter for password login attempts.
 * Tracks both `(ip, handle)` pairs and per-IP totals to resist password spraying.
 */
export class LoginRateLimiter {
  private readonly windowMs: number
  private readonly maxPerKey: number
  private readonly maxPerIp: number
  private readonly now: () => number
  private readonly byKey = new Map<string, number[]>()
  private readonly byIp = new Map<string, number[]>()

  constructor(options: RateLimiterOptions = {}) {
    this.windowMs = options.windowMs ?? 15 * 60_000
    this.maxPerKey = options.maxPerKey ?? 10
    this.maxPerIp = options.maxPerIp ?? 30
    this.now = options.now ?? Date.now
  }

  private prune(bucket: number[], cutoff: number): number[] {
    let start = 0
    while (start < bucket.length && bucket[start]! <= cutoff) start += 1
    return start > 0 ? bucket.slice(start) : bucket
  }

  isLimited(ip: string, handle: string): boolean {
    const cutoff = this.now() - this.windowMs
    const key = `${ip}\0${handle.toLowerCase()}`
    const keyHits = this.prune(this.byKey.get(key) ?? [], cutoff)
    if (keyHits.length) this.byKey.set(key, keyHits)
    else this.byKey.delete(key)
    const ipHits = this.prune(this.byIp.get(ip) ?? [], cutoff)
    if (ipHits.length) this.byIp.set(ip, ipHits)
    else this.byIp.delete(ip)
    return keyHits.length >= this.maxPerKey || ipHits.length >= this.maxPerIp
  }

  recordFailure(ip: string, handle: string): void {
    const now = this.now()
    const cutoff = now - this.windowMs
    const key = `${ip}\0${handle.toLowerCase()}`
    const keyHits = this.prune(this.byKey.get(key) ?? [], cutoff)
    keyHits.push(now)
    this.byKey.set(key, keyHits)

    const ipHits = this.prune(this.byIp.get(ip) ?? [], cutoff)
    ipHits.push(now)
    this.byIp.set(ip, ipHits)

    // Keep memory bounded under abusive scans.
    if (this.byKey.size > 10_000) this.byKey.clear()
    if (this.byIp.size > 5_000) this.byIp.clear()
  }

  recordSuccess(ip: string, handle: string): void {
    this.byKey.delete(`${ip}\0${handle.toLowerCase()}`)
  }

  clear(): void {
    this.byKey.clear()
    this.byIp.clear()
  }
}
