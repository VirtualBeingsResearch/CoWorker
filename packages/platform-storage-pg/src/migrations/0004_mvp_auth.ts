/**
 * Host-level admin role and reusable invitation tokens on PostgreSQL.
 *
 * Matches SQLite's `0004_mvp_auth`, keeping identifiers and enum columns
 * `COLLATE "C"` and timestamps `TIMESTAMPTZ`.
 */
import type { Migration } from '@coworker/platform-core'

export const mvpAuth: Migration = {
  id: '0004_mvp_auth',
  name: 'mvp_auth',
  sql: `
    ALTER TABLE accounts
      ADD COLUMN IF NOT EXISTS host_role TEXT COLLATE "C" NOT NULL DEFAULT 'member'
      CHECK (host_role IN ('admin', 'member'));

    UPDATE accounts
    SET host_role = 'admin'
    WHERE account_id = (
      SELECT account_id FROM accounts
      WHERE kind = 'human' AND status = 'active'
      ORDER BY created_at ASC, account_id ASC
      LIMIT 1
    )
    AND NOT EXISTS (SELECT 1 FROM accounts WHERE host_role = 'admin' AND status = 'active');

    CREATE TABLE IF NOT EXISTS host_invites (
      invite_id    TEXT COLLATE "C" PRIMARY KEY,
      token_hash   TEXT COLLATE "C" NOT NULL UNIQUE,
      host_role    TEXT COLLATE "C" NOT NULL DEFAULT 'member' CHECK (host_role IN ('admin', 'member')),
      note         TEXT,
      space_id     TEXT COLLATE "C",
      space_role   TEXT COLLATE "C" CHECK (space_role IS NULL OR space_role IN ('admin', 'member')),
      max_uses     INTEGER NOT NULL DEFAULT 1 CHECK (max_uses >= 1),
      used_count   INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
      expires_at   TIMESTAMPTZ,
      revoked_at   TIMESTAMPTZ,
      created_by   TEXT COLLATE "C" NOT NULL REFERENCES accounts(account_id),
      created_at   TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS host_invites_created_at ON host_invites(created_at DESC);
  `,
}
