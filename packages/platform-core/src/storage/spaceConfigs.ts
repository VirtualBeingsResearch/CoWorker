/**
 * The one table the platform keeps about a Space: the few settings that are
 * the platform's own. Everything else about a Space (its name, members, roles
 * and Tags) is `im-proto`'s and stays where `im-proto` keeps it.
 */
import type { SqlDatabase, SqlRow } from './sql.js'
import { cell } from './sql.js'
import { column as c, table, type Statement } from './table.js'

export interface SpacePlatformConfig {
  /** The `room_id` of the `im-proto` Space, unchanged. */
  space_id: string
  slug: string | null
  /** The host that is the authority of the Space, as a domain or `<im_node_id>.local`. */
  host_domain: string
  /** A JSON array of the modules the Space has opened. */
  enabled_modules_json: string
  max_agent_hop_depth: number
  /** A JSON `SignedSpaceMigrationReceipt`, once the Space has moved to another host. */
  migrated_to_json: string | null
  created_at: string
  updated_at: string
}

export interface SpacePlatformConfigStore {
  get(spaceId: string): Promise<SpacePlatformConfig | undefined>
  /** Records the configuration, or replaces the one the Space already has. */
  put(config: SpacePlatformConfig): Promise<void>
  delete(spaceId: string): Promise<boolean>
  /** The configurations of the Spaces a host is the authority of. */
  listByHost(hostDomain: string): Promise<SpacePlatformConfig[]>
}

export const SPACE_PLATFORM_CONFIGS = table(
  'space_platform_configs',
  [
    c.text('space_id'),
    c.text('slug'),
    c.text('host_domain'),
    c.text('enabled_modules_json'),
    c.integer('max_agent_hop_depth'),
    c.json('migrated_to_json'),
    c.time('created_at'),
    c.time('updated_at'),
  ],
  ['space_id'],
)

/** A JSON column as the text the kernel passes around, whichever way the database kept it. */
const jsonText = (value: unknown): string | null =>
  value === null || value === undefined
    ? null
    : typeof value === 'string'
      ? value
      : JSON.stringify(value)

const configOf = (row: SqlRow): SpacePlatformConfig => ({
  space_id: cell.text(row.space_id)!,
  slug: cell.text(row.slug),
  host_domain: cell.text(row.host_domain)!,
  enabled_modules_json: cell.text(row.enabled_modules_json)!,
  max_agent_hop_depth: cell.int(row.max_agent_hop_depth),
  migrated_to_json: jsonText(row.migrated_to_json),
  created_at: cell.time(row.created_at)!,
  updated_at: cell.time(row.updated_at)!,
})

export class SqlSpacePlatformConfigStore implements SpacePlatformConfigStore {
  constructor(private readonly db: SqlDatabase) {}

  async get(spaceId: string): Promise<SpacePlatformConfig | undefined> {
    const statement = SPACE_PLATFORM_CONFIGS.selectByKey({ space_id: spaceId })
    const row = await this.db.get(statement.sql, statement.params)
    return row && configOf(row)
  }

  async put(config: SpacePlatformConfig): Promise<void> {
    const statement = SPACE_PLATFORM_CONFIGS.upsert({
      space_id: config.space_id,
      slug: config.slug,
      host_domain: config.host_domain,
      enabled_modules_json: config.enabled_modules_json,
      max_agent_hop_depth: config.max_agent_hop_depth,
      migrated_to_json: config.migrated_to_json,
      created_at: config.created_at,
      updated_at: config.updated_at,
    })
    await this.db.run(statement.sql, statement.params)
  }

  async delete(spaceId: string): Promise<boolean> {
    const statement: Statement = SPACE_PLATFORM_CONFIGS.deleteByKey({ space_id: spaceId })
    return (await this.db.run(statement.sql, statement.params)) > 0
  }

  async listByHost(hostDomain: string): Promise<SpacePlatformConfig[]> {
    const statement = SPACE_PLATFORM_CONFIGS.select(
      { host_domain: hostDomain },
      { order: '"created_at", "space_id"' },
    )
    return (await this.db.all(statement.sql, statement.params)).map(configOf)
  }
}
