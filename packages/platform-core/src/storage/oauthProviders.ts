/**
 * The external login providers a host trusts, in the platform's tables.
 */
import type { OauthProviderRecord } from '../auth/oauth-client.js'
import { PlatformError } from '../errors.js'
import { cell, uniqueAs, type SqlDatabase, type SqlRow } from './sql.js'
import { column as c, table, type Statement } from './table.js'

export interface OauthProviderStore {
  list(options?: { enabledOnly?: boolean }): Promise<OauthProviderRecord[]>
  getBySlug(slug: string): Promise<OauthProviderRecord | undefined>
  /** Records the provider, or replaces the one with the same id. */
  put(provider: OauthProviderRecord): Promise<void>
  delete(providerId: string): Promise<boolean>
}

export const OAUTH_PROVIDERS = table(
  'oauth_providers',
  [
    c.text('provider_id'),
    c.text('slug'),
    c.text('display_name'),
    c.text('kind'),
    c.text('issuer_url'),
    c.text('client_id'),
    c.text('client_secret_enc'),
    c.text('scopes'),
    c.boolean('enabled'),
    c.time('created_at'),
    c.time('updated_at'),
  ],
  ['provider_id'],
)

const providerOf = (row: SqlRow): OauthProviderRecord => ({
  provider_id: cell.text(row.provider_id)!,
  slug: cell.text(row.slug)!,
  display_name: cell.text(row.display_name)!,
  kind: cell.text(row.kind) as OauthProviderRecord['kind'],
  issuer_url: cell.text(row.issuer_url)!,
  client_id: cell.text(row.client_id)!,
  client_secret_enc: cell.text(row.client_secret_enc)!,
  scopes: cell.text(row.scopes)!,
  enabled: cell.bool(row.enabled),
  created_at: cell.time(row.created_at)!,
  updated_at: cell.time(row.updated_at)!,
})

export class SqlOauthProviderStore implements OauthProviderStore {
  constructor(private readonly db: SqlDatabase) {}

  async list(options: { enabledOnly?: boolean } = {}): Promise<OauthProviderRecord[]> {
    const statement: Statement = OAUTH_PROVIDERS.select(options.enabledOnly ? { enabled: 1 } : {}, {
      order: '"display_name", "provider_id"',
    })
    return (await this.db.all(statement.sql, statement.params)).map(providerOf)
  }

  async getBySlug(slug: string): Promise<OauthProviderRecord | undefined> {
    const statement = OAUTH_PROVIDERS.selectByKey({ slug })
    const row = await this.db.get(statement.sql, statement.params)
    return row && providerOf(row)
  }

  async put(provider: OauthProviderRecord): Promise<void> {
    await uniqueAs(
      this.db,
      () => PlatformError.invalid('slug', 'oauth_provider_slug_taken'),
      async () => {
        const statement = OAUTH_PROVIDERS.upsert({
          provider_id: provider.provider_id,
          slug: provider.slug,
          display_name: provider.display_name,
          kind: provider.kind,
          issuer_url: provider.issuer_url,
          client_id: provider.client_id,
          client_secret_enc: provider.client_secret_enc,
          scopes: provider.scopes,
          enabled: provider.enabled ? 1 : 0,
          created_at: provider.created_at,
          updated_at: provider.updated_at,
        })
        await this.db.run(statement.sql, statement.params)
      },
    )
  }

  async delete(providerId: string): Promise<boolean> {
    const statement = OAUTH_PROVIDERS.deleteByKey({ provider_id: providerId })
    return (await this.db.run(statement.sql, statement.params)) > 0
  }
}
