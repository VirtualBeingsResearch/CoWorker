/**
 * A Space moving from one host to another.
 *
 * The Space leaves as a bundle — what it is made of is in `bundle.ts` — and
 * is taken in by a host in three steps, each of which can be the last:
 *
 *   1. read     The bundle is unpacked and checked as it arrives. Nothing of
 *               it is in the platform's tables yet.
 *   2. commit   The accounts are put on this host and every row is written,
 *               in one transaction. The Space is still not here: nothing
 *               reads it and nothing writes to it.
 *   3. activate `im-proto` is asked to put the Space back (see `snapshot.ts`),
 *               and when it has, the Space is here. The host signs a receipt
 *               that says so.
 *
 * On the host the Space left, exporting it is the last write: from then on
 * the Space is read and not written to, until the move is given up — or is
 * completed, when the owner brings the receipt back and the Space is marked
 * as having moved. Whoever asks for it there is answered with where it went.
 *
 * At no step is a Space in two places at once as far as either can tell.
 * Until the old host is told of the receipt it is the only one that answers,
 * and it answers with the Space as it was when it was exported; the new host
 * answers from the moment it is activated. Between those two moments the
 * owner is moving it, and nobody else should be writing to it.
 */
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, open, readFile, rm, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import type { JWK, JWTPayload } from 'jose'
import { IM_NODE_ID_PATTERN } from '@virtualbeings/im-proto'
import {
  DOMAIN_PATTERN,
  HANDLE_PATTERN,
  type AccountKind,
  type AccountRecord,
  type ActorContext,
} from '../../account.js'
import type { AccountService } from '../../auth/accounts.js'
import type { SigningKeyRing } from '../../auth/keyRing.js'
import { PlatformError } from '../../errors.js'
import type { Kernel } from '../../kernel/index.js'
import {
  findSpaceMember,
  spaceMoved,
  type SpaceMoving,
  type SpaceSnapshot,
} from '../../permission/index.js'
import { cell } from '../../storage/sql.js'
import { BLOB_PIECE_BYTES, blobKey, writeInPieces } from '../../storage/blob.js'
import type { SpacePlatformConfig } from '../../storage/spaceConfigs.js'
import type { BlobMeta } from '../../storage/blob.js'
import type { Row } from '../../storage/table.js'
import { spaceIdOf, spaceUri } from '../../uri.js'
import {
  BUNDLE_FORMAT,
  BUNDLE_SUFFIX,
  BUNDLE_VERSION,
  MIGRATION_LIMITS,
  bundlePath,
  readManifest,
  unpackBundle,
  zstdOf,
  type BundleFile,
  type BundleManifest,
  type BundlePlace,
  type ManifestFields,
  type MigrationLimits,
} from './bundle.js'
import {
  BundleFault,
  CARRIED,
  NOT_CARRIED,
  ROW_PAGE,
  ROW_REFERENCES,
  URI_COLUMNS,
  accountsIn,
  accountsNamed,
  carriedByName,
  carriedRow,
  countOf,
  forgetRows,
  pageOf,
  paramsOf,
  type CarriedTable,
} from './records.js'
import {
  bundleId,
  isSigningKey,
  signingPublicOf,
  signDocument,
  verifiedDocument,
} from './signing.js'
import { readSnapshot, type ImSpaceSnapshot, type SpaceRebuild } from './snapshot.js'
import { tarOf, type TarFile } from './tar.js'

/** A host as one bundle names another: by its domain and by its `im-proto` node. */
export interface HostSaid {
  readonly host_domain: string
  readonly im_node_id: string
}

/**
 * What the host that took a Space in says of it. Signed by that host, and
 * brought back by the owner to the host the Space left — and shown by that
 * host to whoever asks for the Space from then on.
 */
export interface MigrationReceipt {
  readonly type: 'space.migration.receipt'
  readonly space_id: string
  /** The bundle that was taken in, by the digest of its signed manifest. */
  readonly bundle_sha256: string
  readonly from: HostSaid
  readonly to: HostSaid & { readonly public_url: string | null }
  readonly issued_at: string
}

/** A receipt as it is kept and shown: the receipt, its signature, and the key the signature is checked with. */
export interface MovedNote extends MigrationReceipt {
  readonly signature: string
  readonly key: JWK
}

/** The Space was exported, and nothing more is written in it until the move is given up or completed. */
interface Exported {
  readonly state: 'exported'
  readonly exported_at: string
  /** Empty until the bundle is whole: nothing can have taken in a bundle that was not. */
  readonly bundle_sha256: string
  readonly by: string
  readonly files: number
  readonly bytes: number
}

/** A bundle was read into this host, and the Space is not here yet. */
interface Importing {
  readonly state: 'importing'
  readonly stage: 'staged' | 'committed'
  readonly at: string
  readonly by: string
  readonly bundle_sha256: string
  readonly name: string
  readonly from: HostSaid
  /** Every blob the bundle carried, which this host keeps and gives back if the import is given up. */
  readonly blobs: string[]
  /** The accounts this host made for the bundle, which it removes if the import is given up. */
  readonly carried: string[]
  /** For each account of the bundle, the account of this host it is: itself, or the one it was made a duplicate of. */
  readonly accounts: Record<string, string>
}

type Note = Exported | Importing | MovedNote

/** Where a Space is as far as this host is concerned. */
export type SpaceWhere = 'here' | 'leaving' | 'coming' | 'gone'

/** An account of a bundle, as anybody may read it. No credential is among these fields. */
export interface CarriedAccount {
  readonly account_id: string
  readonly handle: string
  readonly home_domain: string
  readonly kind: AccountKind
  readonly display_name: string
  readonly avatar_url: string | null
  readonly status: AccountRecord['status']
  readonly merged_into_id: string | null
  readonly created_at: string
  readonly updated_at: string
}

/** An account as a client lists it. */
export interface AccountSaid {
  readonly account_id: string
  readonly handle: string
  readonly home_domain: string
  readonly display_name: string
  readonly kind: AccountKind
}

/** An account the Space names, and what it will be on this host. */
export interface ImportAccount extends AccountSaid {
  /** Its role in the Space, when it is in it. */
  readonly role: 'owner' | 'admin' | 'member' | null
  readonly merged_into_id: string | null
  /** The account of this host it will be, when that is another account. Left out when it stays as it is. */
  readonly becomes: AccountSaid | null
  /** The accounts of this host with the same handle, which may be the same person. */
  readonly matches: readonly AccountSaid[]
}

/** How the taking in of a Space stands. */
export interface ImportStatus {
  readonly space_id: string
  readonly stage: Importing['stage']
  readonly name: string
  readonly from: HostSaid
  readonly exported_at: string
  readonly bundle_sha256: string
  readonly counts: Record<string, number>
  readonly not_carried: readonly { readonly table: string; reason: string }[]
  readonly accounts: readonly ImportAccount[]
}

/** What an owner is given to carry to another host. */
export interface SpaceExport {
  readonly manifest: BundleManifest
  /** The digest the bundle is known by, and by which its receipt is checked. */
  readonly bundle_sha256: string
  /** The files of the bundle, to be read once. */
  files(): AsyncIterable<TarFile>
}

