/**
 * Single-object grants and restrictions in the platform's tables.
 *
 * A grant lives in the Space its object is in, and goes with that Space's
 * platform configuration when that is removed.
 */
import type { ObjectGrant } from '../permission/model.js'
import type { ObjectGrantStore } from '../permission/grants.js'
import { cell, type SqlDatabase, type SqlRow } from './sql.js'
import { column as c, table, type Statement } from './table.js'

export const OBJECT_GRANTS = table(
  'object_grants',
  [
    c.text('grant_id'),
    c.text('space_id'),
    c.text('object_uri'),
    c.text('principal_type'),
    c.text('principal_id'),
    c.text('override_mode'),
    c.text('permission'),
    c.time('expires_at'),
    c.text('created_by'),
    c.time('created_at'),
  ],
  ['grant_id'],
)

const grantOf = (row: SqlRow): ObjectGrant => ({
  grant_id: cell.text(row.grant_id)!,
  space_id: cell.text(row.space_id)!,
  object_uri: cell.text(row.object_uri)!,
  principal_type: cell.text(row.principal_type) as ObjectGrant['principal_type'],
  principal_id: cell.text(row.principal_id)!,
  override_mode: cell.text(row.override_mode) as ObjectGrant['override_mode'],
  permission: cell.text(row.permission) as ObjectGrant['permission'],
  expires_at: cell.time(row.expires_at),
  created_by: cell.text(row.created_by)!,
  created_at: cell.time(row.created_at)!,
})

export class SqlObjectGrantStore implements ObjectGrantStore {
  constructor(private readonly db: SqlDatabase) {}

  async list(spaceId: string): Promise<ObjectGrant[]> {
    const statement: Statement = OBJECT_GRANTS.select(
      { space_id: spaceId },
      { order: '"created_at", "grant_id"' },
    )
    return (await this.db.all(statement.sql, statement.params)).map(grantOf)
  }

  async put(grant: ObjectGrant): Promise<void> {
    const statement = OBJECT_GRANTS.upsert({
      grant_id: grant.grant_id,
      space_id: grant.space_id,
      object_uri: grant.object_uri,
      principal_type: grant.principal_type,
      principal_id: grant.principal_id,
      override_mode: grant.override_mode,
      permission: grant.permission,
      expires_at: grant.expires_at,
      created_by: grant.created_by,
      created_at: grant.created_at,
    })
    await this.db.run(statement.sql, statement.params)
  }

  async delete(spaceId: string, grantId: string): Promise<boolean> {
    const statement = OBJECT_GRANTS.deleteByKey({ space_id: spaceId, grant_id: grantId })
    return (await this.db.run(statement.sql, statement.params)) > 0
  }

  async deleteForObject(spaceId: string, objectUri: string): Promise<number> {
    const statement = OBJECT_GRANTS.deleteByKey({ space_id: spaceId, object_uri: objectUri })
    return this.db.run(statement.sql, statement.params)
  }
}
