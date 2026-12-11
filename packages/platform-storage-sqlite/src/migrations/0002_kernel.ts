/**
 * The kernel's tables: links between objects, comment threads, the unified
 * inbox, proposals, work runs, the audit log, and documents with the CRDT
 * updates that are their history.
 *
 * PostgreSQL brings this same migration as `0002_kernel`. Two things here
 * are SQLite's own way of what that one does otherwise: the full-text index
 * of the documents is an FTS5 table beside `documents`, kept current by
 * triggers, and the audit log is made append-only by triggers that refuse
 * to change or remove a row.
 */
import type { Migration } from '@coworker/platform-core'

export const kernel: Migration = {
  id: '0002_kernel',
  name: 'kernel',
  sql: `
    CREATE TABLE IF NOT EXISTS object_links (
      link_id        TEXT PRIMARY KEY NOT NULL,
      space_id       TEXT NOT NULL REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      source_uri     TEXT NOT NULL,
      target_uri     TEXT NOT NULL,
      relation_type  TEXT NOT NULL CHECK (relation_type IN (
        'mentions', 'blocks', 'blocked_by', 'implements', 'fixes', 'derived_from', 'attached_to', 'relates_to'
      )),
      context_snippet TEXT,
      created_by     TEXT NOT NULL REFERENCES accounts(account_id),
      created_at     TEXT NOT NULL,
      UNIQUE (space_id, source_uri, target_uri, relation_type)
    );
    CREATE INDEX IF NOT EXISTS idx_object_links_target ON object_links(space_id, target_uri);
    CREATE INDEX IF NOT EXISTS idx_object_links_source ON object_links(space_id, source_uri);

    CREATE TABLE IF NOT EXISTS threads (
      thread_id  TEXT PRIMARY KEY NOT NULL,
      space_id   TEXT NOT NULL REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      object_uri TEXT NOT NULL,
      anchor_json TEXT,
      status     TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
      resolved_by TEXT REFERENCES accounts(account_id),
      resolved_at TEXT,
      created_by TEXT NOT NULL REFERENCES accounts(account_id),
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS threads_object ON threads(space_id, object_uri, status);

    CREATE TABLE IF NOT EXISTS comments (
      comment_id  TEXT PRIMARY KEY NOT NULL,
      thread_id   TEXT NOT NULL REFERENCES threads(thread_id) ON DELETE CASCADE,
      space_id    TEXT NOT NULL REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      author_id   TEXT NOT NULL REFERENCES accounts(account_id),
      body_md     TEXT NOT NULL,
      mentions_json TEXT NOT NULL DEFAULT '[]',
      reactions_json TEXT NOT NULL DEFAULT '{}',
      edited_at   TEXT,
      deleted_at  TEXT,
      created_at  TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS comments_thread ON comments(thread_id, created_at);

    CREATE TABLE IF NOT EXISTS inbox_items (
      inbox_id      TEXT PRIMARY KEY NOT NULL,
      recipient_id  TEXT NOT NULL REFERENCES accounts(account_id),
      space_id      TEXT REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      source_domain TEXT NOT NULL,
      category      TEXT NOT NULL CHECK (category IN ('approval', 'assign_mention', 'invite_system')),
      event_type    TEXT NOT NULL,
      object_uri    TEXT NOT NULL,
      dedup_key     TEXT NOT NULL,
      title         TEXT NOT NULL,
      summary       TEXT NOT NULL DEFAULT '',
      actor_id      TEXT,
      payload_json  TEXT NOT NULL DEFAULT '{}',
      read_at       TEXT,
      archived_at   TEXT,
      created_at    TEXT NOT NULL,
      UNIQUE (recipient_id, dedup_key)
    );
    CREATE INDEX IF NOT EXISTS idx_inbox_recipient_unread ON inbox_items(recipient_id, read_at, created_at DESC);

    CREATE TABLE IF NOT EXISTS proposals (
      proposal_id TEXT PRIMARY KEY NOT NULL,
      space_id    TEXT NOT NULL REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      title       TEXT NOT NULL,
      summary     TEXT NOT NULL DEFAULT '',
      proposer_id TEXT NOT NULL REFERENCES accounts(account_id),
      primary_uri TEXT NOT NULL,
      actions_json TEXT NOT NULL,
      reviewer_ids_json TEXT NOT NULL DEFAULT '[]',
      status      TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'approved', 'rejected', 'changes_requested', 'withdrawn')),
      decided_by  TEXT REFERENCES accounts(account_id),
      decision_note TEXT,
      decided_at  TEXT,
      created_at  TEXT NOT NULL,
      updated_at  TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS proposals_space_status ON proposals(space_id, status, created_at);

    -- Who is to decide a proposal, one row each, so that "waiting on me" is an exact question.
    CREATE TABLE IF NOT EXISTS proposal_reviewers (
      proposal_id TEXT NOT NULL REFERENCES proposals(proposal_id) ON DELETE CASCADE,
      reviewer_id TEXT NOT NULL REFERENCES accounts(account_id),
      PRIMARY KEY (proposal_id, reviewer_id)
    );
    CREATE INDEX IF NOT EXISTS proposal_reviewers_reviewer ON proposal_reviewers(reviewer_id);

    CREATE TABLE IF NOT EXISTS work_runs (
      run_id       TEXT PRIMARY KEY NOT NULL,
      space_id     TEXT NOT NULL REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      target_uri   TEXT NOT NULL,
      actor_id     TEXT NOT NULL REFERENCES accounts(account_id),
      title        TEXT NOT NULL,
      status       TEXT NOT NULL
                   CHECK (status IN ('queued', 'in_progress', 'waiting_approval', 'completed', 'failed')),
      phase_label  TEXT,
      summary      TEXT NOT NULL DEFAULT '',
      external_session_ref TEXT,
      artifacts_json TEXT NOT NULL DEFAULT '[]',
      started_at   TEXT NOT NULL,
      finished_at  TEXT,
      updated_at   TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS work_runs_target ON work_runs(space_id, target_uri, started_at);

    CREATE TABLE IF NOT EXISTS work_run_steps (
      step_id   TEXT PRIMARY KEY NOT NULL,
      run_id    TEXT NOT NULL REFERENCES work_runs(run_id) ON DELETE CASCADE,
      seq       INTEGER NOT NULL,
      label     TEXT NOT NULL,
      status    TEXT NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed')),
      detail    TEXT,
      actor_id  TEXT REFERENCES accounts(account_id),
      timestamp TEXT NOT NULL,
      UNIQUE (run_id, seq)
    );

    -- What was done, by whom and to what. It is history: it names a Space that
    -- may since have gone, so nothing it says hangs by that Space's configuration.
    CREATE TABLE IF NOT EXISTS audit_logs (
      audit_id      TEXT PRIMARY KEY NOT NULL,
      space_id      TEXT NOT NULL,
      actor_id      TEXT NOT NULL REFERENCES accounts(account_id),
      actor_kind    TEXT NOT NULL CHECK (actor_kind IN ('human', 'agent')),
      action        TEXT NOT NULL,
      target_uri    TEXT NOT NULL,
      before_summary TEXT,
      after_summary  TEXT,
      proposal_id   TEXT,
      created_at    TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS audit_logs_target ON audit_logs(space_id, target_uri, created_at);
    CREATE TRIGGER IF NOT EXISTS audit_logs_refuse_update BEFORE UPDATE ON audit_logs
      BEGIN SELECT RAISE(ABORT, 'audit_logs can only be appended to'); END;
    CREATE TRIGGER IF NOT EXISTS audit_logs_refuse_delete BEFORE DELETE ON audit_logs
      BEGIN SELECT RAISE(ABORT, 'audit_logs can only be appended to'); END;

    CREATE TABLE IF NOT EXISTS doc_collections (
      collection_id TEXT PRIMARY KEY NOT NULL,
      space_id      TEXT NOT NULL REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      name          TEXT NOT NULL,
      icon          TEXT,
      access_tags_json TEXT NOT NULL DEFAULT '[]',
      tag_match_mode TEXT NOT NULL DEFAULT 'any' CHECK (tag_match_mode IN ('any', 'all')),
      default_member_permission TEXT NOT NULL DEFAULT 'edit'
                    CHECK (default_member_permission IN ('view', 'comment', 'suggest', 'edit')),
      tag_permissions_json TEXT NOT NULL DEFAULT '{}',
      sort_order    INTEGER NOT NULL DEFAULT 0,
      created_by    TEXT NOT NULL REFERENCES accounts(account_id),
      created_at    TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS documents (
      doc_id         TEXT PRIMARY KEY NOT NULL,
      space_id       TEXT NOT NULL REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      collection_id  TEXT REFERENCES doc_collections(collection_id) ON DELETE SET NULL,
      parent_doc_id  TEXT REFERENCES documents(doc_id) ON DELETE SET NULL,
      kind           TEXT NOT NULL DEFAULT 'page' CHECK (kind IN ('page', 'work_item_body', 'template')),
      title          TEXT NOT NULL,
      version        INTEGER NOT NULL DEFAULT 0,
      plain_text_cache TEXT NOT NULL DEFAULT '',
      search_tokens  TEXT NOT NULL DEFAULT '',
      sort_order     INTEGER NOT NULL DEFAULT 0,
      created_by     TEXT NOT NULL REFERENCES accounts(account_id),
      updated_by     TEXT NOT NULL REFERENCES accounts(account_id),
      archived_at    TEXT,
      created_at     TEXT NOT NULL,
      updated_at     TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS documents_collection ON documents(space_id, collection_id, sort_order);

    -- The documents' full-text index, over the same search_tokens PostgreSQL
    -- indexes. It reads its content from the table itself.
    CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts5(
      search_tokens, content='documents', content_rowid='rowid', tokenize='unicode61'
    );
    CREATE TRIGGER IF NOT EXISTS documents_fts_after_insert AFTER INSERT ON documents BEGIN
      INSERT INTO documents_fts(rowid, search_tokens) VALUES (new.rowid, new.search_tokens);
    END;
    CREATE TRIGGER IF NOT EXISTS documents_fts_after_update AFTER UPDATE OF search_tokens ON documents BEGIN
      INSERT INTO documents_fts(documents_fts, rowid, search_tokens) VALUES ('delete', old.rowid, old.search_tokens);
      INSERT INTO documents_fts(rowid, search_tokens) VALUES (new.rowid, new.search_tokens);
    END;
    CREATE TRIGGER IF NOT EXISTS documents_fts_after_delete AFTER DELETE ON documents BEGIN
      INSERT INTO documents_fts(documents_fts, rowid, search_tokens) VALUES ('delete', old.rowid, old.search_tokens);
    END;

    CREATE TABLE IF NOT EXISTS doc_yjs_updates (
      doc_id       TEXT NOT NULL REFERENCES documents(doc_id) ON DELETE CASCADE,
      seq          INTEGER NOT NULL,
      is_snapshot  INTEGER NOT NULL DEFAULT 0,
      is_milestone INTEGER NOT NULL DEFAULT 0,
      payload      BLOB NOT NULL,
      created_at   TEXT NOT NULL,
      PRIMARY KEY (doc_id, seq)
    );

    -- The index of revision suggestions. The suggestion's text is in the CRDT
    -- document and is not kept a second time.
    CREATE TABLE IF NOT EXISTS doc_suggestions (
      suggestion_id TEXT PRIMARY KEY NOT NULL,
      doc_id        TEXT NOT NULL REFERENCES documents(doc_id) ON DELETE CASCADE,
      space_id      TEXT NOT NULL REFERENCES space_platform_configs(space_id) ON DELETE CASCADE,
      author_id     TEXT NOT NULL REFERENCES accounts(account_id),
      linked_uri    TEXT,
      proposal_id   TEXT REFERENCES proposals(proposal_id),
      summary       TEXT NOT NULL DEFAULT '',
      status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'rejected')),
      decided_by    TEXT REFERENCES accounts(account_id),
      decided_at    TEXT,
      created_at    TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS doc_suggestions_doc ON doc_suggestions(doc_id, status, created_at);
  `,
}
