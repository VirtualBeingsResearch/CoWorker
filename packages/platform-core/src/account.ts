/** Human and agent accounts are the same kind of record; `kind` is metadata, never a privilege. */
export const ACCOUNT_KINDS = ['human', 'agent'] as const
export type AccountKind = (typeof ACCOUNT_KINDS)[number]

export const ACCOUNT_STATUSES = ['active', 'suspended', 'merged'] as const
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number]

/** Host-level role: `admin` may manage invitations and host governance on public hosts. */
export const HOST_ROLES = ['admin', 'member'] as const
export type HostRole = (typeof HOST_ROLES)[number]

export const DEVICE_KINDS = [
  'web',
  'dsh_desktop',
  'mobile',
  'coworker_runtime',
  'platform_node',
] as const
export type DeviceKind = (typeof DEVICE_KINDS)[number]

export interface AccountRecord {
  account_id: string
  handle: string
  /** A domain, or `<im_node_id>.local` for an account that belongs to a device without one. */
  home_domain: string
  /** Completes the account's one canonical member id in every `im-proto` Space. */
  home_platform_node_id: string
  kind: AccountKind
  display_name: string
  avatar_url: string | null
  status: AccountStatus
  /** Host-level governance role. Defaults to `'member'`. */
  host_role?: HostRole
  /** Set when `status` is `merged`: the account that now owns this one. */
  merged_into_id: string | null
  created_at: string
  updated_at: string
}

/** One external login identity (an `(issuer, subject)` pair) bound to an account. */
export interface AccountIdentityRecord {
  identity_id: string
  account_id: string
  issuer: string
  subject: string
  credential_hash: string | null
  verified_email: string | null
  email_verified: boolean
  created_at: string
}

/** A physical `im-proto` node an account is mounted on. One node can carry several accounts. */
export interface AccountDeviceRecord {
  device_id: string
  account_id: string
  im_node_id: string
  device_name: string
  device_kind: DeviceKind
  ed25519_pub: string
  x25519_pub: string
  enc_key_epoch: number
  enc_key_binding: string
  capabilities_json: string
  revoked_at: string | null
  last_seen_at: string | null
  created_at: string
}

/** An account as a caller presents it. It identifies and never authorizes by itself. */
export interface ActorContext {
  account_id: string
  home_platform_node_id: string
  /** Recorded in the audit trail and read by the loop breaker. It grants nothing. */
  kind: AccountKind
  device_id?: string
  /** Hashes of the share links the caller presented, matched against `public_link` grants. */
  public_links?: readonly string[]
}

export function actorOf(account: AccountRecord, extra: Partial<ActorContext> = {}): ActorContext {
  return {
    account_id: account.account_id,
    home_platform_node_id: account.home_platform_node_id,
    kind: account.kind,
    ...extra,
  }
}

export const HANDLE_PATTERN = /^[a-z0-9](?:[a-z0-9_-]{0,30}[a-z0-9])?$/
/**
 * A domain, or a device's `<im_node_id>.local`. Case and underscores are kept
 * because an `im-proto` node id carries both: it is an identifier, not a host
 * name, and two ids that differ only in case are two ids.
 */
export const DOMAIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,251}[A-Za-z0-9])?$/
export { IM_NODE_ID_PATTERN } from '@virtualbeings/im-proto'

/** The federated handle of an account, such as `@nick@team-a.com` or `@nick@im_9xK2mPqR7vLw.local`. */
export function accountHandle(account: Pick<AccountRecord, 'handle' | 'home_domain'>): string {
  return `@${account.handle}@${account.home_domain}`
}

export const LOCAL_DOMAIN = (imNodeId: string) => `${imNodeId}.local`

/**
 * The handle an account is given from a name, when nobody chose one: what
 * fits a handle out of the name, and `fallback` when nothing does — a name in
 * another script leaves nothing.
 */
export function handleFromName(name: string, fallback: string): string {
  const handle = name
    .normalize('NFKD')
    // What a letter is written with — the dots of an umlaut — is not a letter of a handle.
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 32)
    .replace(/[_-]+$/, '')
  return handle && HANDLE_PATTERN.test(handle) ? handle : fallback
}
