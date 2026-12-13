/**
 * The accounts a host is the platform of, as the actors of its `im-proto`
 * node, and what they may do there: open a Space and govern one.
 *
 * `RoomService` asks who may act synchronously, on every action, so the names
 * are kept in memory. They are read again before anything acts for an account
 * — an account opened a moment ago is an actor before it asks for anything —
 * and now and then, for what arrives without asking.
 */
import type { ActorContext } from '../account.js'
import type { AccountService } from '../auth/accounts.js'
import { sealSecret } from '../auth/keyRing.js'
import { OAUTH_PROVIDER_KINDS, type OauthProviderKind } from '../auth/oauth-client.js'
import type { PlatformRepositories } from '../storage/store.js'
import { ImSpaceSource, type SpaceLifecycleHub } from '../permission/spaceSource.js'
import type { SpaceSnapshot } from '../permission/model.js'
import {
  spaceGovernorOf,
  spaceOpenerOf,
  type SpaceGovernor,
  type SpaceHost,
  type SpaceOpener,
} from './spaces.js'

/** How often the accounts are read again when nothing asked. */
export const ACTORS_REFRESH_MS = 30_000

export class LocalActors {
  private readonly names = new Set<string>()
  private reading: Promise<void> | undefined
  private read: () => Promise<string[]> = async () => []
  private configured = false

  /** Whether a custom reader has already been wired via `readWith`. */
  get isConfigured(): boolean {
    return this.configured
  }

  /** Says where the names come from. */
  readWith(read: () => Promise<string[]>): void {
    this.read = read
    this.configured = true
  }

  /** The names as they were last read, for `RoomService`'s synchronous question. */
  list = (): string[] => [...this.names]

  /**
   * Reads them again. Every call is its own reading — an account opened since
   * the last one began is in it — and the readings are one after another, so
   * an older one never overwrites a newer one.
   */
  refresh = (): Promise<void> => {
    const reading = (this.reading ?? Promise.resolve()).then(async () => {
      const names = await this.read()
      this.names.clear()
      for (const name of names) this.names.add(name)
    })
    this.reading = reading.catch(() => undefined)
    return reading
  }
}

export interface SpaceAccess {
  /** For `createImRuntime({ actors })`. */
  actors: LocalActors
  openSpace: SpaceOpener['open']
  governSpace: SpaceGovernor['act']
  /** Adds another account hosted on this node to a Space hosted on this node. */
  addLocalMember(
    spaceId: string,
    inviterAccountId: string,
    memberAccountId: string,
    role?: 'admin' | 'member',
  ): Promise<void>
  /** Reads the accounts again now. */
  refresh(): Promise<void>
  /** Stops reading them again now and then. */
  stop(): void
}

/**
 * What a host that keeps a `RoomService` needs for the accounts it is the
 * platform of: each is an actor of the node, and may open a Space on it and
 * govern one. Whoever acts is read again first, so that an account opened a
 * moment ago is an actor by then.
 */
