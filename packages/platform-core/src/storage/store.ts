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
import { SqlObjectGrantStore } from './grants.js'
import type { AppliedMigration, Migration } from './migrations.js'
import { SqlOidcPayloadStore } from './oidcPayloads.js'
import { SqlOauthProviderStore, type OauthProviderStore } from './oauthProviders.js'
import type { SqlDatabase, SqlDialect } from './sql.js'
import { SqlSigningKeyStore } from './signingKeys.js'
import { SqlSpacePlatformConfigStore, type SpacePlatformConfigStore } from './spaceConfigs.js'

export interface PlatformRepositories {
  accounts: AccountStore
  signingKeys: SigningKeyStore
  oidcPayloads: SqlOidcPayloadStore
  grants: ObjectGrantStore
  spaceConfigs: SpacePlatformConfigStore
  oauthProviders: OauthProviderStore
  blobs: BlobStore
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
  return {
    accounts: new SqlAccountStore(db),
    signingKeys: new SqlSigningKeyStore(db),
    oidcPayloads: new SqlOidcPayloadStore(db),
    grants: new SqlObjectGrantStore(db),
    spaceConfigs: new SqlSpacePlatformConfigStore(db),
    oauthProviders: new SqlOauthProviderStore(db),
    blobs: new SqlBlobStore(db, blobBytes, now),
  }
}
