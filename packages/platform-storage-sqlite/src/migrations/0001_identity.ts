/**
 * Accounts, login identities, devices, the OAuth provider's state, the
 * external login providers, a Space's platform configuration and the grants
 * on its objects.
 *
 * The first table is `im-proto`'s own, in the columns and the spelling its
 * `SqliteStorage` gives it, so that either store may be the one to create
 * the database. No table here describes a Space, a member or a Tag: those
 * live in `im_proto_kv` as `im-proto` keeps them.
 *
 * PostgreSQL brings this same migration as `0001_identity`; the conformance
 * suite holds the two to one behaviour.
 */
import type { Migration } from '@coworker/platform-core'

export const identity: Migration = {
  id: '0001_identity',
  name: 'identity',
  sql: `
    CREATE TABLE IF NOT EXISTS im_proto_kv (
      key              TEXT PRIMARY KEY NOT NULL,
      value            TEXT NOT NULL,
      expires_at       INTEGER
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS im_proto_kv_expires_at ON im_proto_kv(expires_at);

    CREATE TABLE IF NOT EXISTS accounts (
      account_id            TEXT PRIMARY KEY NOT NULL,
      handle                TEXT NOT NULL,
      home_domain           TEXT NOT NULL,
      home_platform_node_id TEXT NOT NULL,
      kind                  TEXT NOT NULL CHECK (kind IN ('human', 'agent')),
      display_name          TEXT NOT NULL,
      avatar_url            TEXT,
      status                TEXT NOT NULL DEFAULT 'active'
                            CHECK (status IN ('active', 'suspended', 'merged')),
      merged_into_id        TEXT REFERENCES accounts(account_id),
      created_at            TEXT NOT NULL,
      updated_at            TEXT NOT NULL,
      UNIQUE (handle, home_domain)
    );

    CREATE TABLE IF NOT EXISTS account_identities (
      identity_id    TEXT PRIMARY KEY NOT NULL,
      account_id     TEXT NOT NULL REFERENCES accounts(account_id),
      issuer         TEXT NOT NULL,
      subject        TEXT NOT NULL,
      credential_hash TEXT,
      verified_email TEXT,
      email_verified INTEGER NOT NULL DEFAULT 0,
      created_at     TEXT NOT NULL,
      UNIQUE (issuer, subject)
    );
    CREATE INDEX IF NOT EXISTS account_identities_account ON account_identities(account_id);
    CREATE INDEX IF NOT EXISTS account_identities_email ON account_identities(verified_email);

    CREATE TABLE IF NOT EXISTS account_devices (
      device_id        TEXT PRIMARY KEY NOT NULL,
      account_id       TEXT NOT NULL REFERENCES accounts(account_id),
      im_node_id       TEXT NOT NULL,
      device_name      TEXT NOT NULL,
      device_kind      TEXT NOT NULL
                       CHECK (device_kind IN ('web', 'dsh_desktop', 'mobile', 'coworker_runtime', 'platform_node')),
      ed25519_pub      TEXT NOT NULL,
      x25519_pub       TEXT NOT NULL,
      enc_key_epoch    INTEGER NOT NULL DEFAULT 1,
      enc_key_binding  TEXT NOT NULL,
      capabilities_json TEXT NOT NULL,
      revoked_at       TEXT,
      last_seen_at     TEXT,
      created_at       TEXT NOT NULL,
      UNIQUE (account_id, im_node_id)
    );

    CREATE TABLE IF NOT EXISTS oauth_signing_keys (
      kid              TEXT PRIMARY KEY NOT NULL,
      alg              TEXT NOT NULL,
      public_jwk_json  TEXT NOT NULL,
      private_jwk_enc  TEXT NOT NULL,
      status           TEXT NOT NULL CHECK (status IN ('active', 'verify_only', 'retired')),
      created_at       TEXT NOT NULL,
      rotated_at       TEXT,
      expires_at       TEXT
    );

    -- The proofs a client has already used. \`jti\` is the digest the provider
    -- looked the proof up by, which is all it ever hands its storage.
    CREATE TABLE IF NOT EXISTS oauth_jti_replay_cache (
      jti         TEXT NOT NULL,
      issuer      TEXT NOT NULL,
      expires_at  TEXT NOT NULL,
      created_at  TEXT NOT NULL,
      PRIMARY KEY (issuer, jti)
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_jti_expires ON oauth_jti_replay_cache(expires_at);

    -- Everything else the provider keeps: grants, sessions, interactions,
    -- codes, refresh tokens and registered clients.
    CREATE TABLE IF NOT EXISTS oidc_provider_payloads (
      model        TEXT NOT NULL,
      id           TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      grant_id     TEXT,
      user_code    TEXT,
      uid          TEXT,
      consumed_at  TEXT,
      expires_at   TEXT,
      PRIMARY KEY (model, id)
    );
    CREATE INDEX IF NOT EXISTS idx_oidc_payloads_grant ON oidc_provider_payloads(grant_id);
    CREATE INDEX IF NOT EXISTS oidc_payloads_user_code ON oidc_provider_payloads(model, user_code);
    CREATE INDEX IF NOT EXISTS oidc_payloads_uid ON oidc_provider_payloads(model, uid);
    CREATE INDEX IF NOT EXISTS oidc_payloads_expires ON oidc_provider_payloads(expires_at);

    CREATE TABLE IF NOT EXISTS oauth_providers (
      provider_id       TEXT PRIMARY KEY NOT NULL,
      slug              TEXT NOT NULL UNIQUE,
      display_name      TEXT NOT NULL,
      kind              TEXT NOT NULL,
      issuer_url        TEXT NOT NULL,
      client_id         TEXT NOT NULL,
      client_secret_enc TEXT NOT NULL,
      scopes            TEXT NOT NULL,
      enabled           INTEGER NOT NULL DEFAULT 1,
      created_at        TEXT NOT NULL,
      updated_at        TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS space_platform_configs (
      space_id             TEXT PRIMARY KEY NOT NULL,
      slug                 TEXT UNIQUE,
      host_domain          TEXT NOT NULL,
      enabled_modules_json TEXT NOT NULL DEFAULT '["im","doc","work","drive"]',
      max_agent_hop_depth  INTEGER NOT NULL DEFAULT 6,
      migrated_to_json     TEXT,
      created_at           TEXT NOT NULL,
      updated_at           TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS space_platform_configs_host ON space_platform_configs(host_domain);

    CREATE TABLE IF NOT EXISTS object_grants (
      grant_id       TEXT PRIMARY KEY NOT NULL,
      space_id       TEXT NOT NULL REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      object_uri     TEXT NOT NULL,
      principal_type TEXT NOT NULL CHECK (principal_type IN ('account', 'tag', 'public_link')),
      principal_id   TEXT NOT NULL,
      override_mode  TEXT NOT NULL DEFAULT 'grant' CHECK (override_mode IN ('grant', 'restrict')),
      permission     TEXT NOT NULL
                     CHECK (permission IN ('view', 'comment', 'suggest', 'edit', 'approve', 'admin')),
      expires_at     TEXT,
      created_by     TEXT NOT NULL REFERENCES accounts(account_id),
      created_at     TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_object_grants_uri ON object_grants(space_id, object_uri);
    CREATE INDEX IF NOT EXISTS object_grants_principal
      ON object_grants(space_id, principal_type, principal_id);

    CREATE TABLE IF NOT EXISTS blobs (
      space_id   TEXT NOT NULL,
      sha256     TEXT NOT NULL,
      size       INTEGER NOT NULL,
      media_type TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (space_id, sha256)
    );

    -- Which object holds which blob. A blob may be deleted once nothing holds it.
    CREATE TABLE IF NOT EXISTS blob_refs (
      space_id   TEXT NOT NULL,
      sha256     TEXT NOT NULL,
      object_uri TEXT NOT NULL,
      PRIMARY KEY (space_id, sha256, object_uri)
    );
  `,
}
