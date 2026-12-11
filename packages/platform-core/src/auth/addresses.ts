/**
 * Addresses an outbound request may or may not go to.
 *
 * Kept apart from the client that uses it so the rules can be read and tested
 * on their own. An address is private when only a private or local network can
 * reach it: loopback, link-local (cloud metadata among it), RFC 1918, carrier
 * grade NAT, the reserved ranges, and the IPv6 equivalents including the forms
 * that carry an IPv4 address inside.
 */
import { lookup as systemLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { PlatformError } from '../errors.js'

function ipv4ToNumber(address: string): number | null {
  const parts = address.split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255))
    return null
  return parts.reduce((value, part) => value * 256 + part, 0)
}

/** Parses an IPv6 address into its 128 bits, or `null` when it is not one. */
function ipv6ToBigInt(address: string): bigint | null {
  const halves = address.toLowerCase().split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const groups = [...left, ...right]
  if (groups.length > 8) return null
  if (halves.length === 1 && groups.length !== 8) return null
  if (!groups.every((group) => /^[0-9a-f]{1,4}$/.test(group))) return null
  const expanded = [...left, ...Array<string>(8 - groups.length).fill('0'), ...right]
  return expanded.reduce((value, group) => (value << 16n) | BigInt(parseInt(group, 16)), 0n)
}

const within = (value: number, base: string, bits: number): boolean => {
  const low = ipv4ToNumber(base)!
  return value >= low && value < low + 2 ** (32 - bits)
}

function isPrivateV4(address: string): boolean {
  const value = ipv4ToNumber(address)
  if (value === null) return true
  return (
    // This network, private networks, carrier grade NAT, loopback.
    within(value, '0.0.0.0', 8) ||
    within(value, '10.0.0.0', 8) ||
    within(value, '100.64.0.0', 10) ||
    within(value, '127.0.0.0', 8) ||
    // Link-local: also where a cloud exposes its instance metadata.
    within(value, '169.254.0.0', 16) ||
    within(value, '172.16.0.0', 12) ||
    // Reserved, documentation and benchmarking ranges.
    within(value, '192.0.0.0', 24) ||
    within(value, '192.0.2.0', 24) ||
    within(value, '192.168.0.0', 16) ||
    within(value, '198.18.0.0', 15) ||
    within(value, '198.51.100.0', 24) ||
    within(value, '203.0.113.0', 24) ||
    // Multicast and the reserved top block.
    within(value, '224.0.0.0', 4) ||
    within(value, '240.0.0.0', 4)
  )
}

const IPV4_MAPPED = 0xffffn
const NAT64_WELL_KNOWN = 0x64ff9bn

function v4Of(value: bigint): string {
  const low = Number(value & 0xffffn)
  const high = Number((value >> 16n) & 0xffffn)
  return [high >> 8, high & 255, low >> 8, low & 255].join('.')
}

function isPrivateV6(address: string): boolean {
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(address.toLowerCase())
  if (dotted) return isPrivateV4(dotted[1]!)
  const value = ipv6ToBigInt(address)
  if (value === null) return true
  // An IPv6 address that carries an IPv4 address is as private as the one it
  // carries. `::ffff:0:0/96` maps one; `64:ff9b::/96` is the NAT64 prefix.
  if (value >> 32n === IPV4_MAPPED || value >> 96n === NAT64_WELL_KNOWN)
    return isPrivateV4(v4Of(value))
  const inBlock = (base: bigint, bits: number) =>
    value >> BigInt(128 - bits) === base >> BigInt(128 - bits)
  return (
    inBlock(0n, 128) || // the unspecified address
    inBlock(1n, 128) || // loopback
    inBlock(0x100n, 64) || // discard-only
    inBlock(0x20010db8n << 96n, 32) || // documentation
    inBlock(0x2002n << 112n, 16) || // 6to4: tunnels an IPv4 address of its own
    inBlock(0xfc00n << 112n, 7) || // unique local
    inBlock(0xfe80n << 112n, 10) || // link-local
    inBlock(0xff00n << 112n, 8) // multicast
  )
}

/** Whether an address can only be reached from inside a private or local network. */
export function isPrivateAddress(address: string): boolean {
  const kind = isIP(address)
  if (kind === 4) return isPrivateV4(address)
  if (kind === 6) return isPrivateV6(address)
  return true
}

export type AddressLookup = (
  hostname: string,
) => Promise<readonly { address: string; family: number }[]>

export interface SafeOutboundPolicy {
  /** Hosts an administrator placed in a private network on purpose. HTTPS is still required. */
  allowedHosts?: readonly string[]
  timeoutMs?: number
  maxBytes?: number
  /** Resolves a hostname. Tests supply this so no name is ever looked up for real. */
  lookup?: AddressLookup
  /** A private certificate authority the provider's certificate is signed with, in PEM. */
  ca?: Buffer
}

export const DEFAULT_OUTBOUND_TIMEOUT_MS = 8_000
export const DEFAULT_OUTBOUND_MAX_BYTES = 1024 * 1024

export interface OutboundTarget {
  url: URL
  /** The address the request is made to, so a name cannot be re-bound after the check. */
  address: string
  family: 4 | 6
}

/**
 * Checks a URL the host is about to request and resolves where the request
 * goes. Throws `ssrf_target_blocked` for anything but HTTPS, for a URL that
 * carries credentials, and for a name whose address is private unless an
 * administrator listed the name. Nothing has been sent when it throws.
 */
export async function resolveOutboundTarget(
  raw: string,
  policy: SafeOutboundPolicy = {},
): Promise<OutboundTarget> {
  const blocked = (): never => {
    throw new PlatformError('ssrf_target_blocked')
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return blocked()
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (url.protocol !== 'https:' || !host || url.username || url.password) return blocked()
  const listed = policy.allowedHosts?.some((allowed) => allowed.toLowerCase() === host) ?? false

  const literal = isIP(host)
  let addresses: readonly { address: string; family: number }[]
  if (literal) addresses = [{ address: host, family: literal }]
  else {
    try {
      addresses = await (policy.lookup ?? lookupAll)(host)
    } catch {
      return blocked()
    }
  }
  const chosen = addresses[0]
  // Every address counts: a name with one public and one private address is refused.
  if (!chosen) return blocked()
  if (!listed && addresses.some(({ address }) => isPrivateAddress(address))) return blocked()
  return { url, address: chosen.address, family: chosen.family === 6 ? 6 : 4 }
}

const lookupAll: AddressLookup = (hostname) => systemLookup(hostname, { all: true, verbatim: true })