export function spaceAccessOf(
  host: SpaceHost,
  accounts: Pick<AccountService, 'listAccountIds'>,
  options: {
    /** The actors the node was already given, when it was started before anything could be asked of it. */
    actors?: LocalActors
    everyMs?: number
    onError?: (error: unknown) => void
  } = {},
): SpaceAccess {
  const actors = options.actors ?? new LocalActors()
  // `im-proto` knows an account by the name the host gives it, which is its id unless the node says otherwise.
  if (!actors.isConfigured) {
    const nameOf = (accountId: string): string => host.naming?.actorOf(accountId) ?? accountId
    actors.readWith(async () => (await accounts.listAccountIds(host.node_id)).map(nameOf))
  }
  const opener = spaceOpenerOf(host)
  const governor = spaceGovernorOf(host)
  const everyMs = options.everyMs ?? ACTORS_REFRESH_MS
  const timer = setInterval(() => {
    actors.refresh().catch((error: unknown) => options.onError?.(error))
  }, everyMs)
  timer.unref()
  return {
    actors,
    openSpace: async (actor: ActorContext, input) => {
      await actors.refresh()
      return opener.open(actor, input)
    },
    governSpace: async (actor: ActorContext, spaceId, action, params) => {
      await actors.refresh()
      return governor.act(actor, spaceId, action, params)
    },
    addLocalMember: async (spaceId, inviterAccountId, memberAccountId, role = 'member') => {
      await actors.refresh()
      const inviterActor = host.naming?.actorOf(inviterAccountId) ?? inviterAccountId
      const targetActor = host.naming?.actorOf(memberAccountId) ?? memberAccountId
      const invited = await host.rooms.issueInvite({
        room_id: spaceId,
        host_node_id: host.node_id,
        actor: inviterActor,
        target_node_id: host.node_id,
        target_actor: targetActor,
      })
      await host.rooms.respondInvite(String(invited.invite_id), targetActor, 'accept')
      if (role === 'admin') {
        await host.rooms.action({
          room_id: spaceId,
          host_node_id: host.node_id,
          actor: inviterActor,
          action: 'space.member.set_role',
          params: { member_id: `${targetActor}@${host.node_id}`, role: 'admin' },
        })
      }
    },
    refresh: () => actors.refresh(),
    stop: () => clearInterval(timer),
  }
}

/** What a host that is an `im-proto` node reads its Spaces through, and lets its accounts do to them. */
export interface NodeSpaces extends SpaceAccess {
  /** The Spaces of the node's `RoomService`, as the platform reads them. */
  spaces: ImSpaceSource
  /** Every Space the node hosts, for `GET /platform/v1/me`. */
  listSpaces(): Promise<SpaceSnapshot[]>
}

/**
 * Ties a host's `RoomService` to the platform: the Spaces are read from it
 * and nowhere else, an account the host is the platform of is an actor of the
 * node and may open a Space on it and govern one, and every Space the node
 * hosts can be listed.
 */
export function nodeSpaces(
  host: SpaceHost,
  accounts: Pick<AccountService, 'listAccountIds'>,
  lifecycle: SpaceLifecycleHub,
  options: {
    actors?: LocalActors
    everyMs?: number
    onError?: (error: unknown) => void
  } = {},
): NodeSpaces {
  const spaces = new ImSpaceSource(() => host.rooms, lifecycle, host.naming)
  return {
    ...spaceAccessOf(host, accounts, options),
    spaces,
    listSpaces: async () => {
      const hosted = await host.rooms.listHosted()
      const listed = await Promise.all(
        hosted.filter((room) => room.kind === 'space').map((room) => spaces.space(room.room_id)),
      )
      return listed.filter((space): space is SpaceSnapshot => space !== undefined)
    },
  }
}

/** An outside login provider as an administrator listed it, before its secret is sealed. */
export interface OutsideProvider {
  slug: string
  display_name: string
  kind: OauthProviderKind
  issuer_url: string
  client_id: string
  client_secret: string
  scopes: readonly string[]
}

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/
const SCOPES_ASKED = ['openid', 'profile', 'email']
const isLoopback = (hostname: string): boolean =>
  hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1'

/**
 * Reads outside login providers from the JSON an administrator wrote: a list
 * of `{ slug, kind, issuer_url, client_id, client_secret, display_name?,
 * scopes? }`. Everything wrong is said, each entry by where it is, and a
 * provider whole enough to be placed is placed — one bad entry does not hide
 * the others.
 */