export interface SpaceMigrationOptions {
  readonly kernel: Kernel
  readonly accounts: AccountService
  /** Signs a manifest and a receipt with the host's own key. */
  readonly signing: SigningKeyRing
  /** The domain this host is the authority under, as a Space's configuration records it. */
  readonly hostDomain: string
  /** The `im-proto` node whose actors the accounts of this host are. Without it no Space moves to or from this host. */
  readonly imNodeId?: string
  /** The address this host is reached at, to go in a receipt. */
  readonly publicUrl?: string
  /** Reads the Space as `im-proto` keeps it. */
  readonly snapshot?: (spaceId: string) => Promise<ImSpaceSnapshot | undefined>
  /** Says whether `im-proto` on this host keeps a room of that id. */
  readonly hasRoom?: (spaceId: string) => Promise<boolean>
  /** Puts a Space back on this host, as `im-proto`'s own. */
  readonly rebuild?: SpaceRebuild
  /**
   * Reads the host's accounts again, so that one made for a bundle is an
   * actor of the `im-proto` node by the time the Space is put back. Without it
   * no Space is taken in: a member who is not an actor cannot be made one.
   */
  readonly refresh?: () => Promise<void>
  /** Where a bundle is unpacked while it is checked, and where one is written for the owner to take. */
  readonly stageDir: string
  readonly limits?: Partial<MigrationLimits>
  /** Asked before a Space is read for a bundle, so that whatever was written to it is written down first. */
  readonly settle?: (spaceId: string) => Promise<void>
  /** Told when a Space stopped or started being written to here, for whatever is open to it. */
  readonly recheck?: (spaceId: string) => Promise<void>
  /** Told as soon as what is going on with a move of a Space is written down, for whoever follows the Space. */
  readonly notify?: (spaceId: string, moving: SpaceMoving | undefined) => Promise<void>
}

/** What a host says of moves, beside what the platform has itself. */
export type PlatformMigrationOptions = Omit<
  SpaceMigrationOptions,
  'kernel' | 'accounts' | 'signing' | 'hostDomain' | 'settle' | 'recheck' | 'notify'
>

/** What is going on with a move of a Space, for the account that owns it. */
export interface MigrationStatus {
  readonly space_id: string
  readonly state: Exclude<SpaceWhere, 'coming'>
  /** Of a Space that is moving out: when it was read into a bundle, and the bundle. */
  readonly exported_at?: string
  readonly bundle_sha256?: string
  readonly files?: number
  readonly bytes?: number
  /** Of a Space that has moved: where it went. */
  readonly moved?: Pick<Extract<SpaceMoving, { state: 'gone' }>, 'to' | 'from' | 'moved_at'>
}

