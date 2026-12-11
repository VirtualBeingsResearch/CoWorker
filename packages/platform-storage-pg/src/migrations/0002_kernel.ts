/**
 * The kernel's tables: links between objects, comment threads, the unified
 * inbox, proposals, work runs, the audit log, and documents with the CRDT
 * updates that are their history.
 *
 * This is the SQLite store's `0002_kernel` on PostgreSQL. The documents'
 * full-text index is a tsvector the table generates from the same
 * `search_tokens`, and the audit log is append-only because a trigger
 * refuses to change or remove a row.
 */
import type { Migration } from '@coworker/platform-core'

export const kernel: Migration = {
  id: '0002_kernel',
  name: 'kernel',
  sql: `
    CREATE TABLE IF NOT EXISTS object_links (
      link_id         TEXT COLLATE "C" PRIMARY KEY,
      space_id        TEXT COLLATE "C" NOT NULL
                      REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      source_uri      TEXT COLLATE "C" NOT NULL,
      target_uri      TEXT COLLATE "C" NOT NULL,
      relation_type   TEXT COLLATE "C" NOT NULL CHECK (relation_type IN (
        'mentions', 'blocks', 'blocked_by', 'implements', 'fixes', 'derived_from', 'attached_to', 'relates_to'
      )),
      context_snippet TEXT,
      created_by      TEXT COLLATE "C" NOT NULL REFERENCES accounts(account_id),
      created_at      TIMESTAMPTZ NOT NULL,
      UNIQUE (space_id, source_uri, target_uri, relation_type)
    );
    CREATE INDEX IF NOT EXISTS idx_object_links_target ON object_links(space_id, target_uri);
    CREATE INDEX IF NOT EXISTS idx_object_links_source ON object_links(space_id, source_uri);

    CREATE TABLE IF NOT EXISTS threads (
      thread_id   TEXT COLLATE "C" PRIMARY KEY,
      space_id    TEXT COLLATE "C" NOT NULL
                  REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      object_uri  TEXT COLLATE "C" NOT NULL,
      anchor_json JSONB,
      status      TEXT COLLATE "C" NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
      resolved_by TEXT COLLATE "C" REFERENCES accounts(account_id),
      resolved_at TIMESTAMPTZ,
      created_by  TEXT COLLATE "C" NOT NULL REFERENCES accounts(account_id),
      created_at  TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS threads_object ON threads(space_id, object_uri, status);

    CREATE TABLE IF NOT EXISTS comments (
      comment_id    TEXT COLLATE "C" PRIMARY KEY,
      thread_id     TEXT COLLATE "C" NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
      space_id      TEXT COLLATE "C" NOT NULL
                    REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      author_id     TEXT COLLATE "C" NOT NULL REFERENCES accounts(account_id),
      body_md       TEXT NOT NULL,
      mentions_json JSONB NOT NULL DEFAULT '[]',
      reactions_json JSONB NOT NULL DEFAULT '{}',
      edited_at     TIMESTAMPTZ,
      deleted_at    TIMESTAMPTZ,
      created_at    TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS comments_thread ON comments(thread_id, created_at);

    CREATE TABLE IF NOT EXISTS inbox_items (
      inbox_id      TEXT COLLATE "C" PRIMARY KEY,
      recipient_id  TEXT COLLATE "C" NOT NULL REFERENCES accounts(account_id),
      space_id      TEXT COLLATE "C" REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      source_domain TEXT COLLATE "C" NOT NULL,
      category      TEXT COLLATE "C" NOT NULL
                    CHECK (category IN ('approval', 'assign_mention', 'invite_system')),
      event_type    TEXT COLLATE "C" NOT NULL,
      object_uri    TEXT COLLATE "C" NOT NULL,
      dedup_key     TEXT COLLATE "C" NOT NULL,
      title         TEXT NOT NULL,
      summary       TEXT NOT NULL DEFAULT '',
      actor_id      TEXT COLLATE "C",
      payload_json  JSONB NOT NULL DEFAULT '{}',
      read_at       TIMESTAMPTZ,
      archived_at   TIMESTAMPTZ,
      created_at    TIMESTAMPTZ NOT NULL,
      UNIQUE (recipient_id, dedup_key)
    );
    CREATE INDEX IF NOT EXISTS idx_inbox_recipient_unread ON inbox_items(recipient_id, read_at, created_at DESC);

    CREATE TABLE IF NOT EXISTS proposals (
      proposal_id TEXT COLLATE "C" PRIMARY KEY,
      space_id    TEXT COLLATE "C" NOT NULL
                  REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      title       TEXT NOT NULL,
      summary     TEXT NOT NULL DEFAULT '',
      proposer_id TEXT COLLATE "C" NOT NULL REFERENCES accounts(account_id),
      primary_uri TEXT COLLATE "C" NOT NULL,
      actions_json JSONB NOT NULL,
      reviewer_ids_json JSONB NOT NULL DEFAULT '[]',
      status      TEXT COLLATE "C" NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'approved', 'rejected', 'changes_requested', 'withdrawn')),
      decided_by  TEXT COLLATE "C" REFERENCES accounts(account_id),
      decision_note TEXT,
      decided_at  TIMESTAMPTZ,
      created_at  TIMESTAMPTZ NOT NULL,
      updated_at  TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS proposals_space_status ON proposals(space_id, status, created_at);

    -- Who is to decide a proposal, one row each, so that "waiting on me" is an exact question.
    CREATE TABLE IF NOT EXISTS proposal_reviewers (
      proposal_id TEXT COLLATE "C" NOT NULL REFERENCES proposals(proposal_id) ON DELETE CASCADE,
      reviewer_id TEXT COLLATE "C" NOT NULL REFERENCES accounts(account_id),
      PRIMARY KEY (proposal_id, reviewer_id)
    );
    CREATE INDEX IF NOT EXISTS proposal_reviewers_reviewer ON proposal_reviewers(reviewer_id);

    CREATE TABLE IF NOT EXISTS work_runs (
      run_id       TEXT COLLATE "C" PRIMARY KEY,
      space_id     TEXT COLLATE "C" NOT NULL
                   REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      target_uri   TEXT COLLATE "C" NOT NULL,
      actor_id     TEXT COLLATE "C" NOT NULL REFERENCES accounts(account_id),
      title        TEXT NOT NULL,
      status       TEXT COLLATE "C" NOT NULL
                   CHECK (status IN ('queued', 'in_progress', 'waiting_approval', 'completed', 'failed')),
      phase_label  TEXT,
      summary      TEXT NOT NULL DEFAULT '',
      external_session_ref TEXT COLLATE "C",
      artifacts_json JSONB NOT NULL DEFAULT '[]',
      started_at   TIMESTAMPTZ NOT NULL,
      finished_at  TIMESTAMPTZ,
      updated_at   TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS work_runs_target ON work_runs(space_id, target_uri, started_at);

    CREATE TABLE IF NOT EXISTS work_run_steps (
      step_id   TEXT COLLATE "C" PRIMARY KEY,
      run_id    TEXT COLLATE "C" NOT NULL REFERENCES work_runs(run_id) ON DELETE CASCADE,
      seq       INTEGER NOT NULL,
      label     TEXT NOT NULL,
      status    TEXT COLLATE "C" NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed')),
      detail    TEXT,
      actor_id  TEXT COLLATE "C" REFERENCES accounts(account_id),
      timestamp TIMESTAMPTZ NOT NULL,
      UNIQUE (run_id, seq)
    );

    -- What was done, by whom and to what. It is history: it names a Space that
    -- may since have gone, so nothing it says hangs by that Space's configuration.
    CREATE TABLE IF NOT EXISTS audit_logs (
      audit_id       TEXT COLLATE "C" PRIMARY KEY,
      space_id       TEXT COLLATE "C" NOT NULL,
      actor_id       TEXT COLLATE "C" NOT NULL REFERENCES accounts(account_id),
      actor_kind     TEXT COLLATE "C" NOT NULL CHECK (actor_kind IN ('human', 'agent')),
      action         TEXT COLLATE "C" NOT NULL,
      target_uri     TEXT COLLATE "C" NOT NULL,
      before_summary TEXT,
      after_summary  TEXT,
      proposal_id    TEXT COLLATE "C",
      created_at     TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS audit_logs_target ON audit_logs(space_id, target_uri, created_at);
    CREATE OR REPLACE FUNCTION platform_refuse_audit_change() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'audit_logs can only be appended to'
          USING ERRCODE = 'restrict_ref_violation';
      END;
    $$ LANGUAGE plpgsql;
    CREATE OR REPLACE TRIGGER audit_logs_refuse_change
      BEFORE UPDATE OR DELETE ON audit_logs
      FOR EACH ROW EXECUTE FUNCTION platform_refuse_audit_change();

    CREATE TABLE IF NOT EXISTS doc_collections (
      collection_id TEXT COLLATE "C" PRIMARY KEY,
      space_id      TEXT COLLATE "C" NOT NULL
                    REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      name          TEXT NOT NULL,
      icon          TEXT,
      access_tags_json JSONB NOT NULL DEFAULT '[]',
      tag_match_mode TEXT COLLATE "C" NOT NULL DEFAULT 'any' CHECK (tag_match_mode IN ('any', 'all')),
      default_member_permission TEXT COLLATE "C" NOT NULL DEFAULT 'edit'
                    CHECK (default_member_permission IN ('view', 'comment', 'suggest', 'edit')),
      tag_permissions_json JSONB NOT NULL DEFAULT '{}',
      sort_order    INTEGER NOT NULL DEFAULT 0,
      created_by    TEXT COLLATE "C" NOT NULL REFERENCES accounts(account_id),
      created_at    TIMESTAMPTZ NOT NULL
    );

    CREATE TABLE IF NOT EXISTS documents (
      doc_id         TEXT COLLATE "C" PRIMARY KEY,
      space_id       TEXT COLLATE "C" NOT NULL
                     REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      collection_id  TEXT COLLATE "C" REFERENCES doc_collections(collection_id) ON DELETE SET NULL,
      parent_doc_id  TEXT COLLATE "C" REFERENCES documents(doc_id) ON DELETE SET NULL,
      kind           TEXT COLLATE "C" NOT NULL DEFAULT 'page'
                     CHECK (kind IN ('page', 'work_item_body', 'template')),
      title          TEXT NOT NULL,
      version        INTEGER NOT NULL DEFAULT 0,
      plain_text_cache TEXT NOT NULL DEFAULT '',
      search_tokens  TEXT NOT NULL DEFAULT '',
      sort_order     INTEGER NOT NULL DEFAULT 0,
      created_by     TEXT COLLATE "C" NOT NULL REFERENCES accounts(account_id),
      updated_by     TEXT COLLATE "C" NOT NULL REFERENCES accounts(account_id),
      archived_at    TIMESTAMPTZ,
      created_at     TIMESTAMPTZ NOT NULL,
      updated_at     TIMESTAMPTZ NOT NULL,
      -- The documents' full-text index, over the same search_tokens SQLite
      -- indexes in its FTS5 table.
      search_vector tsvector GENERATED ALWAYS AS (to_tsvector('simple', search_tokens)) STORED
    );
    CREATE INDEX IF NOT EXISTS documents_collection ON documents(space_id, collection_id, sort_order);
    CREATE INDEX IF NOT EXISTS documents_search ON documents USING gin(search_vector);

    CREATE TABLE IF NOT EXISTS doc_yjs_updates (
      doc_id       TEXT COLLATE "C" NOT NULL REFERENCES documents(doc_id) ON DELETE CASCADE,
      seq          INTEGER NOT NULL,
      is_snapshot  BOOLEAN NOT NULL DEFAULT FALSE,
      is_milestone BOOLEAN NOT NULL DEFAULT FALSE,
      payload      BYTEA NOT NULL,
      created_at   TIMESTAMPTZ NOT NULL,
      PRIMARY KEY (doc_id, seq)
    );

    -- The index of revision suggestions. The suggestion's text is in the CRDT
    -- document and is not kept a second time.
    CREATE TABLE IF NOT EXISTS doc_suggestions (
      suggestion_id TEXT COLLATE "C" PRIMARY KEY,
      doc_id        TEXT COLLATE "C" NOT NULL REFERENCES documents(doc_id) ON DELETE CASCADE,
      space_id      TEXT COLLATE "C" NOT NULL
                    REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      author_id     TEXT COLLATE "C" NOT NULL REFERENCES accounts(account_id),
      linked_uri    TEXT COLLATE "C",
      proposal_id   TEXT COLLATE "C" REFERENCES proposals(proposal_id),
      summary       TEXT NOT NULL DEFAULT '',
      status        TEXT COLLATE "C" NOT NULL DEFAULT 'open'
                    CHECK (status IN ('open', 'accepted', 'rejected')),
      decided_by    TEXT COLLATE "C" REFERENCES accounts(account_id),
      decided_at    TIMESTAMPTZ,
      created_at    TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS doc_suggestions_doc ON doc_suggestions(doc_id, status, created_at);
  `,
}