export function parseOutsideProviders(
  raw: string,
  say: (problem: string) => void,
): OutsideProvider[] {
  let listed: unknown
  try {
    listed = JSON.parse(raw)
  } catch {
    say('The outside login providers are a JSON list.')
    return []
  }
  if (!Array.isArray(listed)) {
    say('The outside login providers are a JSON list.')
    return []
  }
  const providers: OutsideProvider[] = []
  const slugs = new Set<string>()
  listed.forEach((entry: unknown, at: number) => {
    const name = `provider ${at}`
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      say(`${name} is an object.`)
      return
    }
    const record = entry as Record<string, unknown>
    /** A text field, when it is one. */
    const field = (key: string): string | undefined => {
      const value = record[key]
      if (value === undefined || value === null) return undefined
      if (typeof value !== 'string') say(`${name}: ${key} is text.`)
      return typeof value === 'string' ? value.trim() || undefined : undefined
    }

    const slug = field('slug')
    if (slug === undefined) say(`${name}: slug is required.`)
    else if (!SLUG.test(slug))
      say(`${name}: slug is lowercase letters, digits and dashes, not ${JSON.stringify(slug)}.`)
    else if (slugs.has(slug))
      say(`${name}: slug names a provider listed twice, ${JSON.stringify(slug)}.`)
    if (slug) slugs.add(slug)

    const kind = field('kind')
    if (kind === undefined || !(OAUTH_PROVIDER_KINDS as readonly string[]).includes(kind))
      say(`${name}: kind is one of ${OAUTH_PROVIDER_KINDS.join(', ')}.`)

    const issuer_url = field('issuer_url')
    if (issuer_url === undefined) say(`${name}: issuer_url is required.`)
    else {
      // The issuer may have a path, as a provider that serves several realms does.
      let url: URL
      try {
        url = new URL(issuer_url)
      } catch {
        url = new URL('http://not-an-address.invalid')
      }
      // Plain HTTP is for a provider on this machine and nowhere else: a token sent further is read on the way.
      const triedHere = url.protocol === 'http:' && isLoopback(url.hostname)
      if (url.protocol !== 'https:' && !triedHere)
        say(`${name}: issuer_url is an https:// address, not ${JSON.stringify(issuer_url)}.`)
      else if (url.username || url.password || url.search || url.hash)
        say(`${name}: issuer_url is the provider's address, with no credentials or query in it.`)
    }

    const client_id = field('client_id')
    if (client_id === undefined) say(`${name}: client_id is required.`)
    const client_secret = field('client_secret')
    if (client_secret === undefined) say(`${name}: client_secret is required.`)

    let scopes: readonly string[] = SCOPES_ASKED
    const asked = record['scopes']
    if (asked !== undefined && asked !== null) {
      if (
        !Array.isArray(asked) ||
        !asked.every((scope) => typeof scope === 'string' && scope.trim())
      )
        say(`${name}: scopes is a list of scopes, or left out.`)
      else scopes = (asked as string[]).map((scope) => scope.trim())
    }
    if (!scopes.includes('openid'))
      say(`${name}: scopes includes openid, because signing in is what the provider is asked for.`)

    if (slug && kind && issuer_url && client_id && client_secret)
      providers.push({
        slug,
        display_name: field('display_name') ?? slug,
        kind: kind as OauthProviderKind,
        issuer_url,
        client_id,
        client_secret,
        scopes,
      })
  })
  return providers
}

/**
 * Writes the outside login providers a host was told about, sealing each
 * secret before it is stored, and keeping the id a slug already has. A
 * provider that is there and was not told about is left as it is.
 */
export async function recordProviders(
  repos: Pick<PlatformRepositories, 'oauthProviders'>,
  providers: readonly OutsideProvider[],
  sealingKey: Uint8Array,
): Promise<void> {
  const now = new Date().toISOString()
  for (const provider of providers) {
    const known = await repos.oauthProviders.getBySlug(provider.slug)
    await repos.oauthProviders.put({
      provider_id: known?.provider_id ?? `prv_${provider.slug}`,
      slug: provider.slug,
      display_name: provider.display_name,
      kind: provider.kind,
      issuer_url: provider.issuer_url,
      client_id: provider.client_id,
      client_secret_enc: sealSecret(provider.client_secret, sealingKey),
      scopes: provider.scopes.join(' '),
      enabled: true,
      created_at: known?.created_at ?? now,
      updated_at: now,
    })
  }
}
