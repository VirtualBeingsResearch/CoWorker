/**
 * Everything a host opens to run the platform on a database: the SQL
 * database, `im-proto`'s own store for Spaces, and the repositories the
 * kernel reads and writes through. The SQLite and PostgreSQL stores each
 * build one of these, and the conformance suite treats them the same.
 */
import type { JsonKeyValueStore } from '@virtualbeings/im-proto/storage'
import type { AccountStore } from '../auth/accounts.js'
import type { SigningKeyStore } from '../auth/keyRing.js'
import type { ObjectGrantStore } from '../permission/grants.js'
import { SqlAccountStore } from './accounts.js'
import { SqlBlobStore, type BlobBytes, type BlobStore } from './blob.js'
import { DOCUMENT_SEARCH, SqlDocStore } from './documents.js'
import {
  SqlDriveStore,
  SqlExternalLinkStore,
  SqlWebhookStore,
  DRIVE_NODE_SEARCH,
  type DriveStore,
  type ExternalLinkStore,
  type WebhookStore,
} from './drive.js'
import { SqlObjectGrantStore } from './grants.js'
import { SqlHostInviteStore, type HostInviteStore } from './hostInvites.js'
import {
  SqlAuditStore,
  SqlInboxStore,
  SqlObjectLinkStore,
  SqlProposalStore,
  SqlThreadStore,
  SqlWorkRunStore,
  type AuditStore,
  type InboxStore,
  type ObjectLinkStore,
  type ProposalStore,
  type ThreadStore,
  type WorkRunStore,
} from './kernel.js'
import type { AppliedMigration, Migration } from './migrations.js'
import { SqlOidcPayloadStore } from './oidcPayloads.js'
import { SqlOauthProviderStore, type OauthProviderStore } from './oauthProviders.js'
import type { SqlDatabase, SqlDialect } from './sql.js'
import { SearchIndex } from './search.js'
import { SqlSigningKeyStore } from './signingKeys.js'
import { SqlSpacePlatformConfigStore, type SpacePlatformConfigStore } from './spaceConfigs.js'
import {
  SqlProjectStore,
  SqlSavedViewStore,
  SqlWorkItemStore,
  WORK_ITEM_SEARCH,
  type ProjectStore,
  type SavedViewStore,
  type WorkItemStore,
} from './work.js'

export interface PlatformRepositories {
  accounts: AccountStore
  signingKeys: SigningKeyStore
  oidcPayloads: SqlOidcPayloadStore
  grants: ObjectGrantStore
  spaceConfigs: SpacePlatformConfigStore
  oauthProviders: OauthProviderStore
  hostInvites: HostInviteStore
  blobs: BlobStore
  links: ObjectLinkStore
  threads: ThreadStore
  inbox: InboxStore
  proposals: ProposalStore
  runs: WorkRunStore
  audit: AuditStore
  docs: SqlDocStore
  projects: ProjectStore
  works: WorkItemStore
  views: SavedViewStore
  drive: DriveStore
  externalLinks: ExternalLinkStore
  webhooks: WebhookStore
  /** Full-text search over the tables the modules register as searchable. */
  search: SearchIndex
}

export interface PlatformStore {
  readonly dialect: SqlDialect
  readonly db: SqlDatabase
  /** `im-proto`'s store, where every Space record lives, in the same database. */
  readonly kv: JsonKeyValueStore
  /** The migrations this store brings, whether or not they are applied yet. */
  readonly migrations: readonly Migration[]
  readonly repos: PlatformRepositories
  /** The migrations the database has recorded. */
  appliedMigrations(): Promise<AppliedMigration[]>
  close(): Promise<void>
}

/** The kernel's repositories over an open database and a place that keeps bytes. */
export function repositoriesOf(
  db: SqlDatabase,
  blobBytes: BlobBytes,
  now: () => Date = () => new Date(),
): PlatformRepositories {
  const search = new SearchIndex(db)
    .add(DOCUMENT_SEARCH)
    .add(WORK_ITEM_SEARCH)
    .add(DRIVE_NODE_SEARCH)
  return {
    accounts: new SqlAccountStore(db),
    signingKeys: new SqlSigningKeyStore(db),
    oidcPayloads: new SqlOidcPayloadStore(db),
    grants: new SqlObjectGrantStore(db),
    spaceConfigs: new SqlSpacePlatformConfigStore(db),
    oauthProviders: new SqlOauthProviderStore(db),
    hostInvites: new SqlHostInviteStore(db),
    blobs: new SqlBlobStore(db, blobBytes, now),
    links: new SqlObjectLinkStore(db),
    threads: new SqlThreadStore(db),
    inbox: new SqlInboxStore(db),
    proposals: new SqlProposalStore(db),
    runs: new SqlWorkRunStore(db),
    audit: new SqlAuditStore(db),
    docs: new SqlDocStore(db),
    projects: new SqlProjectStore(db),
    works: new SqlWorkItemStore(db),
    views: new SqlSavedViewStore(db),
    drive: new SqlDriveStore(db),
    externalLinks: new SqlExternalLinkStore(db),
    webhooks: new SqlWebhookStore(db),
    search,
  }
}
