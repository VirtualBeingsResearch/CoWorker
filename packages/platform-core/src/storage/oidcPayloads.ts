/**
 * `node-oidc-provider`'s state in the platform's tables: every model the
 * provider keeps goes to `oidc_provider_payloads`, except the one it keeps
 * to refuse a replayed proof, which has a table of its own so it can be
 * pruned by expiry.
 *
 * The provider hands a `ReplayDetection` instance down as the digest it
 * looked up, never as the `jti` of the proof: a client assertion's `jti` is
 * not something the provider shares with its storage.
 */
import type { OidcPayload, OidcPayloadFields, OidcPayloadStore } from '../auth/oidc/payloadStore.js'
import { cell, type SqlDatabase, type SqlRow } from './sql.js'
import { column as c, table } from './table.js'

export const OIDC_PAYLOADS = table(
  'oidc_provider_payloads',
  [
    c.text('model'),
    c.text('id'),
    c.json('payload_json'),
    c.text('grant_id'),
    c.text('user_code'),
    c.text('uid'),
    c.time('consumed_at'),
    c.time('expires_at'),
  ],
  ['model', 'id'],
)

export const OAUTH_JTI_CACHE = table(
  'oauth_jti_replay_cache',
  [c.text('issuer'), c.text('jti'), c.time('expires_at'), c.time('created_at')],
  ['issuer', 'jti'],
)

const REPLAY_MODEL = 'ReplayDetection'
/** A replay entry the provider gave no expiry is kept until it is pruned by hand. */
const FAR_FUTURE = '9999-12-31T23:59:59.999Z'

const LIVE = '("expires_at" IS NULL OR "expires_at" > ?)'

export class SqlOidcPayloadStore implements OidcPayloadStore {
  constructor(private readonly db: SqlDatabase) {}

  async put(
    model: string,
    id: string,
    payload: OidcPayload,
    fields: OidcPayloadFields,
    now: Date,
  ): Promise<void> {
    const expires_at =
      fields.expiresIn === undefined
        ? null
        : new Date(now.getTime() + fields.expiresIn * 1000).toISOString()
    if (model === REPLAY_MODEL) {
      const statement = OAUTH_JTI_CACHE.upsert({
        issuer: typeof payload.iss === 'string' ? payload.iss : '',
        jti: id,
        expires_at: expires_at ?? FAR_FUTURE,
        created_at: now.toISOString(),
      })
      await this.db.run(statement.sql, statement.params)
      return
    }
    const statement = OIDC_PAYLOADS.upsert({
      model,
      id,
      payload_json: JSON.stringify(payload),
      grant_id: fields.grantId ?? null,
      user_code: fields.userCode ?? null,
      uid: fields.uid ?? null,
      consumed_at: null,
      expires_at,
    })
    await this.db.run(statement.sql, statement.params)
  }

  async find(model: string, id: string, now: Date): Promise<OidcPayload | undefined> {
    if (model === REPLAY_MODEL) {
      const row = await this.db.get(
        `SELECT "jti", "issuer" FROM ${OAUTH_JTI_CACHE.name} WHERE "jti" = ? AND ${LIVE}`,
        [id, now.toISOString()],
      )
      return row && { jti: cell.text(row.jti), iss: cell.text(row.issuer) }
    }
    return this.payload(
      await this.db.get(
        `SELECT "payload_json", "consumed_at" FROM ${OIDC_PAYLOADS.name} WHERE "model" = ? AND "id" = ? AND ${LIVE}`,
        [model, id, now.toISOString()],
      ),
    )
  }

  async findByUserCode(
    model: string,
    userCode: string,
    now: Date,
  ): Promise<OidcPayload | undefined> {
    return this.payload(
      await this.db.get(
        `SELECT "payload_json", "consumed_at" FROM ${OIDC_PAYLOADS.name} WHERE "model" = ? AND "user_code" = ? AND ${LIVE}`,
        [model, userCode, now.toISOString()],
      ),
    )
  }

  async findByUid(model: string, uid: string, now: Date): Promise<OidcPayload | undefined> {
    return this.payload(
      await this.db.get(
        `SELECT "payload_json", "consumed_at" FROM ${OIDC_PAYLOADS.name} WHERE "model" = ? AND "uid" = ? AND ${LIVE}`,
        [model, uid, now.toISOString()],
      ),
    )
  }

  async consume(model: string, id: string, now: Date): Promise<void> {
    await this.db.run(
      `UPDATE ${OIDC_PAYLOADS.name} SET "consumed_at" = ? WHERE "model" = ? AND "id" = ?`,
      [now.toISOString(), model, id],
    )
  }

  async destroy(model: string, id: string): Promise<void> {
    await this.db.run(`DELETE FROM ${OIDC_PAYLOADS.name} WHERE "model" = ? AND "id" = ?`, [
      model,
      id,
    ])
  }

  async revokeByGrantId(grantId: string): Promise<void> {
    await this.db.run(`DELETE FROM ${OIDC_PAYLOADS.name} WHERE "grant_id" = ?`, [grantId])
  }

  /** Drops every instance past its expiry. Resolves to how many there were. */
  async prune(now = new Date()): Promise<number> {
    const at = now.toISOString()
    const payloads = await this.db.run(
      `DELETE FROM ${OIDC_PAYLOADS.name} WHERE "expires_at" IS NOT NULL AND "expires_at" <= ?`,
      [at],
    )
    const replays = await this.db.run(
      `DELETE FROM ${OAUTH_JTI_CACHE.name} WHERE "expires_at" <= ?`,
      [at],
    )
    return payloads + replays
  }

  /** A stored payload with the time of its consumption, as the provider expects to read it. */
  private payload(row: SqlRow | undefined): OidcPayload | undefined {
    if (!row) return undefined
    const consumed_at = cell.time(row.consumed_at)
    const payload = cell.json<OidcPayload>(row.payload_json)
    return consumed_at === null
      ? payload
      : { ...payload, consumed: Math.floor(Date.parse(consumed_at) / 1000) }
  }
}
