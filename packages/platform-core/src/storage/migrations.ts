/**
 * Numbered migrations, applied once each and remembered.
 *
 * A store brings its own scripts, written for its database and numbered to
 * match the other store's: the conformance suite runs both and holds them to
 * one behaviour. A number that has been applied belongs to that migration
 * for good; it can never be reused for a different one.
 */
import type { SqlDatabase } from './sql.js'

export interface Migration {
  /** Four digits, an underscore, and the name: `0001_identity`. */
  readonly id: string
  readonly name: string
  /** The whole script, for one database. */
  readonly sql: string
}

export interface AppliedMigration {
  readonly id: string
  readonly name: string
  readonly applied_at: string
}

const MIGRATION_ID = /^(\d{4})_([a-z][a-z0-9_]*)$/

export const MIGRATIONS_TABLE = 'platform_migrations'

const LEDGER = {
  sqlite: `CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`,
  postgres: `CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
    id TEXT COLLATE "C" PRIMARY KEY NOT NULL,
    name TEXT COLLATE "C" NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL
  )`,
} as const

/** Refuses a list of migrations that is not what a store may bring. Throws before any runs. */
export function checkMigrations(migrations: readonly Migration[]): void {
  if (migrations.length === 0) throw new TypeError('A store brings at least one migration')
  let last = 0
  for (const migration of migrations) {
    const match = MIGRATION_ID.exec(migration.id)
    if (!match || match[2] !== migration.name)
      throw new TypeError(`Not a migration id with its name: ${migration.id} ${migration.name}`)
    const number = Number(match[1])
    if (number === 0 || number <= last)
      throw new TypeError(`Migration numbers start at 0001 and strictly increase: ${migration.id}`)
    last = number
    if (migration.sql.trim().length === 0) throw new TypeError(`Migration ${migration.id} is empty`)
  }
}

/** The migrations a database has recorded, oldest first. */
export async function appliedMigrations(db: SqlDatabase): Promise<AppliedMigration[]> {
  const rows = await db.all(`SELECT id, name, applied_at FROM ${MIGRATIONS_TABLE} ORDER BY id`)
  return rows.map((row) => ({
    id: String(row.id),
    name: String(row.name),
    applied_at:
      row.applied_at instanceof Date ? row.applied_at.toISOString() : String(row.applied_at),
  }))
}

/**
 * Applies the migrations the database has not recorded, each in a
 * transaction together with its record. Resolves to the ones this call
 * applied.
 */
export async function applyMigrations(
  db: SqlDatabase,
  migrations: readonly Migration[],
  now: () => Date = () => new Date(),
): Promise<AppliedMigration[]> {
  checkMigrations(migrations)
  await db.script(LEDGER[db.dialect])
  const recorded = new Map(
    (await appliedMigrations(db)).map((migration) => [migration.id, migration.name]),
  )
  for (const [id, name] of recorded)
    if (!migrations.some((migration) => migration.id === id && migration.name === name))
      throw new Error(
        `Migration ${id} is recorded in this database but is not one this store brings (${name})`,
      )

  const applied: AppliedMigration[] = []
  for (const migration of migrations) {
    if (recorded.has(migration.id)) continue
    const applied_at = now().toISOString()
    try {
      await db.transaction(async (tx) => {
        await tx.script(migration.sql)
        await tx.run(`INSERT INTO ${MIGRATIONS_TABLE} (id, name, applied_at) VALUES (?, ?, ?)`, [
          migration.id,
          migration.name,
          applied_at,
        ])
      })
    } catch (thrown) {
      // Another process opening the same database may have applied it first.
      if (!db.isUniqueViolation(thrown)) throw thrown
      const won = (await appliedMigrations(db)).find((done) => done.id === migration.id)
      if (!won) throw thrown
      continue
    }
    applied.push({ id: migration.id, name: migration.name, applied_at })
  }
  return applied
}
