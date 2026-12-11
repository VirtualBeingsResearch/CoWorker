/**
 * The provider's signing keys, with their private halves sealed, in the
 * platform's tables.
 */
import type { SigningKeyRecord, SigningKeyStore } from '../auth/keyRing.js'
import { cell, type SqlDatabase, type SqlRow } from './sql.js'
import { column as c, table } from './table.js'

export const OAUTH_SIGNING_KEYS = table(
  'oauth_signing_keys',
  [
    c.text('kid'),
    c.text('alg'),
    c.json('public_jwk_json'),
    c.text('private_jwk_enc'),
    c.text('status'),
    c.time('created_at'),
    c.time('rotated_at'),
    c.time('expires_at'),
  ],
  ['kid'],
)

const keyOf = (row: SqlRow): SigningKeyRecord => ({
  kid: cell.text(row.kid)!,
  alg: cell.text(row.alg) as SigningKeyRecord['alg'],
  public_jwk: cell.json(row.public_jwk_json),
  private_jwk_enc: cell.text(row.private_jwk_enc)!,
  status: cell.text(row.status) as SigningKeyRecord['status'],
  created_at: cell.time(row.created_at)!,
  rotated_at: cell.time(row.rotated_at),
  expires_at: cell.time(row.expires_at),
})

export class SqlSigningKeyStore implements SigningKeyStore {
  constructor(private readonly db: SqlDatabase) {}

  async list(): Promise<SigningKeyRecord[]> {
    const statement = OAUTH_SIGNING_KEYS.select({}, { order: '"created_at", "kid"' })
    return (await this.db.all(statement.sql, statement.params)).map(keyOf)
  }

  async put(key: SigningKeyRecord): Promise<void> {
    const statement = OAUTH_SIGNING_KEYS.upsert({
      kid: key.kid,
      alg: key.alg,
      public_jwk_json: JSON.stringify(key.public_jwk),
      private_jwk_enc: key.private_jwk_enc,
      status: key.status,
      created_at: key.created_at,
      rotated_at: key.rotated_at,
      expires_at: key.expires_at,
    })
    await this.db.run(statement.sql, statement.params)
  }
}
