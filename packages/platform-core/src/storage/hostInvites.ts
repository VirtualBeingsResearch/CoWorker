/**
 * Host-level invitation tokens.
 *
 * Raw tokens are never persisted: only `sha256(token)` is stored so a read of
 * the database cannot mint a valid invite link. Consumption is atomic in SQL
 * so two concurrent registrations cannot both claim the last use.
 */
import type { HostRole } from '../account.js'
import { cell, type SqlDatabase, type SqlRow } from './sql.js'
import { column as c, table } from './table.js'

export type InviteSpaceRole = 'admin' | 'member'

export interface HostInviteRecord {
  invite_id: string
  token_hash: string
  host_role: HostRole
  note: string | null
  space_id: string | null
  space_role: InviteSpaceRole | null
  max_uses: number
  used_count: number
  expires_at: string | null
  revoked_at: string | null
  created_by: string
  created_at: string
}

export interface HostInviteStore {
  get(inviteId: string): Promise<HostInviteRecord | undefined>
  findByTokenHash(tokenHash: string): Promise<HostInviteRecord | undefined>
  list(limit?: number): Promise<HostInviteRecord[]>
  create(invite: HostInviteRecord): Promise<void>
  /** Atomically increments `used_count` if active, unrevoked, unexpired, and below `max_uses`. */
  consume(inviteId: string, nowIso: string): Promise<boolean>
  revoke(inviteId: string, revokedAt: string): Promise<HostInviteRecord | undefined>
}

export const HOST_INVITES = table(
  'host_invites',
  [
    c.text('invite_id'),
    c.text('token_hash'),
    c.text('host_role'),
    c.text('note'),
    c.text('space_id'),
    c.text('space_role'),
    c.integer('max_uses'),
    c.integer('used_count'),
    c.time('expires_at'),
    c.time('revoked_at'),
    c.text('created_by'),
    c.time('created_at'),
  ],
  ['invite_id'],
)

const inviteOf = (row: SqlRow): HostInviteRecord => ({
  invite_id: cell.text(row.invite_id)!,
  token_hash: cell.text(row.token_hash)!,
  host_role: (cell.text(row.host_role) ?? 'member') as HostRole,
  note: cell.text(row.note),
  space_id: cell.text(row.space_id),
  space_role: cell.text(row.space_role) as InviteSpaceRole | null,
  max_uses: cell.int(row.max_uses),
  used_count: cell.int(row.used_count),
  expires_at: cell.time(row.expires_at),
  revoked_at: cell.time(row.revoked_at),
  created_by: cell.text(row.created_by)!,
  created_at: cell.time(row.created_at)!,
})

export class SqlHostInviteStore implements HostInviteStore {
  constructor(private readonly db: SqlDatabase) {}

  async get(inviteId: string): Promise<HostInviteRecord | undefined> {
    const stmt = HOST_INVITES.selectByKey({ invite_id: inviteId })
    const row = await this.db.get(stmt.sql, stmt.params)
    return row && inviteOf(row)
  }

  async findByTokenHash(tokenHash: string): Promise<HostInviteRecord | undefined> {
    const stmt = HOST_INVITES.selectByKey({ token_hash: tokenHash })
    const row = await this.db.get(stmt.sql, stmt.params)
    return row && inviteOf(row)
  }

  async list(limit = 100): Promise<HostInviteRecord[]> {
    const rows = await this.db.all(
      `SELECT ${HOST_INVITES.columns.map((col) => `"${col.name}"`).join(', ')} FROM ${HOST_INVITES.name} ORDER BY "created_at" DESC, "invite_id" DESC LIMIT ?`,
      [Math.max(1, Math.min(limit, 500))],
    )
    return rows.map(inviteOf)
  }

  async create(invite: HostInviteRecord): Promise<void> {
    const stmt = HOST_INVITES.upsert({
      invite_id: invite.invite_id,
      token_hash: invite.token_hash,
      host_role: invite.host_role,
      note: invite.note,
      space_id: invite.space_id,
      space_role: invite.space_role,
      max_uses: invite.max_uses,
      used_count: invite.used_count,
      expires_at: invite.expires_at,
      revoked_at: invite.revoked_at,
      created_by: invite.created_by,
      created_at: invite.created_at,
    })
    await this.db.run(stmt.sql, stmt.params)
  }

  async consume(inviteId: string, nowIso: string): Promise<boolean> {
    const changed = await this.db.run(
      `UPDATE ${HOST_INVITES.name}
       SET "used_count" = "used_count" + 1
       WHERE "invite_id" = ?
         AND "revoked_at" IS NULL
         AND "used_count" < "max_uses"
         AND ("expires_at" IS NULL OR "expires_at" > ?)`,
      [inviteId, nowIso],
    )
    return changed > 0
  }

  async revoke(inviteId: string, revokedAt: string): Promise<HostInviteRecord | undefined> {
    await this.db.run(
      `UPDATE ${HOST_INVITES.name} SET "revoked_at" = COALESCE("revoked_at", ?) WHERE "invite_id" = ?`,
      [revokedAt, inviteId],
    )
    return this.get(inviteId)
  }
}

export class InMemoryHostInviteStore implements HostInviteStore {
  private readonly invites = new Map<string, HostInviteRecord>()

  async get(inviteId: string): Promise<HostInviteRecord | undefined> {
    return structuredClone(this.invites.get(inviteId))
  }

  async findByTokenHash(tokenHash: string): Promise<HostInviteRecord | undefined> {
    return structuredClone(
      [...this.invites.values()].find((invite) => invite.token_hash === tokenHash),
    )
  }

  async list(limit = 100): Promise<HostInviteRecord[]> {
    return [...this.invites.values()]
      .sort(
        (a, b) =>
          b.created_at.localeCompare(a.created_at) || b.invite_id.localeCompare(a.invite_id),
      )
      .slice(0, limit)
      .map((item) => structuredClone(item))
  }

  async create(invite: HostInviteRecord): Promise<void> {
    this.invites.set(invite.invite_id, structuredClone(invite))
  }

  async consume(inviteId: string, nowIso: string): Promise<boolean> {
    const existing = this.invites.get(inviteId)
    if (!existing) return false
    if (existing.revoked_at !== null) return false
    if (existing.used_count >= existing.max_uses) return false
    if (existing.expires_at !== null && existing.expires_at <= nowIso) return false
    existing.used_count += 1
    return true
  }

  async revoke(inviteId: string, revokedAt: string): Promise<HostInviteRecord | undefined> {
    const existing = this.invites.get(inviteId)
    if (!existing) return undefined
    existing.revoked_at ??= revokedAt
    return structuredClone(existing)
  }
}