/** How long what was read of a Space is believed without asking the store again. */
const ASKED_AGAIN_AFTER_MS = 2_000

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const digest = (bytes: string | Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex')

const ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/
const ACCOUNT_FIELDS = [
  'account_id',
  'handle',
  'home_domain',
  'kind',
  'display_name',
  'avatar_url',
  'status',
  'merged_into_id',
  'created_at',
  'updated_at',
] as const

/** An account as a bundle carries it: what anybody may read, and no credential. */
export const carriedAccountOf = (account: AccountRecord): CarriedAccount =>
  Object.fromEntries(
    ACCOUNT_FIELDS.map((name) => [name, account[name]]),
  ) as unknown as CarriedAccount

/** An avatar as it is carried: a picture at a web address, and nothing else that a page could be told to show. */
const AVATAR = /^https?:\/\/[^\s]{1,2047}$/

/** An account of a bundle as it was written, checked: it is what this host would have written for the same account. */
function readCarriedAccount(value: unknown, at: number): CarriedAccount {
  const where = `accounts[${at}]`
  if (
    !isRecord(value) ||
    Object.keys(value).length !== ACCOUNT_FIELDS.length ||
    typeof value['account_id'] !== 'string' ||
    !ACCOUNT_ID.test(value['account_id']) ||
    typeof value['handle'] !== 'string' ||
    !HANDLE_PATTERN.test(value['handle']) ||
    typeof value['home_domain'] !== 'string' ||
    !DOMAIN_PATTERN.test(value['home_domain']) ||
    (value['kind'] !== 'human' && value['kind'] !== 'agent') ||
    typeof value['display_name'] !== 'string' ||
    value['display_name'].length > 200 ||
    !value['display_name'].trim() ||
    !(value['avatar_url'] === null || typeof value['avatar_url'] === 'string') ||
    !['active', 'suspended', 'merged'].includes(String(value['status'])) ||
    !(value['merged_into_id'] === null || typeof value['merged_into_id'] === 'string') ||
    typeof value['created_at'] !== 'string' ||
    !TIME.test(value['created_at']) ||
    typeof value['updated_at'] !== 'string' ||
    !TIME.test(value['updated_at'])
  )
    throw new BundleFault('not_an_account', { where })
  // An account that is a duplicate says of which account, and one that is not says of none.
  if ((value['status'] === 'merged') !== (value['merged_into_id'] !== null))
    throw new BundleFault('not_an_account', { where })
  // An avatar that is not a picture at a web address is not carried: the account arrives without one.
  const avatar_url = value['avatar_url']
  return {
    ...(value as unknown as CarriedAccount),
    avatar_url: typeof avatar_url === 'string' && AVATAR.test(avatar_url) ? avatar_url : null,
  }
}

/** What is written of a Space that is moving, as it was written. */
function noteOf(config: SpacePlatformConfig | undefined): { where: SpaceWhere; note: Note | null } {
  if (!config?.migrated_to_json) return { where: 'here', note: null }
  let read: unknown
  try {
    read = JSON.parse(config.migrated_to_json)
  } catch {
    return { where: 'gone', note: null }
  }
  if (!isRecord(read)) return { where: 'gone', note: null }
  if (read['state'] === 'exported') return { where: 'leaving', note: read as unknown as Exported }
  if (read['state'] === 'importing') return { where: 'coming', note: read as unknown as Importing }
  if (read['type'] === 'space.migration.receipt' && typeof read['signature'] === 'string')
    return { where: 'gone', note: read as unknown as MovedNote }
  // Something else is written where a move is written: the Space is not here to be read or written.
  return { where: 'gone', note: null }
}

/** The refusals of a Space that is moving, as every module gives them. */
export { spaceLeaving, spaceMoved } from '../../permission/index.js'

/**
 * What the permission model is told of a move, from what was written down.
 * A note that is none of the known ones makes the Space gone without a word
 * of where: it is not here to be read, and nothing can be said of it.
 */
const movingOf = (read: { where: SpaceWhere; note: Note | null }): SpaceMoving | undefined => {
  if (read.where === 'here') return undefined
  if (read.where === 'leaving') return { state: 'leaving' }
  if (read.where === 'coming') return { state: 'coming' }
  const gone = read.note as MovedNote | null
  return gone
    ? {
        state: 'gone',
        to: gone.to,
        from: gone.from,
        moved_at: gone.issued_at,
        bundle_sha256: gone.bundle_sha256,
        receipt: gone.signature,
        key: gone.key,
      }
    : { state: 'gone' }
}

const goneOf = (read: { where: SpaceWhere; note: Note | null }) =>
  movingOf(read) as Extract<SpaceMoving, { state: 'gone' }> | null

const unavailable = (step: string): PlatformError =>
  new PlatformError('host_capability_unavailable', {
    details: { capability: 'space_migration', step },
  })

const conflict = (
  spaceId: string,
  reason: string,
  detail: Record<string, unknown> = {},
): PlatformError =>
  new PlatformError('block_or_version_conflict', {
    details: { space_id: spaceId, reason, ...detail },
  })

/**
 * A refusal of either database, which a row of a bundle can bring about: a
 * key that is taken, a row that is not there, a value the table will not
 * have. PostgreSQL answers with a five-digit code (`23505`, `23503`); SQLite
 * with `ERR_SQLITE_ERROR`, and says which constraint in its message.
 */
const isDatabaseRefusal = (thrown: unknown): boolean => {
  if (typeof thrown !== 'object' || thrown === null) return false
  const { code } = thrown as { code?: unknown }
  return (
    (typeof code === 'string' && /^\d{5}$/.test(code)) ||
    (code === 'ERR_SQLITE_ERROR' && /constraint failed/.test(String((thrown as Error).message)))
  )
}

/**
 * A fault of a bundle as the platform says it. A row the database would not
 * take — one that names what the bundle does not have — is a fault of the
 * bundle too. Anything else that was thrown is left as it is.
 */
function refused(thrown: unknown, spaceId: string): unknown {
  if (thrown instanceof PlatformError) return thrown
  if (thrown instanceof BundleFault)
    return new PlatformError('space_migration_bundle_invalid', {
      details: { space_id: spaceId, reason: thrown.reason, ...thrown.detail },
    })
  if (isDatabaseRefusal(thrown))
    return new PlatformError('space_migration_bundle_invalid', {
      details: { space_id: spaceId, reason: 'row_refused' },
    })
  return thrown
}

/** The bytes as one piece, for a file that is held whole. */
const just = (bytes: Uint8Array): AsyncIterable<Uint8Array> =>
  (async function* () {
    yield bytes
  })()

const saidOf = (account: AccountRecord): AccountSaid => ({
  account_id: account.account_id,
  handle: account.handle,
  home_domain: account.home_domain,
  display_name: account.display_name,
  kind: account.kind,
})

/** An account of a bundle as this host keeps it: an account of this host's node, active, and nobody's duplicate yet. */
const carriedRecord = (account: CarriedAccount, node: string): AccountRecord => ({
  account_id: account.account_id,
  handle: account.handle,
  home_domain: account.home_domain,
  home_platform_node_id: node,
  kind: account.kind,
  display_name: account.display_name,
  avatar_url: account.avatar_url,
  status: 'active',
  merged_into_id: null,
  created_at: account.created_at,
  updated_at: account.updated_at,
})

/** A receipt as it was signed, checked. */
function readReceipt(value: unknown): MigrationReceipt {
  const host = (said: unknown): said is HostSaid =>
    isRecord(said) &&
    typeof said['host_domain'] === 'string' &&
    typeof said['im_node_id'] === 'string' &&
    IM_NODE_ID_PATTERN.test(said['im_node_id'])
  if (
    !isRecord(value) ||
    value['type'] !== 'space.migration.receipt' ||
    typeof value['space_id'] !== 'string' ||
    typeof value['bundle_sha256'] !== 'string' ||
    !host(value['from']) ||
    !host(value['to']) ||
    typeof value['issued_at'] !== 'string' ||
    !TIME.test(value['issued_at'])
  )
    throw PlatformError.invalid('signature', 'not_a_receipt')
  const said = value as unknown as MigrationReceipt
  const url = (value['to'] as unknown as Record<string, unknown>)['public_url']
  if (!(url === undefined || url === null || typeof url === 'string'))
    throw PlatformError.invalid('signature', 'not_a_receipt')
  return { ...said, to: { ...said.to, public_url: (url as string | null) ?? null } }
}

/**
 * What the rows of a bundle are held to as they are written: the Space they
 * must be rows of, and the accounts they may name.
 */
interface BundleWorld {
  /** Every account the bundle carries. */
  readonly accounts: ReadonlySet<string>
  /** Whether the row of a carried table that `on` names is a row of the Space being taken in. */
  here(table: string, on: string, id: string): Promise<boolean>
}

/** The lines of a staged file, one at a time, as the file is read. */
async function* linesFrom(file: string): AsyncGenerator<string> {
  const lines = createInterface({
    input: createReadStream(file, { encoding: 'utf8' }),
    crlfDelay: Number.POSITIVE_INFINITY,
  })
  for await (const line of lines) yield line
}

export class SpaceMigrations {
  private readonly limits: MigrationLimits
  /** What was last read of a Space, and when. Asked of the store again after a moment, as another process may write a move. */
  private readonly known = new Map<string, { at: number; where: SpaceWhere; note: Note | null }>()
  /** The Spaces a move is being made of right now. */
  private readonly busy = new Set<string>()
  /** Active export streams reading a frozen Space's rows; cancelExport waits until none are open. */
  private readonly streaming = new Map<string, number>()
  /** Whether a bundle is being read into this host. */
  private importing = false

  constructor(
    private readonly options: SpaceMigrationOptions,
    private readonly now: () => Date,
  ) {
    this.limits = { ...MIGRATION_LIMITS, ...options.limits }
  }

  private get kernel(): Kernel {
    return this.options.kernel
  }

  /** Whether this host can take a Space in: it has to be able to act in `im-proto` as the accounts of the Space. */
  private get canImport(): boolean {
    const node = this.options.imNodeId
    return (
      !!this.options.rebuild && !!this.options.refresh && !!node && IM_NODE_ID_PATTERN.test(node)
    )
  }

  /** Where a Space is, and — when it has moved — where it went. */
  async where(spaceId: string): Promise<{ where: SpaceWhere; note: MovedNote | null }> {
    const read = await this.read(spaceId)
    return {
      where: read.where,
      note: read.where === 'gone' ? (read.note as MovedNote | null) : null,
    }
  }

  /** What the permission model is told of a Space: that it is moving, that it has moved, or neither. */
  async moving(spaceId: string): Promise<SpaceMoving | undefined> {
    return movingOf(await this.read(spaceId))
  }

  /**
   * What is going on with a move of a Space, for the account that owns it.
   * Whoever else is told no more than that the Space is not theirs.
   */
  async status(actor: ActorContext, spaceId: string): Promise<MigrationStatus> {
    const { config } = await this.owned(actor, spaceId)
    const read = noteOf(config)
    // A Space that is on its way here is not in `im-proto` yet, so its owner is told above that it is not here.
    const base: MigrationStatus = {
      space_id: spaceId,
      state: read.where as MigrationStatus['state'],
    }
    if (read.where === 'leaving' && read.note && 'exported_at' in read.note) {
      const { exported_at, bundle_sha256, files, bytes } = read.note
      return { ...base, exported_at, bundle_sha256, files, bytes }
    }
    if (read.where === 'gone' && read.note && 'issued_at' in read.note) {
      const { to, from, issued_at } = read.note
      return { ...base, moved: { to, from, moved_at: issued_at } }
    }
    return base
  }

  private async read(spaceId: string): Promise<{ where: SpaceWhere; note: Note | null }> {
    const kept = this.known.get(spaceId)
    if (kept && this.now().getTime() - kept.at < ASKED_AGAIN_AFTER_MS) return kept
    const read = noteOf(await this.kernel.repos.spaceConfigs.get(spaceId))
    this.known.set(spaceId, { at: this.now().getTime(), ...read })
    return read
  }

  /** Writes what is going on with a Space, or that nothing is, and tells whoever follows it. */
  private async mark(spaceId: string, note: Note | null): Promise<void> {
    const config = await this.kernel.repos.spaceConfigs.get(spaceId)
    if (!config) throw new PlatformError('not_found')
    await this.kernel.repos.spaceConfigs.put({
      ...config,
      migrated_to_json: note === null ? null : JSON.stringify(note),
      updated_at: this.now().toISOString(),
    })
    await this.written(spaceId)
  }

  /**
   * Reads back what was written of a Space, believes it from now on, and
   * tells whoever follows the Space. Asked after the store was written to
   * beside `mark`, as a Space being made this host's writes its configuration.
   */
  private async written(spaceId: string): Promise<void> {
    const read = noteOf(await this.kernel.repos.spaceConfigs.get(spaceId))
    const moving = movingOf(read)
    const was = movingOf(this.known.get(spaceId) ?? { at: 0, where: 'here', note: null })
    this.known.set(spaceId, { at: this.now().getTime(), ...read })
    // A Space is written down twice as it leaves — first as leaving, then with what was read of it —
    // and whoever follows it is told of the state it is in, once.
    if (moving?.state === 'leaving' && was?.state === 'leaving') return
    await this.options.notify?.(spaceId, moving)
  }

  /** Runs what moves a Space, alone: nothing else that moves it runs at the same time. */
  private async alone<T>(spaceId: string, work: () => Promise<T>): Promise<T> {
    this.reserve(spaceId)
    try {
      return await work()
    } finally {
      this.busy.delete(spaceId)
    }
  }

  private reserve(spaceId: string): void {
    if (this.busy.has(spaceId) || (this.streaming.get(spaceId) ?? 0) > 0)
      throw conflict(spaceId, 'migration_busy', { space_id: spaceId })
    this.busy.add(spaceId)
  }

  private audit(
    actor: ActorContext,
    spaceId: string,
    action: string,
    after: Record<string, unknown>,
  ) {
    return this.kernel.audit.record({
      actor,
      space_id: spaceId,
      action,
      target_uri: spaceUri(spaceId),
      after: JSON.stringify(after),
    })
  }

  /** The Space and its configuration, for the account that owns it. Whoever else is told no more than that it is not theirs. */
  private async owned(
    actor: ActorContext,
    spaceId: string,
  ): Promise<{ config: SpacePlatformConfig; space: SpaceSnapshot }> {
    const space = await this.kernel.spaces.space(spaceId)
    if (!space || space.deleted) throw new PlatformError('not_found')
    const member = findSpaceMember(space, actor)
    if (!member) throw new PlatformError('not_found')
    if (member.role !== 'owner') throw PlatformError.denied('space.migration')
    const config = await this.kernel.repos.spaceConfigs.get(spaceId)
    if (!config) throw unavailable('platform_off')
    return { config, space }
  }

  private stageOf(spaceId: string): string {
    if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(spaceId)) throw new TypeError('Not a Space id')
    return path.join(this.options.stageDir, spaceId)
  }

  /** Where a staged file that is not a blob is written: from the kind of file it is, and never from its name. */
  private stagedFile(
    dir: string,
    place: Exclude<BundlePlace, { kind: 'manifest' } | { kind: 'blob' }>,
  ): string {
    if (place.kind === 'snapshot') return path.join(dir, bundlePath.snapshot)
    if (place.kind === 'accounts') return path.join(dir, bundlePath.accounts)
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(place.table) || !carriedByName(place.table))
      throw new BundleFault('not_a_bundle_file', { path: place.table })
    return path.join(dir, 'records', `${place.table}.ndjson`)
  }

  /** Removes what a refused or given-up import left: its files, and the content it brought. */
  private async sweep(spaceId: string, blobs: readonly string[]): Promise<void> {
    await rm(this.stageOf(spaceId), { recursive: true, force: true }).catch(() => undefined)
    for (const sha256 of blobs)
      await this.kernel.repos.blobs.bytes.remove(blobKey(spaceId, sha256)).catch(() => undefined)
  }

  // ---- Leaving -------------------------------------------------------------------------------

  /** The rows of one table as a bundle writes them, a page at a time. */
  private async *linesOf(
    carried: CarriedTable,
    spaceId: string,
  ): AsyncGenerator<Uint8Array, { rows: number }> {
    let rows = 0
    for (let offset = 0; ; offset += ROW_PAGE) {
      const page = pageOf(this.kernel.db, carried, spaceId, offset)
      const found = await this.kernel.db.all(page.sql, page.params)
      rows += found.length
      if (found.length) {
        let text = ''
        for (const row of found) text += `${JSON.stringify(carriedRow(carried.table, row))}\n`
        yield Buffer.from(text, 'utf8')
      }
      if (found.length < ROW_PAGE) return { rows }
    }
  }

  /** A blob's content, a piece at a time, exactly as long as the Space says it is. */
  private async *piecesOf(
    spaceId: string,
    sha256: string,
    size: number,
  ): AsyncGenerator<Uint8Array> {
    for (let at = 0; at < size; at += BLOB_PIECE_BYTES) {
      const piece = await this.kernel.repos.blobs.read(spaceId, sha256, {
        start: at,
        end: Math.min(size, at + BLOB_PIECE_BYTES),
      })
      // Content the Space says it has and does not is not exported as if it were there.
      if (!piece) throw new PlatformError('internal_error', { details: { reason: 'blob_missing' } })
      yield piece
    }
  }

  /**
   * Exports a Space: freezes it, reads it twice — once to learn what every
   * file weighs, once to write it — and signs the manifest. From the moment
   * this resolves nothing more is written in the Space on this host.
   */
  async exportSpace(actor: ActorContext, spaceId: string): Promise<SpaceExport> {
    return this.alone(spaceId, () => this.exportUnshared(actor, spaceId))
  }

  private async exportUnshared(actor: ActorContext, spaceId: string): Promise<SpaceExport> {
    const { config } = await this.owned(actor, spaceId)
    const before = noteOf(config)
    if (before.where === 'gone') throw spaceMoved(spaceId, goneOf(before))
    if (before.where === 'coming') throw new PlatformError('not_found')
    const node = this.options.imNodeId
    if (!this.options.snapshot || !node || !IM_NODE_ID_PATTERN.test(node))
      throw unavailable('export')

    const exported_at = this.now().toISOString()
    // From here on nothing more is written in the Space, whatever becomes of the reading.
    await this.mark(spaceId, {
      state: 'exported',
      exported_at,
      bundle_sha256: '',
      by: actor.account_id,
      files: 0,
      bytes: 0,
    })
    // Whoever has a document of the Space open is made read-only before anything is written down,
    // so that what is written down is all that was ever written.
    await this.options.recheck?.(spaceId)
    let weighed: SpaceExport
    try {
      await this.options.settle?.(spaceId)
      const snapshot = await this.options.snapshot(spaceId)
      if (!snapshot || snapshot.space_id !== spaceId) throw unavailable('export')
      weighed = await this.weigh(spaceId, config, snapshot, node, exported_at)
    } catch (thrown) {
      // Nothing left this host: the Space is written to again as if nothing had been asked.
      await this.mark(spaceId, null).catch(() => undefined)
      await this.options.recheck?.(spaceId).catch(() => undefined)
      throw thrown
    }
    await this.mark(spaceId, {
      state: 'exported',
      exported_at,
      bundle_sha256: weighed.bundle_sha256,
      by: actor.account_id,
      files: weighed.manifest.files.length,
      bytes: weighed.manifest.total_bytes,
    })
    // The record that the Space was exported is a row of the Space, and a bundle
    // holds the Space as it was when it froze. So it is written once the bundle
    // was given whole, and not a moment before.
    return {
      manifest: weighed.manifest,
      bundle_sha256: weighed.bundle_sha256,
      files: () => this.given(actor, spaceId, weighed),
    }
  }

  /** The files of a bundle, and — once the last of them was given — the record that the Space was exported. */
  private async *given(
    actor: ActorContext,
    spaceId: string,
    weighed: SpaceExport,
  ): AsyncGenerator<TarFile> {
    this.streaming.set(spaceId, (this.streaming.get(spaceId) ?? 0) + 1)
    try {
      for await (const file of weighed.files()) yield file
      await this.audit(actor, spaceId, 'space.export', {
        bundle_sha256: weighed.bundle_sha256,
        files: weighed.manifest.files.length,
        bytes: weighed.manifest.total_bytes,
      })
    } finally {
      const remaining = (this.streaming.get(spaceId) ?? 1) - 1
      if (remaining <= 0) this.streaming.delete(spaceId)
      else this.streaming.set(spaceId, remaining)
    }
  }

  /** Reads the Space as a bundle and signs what it holds, without streaming it. */
  private async weigh(
    spaceId: string,
    config: SpacePlatformConfig,
    snapshot: ImSpaceSnapshot,
    node: string,
    exported_at: string,
  ): Promise<SpaceExport> {
    const { kernel } = this
    // Every account the Space names is carried with it, or a row that names one could not be written where the Space is taken in.
    const ids = new Set<string>(snapshot.accounts.map(({ account_id }) => account_id))
    for (const carried of CARRIED)
      for (const id of await accountsIn(kernel.db, carried, spaceId)) ids.add(id)
    const accounts: CarriedAccount[] = []
    for (const id of [...ids].sort()) {
      const account = await kernel.repos.accounts.getAccount(id)
      if (account) accounts.push(carriedAccountOf(account))
    }
    const snapshotText = `${JSON.stringify(snapshot)}\n`
    const accountsText = accounts.map((account) => `${JSON.stringify(account)}\n`).join('')
    const files: BundleFile[] = []
    const counts: Record<string, number> = {}
    const list = (file: string, bytes: number, sha256: string) =>
      void files.push({ path: file, bytes, sha256 })
    list(bundlePath.snapshot, Buffer.byteLength(snapshotText), digest(snapshotText))
    list(bundlePath.accounts, Buffer.byteLength(accountsText), digest(accountsText))
    const tables = new Map<string, { bytes: number; sha256: string }>()
    for (const carried of CARRIED) {
      const hash = createHash('sha256')
      let bytes = 0
      for await (const chunk of this.linesOf(carried, spaceId)) {
        hash.update(chunk)
        bytes += chunk.byteLength
      }
      const sha256 = hash.digest('hex')
      const counted = countOf(kernel.db, carried, spaceId)
      counts[carried.table.name] = cell.int((await kernel.db.get(counted.sql, counted.params))!.n)
      tables.set(carried.table.name, { bytes, sha256 })
      list(bundlePath.records(carried.table.name), bytes, sha256)
    }
    const blobs = await kernel.repos.blobs.list(spaceId)
    counts['blobs'] = blobs.length
    for (const blob of blobs) list(bundlePath.blob(blob.sha256), blob.size, blob.sha256)
    const fields: ManifestFields = {
      format: BUNDLE_FORMAT,
      version: BUNDLE_VERSION,
      space_id: spaceId,
      name: snapshot.name,
      from: { host_domain: config.host_domain, im_node_id: node },
      exported_at,
      config: {
        slug: config.slug,
        enabled_modules_json: config.enabled_modules_json,
        max_agent_hop_depth: config.max_agent_hop_depth,
        created_at: config.created_at,
      },
      counts,
      not_carried: NOT_CARRIED,
      files,
      total_bytes: files.reduce((sum, { bytes }) => sum + bytes, 0),
      signer: signingPublicOf(this.options.signing),
    }
    const signature = await signDocument(this.options.signing, fields as unknown as JWTPayload)
    const manifest: BundleManifest = { ...fields, signature }
    const held = { manifest, snapshotText, accountsText, tables, blobs }
    return {
      manifest,
      bundle_sha256: bundleId(signature),
      files: () => this.filesOf(held, spaceId),
    }
  }

  /** The files of a bundle, in the order its manifest lists them. Each is read once as it is written. */
  private async *filesOf(
    held: {
      manifest: BundleManifest
      snapshotText: string
      accountsText: string
      tables: Map<string, { bytes: number; sha256: string }>
      blobs: BlobMeta[]
    },
    spaceId: string,
  ): AsyncGenerator<TarFile> {
    const manifest = Buffer.from(`${JSON.stringify(held.manifest)}\n`, 'utf8')
    yield { path: bundlePath.manifest, size: manifest.byteLength, chunks: just(manifest) }
    const snapshot = Buffer.from(held.snapshotText, 'utf8')
    yield { path: bundlePath.snapshot, size: snapshot.byteLength, chunks: just(snapshot) }
    const accounts = Buffer.from(held.accountsText, 'utf8')
    yield { path: bundlePath.accounts, size: accounts.byteLength, chunks: just(accounts) }
    for (const carried of CARRIED)
      yield {
        path: bundlePath.records(carried.table.name),
        size: held.tables.get(carried.table.name)!.bytes,
        chunks: this.linesOf(carried, spaceId),
      }
    for (const blob of held.blobs)
      yield {
        path: bundlePath.blob(blob.sha256),
        size: blob.size,
        chunks: this.piecesOf(spaceId, blob.sha256, blob.size),
      }
  }

  /** Writes the bundle to a file for the owner to take, and says where it is and what it weighs. */
  async exportSpaceToFile(
    actor: ActorContext,
    spaceId: string,
  ): Promise<{ path: string; bytes: number; bundle_sha256: string }> {
    const exported = await this.exportSpace(actor, spaceId)
    const dir = path.join(this.options.stageDir, 'exports')
    await mkdir(dir, { recursive: true })
    const file = path.join(dir, `${spaceId}.${randomBytes(6).toString('hex')}${BUNDLE_SUFFIX}`)
    const sink = createWriteStream(file)
    let written = 0
    for await (const chunk of Readable.from(zstdOf(tarOf(exported.files())))) {
      const bytes = chunk as Buffer
      written += bytes.byteLength
      if (!sink.write(bytes)) await once(sink, 'drain')
    }
    sink.end()
    await once(sink, 'finish')
    return { path: file, bytes: written, bundle_sha256: exported.bundle_sha256 }
  }

  /** Gives a move up before it happened: the Space is written to again. */
  async cancelExport(actor: ActorContext, spaceId: string): Promise<void> {
    return this.alone(spaceId, () => this.cancelUnshared(actor, spaceId))
  }

  private async cancelUnshared(actor: ActorContext, spaceId: string): Promise<void> {
    const { config } = await this.owned(actor, spaceId)
    const read = noteOf(config)
    if (read.where === 'gone') throw spaceMoved(spaceId, goneOf(read))
    if (read.where !== 'leaving') throw conflict(spaceId, 'not_being_moved')
    await this.mark(spaceId, null)
    await this.audit(actor, spaceId, 'space.export.cancel', {})
    await this.options.recheck?.(spaceId)
  }

  /**
   * Marks the Space as having moved, on the word of the host that has it.
   * The word is a receipt signed by that host; the owner brings it, with the
   * key it was signed with, and it must be about the bundle this host gave.
   */
  async completeExport(
    actor: ActorContext,
    spaceId: string,
    said: { signature: string; key: JWK; kid: string },
  ): Promise<MovedNote> {
    return this.alone(spaceId, () => this.completeUnshared(actor, spaceId, said))
  }

  private async completeUnshared(
    actor: ActorContext,
    spaceId: string,
    said: { signature: string; key: JWK; kid: string },
  ): Promise<MovedNote> {
    const { config } = await this.owned(actor, spaceId)
    const read = noteOf(config)
    if (read.where === 'gone') return read.note as MovedNote
    const exported = read.note as Exported | null
    if (read.where !== 'leaving' || !exported) throw conflict(spaceId, 'not_being_moved')
    // A bundle that was not whole was never given: nothing can have taken it in.
    if (!exported.bundle_sha256) throw conflict(spaceId, 'not_being_moved')
    if (!isSigningKey(said.key) || typeof said.kid !== 'string' || !said.kid)
      throw PlatformError.invalid('key', 'not_a_signing_key')
    const signedKey = said
    const signed = await verifiedDocument(said.signature, signedKey).catch(() => null)
    if (!signed) throw PlatformError.invalid('signature', 'not_signed')
    const receipt = readReceipt(signed)
    if (
      receipt.space_id !== spaceId ||
      receipt.bundle_sha256 !== exported.bundle_sha256 ||
      receipt.from.host_domain !== config.host_domain ||
      receipt.from.im_node_id !== this.options.imNodeId ||
      Date.parse(receipt.issued_at) < Date.parse(exported.exported_at) - 60_000 ||
      !isSigningKey(said.key) ||
      said.kid !== signedKey.kid
    )
      throw PlatformError.invalid('signature', 'about_another_space')
    const note: MovedNote = { ...receipt, signature: said.signature, key: said.key }
    await this.mark(spaceId, note)
    await this.audit(actor, spaceId, 'space.export.complete', {
      to: receipt.to,
      bundle_sha256: receipt.bundle_sha256,
    })
    await this.options.recheck?.(spaceId)
    return note
  }

  // ---- Arriving ------------------------------------------------------------------------------

  /** Reads the two files of a bundle that are not rows, as they were staged, and checks them. */
  private async readStaged(
    spaceId: string,
  ): Promise<{ snapshot: ImSpaceSnapshot; accounts: CarriedAccount[] }> {
    const dir = this.stageOf(spaceId)
    let snapshotValue: unknown
    let accountsText: string
    try {
      snapshotValue = JSON.parse(await readFile(path.join(dir, bundlePath.snapshot), 'utf8'))
      accountsText = await readFile(path.join(dir, bundlePath.accounts), 'utf8')
    } catch {
      throw new BundleFault('file_missing', { where: 'staged' })
    }
    const snapshot = readSnapshot(snapshotValue)
    if (snapshot.space_id !== spaceId) throw new BundleFault('another_space', { where: 'snapshot' })
    const accounts = accountsText
      .split('\n')
      .filter(Boolean)
      .map((line, at) => readCarriedAccount(JSON.parse(line), at))
    if (new Set(accounts.map(({ account_id }) => account_id)).size !== accounts.length)
      throw new BundleFault('account_twice', { where: 'accounts' })
    // Every member that is an account is among the accounts: otherwise nothing could say which account it is here.
    const carried = new Set(accounts.map(({ account_id }) => account_id))
    for (const member of snapshot.accounts)
      if (!carried.has(member.account_id))
        throw new BundleFault('account_missing', { where: 'snapshot.accounts' })
    return { snapshot, accounts }
  }

  private async stagedManifest(spaceId: string): Promise<BundleManifest> {
    return readManifest(
      await readFile(path.join(this.stageOf(spaceId), bundlePath.manifest), 'utf8'),
    )
  }

  /**
   * Reads a bundle into this host as it arrives. The Space is not here
   * afterwards: only its file content is kept, under the names it will have,
   * and the three files that say what it is.
   */
  async importSpace(
    actor: ActorContext,
    compressed: AsyncIterable<Uint8Array>,
  ): Promise<ImportStatus> {
    if (!this.canImport) throw unavailable('import')
    if (this.importing)
      throw new PlatformError('block_or_version_conflict', {
        details: { reason: 'import_busy' },
      })
    // One bundle is read at a time: its Space is known only from its manifest, and nothing else
    // may move that Space from the moment the manifest is read to the moment the bundle is whole.
    this.importing = true
    let spaceId = ''
    const blobs: string[] = []
    try {
      await unpackBundle(compressed, this.limits, {
        accept: async (manifest, text) => {
          spaceId = manifest.space_id
          // A Space that is here, as the platform has it or as `im-proto` has it, is not replaced.
          if (await this.kernel.repos.spaceConfigs.get(spaceId))
            throw conflict(spaceId, 'already_here')
          if (await this.options.hasRoom?.(spaceId)) throw conflict(spaceId, 'already_here')
          this.reserve(spaceId)
          const dir = this.stageOf(spaceId)
          await rm(dir, { recursive: true, force: true })
          await mkdir(path.join(dir, 'records'), { recursive: true })
          await writeFile(path.join(dir, bundlePath.manifest), text)
        },
        take: async (file, place, chunks) => {
          if (place.kind === 'blob') {
            await writeInPieces(
              this.kernel.repos.blobs.bytes,
              blobKey(spaceId, place.sha256),
              chunks,
              file.bytes,
            )
            blobs.push(place.sha256)
            return
          }
          const handle = await open(this.stagedFile(this.stageOf(spaceId), place), 'w')
          try {
            for await (const chunk of chunks) await handle.write(chunk)
          } finally {
            await handle.close()
          }
        },
      })
      await this.readStaged(spaceId)
      const at = this.now().toISOString()
      const manifest = await this.stagedManifest(spaceId)
      await this.kernel.repos.spaceConfigs.put({
        space_id: spaceId,
        slug: null,
        host_domain: this.options.hostDomain,
        enabled_modules_json: manifest.config.enabled_modules_json,
        max_agent_hop_depth: manifest.config.max_agent_hop_depth,
        created_at: manifest.config.created_at,
        updated_at: at,
        migrated_to_json: JSON.stringify({
          state: 'importing',
          stage: 'staged',
          at,
          by: actor.account_id,
          bundle_sha256: bundleId(manifest.signature),
          name: manifest.name,
          from: manifest.from,
          blobs,
          carried: [],
          accounts: {},
        } satisfies Importing),
      })
      return await this.importStatus(actor, spaceId)
    } catch (thrown) {
      // Nothing of a bundle that was refused stays: not its files, not its content.
      if (spaceId) await this.sweep(spaceId, blobs)
      throw refused(thrown, spaceId)
    } finally {
      this.importing = false
      if (spaceId) this.busy.delete(spaceId)
    }
  }

  /**
   * What is written down of a Space being taken in, for the account that is
   * taking it in. To anyone else a Space on its way is not here: not that it
   * is coming, nor how far along it is.
   */
  private async readImporting(
    actor: ActorContext,
    spaceId: string,
    stage?: Importing['stage'],
  ): Promise<Importing> {
    const read = noteOf(await this.kernel.repos.spaceConfigs.get(spaceId))
    const note = read.note
    if (read.where !== 'coming' || !note || !('stage' in note)) throw new PlatformError('not_found')
    if (note.by !== actor.account_id) throw new PlatformError('not_found')
    if (stage && note.stage !== stage)
      throw conflict(spaceId, stage === 'staged' ? 'already_committed' : 'not_committed')
    return note
  }

  /**
   * How the taking in of a Space stands, and what is still to be decided
   * about its accounts. Asked by the account that is taking it in: nobody else
   * is told that a Space is on its way.
   */
  async importStatus(actor: ActorContext, spaceId: string): Promise<ImportStatus> {
    const note = await this.readImporting(actor, spaceId)
    const manifest = await this.stagedManifest(spaceId)
    const { snapshot, accounts } = await this.readStaged(spaceId)
    const mine = await this.kernel.repos.accounts.listAccountIds(this.options.imNodeId!)
    const here = new Map<string, AccountRecord>()
    for (const id of mine) {
      const account = await this.kernel.repos.accounts.getAccount(id)
      if (account) here.set(id, account)
    }
    const listed: ImportAccount[] = []
    for (const account of accounts) {
      const final = note.accounts[account.account_id]
      const becomes = final && final !== account.account_id ? here.get(final) : undefined
      listed.push({
        account_id: account.account_id,
        handle: account.handle,
        home_domain: account.home_domain,
        display_name: account.display_name,
        kind: account.kind,
        role:
          snapshot.accounts.find(({ account_id }) => account_id === account.account_id)?.role ??
          null,
        merged_into_id: account.merged_into_id,
        becomes: becomes ? saidOf(becomes) : null,
        // Accounts of this host with the same handle may be the same person; one that is already chosen is not listed again.
        matches:
          account.status === 'active'
            ? [...here.values()]
                .filter((known) => known.handle === account.handle && known.account_id !== final)
                .map(saidOf)
                .sort((left, right) => (left.account_id < right.account_id ? -1 : 1))
            : [],
      })
    }
    return {
      space_id: spaceId,
      stage: note.stage,
      name: note.name,
      from: note.from,
      exported_at: manifest.exported_at,
      bundle_sha256: note.bundle_sha256,
      counts: manifest.counts,
      not_carried: manifest.not_carried,
      accounts: listed,
    }
  }

  /**
   * Puts the Space's accounts and rows on this host, in one transaction.
   * `mapping` says, for an account of the bundle, which account of this host
   * it is here; one it says nothing of keeps its id. The account that owned
   * the Space must be the one asking: a Space is taken in by its owner.
   */
  async commitImport(
    actor: ActorContext,
    spaceId: string,
    mapping: Record<string, string> = {},
  ): Promise<ImportStatus> {
    return this.alone(spaceId, () => this.commitUnshared(actor, spaceId, mapping))
  }

  private async commitUnshared(
    actor: ActorContext,
    spaceId: string,
    mapping: Record<string, string> = {},
  ): Promise<ImportStatus> {
    if (!this.canImport) throw unavailable('import')
    const note = await this.readImporting(actor, spaceId, 'staged')
    const { snapshot, accounts } = await this.readStaged(spaceId)
    const world = await this.worldOf(spaceId, accounts)
    const store = this.kernel.repos.accounts
    const node = this.options.imNodeId!

    // What each account of the bundle is on this host: itself, or an account of this host it is made a duplicate of.
    const final: Record<string, string> = {}
    const byId = new Map(accounts.map((account) => [account.account_id, account]))
    // An account the bundle does not have is not mapped, and a duplicate is not either: it follows the account it is
    // a duplicate of. What an account is made a duplicate of is an account of this host, checked below.
    for (const [from, to] of Object.entries(mapping))
      if (typeof to !== 'string' || byId.get(from)?.status !== 'active')
        throw PlatformError.invalid('accounts', 'not_a_mapping')
    const resolve = (account: CarriedAccount): string => {
      const known = final[account.account_id]
      if (known !== undefined) return known
      // A duplicate is the account it is a duplicate of, all the way down.
      if (account.status === 'merged') {
        const into = byId.get(account.merged_into_id ?? '')
        if (!into) throw new BundleFault('not_an_account', { where: account.account_id })
        final[account.account_id] = ''
        final[account.account_id] = resolve(into)
        return final[account.account_id]!
      }
      // A suspended historical account keeps its own id and stays suspended so FK references remain valid.
      if (account.status === 'suspended') {
        final[account.account_id] = account.account_id
        return account.account_id
      }
      const asked = mapping[account.account_id]
      final[account.account_id] = asked === undefined ? account.account_id : asked
      return final[account.account_id]!
    }
    for (const account of accounts)
      if (account.status === 'active' || account.status === 'suspended') resolve(account)
    for (const account of accounts) if (account.status === 'merged') resolve(account)
    // The owner of the Space is the account asking, or the Space is not taken in.
    const owner = snapshot.accounts.find(({ role }) => role === 'owner')
    if (!owner || final[owner.account_id] !== actor.account_id)
      throw PlatformError.denied('space.import.commit')
    // An account of the bundle may only be made a duplicate of an account that is this host's and is not of the bundle.
    for (const account of accounts) {
      const into = final[account.account_id]!
      if (into === account.account_id || byId.has(into)) continue
      const target = await store.getAccount(into)
      if (!target || target.status !== 'active')
        throw conflict(spaceId, 'account_not_here', { account_id: account.account_id })
    }
    // Accounts are written before the rows, as rows name them; a duplicate after the account it is a duplicate of.
    const order = [
      ...accounts.filter(({ status }) => status === 'active' || status === 'suspended'),
      ...accounts.filter(({ status }) => status === 'merged'),
    ]
    const made: string[] = []
    try {
      await this.kernel.db.transaction(async () => {
        for (const account of order) {
          const into = final[account.account_id]!
          const known = await store.getAccount(account.account_id)
          if (account.status === 'merged') {
            const record = {
              ...carriedRecord(account, node),
              status: 'merged' as const,
              merged_into_id: into,
            }
            if (!known) {
              await store.putAccount(record)
              made.push(account.account_id)
            } else if (known.status !== 'merged' || known.merged_into_id !== into)
              throw conflict(spaceId, 'account_here', { account_id: account.account_id })
            continue
          }
          if (account.status === 'suspended') {
            const record = { ...carriedRecord(account, node), status: 'suspended' as const }
            if (!known) {
              const taken = await store.findAccountByHandle(account.handle, account.home_domain)
              if (taken) throw conflict(spaceId, 'account_here', { account_id: taken.account_id })
              await store.putAccount(record)
              made.push(account.account_id)
            } else if (known.handle !== account.handle || known.home_domain !== account.home_domain)
              throw conflict(spaceId, 'account_here', { account_id: account.account_id })
            continue
          }
          if (!known) {
            // A handle in a domain is one account. One that is somebody else's here is not taken.
            const taken = await store.findAccountByHandle(account.handle, account.home_domain)
            if (taken) throw conflict(spaceId, 'account_here', { account_id: taken.account_id })
            await store.putAccount(carriedRecord(account, node))
            made.push(account.account_id)
          } else if (
            known.status !== 'active' ||
            known.handle !== account.handle ||
            known.home_domain !== account.home_domain
          )
            // An account of this host has that id and is somebody else: it is not taken over.
            throw conflict(spaceId, 'account_here', { account_id: account.account_id })
          if (into !== account.account_id && known?.status !== 'merged')
            await this.options.accounts.mergeAccounts(account.account_id, into)
        }
        for (const carried of CARRIED)
          if (!carried.atActivation) await this.writeRows(spaceId, carried, world)
        await this.mark(spaceId, { ...note, stage: 'committed', accounts: final, carried: made })
      })
    } catch (thrown) {
      // What was written is not: the bundle is still staged, and can be committed again or given up.
      throw refused(thrown, spaceId)
    }
    await this.audit(actor, spaceId, 'space.import.commit', { bundle_sha256: note.bundle_sha256 })
    return await this.importStatus(actor, spaceId)
  }

  /**
   * What the rows of a bundle are held to, for the Space it is: the accounts
   * it carries, and — asked of the database as rows are written — which rows
   * are the Space's.
   */
  private worldOf(spaceId: string, accounts: readonly CarriedAccount[]): BundleWorld {
    // A row does not move from one Space to another while it is being asked of, and many rows name the same few.
    const spaces = new Map<string, string | null>()
    return {
      accounts: new Set(accounts.map(({ account_id }) => account_id)),
      here: async (table, on, id) => {
        const asked = `${table}\u0000${on}\u0000${id}`
        let space = spaces.get(asked)
        if (space === undefined) {
          space = (await this.spaceOfRow(table, on, id)) ?? null
          spaces.set(asked, space)
        }
        return space === spaceId
      },
    }
  }

  /** The Space a row of a carried table is in, or `undefined` when there is no such row. */
  private async spaceOfRow(table: string, on: string, id: string): Promise<string | undefined> {
    const carried = carriedByName(table)
    if (!carried) throw new TypeError(`Not a carried table: ${table}`)
    const { scope } = carried
    // A table that hangs on a row of another has no `space_id` of its own: it is where that row is.
    const own = carried.table.name
    const sql =
      scope === 'space'
        ? `SELECT "space_id" FROM ${own} WHERE "${on}" = ?`
        : `SELECT ${scope.parent.name}."space_id" FROM ${own} JOIN ${scope.parent.name}` +
          ` ON ${scope.parent.name}."${scope.on}" = ${own}."${scope.on}" WHERE ${own}."${on}" = ?`
    const row = await this.kernel.db.get(sql, [id])
    return row ? cell.text(row['space_id']) || undefined : undefined
  }

  /**
   * The staged rows of one table as they are read, each checked to be a row
   * of this Space and of no other: its `space_id`, the row it hangs on, the
   * rows it names, the addresses it holds and the accounts it names. A row
   * that says otherwise is a fault of the bundle, and nothing after it is read.
   */
  private async *confined(
    spaceId: string,
    carried: CarriedTable,
    world: BundleWorld,
  ): AsyncGenerator<{ row: Row; said: Record<string, unknown> }> {
    const file = this.stagedFile(this.stageOf(spaceId), {
      kind: 'records',
      table: carried.table.name,
    })
    const { table, scope } = carried
    const name = table.name
    const outside = (column: string): BundleFault =>
      new BundleFault('another_space', { table: name, column })
    for await (const line of linesFrom(file)) {
      if (!line) continue
      let read: unknown
      try {
        read = JSON.parse(line)
      } catch {
        throw new BundleFault('not_a_row', { table: name })
      }
      const params = paramsOf(table, read)
      const row: Row = {}
      for (const [at, { name: column }] of table.columns.entries()) row[column] = params[at]!
      if (scope === 'space' && row['space_id'] !== spaceId) throw outside('space_id')
      if (
        scope !== 'space' &&
        !(await world.here(scope.parent.name, scope.on, String(row[scope.on])))
      )
        throw outside(scope.on)
      // What a row names is in the Space too: a row of another Space named here would be read, written to,
      // or granted, as if it were this Space's.
      for (const { column, table: to, on } of ROW_REFERENCES[name] ?? [])
        if (row[column] !== null && !(await world.here(to, on, String(row[column]))))
          throw outside(column)
      for (const column of URI_COLUMNS[name] ?? []) {
        const uri = row[column]
        if (uri !== null && spaceIdOf(String(uri)) !== spaceId) throw outside(column)
      }
      // An account a row names is one the bundle carries. One of this host's that it does not carry is
      // somebody who never wrote here and was never told anything.
      for (const id of accountsNamed(table, read as Record<string, unknown>))
        if (!world.accounts.has(id))
          throw new BundleFault('not_an_account', { table: name, account_id: id })
      yield { row, said: read as Record<string, unknown> }
    }
  }

  /**
   * Reads every staged row of a table as it would be written, and writes
   * none. For what is written after `im-proto` was asked for the Space, so
   * that a fault of it is known before anything was asked.
   */
  private async survey(spaceId: string, carried: CarriedTable, world: BundleWorld): Promise<void> {
    const { table } = carried
    const where = table.key.map((column) => `"${column}" = ?`).join(' AND ')
    // Every row is read for what it is checked to be, and none is kept.
    for await (const { row } of this.confined(spaceId, carried, world)) {
      // … and none is written over one that is there already, which is known here and not after.
      const taken = await this.kernel.db.get(
        `SELECT 1 AS taken FROM ${table.name} WHERE ${where}`,
        table.key.map((column) => row[column]!),
      )
      if (taken) throw new BundleFault('row_refused', { table: table.name })
    }
  }

  /**
   * Writes the staged rows of one table, each checked to be a row of this
   * Space and of no other. A bundle that says otherwise is refused whole —
   * the transaction it is written in is not committed.
   */
  private async writeRows(
    spaceId: string,
    carried: CarriedTable,
    world: BundleWorld,
  ): Promise<void> {
    const { table, within } = carried
    const name = table.name
    const outside = (column: string): BundleFault =>
      new BundleFault('another_space', { table: name, column })
    const later: Array<[string[], string[]]> = []
    for await (const { row } of this.confined(spaceId, carried, world)) {
      // A row that names another of the same table is written without the name, and given it once every row is there.
      if (within) {
        const parent = row[within]
        if (parent !== null)
          later.push([table.key.map((column) => String(row[column])), [String(parent)]])
        row[within] = null
      }
      // A row that is there already under this key is a row of another Space — every row of this one was
      // written here — and is neither replaced nor borrowed.
      const statement = table.insertNew(row)
      await this.kernel.db.run(statement.sql, statement.params)
    }
    // The row each one named is found by the table's key, now that every row is there.
    const key = table.key[0]!
    for (const [id, parent] of later) {
      if (within && !(await world.here(name, key, parent[0]!))) throw outside(within)
      const where = table.key.map((column) => `"${column}" = ?`).join(' AND ')
      await this.kernel.db.run(`UPDATE ${table.name} SET "${within}" = ? WHERE ${where}`, [
        ...parent,
        ...id,
      ])
    }
  }

  /**
   * Activates the Space: `im-proto` is asked to put it back, and when it
   * has, the Space is here. The host signs a receipt for the owner to bring
   * to the host the Space left.
   */
  async activateImport(
    actor: ActorContext,
    spaceId: string,
  ): Promise<{ space_id: string; receipt: MovedNote } & Awaited<ReturnType<SpaceRebuild>>> {
    return this.alone(spaceId, () => this.activateUnshared(actor, spaceId))
  }

  private async activateUnshared(
    actor: ActorContext,
    spaceId: string,
  ): Promise<{ space_id: string; receipt: MovedNote } & Awaited<ReturnType<SpaceRebuild>>> {
    if (!this.canImport) throw unavailable('import')
    const note = await this.readImporting(actor, spaceId, 'committed')
    const { snapshot, accounts: carried } = await this.readStaged(spaceId)
    const manifest = await this.stagedManifest(spaceId)
    const accounts = note.accounts
    const world = await this.worldOf(spaceId, carried)
    // What is written last is checked first: a row of the audit trail that is not this Space's is known
    // before `im-proto` is asked for anything — and is a fault of the bundle, as it would have been after.
    try {
      for (const carried of CARRIED)
        if (carried.atActivation) await this.survey(spaceId, carried, world)
    } catch (thrown) {
      throw refused(thrown, spaceId)
    }
    // The accounts made for the bundle are actors of the node from this reading on, and not before.
    // Suspended historical accounts stay in SQL for FK integrity but are not re-added as active im-proto members.
    const suspended = new Set(
      carried.filter(({ status }) => status === 'suspended').map(({ account_id }) => account_id),
    )
    await this.options.refresh!()
    const rebuilt = await this.options.rebuild!(actor, snapshot, (accountId) =>
      suspended.has(accountId) ? null : (accounts[accountId] ?? null),
    )
    const config = await this.kernel.repos.spaceConfigs.get(spaceId)
    if (!config) throw new PlatformError('not_found')
    const active: SpacePlatformConfig = {
      ...config,
      host_domain: this.options.hostDomain,
      slug: manifest.config.slug,
      migrated_to_json: null,
      updated_at: this.now().toISOString(),
    }
    const finish = (withSlug: SpacePlatformConfig) =>
      this.kernel.db.transaction(async () => {
        for (const carried of CARRIED)
          if (carried.atActivation) await this.writeRows(spaceId, carried, world)
        await this.kernel.repos.spaceConfigs.put(withSlug)
        await this.audit(actor, spaceId, 'space.import.activate', {
          bundle_sha256: note.bundle_sha256,
        })
      })
    try {
      await finish(active)
    } catch (thrown) {
      // The name the Space was reached by on its old host is somebody else's here: it is reached by its id.
      if (!this.kernel.db.isUniqueViolation(thrown)) throw thrown
      await finish({ ...active, slug: null })
    }
    const receipt: MigrationReceipt = {
      type: 'space.migration.receipt',
      space_id: spaceId,
      bundle_sha256: note.bundle_sha256,
      from: note.from,
      to: {
        host_domain: this.options.hostDomain,
        im_node_id: this.options.imNodeId!,
        public_url: this.options.publicUrl ?? null,
      },
      issued_at: this.now().toISOString(),
    }
    const signature = await signDocument(this.options.signing, receipt as unknown as JWTPayload)
    await rm(this.stageOf(spaceId), { recursive: true, force: true }).catch(() => undefined)
    // The Space is this host's from this moment: what was read of it as moving is believed no longer.
    await this.written(spaceId)
    await this.options.recheck?.(spaceId)
    return {
      space_id: spaceId,
      receipt: { ...receipt, signature, key: signingPublicOf(this.options.signing).key },
      ...rebuilt,
    }
  }

  /** Gives up a Space that was taken in and not activated: every row, every account made for it and every file goes. */
  async discardImport(actor: ActorContext, spaceId: string): Promise<void> {
    return this.alone(spaceId, () => this.discardUnshared(actor, spaceId))
  }

  private async discardUnshared(actor: ActorContext, spaceId: string): Promise<void> {
    const note = await this.readImporting(actor, spaceId)
    await this.kernel.db.transaction(async () => {
      await forgetRows(this.kernel.db, spaceId)
      for (const id of note.carried)
        await this.kernel.db.run('DELETE FROM accounts WHERE "account_id" = ?', [id])
      await this.kernel.repos.spaceConfigs.delete(spaceId)
    })
    await this.sweep(spaceId, note.blobs)
    await this.written(spaceId)
    await this.audit(actor, spaceId, 'space.import.discard', { bundle_sha256: note.bundle_sha256 })
  }
}
