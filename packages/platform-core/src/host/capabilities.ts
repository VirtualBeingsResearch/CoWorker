/**
 * What a host can do, said once and answered to every client.
 *
 * The three shapes of host run the same engine and the same four modules, and
 * answer permission questions the same way. What differs is physical: whether
 * the public web can reach this host, and what it keeps its bytes on. A client
 * asks `/platform/v1/host/capabilities` before it shows a settings page, so
 * that what a host cannot do is said plainly instead of failing late.
 */
import { DEFAULT_DRIVE_LIMITS, type DriveLimits } from '../drive/service.js'

export type HostKind = 'standalone' | 'coworker' | 'desktop'

/** How this host keeps what it is given. */
export interface HostStorage {
  dialect: 'sqlite' | 'postgres'
  blob: 'local' | 's3'
}

export interface HostCapabilities {
  kind: HostKind
  /** Whether systems on the public web can post reports to a Space's webhook endpoint here. */
  public_webhooks: boolean
  /** The `http(s)://` issuer of this host's own OIDC provider, or `null` when it has none. */
  oauth_issuer: string | null
  /** Whether this host lets an account log in with an outside provider. */
  external_login: boolean
  /** Whether host-level admin actions (such as managing invitations) are supported on this host. */
  host_admin_available?: boolean
  storage: HostStorage
  limits: Pick<DriveLimits, 'maxFileBytes' | 'maxSpaceBytes'>
}

export interface HostCapabilitiesInput {
  kind: HostKind
  storage: HostStorage
  /** Set when a public reverse proxy answers for this host. */
  publicUrl?: URL | string | null
  /** Left out, systems on the public web may post reports here. A server that was told no public address says `false`. */
  publicWebhooks?: boolean
  /** Left out, an outside provider may be placed here for an outside login. */
  externalLogin?: boolean
  limits?: Partial<Pick<DriveLimits, 'maxFileBytes' | 'maxSpaceBytes'>>
}

/** The capabilities of a host with a public address: a standalone server, or a node behind a reverse proxy. */
export function publicHost(input: HostCapabilitiesInput): HostCapabilities {
  const issuer = input.publicUrl ? new URL(input.publicUrl).origin : null
  return {
    kind: input.kind,
    public_webhooks: input.publicWebhooks ?? true,
    oauth_issuer: issuer,
    external_login: input.externalLogin ?? true,
    host_admin_available: input.kind !== 'desktop',
    storage: input.storage,
    limits: { ...DEFAULT_DRIVE_LIMITS, ...input.limits },
  }
}

/**
 * The capabilities of a host that nothing on the public web reaches, such as
 * a node on a private network: no reports come in, and its issuer is its own
 * and not an identity for the open web.
 */
export function privateHost(input: HostCapabilitiesInput): HostCapabilities {
  return {
    kind: input.kind,
    public_webhooks: false,
    oauth_issuer: null,
    external_login: false,
    host_admin_available: false,
    storage: input.storage,
    limits: { ...DEFAULT_DRIVE_LIMITS, ...input.limits },
  }
}

/** The capabilities of a desktop client's own host: loopback only, local disk only. */
export function desktopHost(input: { limits?: HostCapabilitiesInput['limits'] }): HostCapabilities {
  return privateHost({
    kind: 'desktop',
    storage: { dialect: 'sqlite', blob: 'local' },
    limits: input.limits,
  })
}
