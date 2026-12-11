/**
 * Accounts, login identities, devices, the OAuth provider's state, the
 * external login providers, a Space's platform configuration and the grants
 * on its objects.
 *
 * This is the SQLite store's `0001_identity` on PostgreSQL. Where that one
 * keeps a time as text, a flag as an integer and a JSON document as its
 * text, this one keeps them as `TIMESTAMPTZ`, `BOOLEAN` and `JSONB`. An
 * identifier is `COLLATE "C"`, so that it is ordered and compared by its
 * bytes as SQLite orders it, and never as a locale would read it.
 *
 * No table here describes a Space, a member or a Tag: those live in
 * `im_proto_kv` as `im-proto` keeps them.
 */
import type { Migration } from '@coworker/platform-core'

export const identity: Migration = {
  id: '0001_identity',
  name: 'identity',
  sql: `
    CREATE TABLE IF NOT EXISTS im_proto_kv (
      key              TEXT COLLATE "C" PRIMARY KEY,
      value            JSONB NOT NULL,
      expires_at       BIGINT
    );
    CREATE INDEX IF NOT EXISTS im_proto_kv_expires_at ON im_proto_kv(expires_at);

    CREATE TABLE IF NOT EXISTS accounts (
      account_id            TEXT COLLATE "C" PRIMARY KEY,
      handle                TEXT COLLATE "C" NOT NULL,
      home_domain           TEXT COLLATE "C" NOT NULL,
      home_platform_node_id TEXT COLLATE "C" NOT NULL,
      kind                  TEXT COLLATE "C" NOT NULL CHECK (kind IN ('human', 'agent')),
      display_name          TEXT NOT NULL,
      avatar_url            TEXT,
      status                TEXT COLLATE "C" NOT NULL DEFAULT 'active'
                            CHECK (status IN ('active', 'suspended', 'merged')),
      merged_into_id        TEXT COLLATE "C" REFERENCES accounts(account_id),
      created_at            TIMESTAMPTZ NOT NULL,
      updated_at            TIMESTAMPTZ NOT NULL,
      UNIQUE (handle, home_domain)
    );

    CREATE TABLE IF NOT EXISTS account_identities (
      identity_id     TEXT COLLATE "C" PRIMARY KEY,
      account_id      TEXT COLLATE "C" NOT NULL REFERENCES accounts(account_id),
      issuer          TEXT COLLATE "C" NOT NULL,
      subject         TEXT COLLATE "C" NOT NULL,
      credential_hash TEXT COLLATE "C",
      verified_email  TEXT COLLATE "C",
      email_verified  BOOLEAN NOT NULL DEFAULT FALSE,
      created_at      TIMESTAMPTZ NOT NULL,
      UNIQUE (issuer, subject)
    );
    CREATE INDEX IF NOT EXISTS account_identities_account ON account_identities(account_id);
    CREATE INDEX IF NOT EXISTS account_identities_email ON account_identities(verified_email);

    CREATE TABLE IF NOT EXISTS account_devices (
      device_id         TEXT COLLATE "C" PRIMARY KEY,
      account_id        TEXT COLLATE "C" NOT NULL REFERENCES accounts(account_id),
      im_node_id        TEXT COLLATE "C" NOT NULL,
      device_name       TEXT NOT NULL,
      device_kind       TEXT COLLATE "C" NOT NULL
                        CHECK (device_kind IN ('web', 'dsh_desktop', 'mobile', 'coworker_runtime', 'platform_node')),
      ed25519_pub       TEXT COLLATE "C" NOT NULL,
      x25519_pub        TEXT COLLATE "C" NOT NULL,
      enc_key_epoch     INTEGER NOT NULL DEFAULT 1,
      enc_key_binding   TEXT COLLATE "C" NOT NULL,
      capabilities_json TEXT NOT NULL,
      revoked_at        TIMESTAMPTZ,
      last_seen_at      TIMESTAMPTZ,
      created_at        TIMESTAMPTZ NOT NULL,
      UNIQUE (account_id, im_node_id)
    );

    CREATE TABLE IF NOT EXISTS oauth_signing_keys (
      kid              TEXT COLLATE "C" PRIMARY KEY,
      alg              TEXT COLLATE "C" NOT NULL,
      public_jwk_json  JSONB NOT NULL,
      private_jwk_enc  TEXT NOT NULL,
      status           TEXT COLLATE "C" NOT NULL CHECK (status IN ('active', 'verify_only', 'retired')),
      created_at       TIMESTAMPTZ NOT NULL,
      rotated_at       TIMESTAMPTZ,
      expires_at       TIMESTAMPTZ
    );

    -- The proofs a client has already used. \`jti\` is the digest the provider
    -- looked the proof up by, which is all it ever hands its storage.
    CREATE TABLE IF NOT EXISTS oauth_jti_replay_cache (
      jti         TEXT COLLATE "C" NOT NULL,
      issuer      TEXT COLLATE "C" NOT NULL,
      expires_at  TIMESTAMPTZ NOT NULL,
      created_at  TIMESTAMPTZ NOT NULL,
      PRIMARY KEY (issuer, jti)
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_jti_expires ON oauth_jti_replay_cache(expires_at);

    -- Everything else the provider keeps: grants, sessions, interactions,
    -- codes, refresh tokens and registered clients.
    CREATE TABLE IF NOT EXISTS oidc_provider_payloads (
      model        TEXT COLLATE "C" NOT NULL,
      id           TEXT COLLATE "C" NOT NULL,
      payload_json JSONB NOT NULL,
      grant_id     TEXT COLLATE "C",
      user_code    TEXT COLLATE "C",
      uid          TEXT COLLATE "C",
      consumed_at  TIMESTAMPTZ,
      expires_at   TIMESTAMPTZ,
      PRIMARY KEY (model, id)
    );
    CREATE INDEX IF NOT EXISTS idx_oidc_payloads_grant ON oidc_provider_payloads(grant_id);
    CREATE INDEX IF NOT EXISTS oidc_payloads_user_code ON oidc_provider_payloads(model, user_code);
    CREATE INDEX IF NOT EXISTS oidc_payloads_uid ON oidc_provider_payloads(model, uid);
    CREATE INDEX IF NOT EXISTS oidc_payloads_expires ON oidc_provider_payloads(expires_at);

    CREATE TABLE IF NOT EXISTS oauth_providers (
      provider_id       TEXT COLLATE "C" PRIMARY KEY,
      slug              TEXT COLLATE "C" NOT NULL UNIQUE,
      display_name      TEXT NOT NULL,
      kind              TEXT COLLATE "C" NOT NULL,
      issuer_url        TEXT NOT NULL,
      client_id         TEXT COLLATE "C" NOT NULL,
      client_secret_enc TEXT NOT NULL,
      scopes            TEXT NOT NULL,
      enabled           BOOLEAN NOT NULL DEFAULT TRUE,
      created_at        TIMESTAMPTZ NOT NULL,
      updated_at        TIMESTAMPTZ NOT NULL
    );

    CREATE TABLE IF NOT EXISTS space_platform_configs (
      space_id             TEXT COLLATE "C" PRIMARY KEY,
      slug                 TEXT COLLATE "C" UNIQUE,
      host_domain          TEXT COLLATE "C" NOT NULL,
      enabled_modules_json TEXT NOT NULL DEFAULT '["im","doc","work","drive"]',
      max_agent_hop_depth  INTEGER NOT NULL DEFAULT 6,
      migrated_to_json     JSONB,
      created_at           TIMESTAMPTZ NOT NULL,
      updated_at           TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS space_platform_configs_host ON space_platform_configs(host_domain);

    CREATE TABLE IF NOT EXISTS object_grants (
      grant_id       TEXT COLLATE "C" PRIMARY KEY,
      space_id       TEXT COLLATE "C" NOT NULL
                     REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      object_uri     TEXT COLLATE "C" NOT NULL,
      principal_type TEXT COLLATE "C" NOT NULL CHECK (principal_type IN ('account', 'tag', 'public_link')),
      principal_id   TEXT COLLATE "C" NOT NULL,
      override_mode  TEXT COLLATE "C" NOT NULL DEFAULT 'grant' CHECK (override_mode IN ('grant', 'restrict')),
      permission     TEXT COLLATE "C" NOT NULL
                     CHECK (permission IN ('view', 'comment', 'suggest', 'edit', 'approve', 'admin')),
      expires_at     TIMESTAMPTZ,
      created_by     TEXT COLLATE "C" NOT NULL REFERENCES accounts(account_id),
      created_at     TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_object_grants_uri ON object_grants(space_id, object_uri);
    CREATE INDEX IF NOT EXISTS object_grants_principal
      ON object_grants(space_id, principal_type, principal_id);

    CREATE TABLE IF NOT EXISTS blobs (
      space_id   TEXT COLLATE "C" NOT NULL,
      sha256     TEXT COLLATE "C" NOT NULL,
      size       INTEGER NOT NULL,
      media_type TEXT,
      created_at TIMESTAMPTZ NOT NULL,
      PRIMARY KEY (space_id, sha256)
    );

    -- Which object holds which blob. A blob may be deleted once nothing holds it.
    CREATE TABLE IF NOT EXISTS blob_refs (
      space_id   TEXT COLLATE "C" NOT NULL,
      sha256     TEXT COLLATE "C" NOT NULL,
      object_uri TEXT COLLATE "C" NOT NULL,
      PRIMARY KEY (space_id, sha256, object_uri)
    );
  `,
}
